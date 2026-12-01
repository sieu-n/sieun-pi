import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/wiki-health.mjs');

// 2026-12-01: 18 wiki page writers ran wiki-health at once, each snapshot held 7.4 GB of the content root's agents/ folder, and the
// /tmp tmpfs of us-metal02 reached 78 GB until rsync failed with "Disk quota exceeded". A run that a signal ends must leave no
// snapshot behind either, because Node's default SIGTERM action skips every finally.
function fixture(t) {
	const base = mkdtempSync(path.join(tmpdir(), 'wh-signal-'));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const content = path.join(base, 'content');
	const repo = path.join(base, 'repo');
	const temp = path.join(base, 'temp');
	const put = (rel, text) => {
		mkdirSync(path.dirname(path.join(content, rel)), { recursive: true });
		writeFileSync(path.join(content, rel), text);
	};
	put('index.html', '<!--wiki {"title":"Home"}-->\n<h1>Home</h1>\n<a href="/page/apps/a.html">a</a>\n');
	put('apps/a.html', '<!--wiki {"title":"A","description":"d","kind":"reference"}-->\n<h1>A</h1>\n');
	for (const space of ['domains', 'projects', 'experiments']) mkdirSync(path.join(content, space));
	put('agents/old/jobs/log.html', '<h1>log</h1>\n');
	mkdirSync(repo);
	mkdirSync(temp);
	const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
	git('init', '-q');
	git('commit', '-q', '--allow-empty', '-m', 'root');
	const config = path.join(base, 'wiki.json');
	writeFileSync(config, JSON.stringify({ contentRoot: content, mounts: {}, repos: { 'auto-sns-agent': repo }, codeRepo: 'auto-sns-agent' }));
	const leftovers = () => readdirSync(temp).filter((name) => name.startsWith('wiki-health-'));
	const start = () => {
		const child = spawn(process.execPath, [SCRIPT], { env: { ...process.env, WIKI_CONFIG: config, TMPDIR: temp }, stdio: ['ignore', 'pipe', 'pipe'] });
		let out = '';
		child.stdout.on('data', (chunk) => (out += chunk));
		const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, out })));
		return { child, exited };
	};
	const snapshotMade = () =>
		new Promise((resolve) => {
			const timer = setInterval(() => {
				const made = leftovers().filter((name) => !name.startsWith('wiki-health-prose-'));
				if (made.length) {
					clearInterval(timer);
					resolve(made);
				}
			}, 2);
		});
	return { leftovers, start, snapshotMade };
}

test('a finished wiki-health run leaves no snapshot', async (t) => {
	const { leftovers, start } = fixture(t);
	const { code, out } = await start().exited;
	assert.equal(code, 0);
	assert.ok(JSON.parse(out).curatedPages >= 1);
	assert.deepEqual(leftovers(), []);
});

test('a wiki-health run ended by SIGTERM removes its snapshot', async (t) => {
	const { leftovers, start, snapshotMade } = fixture(t);
	const run = start();
	await snapshotMade();
	run.child.kill('SIGTERM');
	// The listener runs once the sync step that holds the event loop returns, so the run may still finish its report.
	await run.exited;
	assert.deepEqual(leftovers(), []);
});

test('the next wiki-health run removes the snapshot of a run that SIGKILL ended', async (t) => {
	const { leftovers, start, snapshotMade } = fixture(t);
	const killed = start();
	const [made] = await snapshotMade();
	killed.child.kill('SIGKILL');
	await killed.exited;
	assert.ok(leftovers().includes(made), 'SIGKILL skips every handler');
	const { code } = await start().exited;
	assert.equal(code, 0);
	assert.deepEqual(leftovers(), []);
});
