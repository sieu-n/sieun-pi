/**
 * A curated page write whose <!--wiki {json}--> front matter names one top-level key twice answers 422 with the key, and
 * a clean page saves. On 2026-12-01 apps/search/chat-operator.html held two `last_verified` keys: v110 moved the first, the
 * stale engine read the second, and the page kept reading stale. The writes run in a child node over a content root the
 * test builds, like identical-write.test.mjs.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../src/lib/server', import.meta.url));
// The engine runs from apps/wiki, as the service does, and finds its write checks worker there.
const WIKI_DIR = fileURLToPath(new URL('..', import.meta.url));
const TSX = import.meta.resolve('tsx');
const WRITE = `
const [engine, rawPath, content] = process.argv.slice(1);
const { commitPage } = await import(engine + '/wiki-write.ts');
try {
	const r = await commitPage({ rawPath, content, author: 'duplicate-meta-key test' });
	process.stdout.write(JSON.stringify({ version: r.version, changed: r.changed }));
} catch (error) {
	process.stdout.write(JSON.stringify({ status: error.status, message: error.message }));
}
process.exit(0);
`;

const META = '"title": "Operator", "description": "Operator fixture", "last_verified": "2026-12-01T00:10Z"';
const page = (meta) => `<!--wiki {${meta}}-->\n<h1>Operator</h1>\n<p>The page has one line.</p>\n`;

function write(t, rel, content) {
	const root = mkdtempSync(path.join(tmpdir(), 'duplicate-meta-key-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(path.join(root, 'content'), { recursive: true });
	writeFileSync(path.join(root, 'content', 'index.html'), `<!--wiki {"title": "Home"}-->\n<h1>Home</h1>\n<a href="${rel}">Page</a>\n`);
	const run = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', WRITE, ENGINE, rel, content], {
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

test('a curated page whose front matter names last_verified twice is refused with 422 naming the key', (t) => {
	const answer = write(t, 'apps/search/chat-operator.html', page(`${META}, "updated": "2026-12-01T00:10Z", "last_verified": "2026-11-24"`));
	assert.equal(answer.status, 422);
	assert.match(answer.message, /"last_verified" more than once/);
});

test('a key repeated inside a nested value is no top-level duplicate, and the clean page saves', (t) => {
	const answer = write(t, 'apps/search/chat-operator.html', page(`${META}, "source_refs": [{"path": "a.ts"}, {"path": "b.ts"}]`));
	assert.equal(answer.changed, true, answer.message);
	assert.equal(answer.version, 1);
});
