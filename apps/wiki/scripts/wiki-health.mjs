#!/usr/bin/env node
/**
 * Wiki health: one JSON object with the facts the daily "Wiki dream" duty measures.
 *
 *   node apps/wiki/scripts/wiki-health.mjs [--since <iso>]
 *
 * Exit 0 when it measured (findings included). The content root, the git repo that holds it and the code repo the
 * pages cite come from the wiki config (src/lib/wiki-config.mjs), so it runs from any directory.
 * The link rules live in the engine (wiki-lint.ts, wiki-stale.ts) and the writing rules in prose-lint.mjs;
 * this script runs those and adds metadata, views, duplicate candidates and log signals.
 * Every page rule reads a snapshot of the content root on disk (snapshotTree), where the page API writes.
 * An input it could not read is named in `errors` and its facts are null.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { kstDayFolder, kstWallClock } from '../src/lib/kst.mjs';
import { LIMITS } from '../src/lib/prose-lint.mjs';
import { siblingRef, siblingRepos } from '../src/lib/sibling-repos.mjs';
import { codeRepoDir, wikiConfig } from '../src/lib/wiki-config.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const CONTENT = wikiConfig().contentRoot;
/** The code repo whose paths the pages cite. */
const REPO = codeRepoDir();
const ENGINE = path.resolve(SCRIPTS, '../src/lib/server');
// The sources of the engine's @code mirror (wiki-mirror.ts), which curated pages link to.
const MIRROR_DOCS = [
	'CLAUDE.md',
	'README.md',
	'AGENTS.md',
	'.claude/skills/README.md',
	'.claude/rules',
	'.claude/skills-native',
	'.agents/skills',
	'convex/CLAUDE.md',
	'convex/README.md',
];
const SPACES = ['apps', 'domains', 'projects', 'experiments'];
const HOME = 'index.html';
const DUP_MIN = 0.35;
export const SETTLED_STATUS = new Set(['superseded', 'deprecated', 'archived']);
const DAY = 24 * 60 * 60 * 1000;
const VIEW_WINDOW_DAYS = 60;
/** Where the content sat in the code repo's history until 2026-11, for page ages. */
const CONTENT_REL = 'apps/llm-wiki/content';
/** The candidate prefix of a ref that names a wiki page, which resolves in the content root on disk. */
const WIKI_REF = 'wiki:';
/** The content's folder inside a snapshotTree, where it sat in the repo layout the engine's @code mirror expects beside it. */
const SNAPSHOT_REL = CONTENT_REL;
/** Files over this stay out of the snapshot: on 2026-11-03 the 3,459 curated files up to 1 MB held 108 MB and the rest 2.2 GB of experiment data. A copy, because the engine refuses a hard-linked page. */
const SNAPSHOT_MAX_FILE = '1m';
export const SIGNAL_PHRASES = [
	['commit.mjs refused', /commit\.mjs refused/i],
	['guard refused', /guard refused/i],
	['OOM', /\bOOM(?:-?killed)?\b/],
	['out of memory', /out of memory/i],
	['CI red', /\bCI (?:is |was |went |turned )?red\b/i],
	['land failed', /\bland(?:\.yml)? (?:run )?failed\b/i],
	['reverted', /\breverted\b/i],
	['owner correction', /owner correction/i],
];
const DUP_STOP = new Set(
	'a an the of and or to in on for with by is are be as at from this that it its your you how what why when which page pages one every each all into per not no can do does v2 v3 app apps'.split(
		' ',
	),
);

/** The `<!--wiki {json}-->` meta block, `{}` when absent, null when it does not parse. */
export function parseMeta(html) {
	const match = html.slice(0, 20000).match(/<!--wiki\s*(\{[\s\S]*?\})\s*-->/);
	if (!match) return {};
	try {
		return JSON.parse(match[1]);
	} catch {
		return null;
	}
}

/** A page the move API left behind, which only sends readers to `moved_to`. */
export const isRedirect = (meta) => typeof meta?.moved_to === 'string';

export function stripTags(html) {
	return html
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\s+/g, ' ')
		.trim();
}

/** A content href resolved to a wiki path, or null for external links, routes and anchors, tried as resolveLink in src/lib/server/wiki-index.ts tries it. */
export function resolveHref(href, fromPath, exists) {
	let target = href.trim();
	if (!target || target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
	let base = path.posix.dirname(fromPath);
	if (target.startsWith('/')) {
		if (!target.startsWith('/page/')) return null;
		target = target.slice('/page/'.length);
		base = '.';
	}
	target = target.split('#')[0].split('?')[0];
	try {
		target = decodeURIComponent(target);
	} catch {
		return null;
	}
	target = target.replace(/^apps\/llm-wiki\/content\//, '');
	if (!target) return null;
	const joined = path.posix.normalize(path.posix.join(base, target)).replace(/\/$/, '');
	if (joined.startsWith('../') || joined === '..') return null;
	for (const suffix of ['', '.html', '.md', '.mdx', '/index.html', '/README.html', '/README.md']) {
		if (exists(joined + suffix)) return joined + suffix;
	}
	return joined;
}

export function hrefsOf(html) {
	return [...html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]);
}

function dupTokens(text) {
	return new Set(
		(
			String(text ?? '')
				.toLowerCase()
				.match(/[a-z0-9]+/g) ?? []
		).filter((w) => w.length > 2 && !DUP_STOP.has(w)),
	);
}

function jaccard(a, b) {
	let shared = 0;
	for (const w of a) if (b.has(w)) shared += 1;
	const union = a.size + b.size - shared;
	return union ? shared / union : 0;
}

/**
 * Where each move stub sends a reader, as a map from the stub's path to the page at the end of its `moved_to` chain. `pages` are
 * rows with `path` and, for a stub, `movedTo`.
 */
export function movedPaths(pages) {
	const next = new Map(pages.filter((p) => typeof p.movedTo === 'string').map((p) => [p.path, p.movedTo]));
	const ends = new Map();
	for (const [from, to] of next) {
		const seen = new Set([from]);
		let end = to;
		while (next.has(end) && !seen.has(end)) {
			seen.add(end);
			end = next.get(end);
		}
		ends.set(from, end);
	}
	return ends;
}

/**
 * Duplicate-topic candidates: 0.5 x title Jaccard + (title+description) Jaccard. A folder page and a page under its folder are not a pair,
 * and a superseded, deprecated or archived page is already settled. A page whose meta `distinct_from` names the
 * other page, with a sentence on how they differ, settles the pair at write time (dup-gate.mjs asks for that line on
 * commit). Every pair is listed, because the
 * dream counts the ones its ledger has not judged: on 2026-10-15 a top-30 cap let one retitled page
 * push 6 judged pairs out and 6 unjudged ones in, so dup_unjudged read 6 of 21.
 * A move stub (a row with `movedTo`) is no candidate, and a `distinct_from` key that names a stub counts for the page the stub
 * sends readers to: on 2026-11-25 the move API took 9 settled pairs to unjudged between 20:31Z and 20:36Z, because each
 * `distinct_from` still named a page's path from before the move.
 */
export function dupPairs(pages, min = DUP_MIN) {
	const moved = movedPaths(pages);
	const rows = pages
		.filter((p) => typeof p.movedTo !== 'string' && !SETTLED_STATUS.has(String(p.status).toLowerCase()))
		.map((p) => {
			const title = dupTokens(p.title);
			const distinct = p.distinctFrom && typeof p.distinctFrom === 'object' ? Object.keys(p.distinctFrom) : [];
			return {
				path: p.path,
				title,
				all: new Set([...title, ...dupTokens(p.description)]),
				distinct: new Set(distinct.map((other) => moved.get(other) ?? other)),
			};
		});
	const pairs = [];
	for (let i = 0; i < rows.length; i += 1) {
		for (let j = i + 1; j < rows.length; j += 1) {
			const [a, b] = [rows[i], rows[j]];
			if (isUnderFolderPage(a.path, b.path) || isUnderFolderPage(b.path, a.path)) continue;
			if (a.distinct.has(b.path) || b.distinct.has(a.path)) continue;
			if (!a.all.size || !b.all.size) continue;
			const score = 0.5 * jaccard(a.title, b.title) + jaccard(a.all, b.all);
			if (score >= min)
				pairs.push({
					a: a.path < b.path ? a.path : b.path,
					b: a.path < b.path ? b.path : a.path,
					score: Math.round(score * 100) / 100,
				});
		}
	}
	return pairs.sort((x, y) => y.score - x.score || x.a.localeCompare(y.a));
}

function isUnderFolderPage(folderPage, other) {
	return folderPage.endsWith('/index.html') && other.startsWith(folderPage.slice(0, -'index.html'.length));
}

/** Why a page fails the metadata rule: no `updated`, no description, or title not matching the H1. */
export function missingMetaReasons(meta, lintReasons = []) {
	const reasons = [];
	if (meta === null) reasons.push('meta block does not parse');
	else if (!meta.updated) reasons.push('no updated');
	return [...reasons, ...lintReasons];
}

/** Lint rows minus pages whose status is settled, since a retired page gets no style edit and would be flagged every run. */
export function liveLintRows(rows, pages) {
	const settled = new Set(pages.filter((p) => SETTLED_STATUS.has(String(p.status).toLowerCase())).map((p) => p.path));
	return rows.filter((r) => !settled.has(r.path));
}

/**
 * One row per linted page with its error count by rule. prose-lint returns a file it was handed by name (the home page, `index.html`) as
 * that relative name, so the path is read against the lint root `root`, never the caller's cwd: on 2026-11-27 a run from the sieun-pi
 * checkout listed the home page as `../../../../../home/sieun/src/sieun-pi/index.html`, a page no writer can open.
 */
export function lintPageRows(results, root) {
	return results
		.filter((r) => !r.skipped)
		.map((r) => {
			const errs = r.findings.filter((f) => f.severity === 'error');
			const byRule = {};
			for (const f of errs) byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
			const rel = path.relative(root, path.resolve(root, r.file));
			return { path: rel.split(path.sep).join('/'), errors: errs.length, byRule };
		});
}

/** Worst first: pages people read most, then the most errors. */
export function rankLintPages(rows, views30) {
	return [...rows].sort((a, b) => (views30.get(b.path) ?? 0) - (views30.get(a.path) ?? 0) || b.errors - a.errors);
}

/**
 * The pages the prose lint's core-length rule flags, an apps/ or domains/ page past 800 words of checkable layers (owner, #dev-crawler p23,
 * c243), with settled pages left out, most read first. `root` is the folder the lint ran in, for a result whose file is absolute.
 */
export function overCoreLength(results, root, pages, views30) {
	const rows = results
		.filter((r) => !r.skipped)
		.flatMap((r) => {
			const finding = r.findings.find((f) => f.rule === 'core-length');
			if (!finding) return [];
			const rel = path.isAbsolute(r.file) ? path.relative(root, r.file) : r.file;
			return [{ path: rel.split(path.sep).join('/'), words: Number.parseInt(finding.excerpt, 10) }];
		});
	return liveLintRows(rows, pages).sort(
		(a, b) => (views30.get(b.path) ?? 0) - (views30.get(a.path) ?? 0) || b.words - a.words,
	);
}

/** A session log's start time from its folder name `sessions/YYYY/MM/DD/hhmm-slug/`, which is Korea time on any host. */
export function sessionLogTime(logPath) {
	const m = logPath.match(/^sessions\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})(\d{2})-/);
	return m ? kstWallClock(+m[1], +m[2], +m[3], +m[4], +m[5]) : null;
}

/** The Korea day folders `sessions/YYYY/MM/DD` from `days` days before `now` to `now`, oldest first. */
export function sessionDayFolders(days, now = Date.now()) {
	const folders = [];
	for (let back = days; back >= 0; back -= 1) {
		const rel = `sessions/${kstDayFolder(new Date(now - back * DAY))}`;
		if (!folders.includes(rel)) folders.push(rel);
	}
	return folders;
}

/** One signal per phrase found in a log's text, with up to 200 characters around the first hit. */
export function matchSignals(logPath, text) {
	const out = [];
	for (const [phrase, re] of SIGNAL_PHRASES) {
		const hit = re.exec(text);
		if (!hit) continue;
		const start = Math.max(0, hit.index - 80);
		out.push({ path: logPath, phrase, excerpt: text.slice(start, start + 200) });
	}
	return out;
}

export function excerpt(text) {
	const flat = String(text ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	return flat.length > 200 ? `${flat.slice(0, 197)}...` : flat;
}

function parseArgs(argv) {
	const args = { since: new Date(Date.now() - DAY) };
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === '--since') {
			const at = new Date(argv[i + 1] ?? '');
			if (Number.isNaN(at.getTime())) throw new Error(`--since needs an ISO time, got "${argv[i + 1]}"`);
			args.since = at;
			i += 1;
		}
	}
	return args;
}

function run(file, args, options) {
	const result = spawnSync(file, args, { maxBuffer: Infinity, ...options });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`${file} ${args[0]} exited ${result.status}: ${String(result.stderr).trim()}`);
	return result.stdout;
}

/**
 * A fixed view for the engine reports: every top folder and file of the content root `content` except `sessions/`, `agents/` and
 * the dot folders, copied into a new temp folder, and the @code mirror docs at HEAD of `mirrorRepo` beside them. Session folders
 * stay out, because no curated-page rule reads them and the engine would index 93 GiB of them; a nested one, such as the
 * `apps/llm-wiki/content/sessions/` that two writes with a disk prefix made on 2026-10-18, is no curated page either. agents/ stays
 * out for the same reason (the engine lint skips it as archival), and deadLinksOf reads links into it on disk: on 2026-12-01 its
 * 21,624 files under 1 MB held 7.6 of the snapshot's 7.8 GB, wiki page writers that ran this at once filled the /tmp tmpfs of
 * us-metal02 to 78 GB by 15:38Z, and rsync hit "Disk quota exceeded". Until 2026-11 this unpacked the content as committed at HEAD of
 * auto-sns-agent; the pages left that repo, and the page API is the one writer, so the disk is the record. The folder name carries
 * the pid, so sweepSnapshots removes the folder of a run that a SIGKILL ended.
 */
export function snapshotTree(content = CONTENT, mirrorRepo = wikiConfig().mirrorDir) {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), `wiki-health-${process.pid}-`)));
	try {
		const into = path.join(root, SNAPSHOT_REL);
		mkdirSync(into, { recursive: true });
		run('rsync', ['-a', `--max-size=${SNAPSHOT_MAX_FILE}`, '--exclude=sessions/', '--exclude=/agents/', '--exclude=/.*', `${content}/`, `${into}/`]);
		if (mirrorRepo) {
			const git = (args) => run('git', args, { cwd: mirrorRepo });
			const list = (buf) => String(buf).split('\0').filter(Boolean);
			const apps = list(git(['ls-tree', '-z', '--name-only', 'HEAD', 'apps/']));
			const appDocs = apps.flatMap((app) => [`${app}/CLAUDE.md`, `${app}/README.md`]);
			const docs = list(git(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...MIRROR_DOCS, ...appDocs]));
			if (docs.length) run('tar', ['-x', '-C', root], { input: git(['archive', '--format=tar', 'HEAD', '--', ...docs]) });
		}
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
	return root;
}

/** A snapshot folder `wiki-health-<pid>-XXXXXX` or a prose-lint file `wiki-health-prose-<pid>.json`, by the pid of the run that made it. */
const RUN_TEMP = /^wiki-health-(?:prose-)?(\d+)[-.]/;

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === 'EPERM';
	}
}

/** Removes the temp files of wiki-health runs whose process is gone, such as one a SIGKILL ended, and returns their names. */
export function sweepSnapshots(dir = tmpdir()) {
	const swept = [];
	for (const name of readdirSync(dir)) {
		const pid = Number(RUN_TEMP.exec(name)?.[1]);
		if (!pid || pid === process.pid || alive(pid)) continue;
		rmSync(path.join(dir, name), { recursive: true, force: true });
		swept.push(name);
	}
	return swept;
}

/**
 * When each curated page path was first added at HEAD in `repo`, as ms keyed by content-relative path, from one
 * `git log --diff-filter=A` pass. Renames count as adds, because views are counted per path.
 */
export function pageAddedTimes(repo) {
	const out = run(
		'git',
		[
			'log',
			'--diff-filter=A',
			'--no-renames',
			'--format=@%ct',
			'--name-only',
			'-z',
			'HEAD',
			'--',
			...SPACES.map((space) => `${CONTENT_REL}/${space}`),
			`${CONTENT_REL}/${HOME}`,
		],
		{ cwd: repo },
	);
	const added = new Map();
	let at = null;
	for (const token of String(out).split('\0')) {
		const name = token.replace(/^\n/, '');
		if (/^@\d+$/.test(name)) at = Number(name.slice(1)) * 1000;
		else if (name && at !== null) added.set(name.slice(CONTENT_REL.length + 1), at);
	}
	return added;
}

/**
 * Pages with 0 views and no curated inbound link that have existed for the whole view window, so a new page is never
 * a candidate. The age is the git add time from `addedAt`, else the meta `created` or `date`; a page with neither
 * stays a candidate.
 */
export function archiveCandidates(pages, { views60, inbound, addedAt, now = Date.now() }) {
	const oldest = now - VIEW_WINDOW_DAYS * DAY;
	return pages.filter((p) => {
		if (views60.get(p.path) || inbound.get(p.path) || SETTLED_STATUS.has(String(p.status).toLowerCase())) return false;
		const added = addedAt.get(p.path) ?? Date.parse(p.meta?.created ?? p.meta?.date);
		return Number.isNaN(added) || added <= oldest;
	});
}

const CODE_REF = /<code>((?:apps|convex|packages|scripts|ops)\/[^<\s]*)/g;
const REMOVAL = /\b(?:removed|removal|deleted|no longer exists?)\b/i;

/**
 * The repo paths `page` cites, as a map from each ref to the paths it may resolve to: every `<code>` path under apps,
 * convex, packages, scripts or ops on a line that does not say the path was removed, then every string in its
 * `source_refs` meta. A ref resolves from the repo root, under any app in the page's `apps` meta, or as a wiki page under
 * the content folder; a `<code>` path also resolves in any sibling repo (`*:<path>`), and a `source_refs` entry in the form
 * `sieun-pi:<path>` resolves only in that repo, as wiki-stale.ts reads it. page-gate.mjs reads it to tell the refs a write
 * adds from the refs the page already had.
 */
export function citedRefs(page) {
	const meta = page.meta ?? {};
	const apps = Array.isArray(meta.apps) ? meta.apps.filter((app) => typeof app === 'string') : [];
	const refs = new Map();
	const add = (ref, inCode) => {
		if (/[*{}$&<>]|\.\.\./.test(ref) || refs.has(ref)) return;
		const bare = ref.replace(/(?::\d+(?:-\d+)?|::.*)$/, '').replace(/\/+$/, '');
		const sibling = siblingRef(bare);
		if (sibling) refs.set(ref, [`${sibling.repo}:${sibling.path}`]);
		// The wiki content by its old repo path: a page's own file, which left git on 2026-11-03 and resolves on disk.
		else if (bare.startsWith(`${CONTENT_REL}/`)) refs.set(ref, [`${WIKI_REF}${bare.slice(CONTENT_REL.length + 1)}`]);
		else
			refs.set(ref, [
				bare,
				`${WIKI_REF}${bare}`,
				...apps.map((app) => `apps/${app}/${bare}`),
				...(inCode ? [`*:${bare}`] : []),
			]);
	};
	for (const line of page.html.split('\n')) {
		if (REMOVAL.test(stripTags(line))) continue;
		for (const match of line.matchAll(CODE_REF)) add(match[1].replace(/[.,;:)]+$/, ''), true);
	}
	for (const ref of Array.isArray(meta.source_refs) ? meta.source_refs : [])
		if (typeof ref === 'string') add(ref, false);
	return refs;
}

/**
 * Curated pages whose citedRefs resolve nowhere in `repo` at `rev`: not in its tree, not in a sibling repo of `siblings`
 * (siblingRepos, from its root or under one of its `components/<name>/`), not gitignored, and with `onDisk` not as a file
 * in the checkout, which holds the files a commit.mjs commit adds beside the page. A `sieun-pi:<path>` ref is unmeasured
 * when `siblings` has no sieun-pi checkout. An experiment page (kind or folder) or a retired page keeps its old
 * paths, and with `history` only its `<code>` paths, because the stale report reads `source_refs` on every page. The `<code>` paths matter because a page with no `source_refs` still describes code, and the sibling-repo and
 * wiki-page lookups keep paths that exist from reading as missing.
 */
export function missingCodeRefs(pages, repo, siblings = new Map(), { rev = 'HEAD', onDisk = false, history = false } = {}) {
	const known = new Set();
	const addPaths = (file, prefix = '') => {
		const parts = file.split('/');
		for (let i = 1; i <= parts.length; i += 1) known.add(prefix + parts.slice(0, i).join('/'));
	};
	const tree = (cwd, at) =>
		String(run('git', ['ls-tree', '-r', '-z', '--name-only', at], { cwd }))
			.split('\0')
			.filter(Boolean);
	for (const file of tree(repo, rev)) addPaths(file);
	for (const [name, root] of siblings) {
		for (const file of tree(root, 'HEAD')) {
			addPaths(file, `${name}:`);
			addPaths(file, '*:');
			const component = file.match(/^components\/[^/]+\/(.+)$/);
			if (component) addPaths(component[1], '*:');
		}
	}
	const resolves = (c) =>
		c.startsWith(WIKI_REF) ? existsSync(path.join(CONTENT, c.slice(WIKI_REF.length))) : known.has(c) || (onDisk && existsSync(path.join(repo, c)));
	const unmeasured = (ref) => {
		const sibling = siblingRef(ref);
		return sibling !== null && !siblings.has(sibling.repo);
	};
	const cited = [];
	for (const page of pages) {
		const meta = page.meta ?? {};
		const past =
			meta.kind === 'experiment' || page.path.startsWith('experiments/') || SETTLED_STATUS.has(String(meta.status).toLowerCase());
		if (past && !history) continue;
		for (const [ref, candidates] of citedRefs(past ? { ...page, html: '' } : page))
			if (!unmeasured(ref) && !candidates.some(resolves)) cited.push({ page, ref, candidates });
	}
	if (!cited.length) return [];
	const asked = [...new Set(cited.flatMap((c) => c.candidates))].filter((c) => !/^[^/]*:/.test(c));
	const ignored = new Set();
	if (asked.length) {
		const check = spawnSync('git', ['check-ignore', '--stdin', '-z'], { cwd: repo, input: asked.join('\0') });
		if (check.error || check.status > 1) throw new Error(`git check-ignore exited ${check.status}: ${check.stderr}`);
		for (const file of String(check.stdout).split('\0').filter(Boolean)) ignored.add(file);
	}
	const byPage = new Map();
	for (const { page, ref, candidates } of cited) {
		if (candidates.some((c) => ignored.has(c))) continue;
		byPage.set(page.path, [...(byPage.get(page.path) ?? []), ref]);
	}
	return pages
		.filter((p) => byPage.has(p.path))
		.map((p) => ({ path: p.path, title: p.title, lastVerified: p.meta?.last_verified, refs: byPage.get(p.path) }));
}

// The engine's `modified` text for a source_ref that no longer exists (wiki-stale.ts).
const MISSING_REF = 'missing — ref no longer exists';
const NEVER_VERIFIED = '1970-01-01';

/**
 * Puts the pages from missingCodeRefs into the engine's stale report, which the precheck reads as pages behind their code.
 * A page with no `last_verified` was never checked, so it gets 1970-01-01: the precheck drops a ref whose deleting commit
 * is older than that day, and the page's git add day would hide a page that cites code deleted before the page was added.
 */
export function addMissingCodeRefs(stale, missing) {
	for (const page of missing) {
		const row = stale.stale.find((s) => s.path === page.path);
		const refs = page.refs.map((ref) => ({ ref, modified: MISSING_REF }));
		if (row) row.staleRefs.push(...refs.filter((r) => !row.staleRefs.some((s) => s.ref === r.ref)));
		else
			stale.stale.push({
				path: page.path,
				title: page.title ?? page.path,
				last_verified: page.lastVerified ?? NEVER_VERIFIED,
				staleRefs: refs,
			});
	}
	stale.count = stale.stale.length;
	return stale;
}

/** A dev branch as a page names it, `dev/<name>` or the old `sieun/dev`. */
const DEV_BRANCH = String.raw`(?:dev\/[\w-]+|sieun\/dev)`;
/**
 * The phrases that say a commit has not reached a stage, each with the stage whose land makes the line stale. Staging: not on staging
 * yet, not landed, on neither the staging nor the prod crawler, no staging land holding it ("no staging land had carried it yet", or "staging land
 * 98295cce5b ... did not carry ab983c134d", two forms the 2026-11-17 02:15Z dream run wrote that the rule missed), "neither 07366ca93b nor
 * 8c1f60df87 had landed on staging" (deploy-stores.html on 2026-11-17), or a value only a dev branch runs, as in "4, or up to 84 on
 * dev/sieun", whose `value` a dated line on the page states with its sha. Prod: not on main or prod yet, it reaches prod only with a
 * promote, it waits "until a promote carries" its land, or it "still needs a promote" (douyin/index.html and own-services.html on
 * 2026-11-17).
 * Since 2026-11-18 staging also reads "no staging land had taken it", "on dev/sieun only", "staging runs them once a land carries them",
 * "wait for its next land", and an "on dev/sieun since" clause set against what staging holds ("46 tests on staging and 50 on dev/sieun
 * since", or after "staging land X carried" in the same sentence), and prod reads "until a promote puts it there". From 06:30Z on 11-17
 * to 08:51Z on 11-18 writers added 17 lines in such wordings that no warning named. A plain "On dev/sieun since <sha>" line stays
 * true after the land and is no claim.
 */
const NOT_LANDED = [
	{
		stage: 'staging',
		re: /\b(?:not (?:yet )?(?:on|in) (?:origin\/)?staging|(?:n't|not) (?:yet )?(?:landed|reached (?:origin\/)?staging)|neither (?:the )?staging|no (?:staging )?land (?:yet )?(?:(?:had|has) )?(?:carried|carries|held|holds|taken)|only on (?:origin\/)?dev\/[\w-]+|on (?:origin\/)?dev\/[\w-]+ only|(?:staging|prod) (?:runs|reads|gets|holds) (?:it|them|this|these|that|those)\b[^.;]{0,20}?\b(?:once|when|after) (?:a|the next|its next) land|(?<=\bon (?:origin\/)?dev\/[\w-]+\b[^.;]{0,40}?)\bwait(?:s|ing)? for (?:a|the|its) next land|(?<=\bon (?:origin\/)?staging\b[^.;]{0,80}?\band [^.,;]{1,40}?)on (?:origin\/)?dev\/[\w-]+ since|(?<=\bstaging land\b[^.;]{0,160}?\b(?:and|but|while)\b[^.;]{0,60}?)\bon (?:origin\/)?dev\/[\w-]+ since|\bland\b(?:(?!\b(?:main|prod)\b)[^.;]){0,80}?\b(?:did|does) not (?:yet )?(?:carry|hold)|\bneither\b[^.;]{1,80}?\bnor\b[^.;]{1,80}?\b(?:had|has|have) (?:yet )?(?:landed|reached (?:origin\/)?staging))\b(?! (?:on|in|to) (?:origin\/)?(?:main|prod))/i,
	},
	{ stage: 'staging', re: new RegExp(String.raw`\bor (?<value>[^.,;]{1,40}?) on (?<branch>${DEV_BRANCH})\b`, 'i') },
	{
		stage: 'prod',
		re: /\b(?:(?:n't|not) (?:yet )?(?:(?:landed |deployed |promoted )?(?:on|in|to) (?:origin\/)?(?:main|prod)|reached (?:origin\/)?(?:main|prod)|promoted)|reach(?:es)? prod only with (?:a|the next) (?:full )?promote|until (?:a|the next) promote (?:carries|puts|brings|takes|moves)|(?:still )?needs? (?:a|the next) promote)\b/i,
	},
];
/** The first not-landed phrase in `text`, with its stage. */
function notLandedPhrase(text) {
	let first = null;
	for (const { stage, re } of NOT_LANDED) {
		const hit = re.exec(text);
		if (hit && (!first || hit.index < first.hit.index)) first = { stage, hit };
	}
	return first;
}
/**
 * A phrase that ends on its verb or on "since" takes the sha after it as its object, as in "checked at dev/sieun b2260b2418, and no
 * staging land carried 479e9a1619 by then" on jobs-worker-reads.html v15 on 2026-11-18, whose page API warning named b2260b2418.
 */
const OBJECT_VERB = /\b(?:carri(?:ed|es)|carry|held|holds?|taken|since)$/i;
/** Words that make the clause before a not-landed phrase a rule about any commit, as in "refuses a sha whose crawler code is not on staging". */
const RULE_CLAUSE = /\b(?:whose|if|unless|until|when|whenever|once|before)\b/i;
/** A phrase about "a commit" or "a code commit" is about any commit, as in "a write that adds a line saying a code commit has not landed". */
const ANY_COMMIT = /\ba (?:code )?commit(?:\s+(?:has|have|had|is|are|was|were))?\s*$/i;
/** A restrictive relative clause, as in "every task that has not landed"; one after a comma, as in "73ca23e07f, which had not", is about that commit. */
const RELATIVE_SUBJECT = /(?:\b(?:that|who)|(?<!,)\s+which)(?:\s+(?:has|have|had|is|are|was|were))?\s*$/i;
const COMMIT_LINK = /<(?:a|wiki-cite)\b[^>]*?\b(?:href|src)\s*=\s*"[^"]*?github\.com\/[\w.-]+\/[\w.-]+\/commit\/([0-9a-f]{7,40})\b[^>]*>/gi;
/** A word of 7 to 40 hex characters with a letter and a digit, unless it names the head of staging, prod or a land, as in "the land 7f655237dc". */
const SHA_WORD = /(?<!\b(?:staging|prod|land|head|tip) )\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g;
/** A sentence that opens on "The commit" or "That commit" names the last commit its section names, however many lines back. */
const THE_COMMIT = /^(?:the|that|this|the same) commit\b/i;
/** Marks the sha of a commit link in the text, so it counts for its sentence; notLandedLines drops it from the line it reports. */
const MARK = (sha) => `\u2063${sha}\u2063`;
/** Where a clause of a sentence ends: a semicolon, a dash, "but", or a comma before a conjunction, as in ", and the newest land carried". */
const CLAUSE_BREAK = /;|\s[\u2013\u2014]\s|\s+but\s+|,\s+(?=(?:and|but|or|so|while|whereas|though|although|because|since|when|then)\b)/gi;

/**
 * The shas the phrase's own clause names after it. They make a `RULE_CLAUSE` phrase a claim about those commits, as in "checked at
 * 23:25Z, when no staging land carried 4a9b3a985c yet" on jobs-worker-reads.html on 2026-11-17; a rule about any commit names none.
 */
function shasAfter(sentence, hit) {
	const end = hit.index + hit[0].length;
	const next = [...sentence.text.matchAll(CLAUSE_BREAK)].map((m) => m.index).find((b) => b >= end) ?? sentence.text.length;
	return [...new Set(sentence.hits.filter((h) => h.at >= end && h.at < next).map((h) => h.sha))];
}

/**
 * The shas a not-landed phrase is about: its subject, the shas of the last clause before the phrase that names one, or else those after
 * it in its own clause. A sha in a later clause is about something else, as `b6a5b7ad5` is in "At 10:26Z `8c1f60df87` had not landed,
 * and the newest staging land carried `dev/sieun` `b6a5b7ad5`".
 */
function subjectShas(sentence, hit) {
	const breaks = [...sentence.text.matchAll(CLAUSE_BREAK)].map((m) => m.index);
	const clauseOf = (at) => breaks.filter((b) => b < at).length;
	const before = sentence.hits.filter((h) => h.at < hit.index);
	const last = before.at(-1);
	const own = last
		? before.filter((h) => clauseOf(h.at) === clauseOf(last.at))
		: sentence.hits.filter((h) => h.at >= hit.index + hit[0].length && clauseOf(h.at) === clauseOf(hit.index));
	return [...new Set(own.map((h) => h.sha))];
}

/**
 * The sentences of `html` that say a commit has not reached a stage, each with that stage and the shas it may name: its subject in the
 * sentence (`subjectShas`), `<code>` and commit links included, or the shas of the sentence before it when it has none, as in "At
 * 14:38Z that commit had not landed" under the line that names the commit, or in the last line of its section with one when it opens on "The commit". A
 * dev-branch value with no sha takes the shas of the line that states that value on that branch, as a table cell "4, or up to 84 on
 * dev/sieun" does from "Since 42d3206e43 on dev/sieun, one job reads up to 84 pages". A wiki-cite's `note` reads as part of its
 * sentence. Diagrams and code blocks state no landing state, and a phrase in a clause that sets a rule for any commit (`RULE_CLAUSE`, or
 * "a task that has not landed") is no claim.
 */
export function notLandedLines(html) {
	const body = html
		.replace(/<!--[\s\S]*?-->/g, ' ')
		.replace(/<(pre|script|style)\b[\s\S]*?<\/\1>/gi, '<p>')
		.replace(COMMIT_LINK, (tag, sha) => `${tag}${MARK(sha.toLowerCase())}`)
		.replace(/<wiki-cite\b[^>]*?\bnote\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/wiki-cite>/gi, (_, note, inner) => `${inner} (${note})`);
	let section = 0;
	const blocks = [];
	for (const part of body.split(/(<\/?(?:li|p|td|th|tr|h[1-6]|div|ol|ul|table|blockquote|dd|dt|details|summary)\b[^>]*>)/i)) {
		if (/^<h[1-6]\b/i.test(part)) section += 1;
		const text = stripTags(part);
		if (text) blocks.push({ text, section });
	}
	const sentences = blocks.flatMap((block, at) =>
		block.text.split(/(?<=[.!?])\s+/).map((text) => {
			const hits = [...text.matchAll(SHA_WORD)].map((m) => ({ sha: m[0], at: m.index }));
			return { text, block: at, section: block.section, hits, shas: [...new Set(hits.map((h) => h.sha))] };
		}),
	);
	const out = [];
	sentences.forEach((sentence, i) => {
		const phrase = notLandedPhrase(sentence.text);
		if (!phrase) return;
		const { stage, hit } = phrase;
		const before = sentence.text.slice(0, hit.index);
		if (RELATIVE_SUBJECT.test(before) || ANY_COMMIT.test(before)) return;
		const after = shasAfter(sentence, hit);
		const ruled = RULE_CLAUSE.test(before.split(/[,;:(]/).pop());
		if (ruled && !after.length) return;
		let shas = ruled || (OBJECT_VERB.test(hit[0]) && after.length) ? after : subjectShas(sentence, hit);
		if (!shas.length && hit.groups?.value) {
			const { value, branch } = hit.groups;
			shas = sentences.find((s) => s.shas.length && s.text.includes(value) && s.text.includes(branch))?.shas ?? [];
		} else if (!shas.length) {
			const near = THE_COMMIT.test(sentence.text) ? (s) => s.section === sentence.section : (s) => s.block >= sentence.block - 1;
			let from = i;
			while (from >= 0 && !sentences[from].shas.length && near(sentences[from])) from -= 1;
			shas = from >= 0 && near(sentences[from]) ? sentences[from].shas : [];
		}
		if (shas.length) out.push({ line: sentence.text.replace(/\u2063[0-9a-f]+\u2063/g, ''), shas, stage });
	});
	return out;
}

/**
 * The staging lands of `repo`, oldest first: each first-parent commit of `staging` titled `land: <branch> <sha>[, <branch> <sha>]`.
 * A land commit has one parent, so a landed dev commit is no ancestor of staging, only of the branch tip a land names.
 */
export function stagingLands(repo, staging = 'origin/staging') {
	const log = String(run('git', ['log', '--first-parent', '--format=%H%x1f%cI%x1f%s', staging], { cwd: repo }));
	const lands = [];
	for (const row of log.split('\n').filter(Boolean)) {
		const [commit, at, subject] = row.split('\x1f');
		const named = /^land: (.+)$/.exec(subject ?? '');
		if (!named) continue;
		const tips = [...named[1].matchAll(/([\w./-]+) ([0-9a-f]{7,40})\b/g)].map((m) => ({ branch: m[1], tip: m[2] }));
		if (tips.length) lands.push({ commit, at: new Date(at).toISOString(), tips });
	}
	return lands.reverse();
}

/** The full name of each rev `repo` has as a commit, from one `git cat-file --batch-check`; a rev it lacks is left out. */
function commitNames(repo, revs) {
	if (!revs.length) return new Map();
	const check = spawnSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
		cwd: repo,
		input: revs.map((rev) => `${rev}^{commit}`).join('\n') + '\n',
		maxBuffer: Infinity,
	});
	if (check.error || check.status !== 0) throw new Error(`git cat-file exited ${check.status}: ${check.stderr}`);
	const names = new Map();
	String(check.stdout)
		.split('\n')
		.slice(0, revs.length)
		.forEach((row, i) => {
			const [name, type] = row.split(' ');
			if (type === 'commit') names.set(revs[i], name);
		});
	return names;
}

/**
 * A function that gives the first of `lands` (from stagingLands) that carries a full commit sha of `repo`, or null when none does.
 * Land `i` carries a commit that is an ancestor of the newest tip of some branch that lands up to `i` name, which
 * `git rev-list --count <sha> --not <tips>` reads as 0. Dev branches never rebase, so that holds from the first such land on and a
 * bisection finds it.
 */
export function firstLandOf(repo, lands) {
	const tips = commitNames(repo, [...new Set(lands.flatMap((land) => land.tips.map((t) => t.tip)))]);
	const newestUpTo = [];
	const newest = new Map();
	for (const land of lands) {
		for (const { branch, tip } of land.tips) if (tips.has(tip)) newest.set(branch, tips.get(tip));
		newestUpTo.push([...new Set(newest.values())]);
	}
	const carriedBy = (sha, i) =>
		newestUpTo[i].length > 0 && Number(run('git', ['rev-list', '--count', sha, '--not', ...newestUpTo[i]], { cwd: repo })) === 0;
	const firstLand = new Map();
	return (sha) => {
		if (!firstLand.has(sha)) {
			let first = null;
			if (lands.length && carriedBy(sha, lands.length - 1)) {
				let [lo, hi] = [0, lands.length - 1];
				while (lo < hi) {
					const mid = (lo + hi) >> 1;
					if (carriedBy(sha, mid)) hi = mid;
					else lo = mid + 1;
				}
				first = lands[lo];
			}
			firstLand.set(sha, first);
		}
		return firstLand.get(sha);
	};
}

/**
 * Curated pages with a line from notLandedLines about a commit of `repo` that a staging land now carries, with the first land that
 * carried it (firstLandOf). A retired or experiment page keeps what held when it was written. A line about prod counts once `main`
 * holds that land, because a promote moves main to a staging land, and its `since` is when main got the land: the push from
 * `readPushes` (mainPushes) that brought it, else the later of the land and the page's check, since a page checked after the land
 * and before the promote was right. On 2026-11-15 the 04:58Z run counted apps/crawler-v3/platforms/meta-ads/store-and-api.html at
 * once, dated by its 23:55Z staging land, though main got that land at 04:53Z, after the page's 04:08Z check.
 */
export function landedClaims(pages, repo, lands = stagingLands(repo), main = 'origin/main', readPushes = () => []) {
	const found = [];
	for (const page of pages) {
		const meta = page.meta ?? {};
		if (meta.kind === 'experiment' || page.path.startsWith('experiments/') || SETTLED_STATUS.has(String(meta.status).toLowerCase())) continue;
		for (const { line, shas, stage } of notLandedLines(page.html)) for (const sha of shas) found.push({ page, line, sha, stage });
	}
	if (!found.length || !lands.length) return [];
	const full = commitNames(repo, [...new Set(found.map((f) => f.sha))]);
	const landOf = firstLandOf(repo, lands);
	const onMain = new Map();
	const promoted = (land) => {
		if (!onMain.has(land.commit)) onMain.set(land.commit, spawnSync('git', ['merge-base', '--is-ancestor', land.commit, main], { cwd: repo }).status === 0);
		return onMain.get(land.commit);
	};
	let pushes;
	const reachedMain = new Map();
	const promotedAt = (land) => {
		if (!reachedMain.has(land.commit)) {
			pushes ??= readPushes();
			const holds = (rev) => spawnSync('git', ['merge-base', '--is-ancestor', land.commit, rev], { cwd: repo }).status === 0;
			const push = pushes.find((p) => holds(p.after));
			reachedMain.set(land.commit, push && !holds(push.before) ? new Date(push.at).toISOString() : null);
		}
		return reachedMain.get(land.commit);
	};
	const turnedFalse = (land, page) => {
		const checked = Date.parse(page.meta?.last_verified ?? '');
		return promotedAt(land) ?? new Date(Math.max(Date.parse(land.at), Number.isFinite(checked) ? checked : 0)).toISOString();
	};
	const out = [];
	for (const { page, line, sha, stage } of found) {
		const land = full.has(sha) ? landOf(full.get(sha)) : null;
		if (land && (stage !== 'prod' || promoted(land)) && !out.some((o) => o.path === page.path && o.full === full.get(sha) && o.line === line))
			out.push({
				path: page.path,
				title: page.title,
				lastVerified: page.meta?.last_verified,
				sha,
				full: full.get(sha),
				line,
				stage,
				land,
				...(stage === 'prod' ? { since: turnedFalse(land, page) } : {}),
			});
	}
	return out;
}

/**
 * The pushes to `main` that GitHub's activity API lists for `repo`'s origin, oldest first, as `{ at, before, after }`. A promote
 * fast-forwards main to a staging land, so no commit date says when prod got a land: land 6b03e1ab5a is dated 04:12:46Z on 2026-11-15,
 * and main got it at 04:53:24Z. One call of up to 100 pushes took 0.7 s on 2026-11-15 and reached back to 2026-06-09.
 */
export function mainPushes(repo) {
	const origin = String(run('git', ['remote', 'get-url', 'origin'], { cwd: repo })).trim();
	const slug = /github\.com[:/](.+?)(?:\.git)?$/.exec(origin)?.[1];
	if (!slug) throw new Error(`origin ${origin} is no GitHub repo`);
	const rows = JSON.parse(String(run('gh', ['api', `repos/${slug}/activity?ref=refs/heads/main&activity_type=push&per_page=100`])));
	return rows.map((row) => ({ at: row.timestamp, before: row.before, after: row.after })).reverse();
}

/** The stale report's ref for a landed claim, which the precheck shows with the minute of the land as `modified`. */
export function landedRef(claim) {
	const start = Math.max(0, (notLandedPhrase(claim.line)?.hit.index ?? 0) - 100);
	const cut = claim.line.slice(start, start + 160);
	const line = `${start ? '...' : ''}${cut}${start + 160 < claim.line.length ? '...' : ''}`;
	const tips = claim.land.tips.map((t) => `${t.branch} ${t.tip}`).join(', ');
	return `landed:${claim.sha.slice(0, 10)} (${claim.land.commit.slice(0, 10)} land: ${tips}${claim.stage === 'prod' ? ', on main' : ''}): "${line}"`;
}

/**
 * Puts the pages from landedClaims into the engine's stale report, so the precheck counts each in pages_behind_code from the time its
 * line turned false: a staging line at its land, a prod line at the claim's `since`. On the 2026-11-09 01:19 dream run 6 pages said a
 * commit had not landed on staging after a land carried it, and the engine, which dates refs on HEAD's history, flagged none of them.
 */
export function addLandedClaims(stale, claims) {
	for (const claim of claims) {
		const ref = { ref: landedRef(claim), modified: claim.land.at, ...(claim.since ? { since: claim.since } : {}) };
		const row = stale.stale.find((s) => s.path === claim.path);
		if (row) {
			if (!row.staleRefs.some((s) => s.ref === ref.ref)) row.staleRefs.push(ref);
		} else
			stale.stale.push({ path: claim.path, title: claim.title ?? claim.path, last_verified: claim.lastVerified ?? NEVER_VERIFIED, staleRefs: [ref] });
	}
	stale.count = stale.stale.length;
	return stale;
}

/**
 * The stale report minus pages whose status is settled. A superseded page sends readers to its survivor, so a code change behind it
 * is no wiki problem, yet the engine report lists it. The 2026-11-23T16:09Z dream run flagged 40 pages and 5 were superseded, and a
 * writer rechecked each one. GET /api/agent/stale keeps them, because it reports refs and is no to-do list.
 */
export function liveStale(stale, pages) {
	const settled = new Set(pages.filter((p) => SETTLED_STATUS.has(String(p.status).toLowerCase())).map((p) => p.path));
	// A page under archive/ is history: the 24 retired pages moved there on 2026-11-24 kept their source_refs, and 4 of them
	// counted as pages behind code in the next precheck.
	stale.stale = stale.stale.filter((s) => !settled.has(s.path) && !s.path.startsWith('archive/'));
	stale.count = stale.stale.length;
	return stale;
}

// Node strips the engine's types; this hook adds the `.ts` its extensionless relative imports leave out.
const ENGINE_RUN = `
import { registerHooks } from 'node:module';
registerHooks({ resolve(spec, context, next) {
	try { return next(spec, context); } catch (error) {
		if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !spec.startsWith('.')) throw error;
		return next(spec + '.ts', context);
	}
} });
const [engine, repo] = process.argv.slice(1);
const { getLintReport } = await import(engine + '/wiki-lint.ts');
const { getStaleReport } = await import(engine + '/wiki-stale.ts');
const lint = await getLintReport();
process.stdout.write(JSON.stringify({ lint, stale: await getStaleReport(repo) }));
`;

/** The engine's lint and stale reports over the committed tree at `root`; stale compares refs against `repo`. */
export function engineReports(root, repo = REPO, rel = SNAPSHOT_REL) {
	const out = run(process.execPath, ['--input-type=module', '-e', ENGINE_RUN, ENGINE, repo], {
		cwd: root,
		env: { ...process.env, WIKI_CONTENT_ROOT: path.join(root, rel), WIKI_MIRROR_ROOT: root, WIKI_AGENTS_ROOT: path.join(root, '.no-mounts') },
	});
	return JSON.parse(String(out));
}

/**
 * The broken links of the engine report that are dead links of curated pages. The report runs on the snapshot, which leaves out
 * agents/ and every file over SNAPSHOT_MAX_FILE, so a link is dead only when its target is missing from the content root
 * `content` too, and a link into agents/ also when the real mount `agentsDir` lacks it. On 2026-11-21 a link from
 * projects/symphony-orchestration/adoption.html to a job log that answered 200 read as dead. On 2026-12-02 the 14:39Z run counted
 * a link from apps/api-portal/outreach-facts.html to its 1.5 MB ensembledata-openapi-2026-11-25.json, which the wiki served.
 * Session folders stay out of the snapshot, and links into them are not counted here.
 */
export function deadLinksOf(brokenLinks, isCuratedSource, agentsDir = wikiConfig().mounts.agents, content = CONTENT) {
	const onDisk = (target) =>
		existsSync(path.join(content, target)) ||
		(target.startsWith('agents/') && Boolean(agentsDir) && existsSync(path.join(agentsDir, target.slice('agents/'.length))));
	return brokenLinks.filter((f) => isCuratedSource(f.path) && !f.target.startsWith('sessions/') && !onDisk(f.target));
}

function walkHtml(dir, rel, out) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
		const childRel = rel ? `${rel}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			if (entry.name !== 'data' && entry.name !== 'assets') walkHtml(path.join(dir, entry.name), childRel, out);
		} else if (entry.isFile() && entry.name.endsWith('.html')) out.push(childRel);
	}
	return out;
}

function readCurated(content) {
	const paths = SPACES.flatMap((space) => walkHtml(path.join(content, space), space, []));
	return [...paths, HOME].map((p) => {
		const html = readFileSync(path.join(content, p), 'utf8');
		const meta = parseMeta(html);
		return {
			path: p,
			html,
			meta,
			title: meta?.title,
			description: meta?.description || meta?.summary,
			status: meta?.status,
			distinctFrom: meta?.distinct_from,
			...(isRedirect(meta) ? { movedTo: meta.moved_to } : {}),
		};
	});
}

/** prose-lint exits before a pipe drains, so its JSON goes to a file descriptor, not a pipe. */
function runProseLint(content) {
	const out = path.join(tmpdir(), `wiki-health-prose-${process.pid}.json`);
	const fd = openSync(out, 'w');
	try {
		const run = spawnSync(process.execPath, [path.join(SCRIPTS, 'prose-lint.mjs'), '--json', ...SPACES, HOME], {
			cwd: content,
			stdio: ['ignore', fd, 'pipe'],
		});
		if (run.error) throw run.error;
		closeSync(fd);
		return JSON.parse(readFileSync(out, 'utf8'));
	} finally {
		try {
			closeSync(fd);
		} catch {}
		rmSync(out, { force: true });
	}
}

async function readViews(paths) {
	const { DatabaseSync } = await import('node:sqlite');
	const db = new DatabaseSync(path.join(CONTENT, '.wiki/wiki.db'), { readOnly: true });
	try {
		const count = (days) => {
			const since = new Date(Date.now() - days * DAY).toISOString();
			const rows = db.prepare('select path, count(*) as n from views where ts >= ? group by path').all(since);
			const wanted = new Set(paths);
			return new Map(rows.filter((r) => wanted.has(r.path)).map((r) => [r.path, Number(r.n)]));
		};
		return { views30: count(30), views60: count(VIEW_WINDOW_DAYS) };
	} finally {
		db.close();
	}
}

/** Session logs (index.html) started in the last `days` days, read from the day folders only. */
function recentSessionLogs(days) {
	const logs = [];
	for (const rel of sessionDayFolders(days)) {
		const dir = path.join(CONTENT, rel);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const log = `${rel}/${entry.name}/index.html`;
			if (entry.isDirectory() && existsSync(path.join(CONTENT, log))) logs.push(log);
		}
	}
	return logs;
}

function itemsFor(kind, rows, toItem) {
	return rows.map((row) => ({ kind, ...toItem(row) }));
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	sweepSnapshots();
	let root = null;
	const drop = () => root && rmSync(root, { recursive: true, force: true });
	// Without a listener Node exits at once on these and skips the finally. A listener runs only when no sync step holds the event
	// loop, so a run that gets SIGTERM during the engine report still finishes it, then removes the snapshot.
	for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
		process.once(signal, () => {
			drop();
			process.exit(128 + osConstants.signals[signal]);
		});
	root = snapshotTree();
	try {
		process.stdout.write(`${JSON.stringify(await measure(args, root, SNAPSHOT_REL), null, 1)}\n`);
	} finally {
		drop();
	}
}

/** The report over the snapshot that snapshotTree made at `root`. */
async function measure(args, root, rel) {
	const committed = path.join(root, rel);
	const { lint, stale } = engineReports(root, REPO, rel);
	const errors = [];
	const curated = readCurated(committed);
	// A move leaves a redirect stub with `moved_to` and no description at the old path (movePage in wiki-write.ts), which sends readers on and
	// is no page to check: the 24 retired pages moved to archive/ on 2026-11-24 put 24 missing_meta and 2 hub_orphans on the dream at once.
	const pages = curated.filter((p) => p.path !== HOME && !isRedirect(p.meta));
	const pagePaths = new Set(pages.map((p) => p.path));
	const isCuratedSource = (p) => pagePaths.has(p) || p === HOME;

	let views30 = new Map();
	let views60 = null;
	try {
		({ views30, views60 } = await readViews([...pagePaths]));
	} catch (error) {
		errors.push(`views: ${error.message}`);
	}

	let prose = null;
	try {
		prose = runProseLint(committed);
	} catch (error) {
		errors.push(`prose-lint: ${error.message}`);
	}

	const deadLinks = deadLinksOf(lint.brokenLinks, isCuratedSource);
	const hubOrphans = lint.hubOrphans.filter((f) => pagePaths.has(f.path));

	const lintReasons = new Map();
	const addReason = (p, reason) => lintReasons.set(p, [...(lintReasons.get(p) ?? []), reason]);
	for (const f of lint.missingDescription) if (pagePaths.has(f.path)) addReason(f.path, 'no description');
	for (const f of lint.titleH1Mismatch) if (pagePaths.has(f.path)) addReason(f.path, f.detail);
	// A page a <wiki-children> hub lists renders an empty row when it has no `summary` (engine rule).
	const missingSummary = (lint.missingSummary ?? []).filter((f) => pagePaths.has(f.path));
	for (const f of missingSummary) addReason(f.path, 'no summary');
	const missingMeta = pages
		.map((p) => ({ path: p.path, reasons: missingMetaReasons(p.meta, lintReasons.get(p.path)) }))
		.filter((row) => row.reasons.length);

	let lintRows = [];
	let lintErrors = null;
	if (prose) {
		lintRows = liveLintRows(lintPageRows(prose.results, committed), curated);
		lintErrors = lintRows.reduce((sum, r) => sum + r.errors, 0);
		lintRows = rankLintPages(
			lintRows.filter((r) => r.errors > 0),
			views30,
		);
	}

	const overCore = prose ? overCoreLength(prose.results, committed, curated, views30) : null;

	const exists = (p) => pagePaths.has(p) || p === HOME || existsSync(path.join(committed, p));
	const inbound = new Map();
	for (const page of curated) {
		for (const href of hrefsOf(page.html)) {
			const target = resolveHref(href, page.path, exists);
			if (target && target !== page.path && pagePaths.has(target)) inbound.set(target, (inbound.get(target) ?? 0) + 1);
		}
	}
	let addedAt = new Map();
	try {
		addedAt = pageAddedTimes(REPO);
	} catch (error) {
		errors.push(`page ages: ${error.message}`);
	}
	const archive = views60 ? archiveCandidates(pages, { views60, inbound, addedAt }) : [];
	try {
		addMissingCodeRefs(stale, missingCodeRefs(pages, REPO, siblingRepos()));
	} catch (error) {
		errors.push(`code refs: ${error.message}`);
	}
	try {
		const readPushes = () => {
			try {
				return mainPushes(REPO);
			} catch (error) {
				errors.push(`main pushes: ${error.message}`);
				return [];
			}
		};
		addLandedClaims(stale, landedClaims(pages, REPO, stagingLands(REPO), 'origin/main', readPushes));
	} catch (error) {
		errors.push(`landed claims: ${error.message}`);
	}
	liveStale(stale, curated);

	const sinceMs = args.since.getTime();
	const days = Math.max(7, Math.ceil((Date.now() - sinceMs) / DAY) + 1);
	let openLogs = 0;
	const signals = [];
	for (const log of recentSessionLogs(days)) {
		let html;
		try {
			html = readFileSync(path.join(CONTENT, log), 'utf8');
		} catch {
			continue;
		}
		const started = sessionLogTime(log);
		if (started && started.getTime() >= Date.now() - 7 * DAY && parseMeta(html)?.status === 'open') openLogs += 1;
		if (started && started.getTime() > sinceMs) signals.push(...matchSignals(log, stripTags(html)));
	}

	const withStubs = curated.filter((p) => p.path !== HOME && p.meta);
	const dups = dupPairs(withStubs);
	const items = [
		...itemsFor('hub_orphan', hubOrphans, (f) => ({ path: f.path, excerpt: excerpt(f.detail) })),
		...itemsFor('dead_link', deadLinks, (f) => ({ path: f.path, target: f.target, excerpt: excerpt(f.detail) })),
		...itemsFor('session_link', lint.sessionLinks, (f) => ({
			path: f.path,
			target: f.target,
			excerpt: excerpt(f.detail),
		})),
		...itemsFor('superseded_linked', lint.supersededLinked, (f) => ({
			path: f.path,
			target: f.target,
			excerpt: excerpt(f.detail),
		})),
		...itemsFor('missing_meta', missingMeta, (r) => ({ path: r.path, excerpt: excerpt(r.reasons.join('; ')) })),
		...itemsFor('missing_summary', missingSummary, (f) => ({ path: f.path, excerpt: excerpt(f.detail) })),
		...itemsFor('stale_vs_code', stale.stale, (s) => ({
			path: s.path,
			excerpt: excerpt(
				`last_verified ${s.last_verified}; changed since: ${s.staleRefs
					.map((r) => (r.modified === MISSING_REF ? `${r.ref} (missing)` : r.ref))
					.join(', ')}`,
			),
		})),
		...itemsFor('lint_page', lintRows, (r) => ({
			path: r.path,
			excerpt: excerpt(
				`${r.errors} errors, ${views30.get(r.path) ?? 0} views in 30 days: ${Object.entries(r.byRule)
					.sort((a, b) => b[1] - a[1])
					.map(([rule, n]) => `${rule} ${n}`)
					.join(', ')}`,
			),
		})),
		...itemsFor('over_core_length', overCore ?? [], (r) => ({
			path: r.path,
			excerpt: excerpt(`${r.words} words, target ${LIMITS.CURATED_MAX_WORDS}, ${views30.get(r.path) ?? 0} views in 30 days`),
		})),
		...itemsFor('archive_candidate', archive, (p) => ({
			path: p.path,
			excerpt: excerpt(`0 views in 60 days, no curated inbound link: ${p.title ?? ''}`),
		})),
		...itemsFor('signal', signals, (s) => ({ path: s.path, excerpt: excerpt(`${s.phrase}: ${s.excerpt}`) })),
	];

	return {
		at: new Date().toISOString(),
		since: args.since.toISOString(),
		curatedPages: pages.length,
		facts: {
			hub_orphans: hubOrphans.length,
			dead_links: deadLinks.length,
			session_links: lint.counts.sessionLinks,
			superseded_linked: lint.counts.supersededLinked,
			missing_meta: missingMeta.length,
			stale_vs_code: stale.count,
			lint_failing_pages: prose ? lintRows.length : null,
			lint_errors: lintErrors,
			over_core_length: overCore ? overCore.length : null,
			open_session_logs: openLogs,
			unread_unlinked_60d: views60 ? archive.length : null,
		},
		items,
		dupPairs: dups,
		moved: Object.fromEntries(movedPaths(withStubs)),
		signals,
		stale,
		errors,
	};
}

// The real path, because a run through a symlinked checkout, such as ~/Documents/Github/sieun-pi on us-metal02, printed nothing and exited 0.
// The wiki engine imports this file through page-gate.mjs, so a missing argv[1] path must not throw at import.
const entry = existsSync(process.argv[1] ?? '') ? realpathSync(process.argv[1]) : null;
if (entry && import.meta.url === pathToFileURL(entry).href) {
	main().catch((error) => {
		console.error(`wiki-health: ${error.stack ?? error.message}`);
		process.exit(1);
	});
}
