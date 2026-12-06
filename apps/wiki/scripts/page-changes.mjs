/**
 * What a wiki dream page writer reads before it judges a page that the stale report flagged: for each `source_refs` entry, the
 * commits since the page's check that change what the page states, by the rules the stale report applies (refBehind in
 * behind-commits.mjs) for a `path::name` ref and every commit that changed the code of a whole-file or folder ref, the diff of
 * that code from the check to HEAD, each repo's HEAD, the shas a write summary names, the time to stamp, the cited files with
 * uncommitted changes and the refs whose stated part those changes touch. One command gives the writer what it read with its
 * own git log, show and status calls before. In the 7.6 days to 2026-11-30 14:41Z a Wiki dream writer made 12.4 calls ($0.88) on a page it only
 * stamped and 19.7 ($1.28) on a page it rewrote, every call cost about $0.056 more after a $0.22 start, and 2,668 writers cost
 * $2,905 of the duty's $3,162 (~/work/d4-dream-waste-261201/measure.md).
 *
 * Run: node apps/wiki/scripts/page-changes.mjs <wiki path>
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeText } from '../src/lib/code-text.mjs';
import { definitionCode, symbolRef } from '../src/lib/definitions.mjs';
import { citesLines, followed, under, verifiedAt } from '../src/lib/stale-rules.mjs';
import { readWikiConfig } from '../src/lib/wiki-config.mjs';
import { blobsAt, refBehind } from './behind-commits.mjs';
import { firstLandOf, parseMeta, stagingLands } from './wiki-health.mjs';

function git(root, args) {
	const run = spawnSync('git', ['--literal-pathspecs', '-C', root, ...args], { maxBuffer: Infinity });
	if (run.error || run.status !== 0) throw new Error(`git ${args[0]} failed in ${root}: ${String(run.stderr ?? run.error).trim()}`);
	return String(run.stdout);
}

/** Whether `git` exits 0, for a yes or no question such as `merge-base --is-ancestor`. */
const gitOk = (root, args) => spawnSync('git', ['-C', root, ...args]).status === 0;

/** A unified diff of two texts, as `git diff --no-index` prints it without its file header, or '' when they are equal. */
function textDiff(before, after) {
	if (before === after) return '';
	const dir = mkdtempSync(path.join(tmpdir(), 'page-changes-'));
	try {
		writeFileSync(path.join(dir, 'a'), before ?? '');
		writeFileSync(path.join(dir, 'b'), after ?? '');
		const run = spawnSync('git', ['diff', '--no-index', '--no-color', '-U3', 'a', 'b'], { cwd: dir, maxBuffer: Infinity });
		return String(run.stdout).split('\n').filter((line) => !/^(diff --git|index |--- |\+\+\+ )/.test(line)).join('\n').trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The repo that holds `ref` and the ref as a path in it: a `<repo>:<path>` ref names a sibling repo of `repos`, any other repo path
 * the code repo; null for a URL, a ref into the wiki content or a repo this box lacks.
 */
function refHome(ref, repos, codeRepo) {
	const sibling = /^([a-z][a-z0-9-]*):(?![:/])(.+)$/.exec(ref);
	if (sibling) return repos.has(sibling[1]) && sibling[1] !== codeRepo ? { repo: sibling[1], ref: sibling[2] } : null;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref) || ref.startsWith('apps/llm-wiki/content/') || !repos.has(codeRepo)) return null;
	return { repo: codeRepo, ref };
}

const fileOf = (ref) => (symbolRef(ref)?.file ?? ref).replace(/:\d+(?:-\d+)?$/, '').replace(/\/+$/, '');

/**
 * Whether commit `c` changed the code of whole-file or folder ref `ref` of the page `html`: any changed text when the page cites
 * its line numbers, else any change outside comments. The stale report counts such a commit only when a changed line holds a
 * `<code>` word of the page (refBehind), which misses a fact the page states in prose or spells another way: auto-sns-agent
 * 9177aafa8d rewrote the deadline verdict in apps/crawler-v3/src/http/routes/crawl.py, which made two rows of
 * apps/crawler-v3/architecture/crawl-door.html wrong, and no changed line held `target_unavailable` or `upstream_unavailable`.
 */
function codeChanged(html, ref, c, read) {
	const lines = citesLines(html, ref);
	return c.files
		.filter((file) => under(fileOf(ref), file))
		.some((file) => {
			const was = read(`${c.sha}^1`, file);
			const now = read(c.sha, file);
			if (lines || was === null || now === null) return was !== now;
			return codeText(was, file) !== codeText(now, file);
		});
}
const minute = (at) => new Date(at).toISOString().slice(0, 16) + 'Z';

/**
 * Whether the commit from `before` to `after` added the definition `symbol` names. refBehind reads no definition before a commit
 * as no change, which suits the gates, while the stale report (definitionDates in wiki-stale.ts) flags it: auto-sns-agent
 * d26c11228d added billStop to convex/apiPortal/keyRefs.ts after apps/api-portal/platform/billing.html was checked, and this
 * report listed the page's convex/apiPortal/keyRefs.ts::billStop ref as touching nothing the page states.
 */
const added = (symbol, before, after, read) =>
	definitionCode(read(before, symbol.file), symbol.name, symbol.file) === null &&
	definitionCode(read(after, symbol.file), symbol.name, symbol.file) !== null;

/** The `read` rev that stands for the checkout's working tree, whose parent `${WORKTREE}^1` reads as HEAD. */
const WORKTREE = 'WORKTREE';

/** The text of `file` in the checkout at `root`, or null for a folder or a missing file. */
function worktreeText(root, file) {
	try {
		return readFileSync(path.join(root, file), 'utf8');
	} catch {
		return null;
	}
}

/**
 * The report for the page at wiki path `page` with text `html`, read from `repos` (repo name to checkout) at their HEADs, with
 * `codeRepo` the repo of a ref with no repo name and `now` the time the read starts, which the writer stamps.
 * @param {{ page: string, html: string, repos: Map<string, string>, codeRepo: string, now?: Date }} input
 * @returns {string}
 */
export function pageChanges({ page, html, repos, codeRepo, now = new Date() }) {
	const meta = parseMeta(html) ?? {};
	const lastVerified = typeof meta.last_verified === 'string' ? meta.last_verified : null;
	const refs = Array.isArray(meta.source_refs) ? meta.source_refs.filter((ref) => typeof ref === 'string') : [];
	const stamp = now.toISOString().replace(/\.\d+Z$/, 'Z');
	const out = [`# Code changes behind ${page}`, ''];
	if (!lastVerified) return [...out, 'The page has no last_verified, so every cited ref needs a full read.'].join('\n');
	const checked = verifiedAt(lastVerified);
	const byRepo = new Map();
	const skipped = [];
	for (const ref of refs) {
		const home = refHome(ref, repos, codeRepo);
		if (!home) skipped.push(ref);
		else byRepo.set(home.repo, [...(byRepo.get(home.repo) ?? []), { cited: ref, ref: home.ref }]);
	}
	const heads = [];
	const shas = new Set();
	const sections = [];
	const dirty = [];
	const quiet = [];
	const unchanged = [];
	const pending = [];
	let behind = 0;
	for (const [repo, list] of byRepo) {
		const root = repos.get(repo);
		const tip = git(root, ['rev-parse', 'HEAD']).trim();
		heads.push(`${repo} HEAD ${tip}`);
		const files = [...new Set(list.map(({ ref }) => fileOf(ref)))];
		const onDisk = new Map(files.map((file) => [file, worktreeText(root, file)]));
		const commits = git(root, ['log', tip, '--first-parent', '--no-renames', '--format=%x1e%ct %H %s', '--name-only',
			`--since-as-filter=${Math.floor(checked / 1000)}`, '--', ...files])
			.split('\x1e')
			.map((block) => {
				const [head = '', ...names] = block.trim().split('\n');
				const [stampS, sha, ...subject] = head.split(' ');
				return { at: Number(stampS) * 1000, sha, subject: subject.join(' '), files: names.map((name) => name.trim()).filter(Boolean) };
			})
			.filter(({ sha, at }) => sha && at > checked)
			.reverse();
		const texts = blobsAt(root, [
			...new Set([
				...list.flatMap(({ ref }) => (symbolRef(ref) ? [`${tip}:${symbolRef(ref).file}`] : [])),
				...files.filter((file) => onDisk.get(file) !== null).map((file) => `${tip}:${file}`),
				...commits.flatMap((c) => c.files.flatMap((file) => [`${c.sha}^1:${file}`, `${c.sha}:${file}`])),
			]),
		]);
		const read = (rev, file) => {
			if (rev === WORKTREE) return onDisk.get(file) ?? null;
			return texts.get(`${rev === `${WORKTREE}^1` ? tip : rev}:${file}`) ?? null;
		};
		const staging = repo === codeRepo && gitOk(root, ['rev-parse', '--verify', '-q', 'origin/staging']);
		let landOf;
		const onStaging = (sha) => {
			if (gitOk(root, ['merge-base', '--is-ancestor', sha, 'origin/staging'])) return ', on origin/staging';
			landOf ??= firstLandOf(root, stagingLands(root));
			const land = landOf(sha);
			return land ? `, on origin/staging via land ${land.commit.slice(0, 10)}` : ', not on origin/staging yet';
		};
		for (const line of git(root, ['status', '--short', '--', ...files]).split('\n').filter(Boolean)) dirty.push(`${repo}: ${line.trim()}`);
		for (const { cited, ref } of list) {
			const file = fileOf(ref);
			const touching = commits.filter((c) => c.files.some((changed) => under(file, changed)));
			const symbol = symbolRef(ref);
			const states = touching.filter((c) =>
				symbol
					? refBehind(html, ref, c.files, `${c.sha}^1`, c.sha, read) || added(symbol, `${c.sha}^1`, c.sha, read)
					: codeChanged(html, ref, c, read),
			);
			const pendingChange =
				onDisk.get(file) !== null &&
				read(tip, file) !== onDisk.get(file) &&
				(symbol
					? refBehind(html, ref, [file], tip, WORKTREE, read) || added(symbol, tip, WORKTREE, read)
					: codeChanged(html, ref, { sha: WORKTREE, files: [file] }, read));
			if (pendingChange) pending.push(cited);
			if (!states.length) {
				if (!pendingChange) (touching.length ? quiet : unchanged).push(cited);
				continue;
			}
			const lines = [`## ${cited}`, ''];
			behind += 1;
			for (const c of states) {
				shas.add(c.sha.slice(0, 10));
				lines.push(`- ${c.sha.slice(0, 10)} ${minute(c.at)}${staging ? onStaging(c.sha) : ''}: ${c.subject}`);
			}
			if (touching.length > states.length)
				lines.push(`- ${touching.length - states.length} more commit(s) touched ${symbol ? 'the file and nothing the page states' : 'only comments'}.`);
			let diff;
			if (symbol) {
				const atCheck = definitionCode(read(`${states[0].sha}^1`, symbol.file), symbol.name, symbol.file);
				const atHead = definitionCode(read(tip, symbol.file), symbol.name, symbol.file);
				const follow = followed(html, atCheck);
				diff = atHead === null ? `\`${symbol.name}\` is missing from ${symbol.file} at HEAD.` : textDiff(follow(atCheck), follow(atHead));
				if (!diff) diff = 'The parts the page follows read the same at HEAD as at the check.';
			} else diff = git(root, ['diff', '--no-color', `${states[0].sha}^1`, tip, '--', file]).trim();
			lines.push('', '```diff', diff, '```');
			sections.push(lines.join('\n'));
		}
	}
	out.push(
		`Checked ${new Date(checked).toISOString()} (last_verified ${lastVerified}). Read at ${stamp}: stamp last_verified with this time, and before the write run \`git log --first-parent <HEAD below>..HEAD -- <file>\` for each cited file.`,
		...heads.map((line) => `- ${line}`),
		'',
		behind
			? `${behind} of ${refs.length} refs changed what the page states, or for a whole-file or folder ref its code. Name these shas in the write summary: ${[...shas].join(', ')}.`
			: `No ref changed what the page states since the check, so the page needs only its last_verified stamp unless it is wrong for another reason.`,
	);
	if (dirty.length) out.push('', 'Cited files with uncommitted changes, so judge them with `git show HEAD:<file>`:', ...dirty.map((line) => `- ${line}`));
	if (pending.length)
		out.push(
			'',
			`Uncommitted changes in the checkout change what the page states through these refs, so a commit may land them while you work: ${pending.join(', ')}. Run the git log line above before the write, and judge each new commit's diff.`,
		);
	if (quiet.length) out.push('', `Commits touched these refs and nothing the page states, or for a whole file only comments: ${quiet.join(', ')}`);
	if (unchanged.length) out.push('', `Unchanged since the check: ${unchanged.join(', ')}`);
	if (skipped.length) out.push('', `Not read here (URL, wiki content or a repo this box lacks): ${skipped.join(', ')}`);
	return [...out, '', ...sections].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const page = (process.argv[2] ?? '').replace(/^(?:wiki:|\/?wiki\/)/, '');
	if (!page.endsWith('.html')) {
		process.stderr.write('usage: node apps/wiki/scripts/page-changes.mjs <wiki path such as apps/vent/index.html>\n');
		process.exit(2);
	}
	const now = new Date();
	const config = readWikiConfig();
	const html = readFileSync(path.join(config.contentRoot, page), 'utf8');
	process.stdout.write(pageChanges({ page, html, repos: config.repos, codeRepo: config.codeRepo ?? 'auto-sns-agent', now }) + '\n');
}
