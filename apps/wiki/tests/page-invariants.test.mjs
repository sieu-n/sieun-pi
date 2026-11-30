/**
 * Page writes refuse a meta title apart from the first <h1> (422), a retired status while a current hub links the page
 * (409), a new hub link to a retired page (409), a repo path the code repo lacks (422) and a dropped last_verified (422),
 * and fill an `updated` the write leaves out. Each write runs commitPage in a child node over a content root and a code
 * repo the test builds, so no live page decides a result and no test writes live wiki content. Until 12-01 these cases
 * called the live wiki, wrote apps/llm-wiki/index.html there, and needed apps/crawler-v2/index.html to stay superseded.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertFixtureRepo, fixtureGitEnv } from './test-git-env.mjs';

const ENGINE = fileURLToPath(new URL('../src/lib/server', import.meta.url));
// The engine runs from apps/wiki, as the service does, and finds its write checks worker there.
const WIKI_DIR = fileURLToPath(new URL('..', import.meta.url));

// wiki-write.ts has a parameter property that node's type stripping refuses, so the child loads the engine through tsx.
const TSX = import.meta.resolve('tsx');
const WRITE = `
const [engine, rawPath, content] = process.argv.slice(1);
const { commitPage } = await import(engine + '/wiki-write.ts');
try {
	const result = await commitPage({ rawPath, content, author: 'page-invariants test' });
	process.stdout.write(JSON.stringify({ status: 200, warnings: result.warnings ?? [] }));
} catch (error) {
	if (typeof error?.status !== 'number') throw error;
	process.stdout.write(JSON.stringify({ status: error.status, error: String(error.message) }));
}
process.exit(0);
`;

const HUB = 'index.html';
// The page under test: a current curated page that the home page links.
const PAGE = 'apps/spec/index.html';
const RETIRED = 'apps/old-spec/index.html';

const page = (meta, body = '') => `<!--wiki ${JSON.stringify(meta)}-->\n<h1>${meta.title}</h1>\n${body}\n`;
const ORIGINAL = page(
	{ title: 'Spec', description: 'the page under test', status: 'current', last_verified: '2026-12-01T00:00Z', updated: '2026-12-01T00:00Z' },
	'<p>The spec page.</p>',
);

/** A content root with a home hub, the page under test and a superseded page, and a code repo with one commit. */
function wiki(t) {
	const root = mkdtempSync(path.join(tmpdir(), 'page-invariants-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (rel, html) => {
		mkdirSync(path.dirname(path.join(root, 'content', rel)), { recursive: true });
		writeFileSync(path.join(root, 'content', rel), html);
	};
	put(HUB, page({ title: 'Home', description: 'home' }, `<a href="${PAGE}">Spec</a>`));
	put(PAGE, ORIGINAL);
	put(RETIRED, page({ title: 'Old spec', description: 'old', status: 'superseded', superseded_by: PAGE, last_verified: '2026-11-01T00:00Z' }));
	const code = path.join(root, 'code');
	mkdirSync(path.join(code, 'scripts'), { recursive: true });
	writeFileSync(path.join(code, 'scripts/deploy.sh'), 'echo deploy\n');
	const env = fixtureGitEnv(code);
	const git = (...args) => execFileSync('git', args, { cwd: code, env });
	git('init', '-q');
	assertFixtureRepo(code, env);
	git('add', '-A');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'code');
	const config = path.join(root, 'wiki.json');
	writeFileSync(config, JSON.stringify({ repos: { fixture: code }, codeRepo: 'fixture', mirrorRepo: null }));
	const read = (rel) => readFileSync(path.join(root, 'content', rel), 'utf8');
	const has = (rel) => existsSync(path.join(root, 'content', rel));
	const write = (rel, html) => {
		const run = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', WRITE, ENGINE, rel, html], {
			cwd: WIKI_DIR,
			encoding: 'utf8',
			env: {
				...process.env,
				WIKI_CONFIG: config,
				WIKI_CONTENT_ROOT: path.join(root, 'content'),
				WIKI_MIRROR_ROOT: root,
				WIKI_AGENTS_ROOT: path.join(root, '.no-mounts'),
			},
		});
		assert.equal(run.status, 0, run.stderr);
		return JSON.parse(run.stdout);
	};
	return { read, has, write };
}

const refused = (answer, status) => assert.equal(answer.status, status, JSON.stringify(answer));

test('a write that changes the meta title and not the first <h1> is refused', (t) => {
	const w = wiki(t);
	const answer = w.write(PAGE, ORIGINAL.replace('"title":"Spec"', '"title":"Spec (test output)"'));
	refused(answer, 422);
	assert.match(answer.error, /first <h1>/, answer.error);
	assert.equal(w.read(PAGE), ORIGINAL, 'a refused write changes no byte');
});

test('a write that changes the first <h1> and not the meta title is refused', (t) => {
	const w = wiki(t);
	refused(w.write(PAGE, ORIGINAL.replace('<h1>Spec</h1>', '<h1>Spec (test output)</h1>')), 422);
	assert.equal(w.read(PAGE), ORIGINAL, 'a refused write changes no byte');
});

for (const status of ['archived', 'retired', 'superseded']) {
	test(`status "${status}" is refused while a current hub links the page, and the error names the hub`, (t) => {
		const w = wiki(t);
		const answer = w.write(PAGE, ORIGINAL.replace('"status":"current"', `"status":"${status}"`));
		refused(answer, 409);
		assert.ok(answer.error.includes(`hub page(s): ${HUB}`), `the error must name the linking hub: ${answer.error}`);
		assert.ok(answer.error.includes('/api/agent/supersede'), `the error must name the supersede route: ${answer.error}`);
		assert.equal(w.read(PAGE), ORIGINAL, 'a refused write changes no byte');
	});
}

test('a write that makes a current hub link a retired page is refused, and the error names the page', (t) => {
	const w = wiki(t);
	const hub = w.read(HUB);
	const linked = hub.replace('</h1>', `</h1>\n<p>The <a href="/page/${RETIRED}">old page</a> holds the history.</p>`);
	const answer = w.write(HUB, linked);
	refused(answer, 409);
	assert.ok(answer.error.includes(RETIRED), `the error must name the retired page: ${answer.error}`);
	assert.equal(w.read(HUB), hub, 'a refused write changes no byte');
	const current = w.write(HUB, hub.replace('</h1>', `</h1>\n<p>The <a href="/page/${PAGE}">spec</a> is current.</p>`));
	assert.equal(current.status, 200, JSON.stringify(current));
});

// The page API runs the page gate rules 3 and 4 (apps/wiki/scripts/page-gate.mjs) that commit.mjs runs.
test('a write that adds a repo path git does not have is refused, and one that git has passes', (t) => {
	const w = wiki(t);
	const dead = '<p>The deploy runs <code>scripts/no-such-deploy-p698.sh</code>.</p>';
	const answer = w.write(PAGE, ORIGINAL.replace('</h1>', `</h1>\n${dead}`));
	refused(answer, 422);
	assert.match(answer.error, /scripts\/no-such-deploy-p698\.sh, which git does not have/, answer.error);
	assert.equal(w.read(PAGE), ORIGINAL, 'a refused write changes no byte');
	const live = w.write(PAGE, ORIGINAL.replace('</h1>', '</h1>\n<p>The deploy runs <code>scripts/deploy.sh</code>.</p>'));
	assert.equal(live.status, 200, JSON.stringify(live));
});

test('a write that drops last_verified is refused, and a new curated page needs one', (t) => {
	const w = wiki(t);
	const answer = w.write(PAGE, ORIGINAL.replace('"last_verified":"2026-12-01T00:00Z",', ''));
	refused(answer, 422);
	assert.match(answer.error, /drops its last_verified/, answer.error);
	assert.equal(w.read(PAGE), ORIGINAL, 'a refused write changes no byte');
	const fresh = 'apps/spec/page-gate-fixture-p698.html';
	const created = w.write(fresh, page({ title: 'Gate fixture', description: 'page gate fixture' }));
	refused(created, 422);
	assert.match(created.error, /new page with no last_verified/, created.error);
	assert.equal(w.has(fresh), false, 'a refused page is never written');
});

test('a write that drops updated leaves the page with one: the old value for a meta-only edit, the write time for a body edit', (t) => {
	// 2026-11-24 02:27Z to 03:00Z: 8 curated rewrites dropped updated and the d4 precheck counted 8 missing_meta items.
	const w = wiki(t);
	const noUpdated = (html) => html.replace(/,?\s*"updated"\s*:\s*"[^"]*"/, '');
	const metaOnly = w.write(PAGE, noUpdated(ORIGINAL).replace('the page under test', 'the page under test, edited'));
	assert.equal(metaOnly.status, 200, JSON.stringify(metaOnly));
	assert.equal(/"updated"\s*:\s*"([^"]*)"/.exec(w.read(PAGE))?.[1], '2026-12-01T00:00Z', 'a meta-only write keeps the old updated');
	const started = Date.now() - 1000;
	const body = w.write(PAGE, noUpdated(w.read(PAGE)).replace('</h1>', '</h1>\n<p>The page API test adds this line.</p>'));
	assert.equal(body.status, 200, JSON.stringify(body));
	assert.ok(body.warnings.some((warning) => warning.includes('the page API set it to')), JSON.stringify(body.warnings));
	const stamped = /"updated"\s*:\s*"([^"]*)"/.exec(w.read(PAGE))?.[1];
	assert.ok(stamped && Date.parse(stamped) >= started, `updated is the write time, got ${stamped}`);
});
