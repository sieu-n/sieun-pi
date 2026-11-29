/**
 * The index hears a folder that appears in or leaves a mount, also when the content root holds a folder of the mount's name
 * (wiki.ts `watchFolder`). apps/chat removes an archived test agent's folder from the `agents` mount with a plain rm, and on
 * 2026-11-29 the live index kept 12 of their job folders: the session list showed them, and close and delete answered 404. The
 * content root's own `agents/` had taken the watch key `agents`, so the mount was never watched. The calls run in a child node
 * process on a real folder with real inotify watches, so the test runs on Linux, where the index watches folder by folder.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../src/lib/server', import.meta.url));
const TSX = import.meta.resolve('tsx');
const CALLS = `
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [engine, agents] = process.argv.slice(1);
const { getWikiIndex } = await import(engine + '/wiki.ts');
const { openSession } = await import(engine + '/wiki-sessions.ts');
const { commitPage } = await import(engine + '/wiki-write.ts');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const under = async (prefix) => (await getWikiIndex()).pages.map((page) => page.path).filter((p) => p.startsWith(prefix)).sort();
const logs = async () => (await getWikiIndex()).sessionLogs.map((page) => page.path);
/** Polls the index, as a reader would, until \`done\` holds or 10 s pass; the watcher's batch lands on the read after its events. */
async function until(read, done) {
	let got = await read();
	for (let i = 0; i < 100 && !done(got); i++) {
		await sleep(100);
		got = await read();
	}
	return got;
}
const out = {};
await getWikiIndex();
const session = await openSession({ slug: 'plan-a-page', goal: 'plan a page', author: 'test', root: 'agents/blind-x/jobs' });
const plan = session.id + '/plan.html';
await commitPage({ rawPath: plan, author: 'test', summary: 'plan', content: '<!--wiki {"title":"Plan","description":"A plan.","kind":"plan","status":"draft"}-->\\n<h1>Plan</h1>\\n<p>One line.</p>\\n' });
out.opened = await until(() => under('agents/blind-x/'), (paths) => paths.length === 2);
out.openedLogs = await logs();
rmSync(path.join(agents, 'blind-x'), { recursive: true, force: true });
out.afterRemove = await until(() => under('agents/blind-x/'), (paths) => paths.length === 0);
out.logsAfterRemove = await logs();
mkdirSync(path.join(agents, 'made-on-disk'), { recursive: true });
writeFileSync(path.join(agents, 'made-on-disk', 'notes.md'), '# Notes\\n\\nOne line.\\n');
out.madeOnDisk = await until(() => under('agents/made-on-disk/'), (paths) => paths.length === 1);
process.stdout.write(JSON.stringify(out));
process.exit(0);
`;

test('a job folder removed from the agents mount leaves the index, with an agents folder in the content root too', { skip: process.platform !== 'linux' }, (t) => {
	const root = mkdtempSync(path.join(tmpdir(), 'mount-watch-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const content = path.join(root, 'content');
	const agents = path.join(root, 'agents');
	// The folder that took the mount's watch key: a work thread wrote its screenshots straight to <content root>/agents/<slug>/work.
	mkdirSync(path.join(content, 'agents/old-agent/work'), { recursive: true });
	writeFileSync(path.join(content, 'agents/old-agent/work/note.md'), '# Note\n');
	writeFileSync(path.join(content, 'index.html'), '<!--wiki {"title":"Home","description":"Home fixture"}-->\n<h1>Home</h1>\n');
	mkdirSync(path.join(agents, 'real-agent'), { recursive: true });
	writeFileSync(path.join(agents, 'real-agent/brief.md'), '# Brief\n');
	const child = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', CALLS, ENGINE, agents], {
		cwd: root,
		encoding: 'utf8',
		env: { ...process.env, WIKI_CONFIG: path.join(root, 'no-config.json'), WIKI_CONTENT_ROOT: content, WIKI_MIRROR_ROOT: root, WIKI_AGENTS_ROOT: agents },
	});
	assert.equal(child.status, 0, child.stderr);
	const out = JSON.parse(child.stdout);
	assert.equal(out.opened.length, 2, 'the log and the plan are indexed while the folder is there');
	assert.equal(out.openedLogs.length, 1);
	assert.deepEqual(out.afterRemove, [], 'no page of the removed folder stays in the index');
	assert.deepEqual(out.logsAfterRemove, [], 'the session list drops the removed job folder');
	assert.deepEqual(out.madeOnDisk, ['agents/made-on-disk/notes.md'], 'a folder made on disk in the mount is indexed');
});
