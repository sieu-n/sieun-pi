/**
 * A page write that makes a current hub link a retired page answers 409 and names that page, and the hub keeps its bytes.
 * The write runs in a child node over a content root the test builds, so no live page decides the result. Until 12-01 this
 * case called the live wiki and needed apps/crawler-v2/index.html to stay superseded, and it failed once that page lost its
 * status.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../src/lib/server', import.meta.url));
// The engine runs from apps/wiki, as the service does, and finds its write checks worker there.
const WIKI_DIR = fileURLToPath(new URL('..', import.meta.url));

// wiki-write.ts has a parameter property that node's type stripping refuses, so the child loads the engine through tsx.
const TSX = import.meta.resolve('tsx');
const WRITE = `
const [engine, rawPath, content] = process.argv.slice(1);
const { commitPage } = await import(engine + '/wiki-write.ts');
try {
	await commitPage({ rawPath, content, author: 'retired-hub-link test' });
	process.stdout.write(JSON.stringify({ status: 200 }));
} catch (error) {
	process.stdout.write(JSON.stringify({ status: error.status ?? 500, error: String(error.message ?? error) }));
}
process.exit(0);
`;

const page = (title, body = '', meta = {}) =>
	`<!--wiki ${JSON.stringify({ title, description: `${title} fixture`, last_verified: '2026-12-01T00:00Z', ...meta })}-->\n<h1>${title}</h1>\n${body}\n`;

const HUB = 'apps/index.html';
const RETIRED = 'apps/old-crawler/index.html';
const CURRENT = 'apps/new-crawler/index.html';
const HUB_HTML = page('Apps', '<a href="new-crawler/index.html">New crawler</a>');

function contentRoot(t) {
	const root = mkdtempSync(path.join(tmpdir(), 'retired-hub-link-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const put = (rel, html) => {
		mkdirSync(path.dirname(path.join(root, 'content', rel)), { recursive: true });
		writeFileSync(path.join(root, 'content', rel), html);
	};
	put('index.html', page('Home', '<a href="apps/index.html">Apps</a>'));
	put(HUB, HUB_HTML);
	put(CURRENT, page('New crawler'));
	put(RETIRED, page('Old crawler', '', { status: 'superseded', superseded_by: CURRENT }));
	return { root, read: (rel) => readFileSync(path.join(root, 'content', rel), 'utf8') };
}

function write(root, rel, html) {
	const run = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', WRITE, ENGINE, rel, html], {
		cwd: WIKI_DIR,
		encoding: 'utf8',
		env: {
			...process.env,
			WIKI_CONFIG: path.join(root, 'no-config.json'),
			WIKI_CONTENT_ROOT: path.join(root, 'content'),
			WIKI_MIRROR_ROOT: root,
			WIKI_AGENTS_ROOT: path.join(root, '.no-mounts'),
		},
	});
	assert.equal(run.status, 0, run.stderr);
	return JSON.parse(run.stdout);
}

const withLink = (target) => HUB_HTML.replace('</h1>', `</h1>\n<p>The <a href="/page/${target}">crawler page</a> holds the history.</p>`);

test('a write that makes a current hub link a retired page is refused, and the error names the page', (t) => {
	const { root, read } = contentRoot(t);
	const answer = write(root, HUB, withLink(RETIRED));
	assert.equal(answer.status, 409, JSON.stringify(answer));
	assert.ok(answer.error.includes(RETIRED), `the error must name the retired page: ${answer.error}`);
	assert.equal(read(HUB), HUB_HTML, 'a refused write changes no byte');
});

test('the same hub write that links a current page passes', (t) => {
	const { root, read } = contentRoot(t);
	const answer = write(root, HUB, withLink(CURRENT));
	assert.equal(answer.status, 200, JSON.stringify(answer));
	assert.ok(read(HUB).includes(`/page/${CURRENT}`), 'the allowed write lands');
});
