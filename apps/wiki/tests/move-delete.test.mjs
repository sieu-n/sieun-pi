/**
 * A page or any other file, such as an image or a .csv, can be deleted and restored as it was, and moved to a new path that the old path redirects to, with a move back that undoes it
 * (wiki-write.ts deletePage, restorePage, movePage). A move passes the checks a create at the new path passes. A closed session folder can be deleted whole (deleteSession). A move rebases the page's own relative links and repoints the links of other pages. The calls run in a child node over a content root the test builds, like
 * identical-write.test.mjs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../src/lib/server', import.meta.url));
const WIKI_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX = import.meta.resolve('tsx');
const CALLS = `
const [engine, script] = process.argv.slice(1);
const write = await import(engine + '/wiki-write.ts');
const { listRevisions } = await import(engine + '/wiki-store.ts');
const out = [];
for (const [verb, input] of JSON.parse(script)) {
	try {
		const r = await write[verb](input);
		const relinkLog = (r.relinked ?? []).map((p) => ({ path: p, author: listRevisions(p)[0]?.author, summary: listRevisions(p)[0]?.summary }));
		const history = (p) => listRevisions(p).map((rev) => rev.summary);
		out.push({ ok: true, ...r, revisions: listRevisions(input.rawPath).length, log: listRevisions(input.rawPath).map(({ diff, ...rev }) => rev), relinkLog, fromHistory: history(input.rawPath), toHistory: input.to ? history(input.to) : [] });
	} catch (error) {
		out.push({ ok: false, status: error.status, message: error.message, extra: error.extra });
	}
}
process.stdout.write(JSON.stringify(out));
process.exit(0);
`;

const page = (title, body) => `<!--wiki ${JSON.stringify({ title, description: `${title} fixture` })}-->\n<h1>${title}</h1>\n${body}\n`;

function run(t, files, calls, readOnly = [], mirror = {}) {
	const root = mkdtempSync(path.join(tmpdir(), 'move-delete-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const content = path.join(root, 'content');
	mkdirSync(content, { recursive: true });
	for (const [rel, text] of Object.entries(mirror)) writeFileSync(path.join(root, rel), text);
	for (const [rel, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(content, rel)), { recursive: true });
		writeFileSync(path.join(content, rel), text);
	}
	for (const rel of readOnly) chmodSync(path.join(content, rel), 0o444);
	// The write checks worker loads scripts/write-checks.mjs from the cwd, as the engine does from apps/wiki.
	const child = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', CALLS, ENGINE, JSON.stringify(calls)], {
		cwd: WIKI_DIR,
		encoding: 'utf8',
		env: { ...process.env, WIKI_CONFIG: path.join(root, 'no-config.json'), WIKI_CONTENT_ROOT: content, WIKI_MIRROR_ROOT: root, WIKI_AGENTS_ROOT: path.join(root, '.no-mounts') },
	});
	assert.equal(child.status, 0, child.stderr);
	const bytes = (rel) => (existsSync(path.join(content, rel)) ? readFileSync(path.join(content, rel)) : null);
	return { answers: JSON.parse(child.stdout), file: (rel) => bytes(rel)?.toString('utf8') ?? null, bytes };
}

const NOTES = page('Notes', '<p>The notes page.</p>');

test('a deleted page leaves its path, a restore brings back the same bytes, and a second restore finds nothing', (t) => {
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'notes/a.html': NOTES }, [
		['deletePage', { rawPath: 'notes/a.html', author: 'test' }],
		['deletePage', { rawPath: 'notes/a.html', author: 'test' }],
		['restorePage', { rawPath: 'notes/a.html', author: 'test' }],
		['restorePage', { rawPath: 'notes/a.html', author: 'test' }],
	]);
	assert.equal(answers[0].ok, true);
	assert.equal(answers[0].deleted, true);
	assert.equal(answers[1].status, 404);
	assert.equal(answers[2].restored, true);
	assert.equal(answers[2].revisions, 2, 'the delete and the restore each log a revision');
	assert.equal(answers[3].status, 404);
	assert.equal(file('notes/a.html'), NOTES);
});

const sessionLog = (status) => `<!--wiki ${JSON.stringify({ title: 'Wiki test', kind: 'session', status })}-->\n<h1>Wiki test</h1>\n`;

test('a closed session folder is deleted whole into the trash, and an open one, a page folder and a missing one are refused', (t) => {
	// apps/chat's wiki.test.ts left 102 closed session folders in the box's wiki by 11-29, and the page delete refuses a closed session's files.
	const CLOSED = 'sessions/2026/11/24/0639-apps-chat-wiki-test-a1';
	const OPEN = 'sessions/2026/11/29/0747-apps-chat-wiki-test';
	const JOB = 'agents/vent/jobs/2026/11/24/0640-probe';
	const { answers, file } = run(
		t,
		{
			'index.html': page('Home', ''),
			'notes/a.html': NOTES,
			[`${CLOSED}/index.html`]: sessionLog('closed'),
			[`${CLOSED}/notes.html`]: NOTES,
			[`${CLOSED}/data/run.txt`]: 'a run log',
			[`${OPEN}/index.html`]: sessionLog('open'),
		},
		[
			['deletePage', { rawPath: `${CLOSED}/notes.html`, author: 'test' }],
			['deleteSession', { rawPath: OPEN, author: 'test' }],
			['deleteSession', { rawPath: 'notes', author: 'test' }],
			['deleteSession', { rawPath: JOB, author: 'test' }],
			['deleteSession', { rawPath: `${CLOSED}/index.html`, author: 'test' }],
			['deleteSession', { rawPath: CLOSED, author: 'test' }],
		],
	);
	assert.equal(answers[0].status, 403, 'the page delete refuses a file of a closed session');
	assert.equal(answers[1].status, 409);
	assert.equal(answers[2].status, 400);
	assert.equal(answers[3].status, 404);
	assert.deepEqual([answers[4].ok, answers[4].path, answers[4].deleted, answers[4].files], [true, CLOSED, true, 3], answers[4].message);
	assert.equal(answers[5].status, 404, 'a second delete finds no session');
	for (const rel of ['index.html', 'notes.html', 'data/run.txt']) assert.equal(file(`${CLOSED}/${rel}`), null);
	assert.equal(file(`.wiki/trash/${CLOSED}/notes.html`), NOTES);
	assert.equal(file(`.wiki/trash/${CLOSED}/data/run.txt`), 'a run log');
	assert.equal(file(`${OPEN}/index.html`), sessionLog('open'));
	assert.equal(file('notes/a.html'), NOTES);
});

test('a delete with a stale base version is refused, and the home page cannot be deleted', (t) => {
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'notes/a.html': NOTES }, [
		['deletePage', { rawPath: 'notes/a.html', baseVersion: 7 }],
		['deletePage', { rawPath: 'index.html' }],
	]);
	assert.equal(answers[0].status, 409);
	assert.equal(answers[1].status, 403);
	assert.equal(file('notes/a.html'), NOTES);
});

test('a move puts the page at the new path and leaves a redirect, and a move back undoes it with no redirect left', (t) => {
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'notes/a.html': NOTES, 'notes/taken.html': page('Taken', '<p>x</p>') }, [
		['movePage', { rawPath: 'notes/a.html', to: 'notes/taken.html' }],
		['movePage', { rawPath: 'notes/a.html', to: 'plans/b.html' }],
		['movePage', { rawPath: 'notes/a.html', to: 'plans/c.html' }],
		['movePage', { rawPath: 'plans/b.html', to: 'notes/a.html' }],
	]);
	assert.equal(answers[0].status, 409, 'a move onto another page is refused');
	assert.equal(answers[1].ok, true);
	assert.equal(answers[2].status, 400, 'a redirect page does not move');
	assert.equal(answers[3].ok, true);
	assert.equal(file('notes/a.html'), NOTES);
	assert.equal(file('plans/b.html'), null);
});

test('the old path of a moved page names the new one in moved_to', (t) => {
	const { file } = run(t, { 'index.html': page('Home', ''), 'notes/a.html': NOTES }, [['movePage', { rawPath: 'notes/a.html', to: 'plans/b.html' }]]);
	assert.equal(file('plans/b.html'), NOTES);
	const meta = JSON.parse(/<!--wiki\s*([\s\S]*?)-->/.exec(file('notes/a.html'))[1]);
	assert.deepEqual(meta, { title: 'Notes', moved_to: 'plans/b.html', superseded_by: 'plans/b.html' });
});

const HUB = page('Hub', '<p><a href="hub/child.html">Child</a>, <a href="sibling.html#top">Sibling</a>, <a href="old.html">Old</a>, <a href="#here">here</a>, <a href="/page/x.html">x</a>.</p><img src="pic.png">');

test('a page moved one folder down keeps every relative link on the page it opened, and a link to a moved page names its new path', (t) => {
	const files = {
		'index.html': page('Home', ''),
		'ops/hub.html': HUB,
		'ops/hub/child.html': page('Child', ''),
		'ops/sibling.html': page('Sibling', ''),
		'ops/old.html': `<!--wiki ${JSON.stringify({ title: 'Old', moved_to: 'ops/new/index.html' })}-->\n<h1>Old</h1>\n`,
		'ops/new/index.html': page('Old', ''),
	};
	const { answers, file } = run(t, files, [['movePage', { rawPath: 'ops/hub.html', to: 'ops/hub/index.html' }]]);
	assert.equal(answers[0].ok, true, answers[0].message);
	const moved = file('ops/hub/index.html');
	for (const href of ['href="child.html"', 'href="../sibling.html#top"', 'href="../new/index.html"', 'href="#here"', 'href="/page/x.html"', 'src="../pic.png"'])
		assert.ok(moved.includes(href), `${href} missing from ${moved}`);
});

test('a page that linked the old path links the new one after the move, in a revision by the moving author', (t) => {
	const files = {
		'index.html': page('Home', '<p><a href="ops/hub.html">Hub</a></p>'),
		'ops/hub.html': page('Hub', ''),
		'ops/other.html': page('Other', '<p><a href="hub.html#part">Hub part</a>, <a href="other.html">self</a></p>'),
	};
	const { answers, file } = run(t, files, [['movePage', { rawPath: 'ops/hub.html', to: 'ops/hub/index.html', author: 'mover' }]]);
	assert.equal(answers[0].ok, true, answers[0].message);
	assert.ok(file('index.html').includes('href="ops/hub/index.html"'));
	assert.ok(file('ops/other.html').includes('href="hub/index.html#part"'));
	assert.ok(file('ops/other.html').includes('href="other.html"'));
	assert.deepEqual(answers[0].relinked.sort(), ['index.html', 'ops/other.html']);
	for (const entry of answers[0].relinkLog) {
		assert.equal(entry.author, 'mover');
		assert.equal(entry.summary, 'link to ops/hub.html now names ops/hub/index.html, where it moved');
	}
});

test('a page moved into a session folder is linked by that folder\'s log from a page outside the session area', (t) => {
	// On 2026-12-04 a move of domains/devops/virevai-com-dns.html into its session folder pointed domains/devops/index.html at the artifact.
	const SESSION = 'sessions/2026/10/20/0800-dns';
	const files = {
		'index.html': page('Home', '<p><a href="ops/dns.html#zone">DNS</a></p>'),
		'ops/dns.html': page('DNS', ''),
		[`${SESSION}/index.html`]: `<!--wiki ${JSON.stringify({ title: 'DNS audit', kind: 'session', status: 'open' })}-->\n<h1>DNS audit</h1>\n`,
	};
	const { answers, file } = run(t, files, [['movePage', { rawPath: 'ops/dns.html', to: `${SESSION}/dns.html`, author: 'mover' }]]);
	assert.equal(answers[0].ok, true, answers[0].message);
	assert.ok(file('index.html').includes(`href="${SESSION}/index.html"`), file('index.html'));
});

/** A current page with a field table, `blocks` mermaid diagrams and 14 plain words per paragraph, `paras` paragraphs after each diagram. */
function corePage(title, blocks, paras, meta = {}) {
	const para = '<p>The worker reads one row from the queue. It writes the row to the table.</p>\n';
	const table = '<table><tr><th>Field</th><th>Meaning</th></tr><tr><td>id</td><td>The row id.</td></tr></table>\n';
	const diagram = '<pre class="mermaid">\nflowchart TD\n  Q[Queue] --> T[Table]\n</pre>\n';
	const stamp = '2026-12-02T15:00Z';
	const head = { title, description: `${title} fixture page for the move gate test`, updated: stamp, last_verified: stamp, ...meta };
	return `<!--wiki ${JSON.stringify(head)}-->\n<h1>${title}</h1>\n${table}${(diagram + para.repeat(paras)).repeat(blocks)}`;
}

test('a move of a 1,200-word page into apps/ is refused like a create there, and a short page moves', (t) => {
	// On 2026-12-02 16 moves from agents/api-portal/ to apps/api-portal/ skipped every create gate, and 12 of the pages
	// sat past the core-length line (wiki_problems 22 at the 14:39Z wiki dream precheck).
	const LONG = corePage('Long notes', 3, 28);
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'agents/x/long.html': LONG, 'agents/x/short.html': corePage('Short notes', 1, 3) }, [
		['movePage', { rawPath: 'agents/x/long.html', to: 'apps/x/long.html' }],
		['movePage', { rawPath: 'agents/x/short.html', to: 'apps/x/short.html' }],
	]);
	assert.equal(answers[0].status, 422, answers[0].message);
	assert.match(answers[0].message, /prose lint: this write adds findings the lint refuses \(core-length 0 -> 1\)/);
	assert.equal(file('apps/x/long.html'), null);
	assert.equal(file('agents/x/long.html'), LONG, 'a refused move leaves the page where it was');
	assert.equal(answers[1].ok, true, answers[1].message);
	assert.equal(JSON.parse(/<!--wiki\s*([\s\S]*?)-->/.exec(file('agents/x/short.html'))[1]).moved_to, 'apps/x/short.html');
});

test('a move that makes a new look-alike pair is refused with the pair and the distinct_from line, and a move inside apps/ is not paired with its own old path', (t) => {
	const twin = corePage('Queue writer', 1, 3);
	const { answers, file } = run(
		t,
		{ 'index.html': page('Home', ''), 'apps/x/queue.html': twin, 'agents/x/queue-copy.html': twin, 'apps/x/solo.html': corePage('Billing ledger', 1, 3, { description: 'Monthly invoice totals per customer account' }) },
		[
			['movePage', { rawPath: 'agents/x/queue-copy.html', to: 'apps/x/queue-copy.html' }],
			['movePage', { rawPath: 'apps/x/solo.html', to: 'apps/y/solo.html' }],
		],
	);
	assert.equal(answers[0].status, 422, answers[0].message);
	assert.match(answers[0].message, /^dup gate: refusing apps\/x\/queue-copy\.html, because .* looks like apps\/x\/queue\.html \(score [\d.]+, the bar is 0\.35\)/);
	assert.match(answers[0].message, /"distinct_from": \{"apps\/x\/queue\.html": "<one sentence on how they differ>"\}/);
	assert.equal(file('apps/x/queue-copy.html'), null);
	assert.equal(answers[1].ok, true, answers[1].message);
	assert.deepEqual(answers[1].checked.held, {});
});

// A PNG header and bytes that are no valid UTF-8, so a move that reads the file as text changes it.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80]);
const JSONL = '{"run":1,"name":"ü"}\n{"run":2}\n';
const CSV = 'creator,views\nanna,1200\n';

test('an image, a .jsonl and a .csv move with the same bytes, and every current page that named them names the new path', (t) => {
	// On 2026-12-05 the four core folders held about 2,610 files that no page move could take out, such as 1,446 png and 854 jsonl.
	const RUN = page(
		'Run',
		'<p><img src="chart.png"> <wiki-figure src="chart.png" caption="chart.png"></wiki-figure> <code>exp/run/rows.jsonl</code> ' +
			'<a href="/wiki/raw/exp/run/rows.jsonl">raw rows</a> <code>data.csv</code> <a href="data.csv#top">data</a></p>',
	);
	const files = {
		'index.html': page('Home', '<p><a href="exp/run/data.csv">the data</a></p>'),
		'exp/run/index.html': RUN,
		'exp/run/chart.png': PNG,
		'exp/run/rows.jsonl': JSONL,
		'exp/run/data.csv': CSV,
		'agents/x/index.html': page('Agent x', ''),
		'archive/old.html': page('Old', '<p><img src="../exp/run/chart.png"></p>'),
	};
	const { answers, file, bytes } = run(t, files, [
		['movePage', { rawPath: 'exp/run/chart.png', to: 'archive/exp/run/chart.png', author: 'mover' }],
		['movePage', { rawPath: 'exp/run/rows.jsonl', to: 'agents/x/notes/rows.jsonl', author: 'mover' }],
		['movePage', { rawPath: 'exp/run/data.csv', to: 'archive/exp/run/data.csv', author: 'mover' }],
	]);
	for (const answer of answers) assert.equal(answer.ok, true, answer.message);
	assert.deepEqual(bytes('archive/exp/run/chart.png'), PNG);
	assert.equal(file('agents/x/notes/rows.jsonl'), JSONL);
	assert.equal(file('archive/exp/run/data.csv'), CSV);
	for (const old of ['exp/run/chart.png', 'exp/run/rows.jsonl', 'exp/run/data.csv']) assert.equal(file(old), null, `${old} is left`);
	const moved = file('exp/run/index.html');
	for (const ref of [
		'<img src="../../archive/exp/run/chart.png">',
		'<wiki-figure src="../../archive/exp/run/chart.png" caption="chart.png">',
		'<code>agents/x/notes/rows.jsonl</code>',
		'href="/wiki/raw/agents/x/notes/rows.jsonl"',
		'<code>../../archive/exp/run/data.csv</code>',
		'href="../../archive/exp/run/data.csv#top"',
	])
		assert.ok(moved.includes(ref), `${ref} missing from ${moved}`);
	assert.ok(file('index.html').includes('href="archive/exp/run/data.csv"'));
	assert.deepEqual(answers[0].relinked, ['exp/run/index.html']);
	assert.deepEqual(answers[2].relinked.sort(), ['exp/run/index.html', 'index.html']);
	assert.equal(answers[0].relinkLog[0].author, 'mover');
	assert.equal(file('archive/old.html'), files['archive/old.html'], 'an archived page stays as it was');
	assert.deepEqual(answers[0].warnings, ['archive/old.html still names exp/run/chart.png, and its folder is frozen, so that link now opens nothing']);
	assert.deepEqual(answers[1].fromHistory, ['moved to agents/x/notes/rows.jsonl']);
	assert.deepEqual(answers[1].toHistory, ['moved from exp/run/rows.jsonl']);
});

test('a move is refused with 409 naming a page that names the file where the move cannot repoint it, and a file in archive/ does not move', (t) => {
	const BANNER = page('Banner', '<div style="background:url(chart.png)"></div><p><img src="chart.png"></p>');
	const { answers, file, bytes } = run(t, { 'index.html': page('Home', ''), 'exp/banner.html': BANNER, 'exp/chart.png': PNG, 'archive/kept.csv': CSV }, [
		['movePage', { rawPath: 'exp/chart.png', to: 'archive/exp/chart.png' }],
		['movePage', { rawPath: 'archive/kept.csv', to: 'exp/kept.csv' }],
		['movePage', { rawPath: 'exp/chart.png', to: 'exp/chart.jpg' }],
	]);
	assert.equal(answers[0].status, 409, answers[0].message);
	assert.deepEqual(answers[0].extra.pages, ['exp/banner.html']);
	assert.match(answers[0].message, /^exp\/banner\.html still names exp\/chart\.png in a form the move cannot repoint/);
	assert.deepEqual(bytes('exp/chart.png'), PNG, 'a refused move leaves the file where it was');
	assert.equal(file('archive/exp/chart.png'), null);
	assert.equal(file('exp/banner.html'), BANNER, 'a refused move changes no page');
	assert.equal(answers[1].status, 403);
	assert.equal(file('archive/kept.csv'), CSV);
	assert.equal(answers[2].status, 400);
});

test('a file moves when an @code mirror doc names its file name, and the mirror doc stays as it was', (t) => {
	// On 2026-12-06 the moves of domains/platform-apis/twitch-index-gaps/scripts/twitch-gaps/lib.mjs and run.mjs answered 403
	// "@code/ mirrors repo source docs and is read-only", because a mirror doc's words held "lib.mjs" and the move read it for edit.
	const AGENTS = '# Repo\n\nThe helper lives in lib.mjs.\n';
	const { answers, file } = run(
		t,
		{ 'index.html': page('Home', '<p><code>exp/lib.mjs</code></p>'), 'exp/lib.mjs': 'export {};\n' },
		[['movePage', { rawPath: 'exp/lib.mjs', to: 'archive/exp/lib.mjs', author: 'mover' }]],
		[],
		{ 'AGENTS.md': AGENTS },
	);
	assert.equal(answers[0].ok, true, answers[0].message);
	assert.equal(file('archive/exp/lib.mjs'), 'export {};\n');
	assert.equal(file('exp/lib.mjs'), null);
	assert.ok(file('index.html').includes('<code>archive/exp/lib.mjs</code>'));
});

test('a page written just before a move is repointed too', (t) => {
	// On 2026-12-05 a live move missed a page written 9 s before it: the index's page list is a snapshot, while byPath is live.
	const LATE = page('Late', '<p><img src="chart.png"></p>');
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'exp/chart.png': PNG, 'exp/other.html': page('Other', '') }, [
		['movePage', { rawPath: 'exp/other.html', to: 'exp/other2.html' }],
		['commitPage', { rawPath: 'exp/late.html', content: LATE }],
		['movePage', { rawPath: 'exp/chart.png', to: 'exp/sub/chart.png' }],
	]);
	assert.equal(answers[2].ok, true, answers[2].message);
	assert.deepEqual(answers[2].relinked, ['exp/late.html']);
	assert.ok(file('exp/late.html').includes('<img src="sub/chart.png">'));
});

test('a .txt cited only by a wiki-cite /raw/ URL and the meta sources list is found, and both forms name the new path', (t) => {
	// On 2026-12-05 agent factory moved .txt files out of domains/devops/sw-factory/evidence/: the move answered relinked [] while
	// two pages still cited them in <wiki-cite src="/raw/..."> and the meta sources list, and the old /raw/ URLs answered 404.
	const meta = {
		title: 'Cites',
		description: 'Cites fixture',
		sources: ['ev/run.txt', { path: 'ev/run.txt', note: 'a -> b' }, { url: '/raw/ev/run.txt' }, 'ev/other.txt'],
	};
	const CITES =
		`<!--wiki\n${JSON.stringify(meta, null, 1)}\n-->\n<h1>Cites</h1>\n` +
		'<p>Run 6 took 7.9 s.<wiki-cite src="/raw/ev/run.txt" note="run 6, section 1"></wiki-cite> ' +
		'<a href="/page/ev/run.txt">log</a> <a href="/wiki/raw/ev/run.txt?x=1">raw</a> </p>\n';
	const REL = page('Rel', '<p><wiki-cite src="../ev/run.txt"></wiki-cite></p>');
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'docs/cites.html': CITES, 'docs/rel.html': REL, 'ev/run.txt': 'run 6\n', 'ev/other.txt': 'x\n', 'agents/x/index.html': page('Agent x', '') }, [
		['movePage', { rawPath: 'ev/run.txt', to: 'agents/x/notes/run.txt', author: 'mover' }],
	]);
	assert.equal(answers[0].ok, true, answers[0].message);
	assert.deepEqual(answers[0].relinked.sort(), ['docs/cites.html', 'docs/rel.html']);
	assert.ok(file('docs/rel.html').includes('<wiki-cite src="../agents/x/notes/run.txt">'));
	const after = file('docs/cites.html');
	for (const ref of [
		'<wiki-cite src="/raw/agents/x/notes/run.txt" note="run 6, section 1">',
		'href="/page/agents/x/notes/run.txt"',
		'href="/wiki/raw/agents/x/notes/run.txt?x=1"',
	])
		assert.ok(after.includes(ref), `${ref} missing from ${after}`);
	assert.doesNotMatch(after, /ev\/run\.txt/);
	const sources = JSON.parse(/<!--wiki([\s\S]*?)-->/.exec(after)[1]).sources;
	assert.deepEqual(sources, ['agents/x/notes/run.txt', { path: 'agents/x/notes/run.txt', note: 'a -> b' }, { url: '/raw/agents/x/notes/run.txt' }, 'ev/other.txt']);
	assert.ok(after.startsWith(`<!--wiki\n{\n "title": "Cites",`), 'the meta keeps its own layout');
	assert.equal(file('agents/x/notes/run.txt'), 'run 6\n');
});

test('a move whose relink write fails puts every page and the file back and answers 409 with that page', (t) => {
	const CITES = page('Cites', '<p>Run 6.<wiki-cite src="/raw/ev/run.txt" note="run 6, ev/run.txt section 1"></wiki-cite></p>');
	const LOCKED = page('Locked', '<p><a href="/wiki/raw/ev/run.txt">log</a></p>');
	const files = { 'index.html': page('Home', ''), 'notes/cites.html': CITES, 'notes/locked.html': LOCKED, 'ev/run.txt': 'run 6\n' };
	const { answers, file } = run(t, files, [['movePage', { rawPath: 'ev/run.txt', to: 'kept/run.txt', author: 'mover' }]], ['notes/locked.html']);
	assert.equal(answers[0].status, 409, answers[0].message);
	assert.deepEqual(answers[0].extra.pages, ['notes/locked.html']);
	assert.match(answers[0].message, /^notes\/locked\.html still names ev\/run\.txt after the move repointed its pages/);
	assert.equal(file('ev/run.txt'), 'run 6\n', 'the file is back at its old path');
	assert.equal(file('kept/run.txt'), null);
	assert.equal(file('notes/cites.html'), CITES, 'a page the move wrote has its old bytes again');
	assert.equal(file('notes/locked.html'), LOCKED);
});

test('a path in a citation note is repointed, and a CSS url() with a /raw/ URL refuses the move', (t) => {
	const NOTE = page('Note', '<p>Run 6.<wiki-cite src="/raw/ev/run.txt" note="section 1 of ev/run.txt"></wiki-cite></p>');
	const STYLE = page('Style', '<div style="background:url(/raw/ev/chart.png)"></div>');
	const { answers, file } = run(t, { 'index.html': page('Home', ''), 'notes/note.html': NOTE, 'notes/style.html': STYLE, 'ev/run.txt': 'run 6\n', 'ev/chart.png': PNG }, [
		['movePage', { rawPath: 'ev/run.txt', to: 'kept/run.txt' }],
		['movePage', { rawPath: 'ev/chart.png', to: 'kept/chart.png' }],
	]);
	assert.equal(answers[0].ok, true, answers[0].message);
	assert.ok(file('notes/note.html').includes('<wiki-cite src="/raw/kept/run.txt" note="section 1 of kept/run.txt">'), file('notes/note.html'));
	assert.equal(answers[1].status, 409, answers[1].message);
	assert.deepEqual(answers[1].extra.pages, ['notes/style.html']);
	assert.equal(file('notes/style.html'), STYLE);
});

test('an image and a .csv are deleted into the trash and restored with the same bytes, each step a revision by its author', (t) => {
	// Until 2026-12-06 the delete answered 400 for a file that is no page, so 19 .csv files left a wiki on disk with no revision.
	const files = { 'index.html': page('Home', ''), 'exp/chart.png': PNG, 'exp/data.csv': CSV };
	const once = run(t, files, [
		['deletePage', { rawPath: 'exp/chart.png', author: 'tidier', summary: 'unused chart' }],
		['restorePage', { rawPath: 'exp/chart.png', author: 'tidier' }],
		['deletePage', { rawPath: 'exp/data.csv', author: 'tidier' }],
		['restorePage', { rawPath: 'exp/data.csv', author: 'tidier' }],
	]);
	for (const answer of once.answers) assert.equal(answer.ok, true, answer.message);
	assert.deepEqual(once.bytes('exp/chart.png'), PNG);
	assert.equal(once.file('exp/data.csv'), CSV);
	assert.equal(once.file('.wiki/trash/exp/chart.png'), null, 'a restore empties the trash copy');
	assert.deepEqual(
		once.answers[1].log.map((rev) => [rev.author, rev.summary, rev.bytesBefore, rev.bytesAfter]),
		[
			['tidier', 'restored', 0, PNG.length],
			['tidier', 'unused chart', PNG.length, 0],
		],
	);
	assert.deepEqual(once.answers[3].log.map((rev) => rev.summary), ['restored', 'deleted']);

	const twice = run(t, files, [
		['deletePage', { rawPath: 'exp/chart.png', author: 'tidier' }],
		['restorePage', { rawPath: 'exp/chart.png', author: 'tidier' }],
		['deletePage', { rawPath: 'exp/chart.png', author: 'tidier' }],
		['deletePage', { rawPath: 'exp', author: 'tidier' }],
		['deletePage', { rawPath: '.wiki/trash/exp/chart.png', author: 'tidier' }],
	]);
	assert.equal(twice.answers[2].ok, true, twice.answers[2].message);
	assert.equal(twice.bytes('exp/chart.png'), null);
	assert.deepEqual(twice.bytes('.wiki/trash/exp/chart.png'), PNG, 'the trash holds the deleted bytes');
	assert.equal(twice.answers[2].revisions, 3);
	assert.equal(twice.answers[3].status, 400, 'a folder is no file to delete');
	assert.equal(twice.answers[4].status, 403, 'the engine store under .wiki/ takes no delete');
	assert.deepEqual(twice.bytes('.wiki/trash/exp/chart.png'), PNG);
});

test('a file a current page still names answers 409 with that page, and a file only an archived page names is deleted with a warning', (t) => {
	const TABLE = page('Table', '<p>Views per creator.</p><wiki-table src="data.csv"></wiki-table>');
	const CITE = page('Cite', '<p>Run 6.<wiki-cite src="/raw/ev/run.txt" note="the run log"></wiki-cite></p>');
	const files = {
		'index.html': page('Home', ''),
		'exp/table.html': TABLE,
		'exp/data.csv': CSV,
		'notes/cite.html': CITE,
		'ev/run.txt': 'run 6\n',
		'exp/chart.png': PNG,
		'archive/old.html': page('Old', '<p><img src="../exp/chart.png"></p>'),
	};
	const { answers, file, bytes } = run(t, files, [
		['deletePage', { rawPath: 'exp/data.csv', author: 'tidier' }],
		['deletePage', { rawPath: 'ev/run.txt', author: 'tidier' }],
		['deletePage', { rawPath: 'exp/chart.png', author: 'tidier' }],
		['deletePage', { rawPath: 'exp/table.html', author: 'tidier' }],
		['deletePage', { rawPath: 'exp/data.csv', author: 'tidier' }],
	]);
	assert.equal(answers[0].status, 409, answers[0].message);
	assert.deepEqual(answers[0].extra.pages, ['exp/table.html']);
	assert.equal(answers[1].status, 409, answers[1].message);
	assert.deepEqual(answers[1].extra.pages, ['notes/cite.html']);
	assert.equal(file('ev/run.txt'), 'run 6\n', 'a refused delete leaves the file');
	assert.equal(answers[2].ok, true, answers[2].message);
	assert.deepEqual(answers[2].warnings, ['archive/old.html still names exp/chart.png, and its folder is frozen, so that link now opens nothing']);
	assert.equal(bytes('exp/chart.png'), null);
	assert.equal(answers[3].ok, true, 'a page delete keeps no naming check');
	assert.equal(answers[4].ok, true, 'once the page that named it is gone, the file deletes');
	assert.equal(file('exp/data.csv'), null);
});
