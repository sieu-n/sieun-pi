/**
 * The wiki write path: str_replace edits and full-content creates, each logged as a SQLite revision with a unified diff.
 * The EDITABLE gate lives in the route; this module confines paths to content/, rejects @code/ and writes page extensions only; a move, delete or restore takes any file.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as fsConstants, copyFileSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { getContentRoot, getWikiIndex, indexWrittenPage, normalizeLinkTarget, normalizeRequestedPath, PAGE_READ_LIMIT, readLimitFor, type WikiIndex } from './wiki';
import { duplicateMetaKeys, extractHtmlTitle, META_COMMENT, parseHtmlMeta } from './wiki-html';
import { fileRefs, fileTarget, READER_TEXT_ATTRS, rootTarget, WIKI_URL } from './wiki-summary';
import { hubsLinking, isCuratedPath, missingHubRow, isRetiredStatus, retiredLinksAdded, titleMatchesH1 } from './wiki-lint';
import { addRevision, currentVersion } from './wiki-store';
import { deadLinkReason, deadLinksAdded, updatedFill, withMetaKey } from '../../../scripts/page-gate.mjs';
import { staleWrite } from './stale-base.mjs';
import { mermaidWriteCheck } from '../../../scripts/mermaid-check.mjs';
import { renumberLists } from '../../../scripts/ol-numbering.mjs';
import { DREAM_GROWTH_P90, NEAR_READ_CAP, isSettledStatus } from '../../../scripts/read-cap.mjs';
import { codeRepoDir, contentGitRoot } from '../wiki-config.mjs';
import { diskPath, rootOf } from './wiki-mounts';
import { isSessionLog, isSessionPath, sessionFolderOf as folderOfSession } from './session-artifact-index';
import { shouldSkip } from './wiki-paths';
import { inWriteWorker } from './write-worker';
import { resolveLink } from './wiki-index';
import { savedLintAnswer, STANDARD_FILE } from '../prose-lint.mjs';
import { sessionFolderLink } from '../session-links.mjs';
import { addedStrongTokens, strongTokenRefusal } from '../strong-tokens.mjs';
import type { HeldRow } from '../../../scripts/dup-held.mjs';

const WRITABLE = /\.(md|mdx|txt|ya?ml|json|html)$/i;

export class WriteError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** Fields the API answer carries beside `error`, such as the lint findings of a refused write. */
		readonly extra: Record<string, unknown> = {},
	) {
		super(message);
	}
}

const looksLike = (rows: HeldRow[]) => rows.map((r) => `${r.other} (score ${r.score}, the bar is 0.35)`).join(', ');
const distinctFromLine = (rows: HeldRow[]) =>
	`"distinct_from": {${rows.map((r) => `"${r.other}": "<one sentence on how they differ>"`).join(', ')}}`;

/** What a write that passed checkWrite answers: the held note for a pair it keeps, and the lint findings it kept. */
export type Checked = { held: Record<string, unknown>; lint: ReturnType<typeof savedLintAnswer> };

/**
 * The checks a page write passes before it is saved, in order, for POST and PATCH /api/agent/page and for a move, which
 * writes the page at its new path. The prose lint refuses a write that adds errors (old debt stays editable). The token
 * check runs later, in writeLogged, so every page write passes it. The duplicate check
 * refuses a write that starts a held pair, because writers do not read a held note on a 200; a write that only keeps a
 * pair from before saves with the held note. A refusal throws WriteError 422 with the findings in `extra`.
 * `also` holds the other pages the same change writes (null for a removed page), such as a move's redirect stub at the
 * old path, so the duplicate check does not pair the page with its own old copy.
 */
export async function checkWrite(
	rawPath: string,
	before: string | null,
	after: string,
	also: Record<string, string | null> = {},
): Promise<Checked> {
	let rel: string;
	try {
		rel = normalizeRequestedPath(rawPath);
	} catch {
		return { held: {}, lint: null }; // commitPage reports the bad path
	}
	const checks = await inWriteWorker('checks', { root: getContentRoot(), rel, before, after, also });
	let lint: Checked['lint'] = null;
	if (checks.lint) {
		const result = checks.lint;
		lint = savedLintAnswer(result.findings);
		if (!result.ok) {
			const grown = Object.entries(result.grown).map(([rule, g]) => `${rule} ${g.before} -> ${g.after}`);
			throw new WriteError(
				422,
				`prose lint: this write adds findings the lint refuses (${grown.join(', ')}). Fix each finding below and write again. ` +
					`The standard is ${STANDARD_FILE}; run node apps/wiki/scripts/prose-lint.mjs <file> to check a draft.`,
				{
					standard: STANDARD_FILE,
					grown: result.grown,
					findings: result.newFindings.map((f) => ({ line: f.line, rule: f.rule, unslop: f.unslop, excerpt: f.excerpt, fix: f.fix })),
				},
			);
		}
	}
	if (checks.held.error !== undefined) {
		console.error(`page API: the duplicate check of ${rel} could not run: ${checks.held.error}`);
		return { held: {}, lint };
	}
	const rows = checks.held.value;
	if (rows.added.length)
		throw new WriteError(
			422,
			`dup gate: refusing ${rel}, because the wiki host would never commit it while it looks like ` +
				`${looksLike(rows.added)}. Add ${distinctFromLine(rows.added)} to its meta block, or merge the pages ` +
				`with POST /api/agent/supersede, and write again.`,
			{ heldBy: rows.added.map((r) => r.other) },
		);
	if (!rows.kept.length) return { held: {}, lint };
	return {
		lint,
		held: {
			held:
				`The page is saved, but the wiki host still will not commit it to git while it looks like ${looksLike(rows.kept)}. ` +
				`Add ${distinctFromLine(rows.kept)} to its meta block, or merge the pages with POST /api/agent/supersede, and write it again.`,
			heldBy: rows.kept.map((r) => r.other),
		},
	};
}

export type Edit = { old_string: string; new_string: string; replace_all?: boolean };

/** Apply str_replace edits in order. old_string must match exactly once (unless replace_all) — ambiguity is an error, never a guess. */
export function applyEdits(content: string, edits: Edit[]): { content: string; applied: number } {
	let out = content;
	edits.forEach((edit, i) => {
		if (typeof edit.old_string !== 'string' || typeof edit.new_string !== 'string')
			throw new WriteError(400, `edit ${i}: need string old_string + new_string`);
		if (edit.old_string === edit.new_string) throw new WriteError(400, `edit ${i}: old_string equals new_string`);
		const first = out.indexOf(edit.old_string);
		if (first === -1) throw new WriteError(422, `edit ${i}: old_string not found`);
		if (edit.replace_all) {
			out = out.split(edit.old_string).join(edit.new_string);
			return;
		}
		const second = out.indexOf(edit.old_string, first + edit.old_string.length);
		if (second !== -1)
			throw new WriteError(422, `edit ${i}: old_string is not unique — add surrounding context or set replace_all`);
		out = out.slice(0, first) + edit.new_string + out.slice(first + edit.old_string.length);
	});
	return { content: out, applied: edits.length };
}

/** Common head/tail line trim — the shared core of the diff and its accounting. */
function trimCommon(before: string, after: string): { head: number; aMid: string[]; bMid: string[] } {
	const a = before.split('\n');
	const b = after.split('\n');
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail])
		tail += 1;
	return { head, aMid: a.slice(head, a.length - tail), bMid: b.slice(head, b.length - tail) };
}

/** Minimal unified diff: trim common head/tail lines, emit the changed middle as one hunk. */
export function unifiedDiff(before: string, after: string, label: string): string {
	if (before === after) return '';
	const { head, aMid, bMid } = trimCommon(before, after);
	const hunk = [
		`--- a/${label}`,
		`+++ b/${label}`,
		`@@ -${head + 1},${aMid.length} +${head + 1},${bMid.length} @@`,
		...aMid.map((l) => `-${l}`),
		...bMid.map((l) => `+${l}`),
	];
	return hunk.join('\n');
}

/**
 * The length of the shortest line edit script from a to b (Myers 1986, the greedy forward pass), in O(N+M) memory and
 * O((N+M)D) time. Only the length is needed, so no trace is kept.
 */
function editDistance(a: string[], b: string[]): number {
	const ids = new Map<string, number>();
	const id = (line: string) => ids.get(line) ?? (ids.set(line, ids.size), ids.size - 1);
	const x = Int32Array.from(a, id);
	const y = Int32Array.from(b, id);
	const n = x.length;
	const m = y.length;
	const max = n + m;
	const v = new Int32Array(2 * max + 2);
	for (let d = 0; d <= max; d += 1) {
		for (let k = -d; k <= d; k += 2) {
			let i = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
			let j = i - k;
			while (i < n && j < m && x[i] === y[j]) {
				i += 1;
				j += 1;
			}
			v[max + k] = i;
			if (i >= n && j >= m) return d;
		}
	}
	return max;
}

/**
 * Edit-log accounting: the lines a shortest line diff adds and removes, plus byte sizes, for a revision record. Until
 * 2026-11-04 it counted every line between the first and the last change, so apps/llm-wiki/index.html v59 logged 577
 * added and 560 removed for an edit near each end of the page.
 */
export function changeStats(
	before: string,
	after: string,
): { linesAdded: number; linesRemoved: number; bytesBefore: number; bytesAfter: number } {
	const { aMid, bMid } = before === after ? { aMid: [], bMid: [] } : trimCommon(before, after);
	// A line the other side lacks can never match, so dropping it first leaves the longest common subsequence as it was
	// and makes a full rewrite cost no diff work (a 3000-line rewrite took 808 ms in editDistance without this).
	const inB = new Set(bMid);
	const inA = new Set(aMid);
	const a = aMid.filter((line) => inB.has(line));
	const b = bMid.filter((line) => inA.has(line));
	const common = (a.length + b.length - editDistance(a, b)) / 2;
	return {
		linesAdded: bMid.length - common,
		linesRemoved: aMid.length - common,
		bytesBefore: Buffer.byteLength(before),
		bytesAfter: Buffer.byteLength(after),
	};
}

/** Read a page's current bytes straight from disk (not the 5s-cached index) so writes are consistent. null if it doesn't exist. */
export async function readForEdit(rawPath: string): Promise<string | null> {
	const { full } = resolveWritePath(rawPath);
	try {
		return await readFile(full, 'utf8');
	} catch (error) {
		if ((error as { code?: string }).code === 'ENOENT') return null;
		throw error;
	}
}

/** The session folder (`sessions/YYYY/MM/DD/hhmm-slug`, or the same under `agents/<agent>/jobs/`) that owns a path under it, or null. */
export const sessionFolderOf = folderOfSession;

/** A session folder's artifacts are writable while its `index.html` log is open and frozen after close. */
export async function assertSessionWorkspaceWritable(rel: string): Promise<void> {
	const folder = sessionFolderOf(rel);
	if (!folder || rel === `${folder}/index.html`) {
		throw new WriteError(
			403,
			'session logs are API-managed — POST /api/agent/sessions (+ /events, /close); artifacts go next to the log as sessions/<id>/<file>',
		);
	}
	const log = await readForEdit(`${folder}/index.html`);
	if (log === null) {
		throw new WriteError(403, `no session at ${folder} — open one first (POST /api/agent/sessions)`);
	}
	if (parseHtmlMeta(log).status !== 'open') {
		throw new WriteError(403, `session ${folder} is closed — its folder is frozen`);
	}
}

/** Repo prefixes a writer puts in front of a page path by mistake, longest first. */
const REPO_PREFIXES = ['apps/llm-wiki/content/', 'content/'];

/**
 * Page paths are content-relative. A path given as `apps/llm-wiki/content/sessions/...` lands
 * in a nested `content/apps/llm-wiki/content/` copy that skips the sessions/ guard, so refuse
 * the prefix and name the path to use instead.
 */
export function assertContentRelative(rel: string): void {
	const prefix = REPO_PREFIXES.find((p) => rel.startsWith(p));
	if (!prefix) return;
	throw new WriteError(
		400,
		`path "${rel}" starts with the repo prefix "${prefix}". Page paths are relative to ` +
			`apps/llm-wiki/content/, so write "${rel.slice(prefix.length)}" instead`,
	);
}

/** A content path of any file type: content-relative, outside the read-only @code/ mirror and inside its root. */
function resolveContentPath(rawPath: string): { rel: string; full: string } {
	let rel: string;
	try {
		rel = normalizeRequestedPath(rawPath);
	} catch {
		throw new WriteError(400, 'invalid path');
	}
	assertContentRelative(rel);
	if (rel.startsWith('@code/')) throw new WriteError(403, '@code/ mirrors repo source docs and is read-only');
	const { root, relative } = rootOf(rel);
	const full = path.resolve(root, relative);
	if (full !== root && !full.startsWith(`${root}${path.sep}`)) throw new WriteError(400, 'path escapes content root');
	return { rel, full };
}

function resolveWritePath(rawPath: string): { rel: string; full: string } {
	const resolved = resolveContentPath(rawPath);
	if (!WRITABLE.test(resolved.rel)) throw new WriteError(400, 'only .md/.mdx/.txt/.yaml/.yml/.json/.html are writable');
	return resolved;
}

/** The tail of each page's write queue in this process, by content-relative path. */
const pageQueues = new Map<string, Promise<void>>();
/** The page paths whose lock the current async call chain holds, so a locked caller can call commitPage on the same page. */
const heldPages = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Run fn after every earlier write of the same page in this process settles, so a page's read, base check and write run
 * as one step. Why: at about 09:01Z on 2026-11-09 two writes of apps/search/campaigns/counts.html on base v28 both passed
 * the base check while the page gates ran; one saved v29 and the other failed with EACCES on the first's temp file,
 * where it should have answered 409 stale base. With other timing both would have saved and the second dropped the first.
 */
export async function withPageLock<T>(rawPath: string, fn: () => Promise<T>): Promise<T> {
	const { rel } = resolveContentPath(rawPath);
	const held = heldPages.getStore();
	if (held?.has(rel)) return fn();
	const previous = pageQueues.get(rel) ?? Promise.resolve();
	const result = previous.then(() => heldPages.run(new Set([...(held ?? []), rel]), fn));
	const tail = result.then(
		() => undefined,
		() => undefined,
	);
	pageQueues.set(rel, tail);
	void tail.then(() => {
		if (pageQueues.get(rel) === tail) pageQueues.delete(rel);
	});
	return result;
}

/** Write full content to a page, logging a revision + diff. baseVersion (if given) is checked for optimistic concurrency. */
export function commitPage(input: Parameters<typeof commitPageLocked>[0]): ReturnType<typeof commitPageLocked> {
	return withPageLock(input.rawPath, () => commitPageLocked(input));
}

async function commitPageLocked(input: {
	rawPath: string;
	content: string;
	author?: string;
	summary?: string;
	baseVersion?: number | null;
	/** Set only by the sessions API — sessions/ pages have their own append-only write path. */
	allowSessions?: boolean;
	/** Opt out of the read-cap truncation guard — only for a deliberate tail-deletion. */
	allowTruncate?: boolean;
	/** Refuse full content made from an older committed copy (staleCopyReason); a write that sends baseVersion skips it. */
	refuseStaleCopy?: boolean;
}): Promise<{
	path: string;
	version: number;
	bytes: number;
	diff: string;
	linesAdded: number;
	linesRemoved: number;
	/** False when the content equals the stored page: the answer names the current version and no revision is logged. */
	changed: boolean;
	/** Page gate warnings (rules 6, 7 and 9): a source_ref this write adds, or a commit its new last_verified hides, changed after the page's last_verified; a not-landed line the write adds; an `updated` the write left out, which the page API filled (rule 10); a broken mermaid block the page already held; a page the write leaves past its whole-read cap; and a created curated page no hub lists. */
	warnings?: string[];
}> {
	const { rel, full } = resolveWritePath(input.rawPath);
	if (isSessionPath(rel) && !input.allowSessions) await assertSessionWorkspaceWritable(rel);
	if (input.baseVersion !== undefined && input.baseVersion !== null) {
		const cur = currentVersion(rel);
		if (cur !== input.baseVersion)
			throw new WriteError(409, `stale: baseVersion ${input.baseVersion} != current ${cur}`);
	}
	let before = '';
	let exists = false;
	try {
		before = await readFile(full, 'utf8');
		exists = true;
	} catch (error) {
		if ((error as { code?: string }).code !== 'ENOENT') throw error; // missing = new file; anything else is real
	}
	// archive/ is a one-way door: pages can be moved in (created), never edited in place.
	// The space hub itself stays editable — it must list every new arrival.
	if (rel.startsWith('archive/') && rel !== 'archive/index.html' && exists)
		throw new WriteError(403, 'archive/ is frozen — archived pages are not editable');
	// Read-cap round-trip guard: a strict prefix of a stored page larger than PAGE_READ_LIMIT is a capped read posted
	// back, which would drop every byte past the cap. A deliberate tail-deletion opts out with allowTruncate.
	if (exists && !input.allowTruncate && Buffer.byteLength(before) > PAGE_READ_LIMIT) {
		const incoming = Buffer.byteLength(input.content);
		// The cap cuts at a byte boundary, so a CJK page's capped copy can end in U+FFFD; strip it before comparing.
		const probe = input.content.replace(/\uFFFD+$/, '');
		if (incoming < Buffer.byteLength(before) && probe.length > 0 && before.startsWith(probe))
			throw new WriteError(
				409,
				`refusing truncating write: the submitted content is a strict prefix of the stored page ` +
					`(${incoming} of ${Buffer.byteLength(before)} bytes). This page is larger than the ` +
					`${PAGE_READ_LIMIT}-byte read cap, so a copy fetched from /api/agent/page is incomplete — ` +
					`re-read the whole file from /raw/${rel} before writing. Pass allowTruncate:true only if ` +
					`you genuinely mean to delete the tail.`,
			);
	}
	const repeated = gatedFile(rel) ? duplicateMetaKeys(input.content) : [];
	if (repeated.length)
		throw new WriteError(
			422,
			`refusing ${rel}: its <!--wiki {json}--> front matter holds the key${repeated.length > 1 ? 's' : ''} ` +
				`"${repeated.join('", "')}" more than once, and JSON.parse keeps only the last copy, so an edit of an earlier ` +
				`copy changes nothing the wiki reads. Keep one copy of each key`,
		);
	const numbered = renumberedPage(rel, input.content);
	// A write of the bytes already stored logs no revision. On 2026-11-04 golden-and-release v71 and v72 had one hash.
	if (exists && numbered.content === before) return unchangedWrite(rel, before);
	const stamped = withUpdated(rel, exists ? before : null, numbered.content);
	const content = stamped.content;
	if (exists && content === before) return unchangedWrite(rel, before);
	if (exists && input.refuseStaleCopy && (input.baseVersion === undefined || input.baseVersion === null)) {
		const reason = staleCopyReason(rel, input.content);
		if (reason) throw new WriteError(409, reason);
	}
	await assertPageInvariants(rel, exists ? before : null, content);
	const mermaid = await mermaidCheck(rel, exists ? before : null, content);
	if (mermaid.reasons.length) throw new WriteError(422, `refusing ${rel}: ${mermaid.reasons.join('. Also, ')}`);
	const code = codeRepoDir();
	const warnings = [
		...(isCuratedPath(rel) && code
			? await inWriteWorker('gateWarnings', { code, rel, before: exists ? before : null, after: content, summary: input.summary })
			: []),
		...numbered.warnings,
		...stamped.warnings,
		...mermaid.warnings,
		...readCapWarning(rel, content),
		...(exists ? [] : await hubRowWarning(rel, content)),
	];
	const written = await writeLogged({
		rel,
		full,
		before,
		existed: exists,
		content,
		author: input.author,
		summary: input.summary,
		baseVersion: input.baseVersion ?? null,
	});
	return warnings.length ? { ...written, changed: true, warnings } : { ...written, changed: true };
}

/** The answer to a write whose content equals the stored page, the same shape supersedePage gives an unchanged write. */
function unchangedWrite(rel: string, before: string): WriteResult & { changed: false } {
	return {
		path: rel,
		version: currentVersion(rel),
		bytes: Buffer.byteLength(before),
		diff: '',
		linesAdded: 0,
		linesRemoved: 0,
		changed: false,
	};
}

/**
 * A curated page with its top-level <ol> lists numbered on in order (scripts/ol-numbering.mjs), so a writer who adds or
 * drops a line never has to shift each later start= by hand. A write whose "item N" names a number two lines shared is
 * refused, because the reference has no one line to move with.
 */
function renumberedPage(rel: string, content: string): { content: string; warnings: string[] } {
	if (!rel.endsWith('.html') || !isCuratedPath(rel)) return { content, warnings: [] };
	const result = renumberLists(content);
	if (result.ambiguous.length)
		throw new WriteError(
			422,
			`refusing ${rel}: its numbered lines need new start= values, and "item ${result.ambiguous.join('", "item ')}" ` +
				`names a number that two lines share, so the reference cannot move with its line. Point it at the line you ` +
				`mean by its number once the lists run on, or reword it to name the fact`,
		);
	if (!result.moved) return { content, warnings: [] };
	return {
		content: result.html,
		warnings: [
			`the page API set start= on ${result.moved} numbered list(s) of ${rel} so its line numbers run on, and moved each ` +
				`"item N" with its line. Read the page again before your next edit`,
		],
	};
}

/** A curated page or the home page with the `updated` its write left out (page gate rule 10), and the warning that says so. */
function withUpdated(rel: string, before: string | null, content: string): { content: string; warnings: string[] } {
	if (!rel.endsWith('.html') || !(isCuratedPath(rel) || rel === 'index.html')) return { content, warnings: [] };
	const fill = updatedFill(before, content, Date.now());
	if (!fill) return { content, warnings: [] };
	const why = fill.kept ? 'the old value, because only the meta changed' : 'the UTC time of this write, because the body changed';
	return {
		content: fill.html,
		warnings: [`the write left "updated" out of the meta of ${rel}, so the page API set it to "${fill.updated}", ${why}. Keep "updated" in the meta you send`],
	};
}

/**
 * A warning when the write leaves the page past its whole-read cap, because every later whole read of it answers 413, or
 * leaves a current curated page at NEAR_READ_CAP or more, which the wiki dream duty counts in wiki_problems at once.
 * On 2026-11-04 apps/crawler-v3/adding-a-platform/retrieval.html reached 64,289 bytes with no word to any of its writers,
 * and on 2026-11-16 four pages entered the near-cap band with no word, so two dream runs read wiki_problems 1 and split them.
 */
function readCapWarning(rel: string, content: string): string[] {
	const bytes = Buffer.byteLength(content);
	const cap = readLimitFor(rel);
	const split = `Split it into a short index page and child pages by topic, and add a row for each child page to the hub that lists this page.`;
	if (bytes > cap)
		return [
			`${rel} is ${bytes} bytes, past the ${cap}-byte whole-page read cap, so GET /api/agent/page and the markdown view of it ` +
				`answer 413 and a reader has to slice it with ?section= or read /raw/${rel}. ${split}`,
		];
	const curated = rel.endsWith('.html') && (isCuratedPath(rel) || rel === 'index.html');
	if (!curated || bytes < NEAR_READ_CAP || isSettledStatus(parseHtmlMeta(content).status)) return [];
	return [
		`${rel} is ${bytes} bytes, ${cap - bytes} under the ${cap}-byte whole-page read cap and at or past the ${NEAR_READ_CAP}-byte ` +
			`near-cap line, because one wiki dream rewrite adds ${DREAM_GROWTH_P90} bytes at p90, so the wiki dream duty counts it ` +
			`in wiki_problems. ${split}`,
	];
}

/**
 * A warning when a write creates a current curated page that no ancestor hub lists, naming the hub and the row to add.
 * It warns instead of refusing, because the dead-link gate refuses a hub row written before its page exists.
 */
async function hubRowWarning(rel: string, content: string): Promise<string[]> {
	if (!rel.endsWith('.html') || !isCuratedPath(rel) || isRetiredStatus(parseHtmlMeta(content).status)) return [];
	const missing = await missingHubRow(rel);
	if (!missing) return [];
	return [
		`no hub lists ${rel} yet, so wiki-health counts it as a hub orphan. Add a row to ${missing.hub} that links ` +
			`href="${missing.href}" with its one-line summary, or list its folder there with a <wiki-children> tag.`,
	];
}

/**
 * The mermaid check of a curated page or the home page (scripts/mermaid-check.mjs): a block the write adds that does not
 * parse refuses it, and a broken block the page already held is a warning. When the parser cannot run, the write saves.
 */
async function mermaidCheck(rel: string, before: string | null, after: string): Promise<{ reasons: string[]; warnings: string[] }> {
	if (!isCuratedPath(rel) && rel !== 'index.html') return { reasons: [], warnings: [] };
	try {
		return await mermaidWriteCheck(before, after);
	} catch (error) {
		console.error(`page API: the mermaid check of ${rel} could not run: ${error}`);
		return { reasons: [], warnings: [] };
	}
}

/** A git runner in the repo that holds the content root, for stale-base.mjs: (args, { input, encoding }) => { status, stdout, stderr }. */
function gitRun(args: string[], opts: { input?: string; encoding?: BufferEncoding | 'buffer' } = {}) {
	const r = spawnSync('git', args, {
		cwd: contentGitRoot() ?? undefined,
		input: opts.input,
		encoding: opts.encoding === 'buffer' ? undefined : (opts.encoding ?? 'utf8'),
		maxBuffer: Infinity,
	});
	return { status: r.status, stdout: r.stdout, stderr: String(r.stderr ?? r.error?.message ?? '') };
}

/**
 * Why a full write of `content` to rel would undo committed text, or null. On 2026-10-28 a session edited its 04d0afcc5d
 * copy of apps/crawler-v3/platforms/linkedin/fields.html after dbaf9ad972 had changed three of its lines. The wiki host
 * commits a page the API wrote as meant, so the same copy posted here would have undone dbaf9ad972 with no error.
 * The check reads the git repo that holds the content root (the backup repo); with none, or for a mounted path, it passes.
 */
function staleCopyReason(rel: string, content: string): string | null {
	const gitRoot = contentGitRoot();
	if (!gitRoot) return null;
	const repoPath = path.relative(gitRoot, diskPath(rel)).split(path.sep).join('/');
	if (repoPath.startsWith('..')) return null;
	const stale = staleWrite(gitRun, 'HEAD', repoPath, content);
	if (!stale) return null;
	return (
		`stale copy: this content reads as an edit of the copy of ${rel} at ${stale.tip.slice(0, 10)}, and it drops lines ` +
		`that ${stale.since.join(', ')} added since. Read the page again, make your change on its current text and write ` +
		`that, or send the version GET /api/agent/page returns as baseVersion to write over it on purpose.`
	);
}

/** True when the index serves the content path `p` as a page: a file on disk the index walk does not skip. */
function isServedOnDisk(p: string): boolean {
	if (shouldSkip(p)) return false;
	try {
		return statSync(diskPath(p)).isFile();
	} catch {
		return false;
	}
}

/** The meta title and first <h1> when they differ, the titleH1Mismatch lint finding; null when they match. */
function titleH1Gap(html: string): { title: string; h1: string } | null {
	const title = parseHtmlMeta(html).title;
	const h1 = extractHtmlTitle(html);
	return title && h1 !== null && !titleMatchesH1(title, h1) ? { title, h1 } : null;
}

/**
 * Write invariants for pages outside sessions/ and archive/: meta title matches the first <h1> (old debt stays editable),
 * a current hub gains no link to a retired page, a page is not retired while a current hub links it, and a curated page
 * has last_verified, no repo path git lacks, no dead link and no new not-landed line a land already made false (the
 * page-gate.mjs rules).
 */
async function assertPageInvariants(rel: string, before: string | null, after: string): Promise<void> {
	if (!rel.endsWith('.html') || isSessionPath(rel) || rel.startsWith('archive/')) return;
	const gap = titleH1Gap(after);
	if (gap && !(before !== null && titleH1Gap(before)))
		throw new WriteError(
			422,
			`the meta title "${gap.title}" and the first <h1> "${gap.h1}" differ. Change both in the same ` +
				`write; a note such as "test output" belongs in the description and the tldr`,
		);
	if (!isCuratedPath(rel) && rel !== 'index.html') return;
	const dead = deadLinksAdded(rel, before ?? undefined, after, isServedOnDisk);
	const code = codeRepoDir();
	const reasons = [...(dead.length ? [deadLinkReason(dead)] : []), ...(code ? await inWriteWorker('gateReasons', { code, rel, before, after }) : [])];
	if (reasons.length)
		throw new WriteError(
			422,
			`refusing ${rel}: ${reasons.join('. Also, ')}. See the page gate rules 3 to 5 and 8 in apps/llm-wiki/scripts/page-gate.mjs`,
		);
	if (!isRetiredStatus(parseHtmlMeta(after).status)) {
		const added = await retiredLinksAdded(rel, before, after);
		if (added.length)
			throw new WriteError(
				409,
				`this write makes a current hub link retired page(s): ${added.join(', ')}. Link the page that ` +
					`replaced each one (its superseded_by), or leave the link out`,
			);
		return;
	}
	if (!isCuratedPath(rel) || (before !== null && isRetiredStatus(parseHtmlMeta(before).status))) return;
	const hubs = await hubsLinking(rel);
	if (hubs.length === 0) return;
	throw new WriteError(
		409,
		`${rel} is linked from ${hubs.length} current hub page(s): ${hubs.join(', ')}. Repoint or drop ` +
			`those links first, then change the status. To send readers to a newer page, keep this ` +
			`status and POST /api/agent/supersede {"path": "${rel}", "by": "<new page>"}`,
	);
}

type WriteResult = {
	path: string;
	version: number;
	bytes: number;
	diff: string;
	linesAdded: number;
	linesRemoved: number;
};

/** A security limit (c98): a write that adds a strong token shape answers 422 naming each pattern and line, never the value. */
export function assertNoAddedToken(before: string | null, after: string): void {
	const added = addedStrongTokens(before, after);
	if (added.length) throw new WriteError(422, strongTokenRefusal(added), { findings: added });
}

/**
 * Write the bytes and log the revision + diff as one step (addRevision), so a failed write leaves the page as it was.
 * Every guard has already run, except the token check, which runs here so every page write, session logs included, passes it.
 * A page the gates judge (assertPageInvariants) lands read-only through a rename, so an agent's direct file write such as
 * Python's open(path, 'w') fails with EACCES instead of skipping the gates and the revision log. Why: at 01:10:06Z on
 * 2026-11-05 a session wrote apps/crawler-v3/architecture/instagram-authed-engage/dms-and-reads.html through the code
 * checkout's apps/llm-wiki/content symlink with a source_ref its HEAD lacked, the page API logged no revision, and the
 * wiki dream precheck counted the page in wiki_problems at once.
 */
async function writeLogged(input: {
	rel: string;
	full: string;
	before: string;
	existed: boolean;
	content: string;
	author?: string;
	summary?: string;
	baseVersion: number | null;
}): Promise<WriteResult> {
	assertNoAddedToken(input.before, input.content);
	await mkdir(path.dirname(input.full), { recursive: true });
	const gated = input.rel.endsWith('.html') && (isCuratedPath(input.rel) || input.rel === 'index.html');
	const diff = unifiedDiff(input.before, input.content, input.rel);
	const stats = changeStats(input.before, input.content);
	const version = addRevision(
		{
			path: input.rel,
			author: input.author ?? 'agent',
			summary: input.summary ?? '',
			baseVersion: input.baseVersion,
			contentHash: createHash('sha1').update(input.content).digest('hex'),
			diff,
			...stats,
		},
		{
			write: () => writePageFile(input.full, input.content, gated),
			restore: () => (input.existed ? writePageFile(input.full, input.before, gated) : rmSync(input.full, { force: true })),
		},
	);
	await indexWrittenPage(input.rel);
	return {
		path: input.rel,
		version,
		bytes: stats.bytesAfter,
		diff,
		linesAdded: stats.linesAdded,
		linesRemoved: stats.linesRemoved,
	};
}

/** Put a page's bytes on disk; a gated page lands read-only through a temp file and a rename. Synchronous, because addRevision runs it inside its transaction. */
function writePageFile(full: string, content: string, gated: boolean): void {
	if (!gated) return writeFileSync(full, content, 'utf8');
	const temp = `${full}.${process.pid}.${Math.random().toString(36).slice(2)}.write`;
	try {
		writeFileSync(temp, content, { encoding: 'utf8', mode: 0o444 });
		renameSync(temp, full);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/** The content-root path of an existing page that `by` names, read as content-root first, then page-relative. */
async function resolveSupersedeTarget(by: string, fromRel: string): Promise<string> {
	const stripped = by
		.trim()
		.replace(/^\/page\//, '')
		.replace(/^apps\/llm-wiki\/content\//, '');
	const candidates: string[] = [];
	try {
		candidates.push(normalizeRequestedPath(stripped));
	} catch {
		// not a valid content-root path; the page-relative reading may still be
	}
	const relative = normalizeLinkTarget(stripped, fromRel);
	if (relative) candidates.push(relative);
	for (const candidate of candidates) {
		for (const file of [candidate, path.posix.join(candidate, 'index.html')]) {
			if (file.startsWith('@code/') || !WRITABLE.test(file)) continue;
			const full = diskPath(file);
			const isFile = await stat(full).then(
				(s) => s.isFile(),
				() => false,
			);
			if (isFile) return file;
		}
	}
	throw new WriteError(404, `superseding page not found: ${by}. Write the new page first`);
}

/**
 * Point an old page at its replacement by setting `superseded_by` in its `<!--wiki {json}-->`
 * frontmatter, and nothing else. The one write a closed session folder accepts: a closed
 * session is frozen, but a reader who opens its stale page must still find the new one.
 * Only the JSON inside the meta comment changes; every other byte of the file stays as it was.
 */
export function supersedePage(input: {
	rawPath: string;
	by: string;
	author?: string;
	summary?: string;
}): Promise<WriteResult & { superseded_by: string; changed: boolean }> {
	return withPageLock(input.rawPath, () => supersedePageLocked(input));
}

async function supersedePageLocked(input: Parameters<typeof supersedePage>[0]): ReturnType<typeof supersedePage> {
	const { rel, full } = resolveWritePath(input.rawPath);
	const folder = sessionFolderOf(rel);
	if (folder && rel === `${folder}/index.html`)
		throw new WriteError(403, 'session logs are API-managed; supersede an artifact page, not the log');
	if (rel.startsWith('archive/')) throw new WriteError(403, 'archive/ is frozen: archived pages are not editable');
	if (typeof input.by !== 'string' || !input.by.trim()) throw new WriteError(400, 'need a string "by"');
	const before = await readForEdit(rel);
	if (before === null) throw new WriteError(404, `page not found: ${rel}`);
	const target = await resolveSupersedeTarget(input.by, rel);
	if (target === rel) throw new WriteError(400, 'a page cannot supersede itself');

	const match = META_COMMENT.exec(before);
	if (!match) throw new WriteError(422, `${rel} has no <!--wiki {json}--> frontmatter to carry superseded_by`);
	const jsonText = match[1].trim();
	let meta: Record<string, unknown>;
	try {
		meta = JSON.parse(jsonText) as Record<string, unknown>;
	} catch {
		throw new WriteError(422, `${rel} frontmatter is not valid JSON`);
	}
	if (!meta || typeof meta !== 'object' || Array.isArray(meta))
		throw new WriteError(422, `${rel} frontmatter is not a JSON object`);
	if (meta.superseded_by === target) return { ...unchangedWrite(rel, before), superseded_by: target };
	const nextJson = withMetaKey(jsonText, meta, 'superseded_by', target);
	const jsonStart = match.index + match[0].length - '-->'.length - match[1].length + match[1].indexOf(jsonText);
	const content = before.slice(0, jsonStart) + nextJson + before.slice(jsonStart + jsonText.length);
	const result = await writeLogged({
		rel,
		full,
		before,
		existed: true,
		content,
		author: input.author,
		summary: input.summary ?? `superseded by ${target}`,
		baseVersion: null,
	});
	return { ...result, superseded_by: target, changed: true };
}


/**
 * Where a deleted page waits for restorePage: `<content root>/.wiki/trash/<path>`, beside wiki.db, which the index and the backup skip.
 * One copy per path, so a second delete of the same path keeps only the newer page.
 */
function trashPath(rel: string): string {
	return path.join(getContentRoot(), '.wiki', 'trash', rel);
}

/** The guards every delete, move and restore shares with a write: session folders open, the log and archive/ untouched, the engine's own store out of reach. */
async function assertRemovable(rel: string): Promise<void> {
	// Hard limit, data integrity: .wiki/ holds wiki.db and the trash, which only the engine changes.
	if (rel === '.wiki' || rel.startsWith('.wiki/')) throw new WriteError(403, '.wiki/ is the engine\'s own store: its files cannot be deleted, moved or restored');
	if (isSessionPath(rel)) await assertSessionWorkspaceWritable(rel);
	if (rel.startsWith('archive/')) throw new WriteError(403, 'archive/ is frozen: archived pages are not editable');
	if (rel === 'index.html') throw new WriteError(403, 'the home page cannot be deleted or moved');
}

const gatedFile = (rel: string) => rel.endsWith('.html') && (isCuratedPath(rel) || rel === 'index.html');

/** Log a revision and change the file in one step, as writeLogged does, for a delete or a restore. */
async function removeOrRestoreLogged(input: {
	rel: string;
	/** A page's text, or a Buffer for a file the revision log keeps no diff of, such as an image. */
	before: string | Buffer;
	after: string | Buffer;
	author?: string;
	summary: string;
	baseVersion: number | null;
	change: { write: () => void; restore: () => void };
}): Promise<number> {
	const text = (side: string | Buffer) => (typeof side === 'string' ? side : '');
	const [before, after] = [text(input.before), text(input.after)];
	const version = addRevision(
		{
			path: input.rel,
			author: input.author ?? 'agent',
			summary: input.summary,
			baseVersion: input.baseVersion,
			contentHash: createHash('sha1').update(input.after).digest('hex'),
			diff: before === after ? '' : unifiedDiff(before, after, input.rel),
			...changeStats(before, after),
			bytesBefore: Buffer.byteLength(input.before),
			bytesAfter: Buffer.byteLength(input.after),
		},
		input.change,
	);
	await indexWrittenPage(input.rel);
	return version;
}

/**
 * Delete a page or any other file under the content root, such as an image or a .csv. Its bytes go to the trash first, so POST
 * /api/agent/restore brings it back as it was, and the revision log records the delete by its author, with the whole text in its diff
 * for a text file and the byte count for any other. A file that is no HTML page is refused with 409 and `pages` while a current page
 * still names it in a form a move would repoint (stillNames), and a page in archive/ or a closed session that names it only adds a
 * warning, since no write can change it. An HTML page keeps no such check, because a link to a deleted page is a dead link the page
 * lint reports. A stale baseVersion answers 409, a missing file 404, a folder 400.
 * Why: until 2026-12-06 the delete took only page extensions, so devops guy removed 19 .csv files on disk with no revision, and API
 * portal parked 16 images in a notes/dupes/ folder.
 */
export function deletePage(input: {
	rawPath: string;
	author?: string;
	summary?: string;
	baseVersion?: number | null;
}): Promise<{ path: string; version: number; deleted: true; warnings?: string[] }> {
	return withPageLock(input.rawPath, async () => {
		const { rel, full } = resolveContentPath(input.rawPath);
		await assertRemovable(rel);
		const bytes = await readFileBytes({ rel, full }, 'delete');
		if (input.baseVersion !== undefined && input.baseVersion !== null && currentVersion(rel) !== input.baseVersion)
			throw new WriteError(409, `stale: baseVersion ${input.baseVersion} != current ${currentVersion(rel)}`);
		const naming = /\.html?$/i.test(rel) ? { current: [], frozen: [] } : await pagesStillNaming(rel);
		if (naming.current.length)
			throw new WriteError(
				409,
				`${naming.current.join(', ')} still name${naming.current.length === 1 ? 's' : ''} ${rel}. Remove that reference, or move the file, and delete again`,
				{ pages: naming.current },
			);
		const before = WRITABLE.test(rel) ? bytes.toString('utf8') : bytes;
		const trash = trashPath(rel);
		mkdirSync(path.dirname(trash), { recursive: true });
		const version = await removeOrRestoreLogged({
			rel,
			before,
			after: typeof before === 'string' ? '' : Buffer.alloc(0),
			author: input.author,
			summary: input.summary ?? 'deleted',
			baseVersion: input.baseVersion ?? null,
			change: {
				write: () => {
					writeFileSync(trash, bytes);
					rmSync(full);
				},
				restore: () => putBack(full, bytes, gatedFile(rel)),
			},
		});
		const warnings = naming.frozen.map((page) => `${page} still names ${rel}, and its folder is frozen, so that link now opens nothing`);
		return { path: rel, version, deleted: true, ...(warnings.length ? { warnings } : {}) };
	});
}

/** Write a deleted file's bytes back at `full`; a gated page lands read-only as writePageFile puts it. */
function putBack(full: string, bytes: Buffer, gated: boolean): void {
	if (gated) writePageFile(full, bytes.toString('utf8'), true);
	else writeFileSync(full, bytes);
}

/** The pages that still name the file `rel` (stillNames): the current ones a write may change, and the frozen ones in archive/ or a closed session. */
async function pagesStillNaming(rel: string): Promise<{ current: string[]; frozen: string[] }> {
	const current: string[] = [];
	const frozen: string[] = [];
	for (const source of pagesNaming(await getWikiIndex(), rel, rel)) {
		const content = await readForEdit(source);
		if (content === null || !stillNames(content, source, rel)) continue;
		((await relinkable(source)) ? current : frozen).push(source);
	}
	return { current, frozen };
}

/**
 * Delete a closed session folder, such as one a test run left: the log and every file beside it move to the trash as one folder, each
 * file at the trash path a page delete would give it, and a revision on the log records the delete. `rawPath` is the folder or its log.
 * 400 for a path that is no session folder, 404 for a missing one, 409 for a session that is not closed, since its job still writes there.
 */
export async function deleteSession(input: { rawPath: string; author?: string }): Promise<{ path: string; version: number; deleted: true; files: number }> {
	let folder: string;
	try {
		folder = normalizeRequestedPath(input.rawPath).replace(/\/index\.html$/, '');
	} catch {
		throw new WriteError(400, 'invalid path');
	}
	const rel = `${folder}/index.html`;
	if (!isSessionLog(rel)) throw new WriteError(400, `not a session folder: ${folder}`);
	return withPageLock(rel, async () => {
		const before = await readForEdit(rel);
		if (before === null) throw new WriteError(404, `no session at ${folder}`);
		const status = parseHtmlMeta(before).status;
		if (status !== 'closed') throw new WriteError(409, `session ${folder} is ${String(status)}; close it before deleting its folder`);
		const dir = diskPath(folder);
		const trash = trashPath(folder);
		const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length;
		mkdirSync(path.dirname(trash), { recursive: true });
		const version = await removeOrRestoreLogged({
			rel,
			before,
			after: '',
			author: input.author,
			summary: 'session folder deleted',
			baseVersion: null,
			change: {
				write: () => {
					rmSync(trash, { recursive: true, force: true });
					renameSync(dir, trash);
				},
				restore: () => renameSync(trash, dir),
			},
		});
		await indexWrittenPage(folder);
		return { path: folder, version, deleted: true, files };
	});
}

/** Bring back the page or file a delete put in the trash, with the same bytes. 404 when the trash holds no copy, 409 when a file took the path since. */
export function restorePage(input: { rawPath: string; author?: string }): Promise<{ path: string; version: number; restored: true }> {
	return withPageLock(input.rawPath, async () => {
		const { rel, full } = resolveContentPath(input.rawPath);
		await assertRemovable(rel);
		const trash = trashPath(rel);
		let bytes: Buffer;
		try {
			bytes = await readFile(trash);
		} catch {
			throw new WriteError(404, `no deleted copy of ${rel} to restore`);
		}
		if (await stat(full).then(() => true, () => false)) throw new WriteError(409, `${rel} exists again; move or delete it before restoring`);
		await mkdir(path.dirname(full), { recursive: true });
		const after = WRITABLE.test(rel) ? bytes.toString('utf8') : bytes;
		const version = await removeOrRestoreLogged({
			rel,
			before: typeof after === 'string' ? '' : Buffer.alloc(0),
			after,
			author: input.author,
			summary: 'restored',
			baseVersion: null,
			change: {
				write: () => {
					putBack(full, bytes, gatedFile(rel));
					rmSync(trash, { force: true });
				},
				restore: () => rmSync(full, { force: true }),
			},
		});
		return { path: rel, version, restored: true };
	});
}

/** The meta JSON of a page, or an empty object. */
function metaOf(content: string): Record<string, unknown> {
	try {
		const meta = JSON.parse(META_COMMENT.exec(content)?.[1]?.trim() ?? '{}') as unknown;
		return meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** Every `href` and `src` value in the tags of an HTML page, or every link target of a markdown page, passed through `rewrite`; null keeps it. */
function rewriteLinks(content: string, rel: string, rewrite: (href: string) => string | null): string {
	const swap = (whole: string, lead: string, href: string, tail: string) => {
		const next = rewrite(href);
		return next === null ? whole : `${lead}${next}${tail}`;
	};
	if (!/\.html?$/i.test(rel)) return content.replace(/(\]\()([^)\s]+)()/g, swap);
	return content.replace(/<[a-zA-Z][^>]*>/g, (tag) =>
		tag.replace(/(\s(?:href|src)\s*=\s*(["']))([^"']*)(\2)/gi, (whole, lead: string, _q, href: string, tail: string) => swap(whole, lead, href, tail)),
	);
}

/** The page a wiki path ends at once each `moved_to` redirect on the way is followed. */
function followMoves(rel: string, byPath: WikiIndex['byPath']): string {
	const seen = new Set<string>();
	let at = rel;
	for (let moved = byPath.get(at)?.meta?.moved_to; typeof moved === 'string' && !seen.has(at); moved = byPath.get(at)?.meta?.moved_to) {
		seen.add(at);
		at = moved;
	}
	return at;
}

/** `href` written from page `from` so it opens the wiki path `target`, keeping its ?query and #fragment and a folder's trailing slash. */
function hrefFrom(from: string, target: string, suffix: string): string {
	const relative = path.posix.relative(path.posix.dirname(from), target) || '.';
	const slash = target.endsWith('/') && !relative.endsWith('/') ? '/' : '';
	return relative.split('/').map(encodeURIComponent).join('/') + slash + suffix;
}

/**
 * The moved page's bytes with every relative link rebased from `from` to `to`, so each one opens the page it opened before. A
 * link to a page that moved earlier names that page's new path, and a link to the page itself names `to`.
 */
function rebaseLinks(content: string, from: string, to: string, byPath: WikiIndex['byPath']): string {
	return rewriteLinks(content, from, (href) => {
		const target = normalizeLinkTarget(href, from);
		if (!target) return null;
		const resolved = resolveLink(target, byPath);
		const page = resolved === from ? to : followMoves(resolved, byPath);
		const dest = page === resolved ? target : page;
		if (dest === target && path.posix.dirname(from) === path.posix.dirname(to)) return null;
		return hrefFrom(to, dest, /[?#].*$/.exec(href.trim())?.[0] ?? '');
	});
}

/** True when a write may change `rel` to repoint a link: not archive/, not the @code mirror, not a session log or a closed session's page. */
async function relinkable(rel: string): Promise<boolean> {
	if (rel.startsWith('archive/') || rel.startsWith('@code/')) return false;
	if (!isSessionPath(rel)) return true;
	return assertSessionWorkspaceWritable(rel).then(
		() => true,
		() => false,
	);
}

/**
 * Repoint the links in `sources` that open `from` so they name `to`, one logged revision per page that changed, and answer those
 * pages. Why: on 2026-11-25 a batch of moves under domains/devops/ci-cd-pipeline left hubs that still linked the old paths, so 12
 * pages read as hub orphans until the moving job fixed each link by hand.
 */
function relinkSources(sources: string[], from: string, to: string, author: string | undefined): Promise<{ changed: string[]; failed: string[] }> {
	// A page moved into a session or job folder past its log is linked by that folder's log from every page outside the session area,
	// the link the session-link lint asks for. Why: on 2026-12-04 a move of domains/devops/virevai-com-dns.html into its session
	// folder repointed domains/devops/index.html at the session's artifact, and the page API would have refused that write.
	const log = sessionFolderLink(to)?.log ?? null;
	return relinkPages(sources, from, to, author, async (before, rel) => {
		const { byPath } = await getWikiIndex();
		const dest = log !== null && !isSessionPath(rel) ? log : to;
		return rewriteLinks(before, rel, (href) => {
			const target = normalizeLinkTarget(href, rel);
			if (!target || (target !== from && resolveLink(target, byPath) !== from)) return null;
			return hrefFrom(rel, dest, dest === to ? (/[?#].*$/.exec(href.trim())?.[0] ?? '') : '');
		});
	});
}

/** One page a relink wrote: its bytes before and after the write. */
type Relinked = { rel: string; before: string; after: string };

/** Write `rewrite`'s copy of each writable page in `sources` under its page lock, one revision each: the pages it changed with their bytes, and the pages whose write failed. */
async function relinkPages(
	sources: string[],
	from: string,
	to: string,
	author: string | undefined,
	rewrite: (before: string, rel: string) => string | Promise<string>,
	summary = `link to ${from} now names ${to}, where it moved`,
): Promise<{ changed: string[]; failed: string[]; writes: Relinked[] }> {
	const writes: Relinked[] = [];
	const failed: string[] = [];
	for (const source of sources) {
		if (source === from || source === to || !(await relinkable(source))) continue;
		try {
			await withPageLock(source, async () => {
				const { rel, full } = resolveWritePath(source);
				const before = await readForEdit(rel);
				if (before === null) return;
				const content = await rewrite(before, rel);
				if (content === before) return;
				await writeLogged({ rel, full, before, existed: true, content, author, summary, baseVersion: null });
				writes.push({ rel, before, after: content });
			});
		} catch (error) {
			console.error(`page API: the move of ${from} to ${to} left the link in ${source} on the old path: ${error}`);
			failed.push(source);
		}
	}
	return { changed: writes.map((write) => write.rel), failed, writes };
}

/**
 * Move a page or any other file to a new path; a file that is no HTML page goes through moveFile. The page lands at `to` with its relative links rebased to its new folder, every other page that linked
 * the old path links `to` instead (`relinked`), and the old path keeps a short page whose `moved_to` sends a reader on (the page view
 * redirects), so a link the move could not change still opens it. A move onto a page that only redirects back to `rawPath` is
 * allowed, which is how a move is undone, and the path it leaves is then removed instead of redirecting. 409 when `to` holds another page, 404 when the page is missing, 400 for the same path, a
 * `to` without .html or a page that is itself a redirect.
 * The page at `to` passes every check a create of it there passes (checkWrite, then commitPageLocked's gates), and a refusal
 * answers the same status and message. Why: from 14:25Z to 14:31Z on 2026-12-02, 16 moves from agents/api-portal/ to
 * apps/api-portal/ wrote the target with no gate, and the 14:39Z wiki dream precheck read wiki_problems 22 (12 past the
 * core-length line) and dup_unjudged 3.
 */
export async function movePage(input: { rawPath: string; to: string; author?: string }): Promise<MoveResult> {
	if (!/\.html?$/i.test(resolveContentPath(input.rawPath).rel)) return moveFile(input);
	const [first, second] = [input.rawPath, input.to].sort();
	const moved = await withPageLock(first, () => withPageLock(second, async () => {
		const from = resolveWritePath(input.rawPath);
		const to = resolveWritePath(input.to);
		if (from.rel === to.rel) throw new WriteError(400, 'a page cannot move onto itself');
		if (!/\.html?$/i.test(to.rel)) throw new WriteError(400, 'an HTML page moves to a path with .html');
		await assertRemovable(from.rel);
		if (isSessionPath(to.rel)) await assertSessionWorkspaceWritable(to.rel);
		const before = await readForEdit(from.rel);
		if (before === null) throw new WriteError(404, `page not found: ${from.rel}`);
		if (typeof metaOf(before).moved_to === 'string') throw new WriteError(400, `${from.rel} only redirects; move the page it points to`);
		const there = await readForEdit(to.rel);
		if (there !== null && metaOf(there).moved_to !== from.rel) throw new WriteError(409, `${to.rel} exists; pick another path`);
		const index = await getWikiIndex();
		const sources = [...(index.backlinks.get(from.rel) ?? [])];
		const content = rebaseLinks(before, from.rel, to.rel, index.byPath);
		const stub = there === null ? redirectStub(before, from.rel, to.rel) : null;
		const checked = await checkWrite(to.rel, there, content, { [from.rel]: stub });
		const result = await commitPageLocked({ rawPath: to.rel, content, author: input.author, summary: `moved from ${from.rel}` });
		const warnings = result.warnings;
		// Moving back onto the page's own redirect undoes a move, so the path it leaves keeps no redirect of its own.
		if (stub === null) {
			await removeOrRestoreLogged({
				rel: from.rel,
				before,
				after: '',
				author: input.author,
				summary: `moved back to ${to.rel}`,
				baseVersion: null,
				change: { write: () => rmSync(from.full), restore: () => writePageFile(from.full, before, gatedFile(from.rel)) },
			});
			return { path: from.rel, to: to.rel, version: result.version, sources, warnings, checked };
		}
		await writeLogged({
			rel: from.rel,
			full: from.full,
			before,
			existed: true,
			content: stub,
			author: input.author,
			summary: `moved to ${to.rel}`,
			baseVersion: null,
		});
		return { path: from.rel, to: to.rel, version: result.version, sources, warnings, checked };
	}));
	const { changed: relinked } = await relinkSources(moved.sources, moved.path, moved.to, input.author);
	return {
		path: moved.path,
		to: moved.to,
		version: moved.version,
		moved: true,
		relinked,
		...(moved.warnings?.length ? { warnings: moved.warnings } : {}),
		checked: moved.checked,
	};
}

/** The short page a move leaves at the old path `from`, whose `moved_to` sends a reader on to `to`. */
function redirectStub(before: string, from: string, to: string): string {
	const title = (typeof metaOf(before).title === 'string' ? (metaOf(before).title as string) : null) ?? extractHtmlTitle(before) ?? path.basename(from);
	const safe = title.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
	return `<!--wiki\n${JSON.stringify({ title, moved_to: to, superseded_by: to })}\n-->\n<h1>${safe}</h1>\n<p>This page moved to <a href="/page/${to.split('/').map(encodeURIComponent).join('/')}">${safe}</a>.</p>\n`;
}

/** What a move answers: the old and new path, the version at the new path, and the pages whose links it repointed. */
export type MoveResult = { path: string; to: string; version: number; moved: true; relinked: string[]; warnings?: string[]; checked: Checked };

/** The text files the revision log holds a diff for; every other file moves with an empty diff. */
const TEXT_FILE = /\.(md|mdx|txt|ya?ml|json)$/i;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const encodePath = (rel: string) => rel.split('/').map(encodeURIComponent).join('/');

/**
 * Move a file that is no HTML page, such as an image, a .csv, a .jsonl or a .txt, from `rawPath` to `to` with its bytes as they are.
 * No redirect can stand at a data file's old path, so the same call repoints every current page that names the file: each `href` and
 * `src` of a tag (`<a>`, `<img>`, `<wiki-figure>`, `<wiki-table>`, `<wiki-cite>`) as a relative path or a `/raw/`, `/wiki/raw/` or
 * `/page/` URL, each markdown link, each string in an HTML page's meta comment such as a `sources` entry, the file's content-root
 * path in the text and a reader's words, and a code span that names the file. A current page is one outside archive/ and closed
 * session folders, which stay frozen. The revision log gets one row at each path, so the history of both stays. 409 when a current page
 * still names the file in a form the move cannot repoint, such as a CSS url() or a srcset, and the answer names the pages. Once the
 * pages are written, the move reads every page that names the file again, and when a current page still names it, such as one whose
 * relink write failed, it puts each page and the file back and answers 409 with those pages, so a missed reference never passes silently.
 * 409 when `to` holds a file, 404 when the file is missing, 403 for a file in archive/ or a closed session, 400 for the same path or a new extension.
 * A move into archive/ creates the file there, which archive/ allows, while a file already in archive/ never moves or changes.
 */
async function moveFile(input: { rawPath: string; to: string; author?: string }): Promise<MoveResult> {
	const [first, second] = [input.rawPath, input.to].sort();
	const moved = await withPageLock(first, () => withPageLock(second, async () => {
		const from = resolveContentPath(input.rawPath);
		const to = resolveContentPath(input.to);
		if (from.rel === to.rel) throw new WriteError(400, 'a file cannot move onto itself');
		if (path.posix.extname(from.rel).toLowerCase() !== path.posix.extname(to.rel).toLowerCase())
			throw new WriteError(400, `a move keeps the file's extension: give ${to.rel} the extension of ${from.rel}`);
		await assertRemovable(from.rel);
		if (isSessionPath(to.rel)) await assertSessionWorkspaceWritable(to.rel);
		const bytes = await readFileBytes(from);
		if (await stat(to.full).then(() => true, () => false)) throw new WriteError(409, `${to.rel} exists; pick another path`);
		const text = TEXT_FILE.test(from.rel) ? bytes.toString('utf8') : null;
		const checked: Checked = /\.mdx?$/i.test(to.rel) && text !== null ? await checkWrite(to.rel, null, text, { [from.rel]: null }) : { held: {}, lint: null };
		const repoint = repointFile(from.rel, to.rel);
		const sources: string[] = [];
		const stuck: string[] = [];
		const frozen: string[] = [];
		for (const source of pagesNaming(await getWikiIndex(), from.rel, to.rel)) {
			const before = await readForEdit(source);
			if (before === null) continue;
			const writable = await relinkable(source);
			const after = writable ? repoint(before, source) : before;
			if (stillNames(after, source, from.rel)) (writable ? stuck : frozen).push(source);
			if (after !== before) sources.push(source);
		}
		if (stuck.length)
			throw new WriteError(
				409,
				`${stuck.join(', ')} still name${stuck.length === 1 ? 's' : ''} ${from.rel} in a form the move cannot repoint, such as a CSS url() or a srcset. ` +
					`Change that reference to an href or src, or remove it, and move again`,
				{ pages: stuck },
			);
		await mkdir(path.dirname(to.full), { recursive: true });
		const version = await relocateLogged({ from, to, bytes, text, author: input.author, arrives: `moved from ${from.rel}`, leaves: `moved to ${to.rel}` });
		return { path: from.rel, to: to.rel, version, sources, frozen, checked, bytes, text };
	}));
	const { changed, failed, writes } = await relinkPages(moved.sources, moved.path, moved.to, input.author, repointFile(moved.path, moved.to));
	const left = [...failed];
	for (const page of pagesNaming(await getWikiIndex(), moved.path, moved.to)) {
		if (left.includes(page) || moved.frozen.includes(page) || !(await relinkable(page))) continue;
		const content = await readForEdit(page);
		if (content !== null && stillNames(content, page, moved.path)) left.push(page);
	}
	if (left.length) {
		const kept = await undoFileMove(moved, writes, input.author);
		throw new WriteError(
			409,
			`${left.join(', ')} still name${left.length === 1 ? 's' : ''} ${moved.path} after the move repointed its pages, ` +
				`because a relink write failed or the page changed during the move, so the move was undone and ${moved.path} is back. ` +
				`Fix that reference or retry the move` +
				(kept.length ? `. The undo could not restore ${kept.join(', ')}, which still name${kept.length === 1 ? 's' : ''} ${moved.to}` : ''),
			{ pages: left },
		);
	}
	const warnings = moved.frozen.map((page) => `${page} still names ${moved.path}, and its folder is frozen, so that link now opens nothing`);
	return { path: moved.path, to: moved.to, version: moved.version, moved: true, relinked: changed, ...(warnings.length ? { warnings } : {}), checked: moved.checked };
}

/** Rename a file and log one revision at each path, the one it arrives at and the one it leaves, then index both: the version at the new path. */
async function relocateLogged(input: {
	from: { rel: string; full: string };
	to: { rel: string; full: string };
	bytes: Buffer;
	text: string | null;
	author: string | undefined;
	arrives: string;
	leaves: string;
}): Promise<number> {
	const { from, to, bytes, text } = input;
	const logged = (rel: string, summary: string, arrives: boolean) => {
		const [before, after] = arrives ? ['', text ?? ''] : [text ?? '', ''];
		return {
			path: rel,
			author: input.author ?? 'agent',
			summary,
			baseVersion: null,
			contentHash: createHash('sha1').update(arrives ? bytes : '').digest('hex'),
			diff: before === after ? '' : unifiedDiff(before, after, rel),
			...changeStats(before, after),
			bytesBefore: arrives ? 0 : bytes.length,
			bytesAfter: arrives ? bytes.length : 0,
		};
	};
	const version = addRevision(logged(to.rel, input.arrives, true), {
		write: () => relocate(from.full, to.full),
		restore: () => relocate(to.full, from.full),
	});
	addRevision(logged(from.rel, input.leaves, false), { write: () => undefined, restore: () => undefined });
	await indexWrittenPage(from.rel);
	await indexWrittenPage(to.rel);
	return version;
}

/**
 * Put a file move back: each page the move wrote gets its old bytes again when nobody wrote it since, or else its references to the
 * new path repointed to the old one, and the file returns to its old path. Answers the pages it could not restore.
 */
async function undoFileMove(
	moved: { path: string; to: string; bytes: Buffer; text: string | null },
	writes: Relinked[],
	author: string | undefined,
): Promise<string[]> {
	const back = repointFile(moved.to, moved.path);
	const written = new Map(writes.map((write) => [write.rel, write]));
	const { failed } = await relinkPages(
		[...written.keys()],
		moved.to,
		moved.path,
		author,
		(current, rel) => (current === written.get(rel)?.after ? written.get(rel)!.before : back(current, rel)),
		`the move of ${moved.path} to ${moved.to} was undone, so this page names ${moved.path} again`,
	);
	const [first, second] = [moved.path, moved.to].sort();
	await withPageLock(first, () => withPageLock(second, () =>
		relocateLogged({
			from: resolveContentPath(moved.to),
			to: resolveContentPath(moved.path),
			bytes: moved.bytes,
			text: moved.text,
			author,
			arrives: `moved back from ${moved.to}: the move left a page that still named this path`,
			leaves: `moved back to ${moved.path}`,
		}),
	));
	return failed;
}

/** The bytes of the file to move or delete: 404 when it is missing, 400 for a folder. */
async function readFileBytes(file: { rel: string; full: string }, verb = 'move'): Promise<Buffer> {
	try {
		return await readFile(file.full);
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === 'ENOENT') throw new WriteError(404, `file not found: ${file.rel}`);
		if (code === 'EISDIR') throw new WriteError(400, `${file.rel} is a folder; ${verb} each file in it`);
		throw error;
	}
}

/** Rename a file, or copy it and remove the old one when the two paths sit on different disks, as a mount such as agents/ may. */
function relocate(from: string, to: string): void {
	try {
		renameSync(from, to);
	} catch (error) {
		if ((error as { code?: string }).code !== 'EXDEV') throw error;
		copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
		rmSync(from);
	}
}

/**
 * The pages that may name the file `rel`, other than the file itself and its new path `to`: a link that opens it, a path in a tag or
 * the meta comment that the index keeps in `srcs` (wiki-summary.ts namedFiles), or its file name in the page's words. The caller reads
 * each page to decide. It reads the live `byPath`, because a snapshot's `pages` lacks a page written since that snapshot: on
 * 2026-12-05 a live move missed a page written 9 s before it.
 */
function pagesNaming(index: WikiIndex, rel: string, to: string): string[] {
	const name = path.posix.basename(rel).toLowerCase();
	const pages: string[] = [];
	for (const page of index.byPath.values()) {
		// The @code/ mirror is read-only repo docs that no move can relink. Why: on 2026-12-06 a mirror doc whose words held
		// "lib.mjs" made the move of a wiki lib.mjs answer 403, because the move read that doc for edit.
		if (page.path === rel || page.path === to || page.path.startsWith('@code/')) continue;
		if (page.links.includes(rel) || page.srcs?.includes(rel) || page.searchText.includes(name)) pages.push(page.path);
	}
	return pages;
}

/** `text` with each mention of the content-root path `from` passed through `swap`, also inside a `/raw/` or `/page/` URL, but not the end of a longer path such as `x/<from>`. */
function swapRootPath(text: string, from: string, swap: (whole: string) => string): string {
	const exact = new RegExp(`(?<![\\w.~@%+-])${escapeRegExp(from)}(?![\\w-]|\\.\\w)`, 'g');
	return text.replace(exact, (whole: string, offset: number, all: string) => {
		const lead = all.slice(Math.max(0, offset - 32), offset);
		return lead.endsWith('/') && !/(?:\/raw|\/page|llm-wiki\/content)\/$/.test(lead) ? whole : swap(whole);
	});
}

/** The page's meta comment and the rest of the page; an HTML page's meta comment holds JSON, a markdown page has none. */
function splitMeta(content: string, rel: string): { head: string; body: string } {
	const meta = /\.html?$/i.test(rel) ? META_COMMENT.exec(content) : null;
	if (!meta) return { head: '', body: content };
	const end = meta.index + meta[0].length;
	return { head: content.slice(0, end), body: content.slice(end) };
}

/** The meta comment with each JSON string that names `from`, such as a `sources` entry or a `/raw/` URL, naming `to`; its layout stays. */
function repointMeta(head: string, from: string, to: string): string {
	return head.replace(/"(?:[^"\\]|\\.)*"/g, (literal) => {
		let value: unknown;
		try {
			value = JSON.parse(literal);
		} catch {
			return literal;
		}
		if (typeof value !== 'string' || rootTarget(value) !== from) return literal;
		const url = WIKI_URL.exec(value.trim());
		const suffix = /[?#].*$/.exec(value.trim())?.[0] ?? '';
		return JSON.stringify(url ? `${url[1]}${encodePath(to)}${suffix}` : `${to}${suffix}`);
	});
}

/** A page's bytes with every reference to the file `from` repointed to `to`, as moveFile lists them; a page with none comes back unchanged. */
function repointFile(from: string, to: string): (content: string, rel: string) => string {
	const inText = (text: string) => swapRootPath(text, from, () => to);
	return (content, rel) => {
		const { head, body } = splitMeta(content, rel);
		const linked = rewriteLinks(body, rel, (href) => {
			const suffix = /[?#].*$/.exec(href.trim())?.[0] ?? '';
			const url = WIKI_URL.exec(href.trim());
			if (url) return fileTarget(href, rel) === from ? `${url[1]}${encodePath(to)}${suffix}` : null;
			return normalizeLinkTarget(href, rel) === from ? hrefFrom(rel, to, suffix) : null;
		});
		const relative = path.posix.relative(path.posix.dirname(rel), to);
		const code = (inner: string) => (/^\S+$/.test(inner.trim()) && inner.trim() !== from && normalizeLinkTarget(inner.trim(), rel) === from ? relative : inner);
		const spans = /\.html?$/i.test(rel)
			? linked.replace(/(<code\b[^>]*>)([^<]*)(<\/code>)/gi, (_whole, open: string, inner: string, close: string) => open + code(inner) + close)
			: linked.replace(/(`)([^`\n]+)(`)/g, (_whole, open: string, inner: string, close: string) => open + code(inner) + close);
		if (!/\.html?$/i.test(rel)) return inText(spans);
		const words = spans.replace(/<[^>]*>|[^<]+/g, (part) => (part.startsWith('<') ? part.replace(READER_TEXT_ATTRS, inText) : inText(part)));
		return repointMeta(head, from, to) + words;
	};
}

/**
 * True when the page still names the file `rel` where a move must repoint it: a path in a tag but a reader's words, a markdown link or
 * a meta string that opens it (wiki-summary.ts fileRefs), or its content-root path in the text or a reader's words. A bare file name
 * in the page's words is no link, so it does not count.
 */
function stillNames(content: string, page: string, rel: string): boolean {
	if (fileRefs(content, page).includes(rel)) return true;
	const { body } = splitMeta(content, page);
	const words = /\.html?$/i.test(page) ? body.replace(/<[^>]*>/g, (tag) => ` ${(tag.match(READER_TEXT_ATTRS) ?? []).join(' ')} `) : body;
	let found = false;
	swapRootPath(words, rel, (whole) => {
		found = true;
		return whole;
	});
	return found;
}
