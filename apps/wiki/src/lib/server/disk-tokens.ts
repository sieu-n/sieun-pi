import { lstat, open, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { maskStrongTokens } from '../strong-tokens.mjs';

/**
 * The token check for files written straight to disk in a wiki folder. The page API refuses a token at its 422, but an agent's
 * `open(f"{ws}/run.log", "w")` or a shell redirect skips the API. On 2026-10-14 a job wrote `ps -E` output to
 * sessions/2026/10/14/1815-mac-stays-usable/idle-sessions/kernel-env.txt with a live Linear key in it about 160 times.
 * wiki.ts calls this within MASK_DELAY_MS of each file event fs.watch reports, and it overwrites each strong token's value in
 * place with a mask of the same length, so a writer still appending to the file keeps its offsets.
 */

const CHUNK = 1 << 20;
/** Longer than any token shape, a private key block included, so a token across a chunk edge is whole in one read. */
const OVERLAP = 16 << 10;

type Scanned = { ino: number; size: number; mtimeMs: number; resumeAt: number; linesBefore: number };
export type DiskTokenFinding = { line: number; rule: string };

const scanned = new Map<string, Scanned>();
const running = new Set<string>();
/** Files written to again while their check ran: the check runs once more when it ends, so those bytes wait no later event. */
const again = new Set<string>();

/** Mask the strong tokens in the part of `fullPath` written since its last check, and log the rule and line of each. */
export async function maskDiskTokens(fullPath: string, wikiPath: string, info: Stats): Promise<DiskTokenFinding[]> {
	if (running.has(fullPath)) {
		again.add(fullPath);
		return [];
	}
	const last = scanned.get(fullPath);
	if (last && last.ino === info.ino && last.size === info.size && last.mtimeMs === info.mtimeMs) return [];
	const fresh = !last || last.ino !== info.ino || info.size < last.size;
	running.add(fullPath);
	let file: FileHandle | null = null;
	try {
		file = await open(fullPath, 'r+');
		const found = await maskFrom(file, fresh ? 0 : last.resumeAt, fresh ? 0 : last.linesBefore, fullPath, info);
		if (found.length)
			console.error(`[llm-wiki] token check: masked ${found.length} token-shaped value(s) written straight to ${wikiPath} ` +
				`(${found.map((f) => `line ${f.line} ${f.rule}`).join(', ')})`);
		return found;
	} catch (error) {
		// A temp file gone before the read, or a curated page the API keeps read-only after its own token check.
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT' && code !== 'EACCES') console.error(`[llm-wiki] token check: cannot read ${wikiPath}`, error);
		return [];
	} finally {
		await file?.close();
		running.delete(fullPath);
		if (again.delete(fullPath))
			void lstat(fullPath).then(
				(next) => (next.isFile() ? maskDiskTokens(fullPath, wikiPath, next) : []),
				() => [],
			);
	}
}

/**
 * The bytes a read through the server answers with, masked the same way, so a read in the moment before the check above has
 * rewritten the file never shows the value. A NUL in the first 4 KiB marks a binary file, which is returned as it is.
 */
export function maskRead(bytes: Buffer): Buffer {
	if (bytes.subarray(0, 4096).includes(0)) return bytes;
	const masked = maskStrongTokens(bytes.toString('latin1'));
	return masked.findings.length ? Buffer.from(masked.text, 'latin1') : bytes;
}

async function maskFrom(file: FileHandle, start: number, linesBefore: number, fullPath: string, info: Stats): Promise<DiskTokenFinding[]> {
	const found: DiskTokenFinding[] = [];
	const buffer = Buffer.alloc(CHUNK + OVERLAP);
	let pos = start;
	let lines = linesBefore;
	let end = start;
	for (;;) {
		const { bytesRead } = await file.read(buffer, 0, buffer.length, pos);
		end = pos + bytesRead;
		// A NUL in the first chunk marks a binary file, such as an image or a database, which holds no written text.
		if (pos === 0 && buffer.subarray(0, Math.min(bytesRead, 4096)).includes(0)) break;
		// latin1 keeps one character per byte, so a string index is a file offset and a mask of equal length fits in place.
		const text = buffer.toString('latin1', 0, bytesRead);
		const masked = maskStrongTokens(text);
		if (masked.findings.length) {
			await writeChanged(file, pos, text, masked.text);
			for (const f of masked.findings) found.push({ line: lines + f.line, rule: f.rule });
		}
		if (bytesRead <= CHUNK) break;
		lines += count(text.slice(0, CHUNK), '\n');
		pos += CHUNK;
	}
	// The size read and the event's mtime: bytes added after the read, or this check's own write, bring one more pass.
	scanned.set(fullPath, { ino: info.ino, size: end, mtimeMs: info.mtimeMs, resumeAt: pos, linesBefore: lines });
	return dedupe(found);
}

/** Write only the bytes the mask changed, so text another writer put elsewhere in the chunk meanwhile stays. */
async function writeChanged(file: FileHandle, pos: number, before: string, after: string): Promise<void> {
	let i = 0;
	while (i < before.length) {
		if (before[i] === after[i]) { i++; continue; }
		let end = i;
		while (end < before.length && before[end] !== after[end]) end++;
		await file.write(Buffer.from(after.slice(i, end), 'latin1'), 0, end - i, pos + i);
		i = end;
	}
}

const count = (text: string, ch: string) => text.split(ch).length - 1;

const dedupe = (found: DiskTokenFinding[]) =>
	[...new Map(found.map((f) => [`${f.line}:${f.rule}`, f])).values()].sort((a, b) => a.line - b.line);
