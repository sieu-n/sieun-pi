/**
 * A file written straight to disk in a wiki folder gets its token-shaped values masked (disk-tokens.ts, called from wiki.ts
 * `readContentChange`). The page API's token check never sees such a write: on 2026-10-14 a job's `ps -E > kernel-env.txt`
 * put a live Linear key into its session folder about 160 times. The calls run in a child node process on a real folder with
 * real inotify watches, so the test runs on Linux, where the index watches folder by folder.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ENGINE = fileURLToPath(new URL('../src/lib/server', import.meta.url));
const TSX = import.meta.resolve('tsx');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** A fresh value of `n` letters and digits that passes the token check's body test, built per run so no real key is in the repo. */
const fake = (n) => {
	const bytes = randomBytes(n);
	const body = Array.from(bytes, (b) => ALNUM[b % ALNUM.length]).join('');
	return `${body.slice(0, n - 2)}7q`;
};

const CALLS = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const [engine, folder, envDump, jsonDump] = process.argv.slice(1);
const { getWikiIndex } = await import(engine + '/wiki.ts');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
await getWikiIndex();
await sleep(1000);
writeFileSync(path.join(folder, 'kernel-env.txt'), envDump);
writeFileSync(path.join(folder, 'data', 'pm2.json'), jsonDump);
const bad = JSON.parse(process.env.FAKE_VALUES);
const read = () => [readFileSync(path.join(folder, 'kernel-env.txt'), 'latin1'), readFileSync(path.join(folder, 'data', 'pm2.json'), 'latin1')];
for (let i = 0; i < 100 && read().some((text) => bad.some((value) => text.includes(value))); i++) {
	await getWikiIndex();
	await sleep(100);
}
const [env, json] = read();
process.stdout.write(JSON.stringify({ env, json, left: bad.filter((value) => env.includes(value) || json.includes(value)).length }));
process.exit(0);
`;

test('a token in a file written straight to a session folder is masked in place', { skip: process.platform !== 'linux' }, (t) => {
	const root = mkdtempSync(path.join(tmpdir(), 'disk-tokens-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const content = path.join(root, 'content');
	const folder = path.join(content, 'sessions/2026/12/03/0000-idle-sessions');
	mkdirSync(path.join(folder, 'data'), { recursive: true });
	writeFileSync(path.join(content, 'index.html'), '<!--wiki {"title":"Home","description":"Home fixture"}-->\n<h1>Home</h1>\n');
	writeFileSync(path.join(folder, 'index.html'), '<!--wiki {"title":"Idle sessions","description":"A session log.","kind":"session-log"}-->\n<h1>Idle sessions</h1>\n');
	const linear = `lin_api_${fake(40)}`;
	const github = `ghp_${fake(36)}`;
	const envLine = (pid) => `${pid} /usr/bin/python rlm.repl HOME=/home/x LINEAR_API_KEY=${linear} GITHUB_TOKEN=${github} RLM_DEPTH=1\n`;
	const envDump = [101, 102, 103].map(envLine).join('');
	const jsonDump = `{"env":{"LINEAR_API_KEY":"${linear}","PATH":"/usr/bin"}}\n`;
	const child = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', CALLS, ENGINE, folder, envDump, jsonDump], {
		cwd: root,
		encoding: 'utf8',
		env: {
			...process.env,
			FAKE_VALUES: JSON.stringify([linear, github]),
			WIKI_CONFIG: path.join(root, 'no-config.json'),
			WIKI_CONTENT_ROOT: content,
			WIKI_MIRROR_ROOT: root,
			WIKI_AGENTS_ROOT: path.join(root, '.no-mounts'),
		},
	});
	assert.equal(child.status, 0, child.stderr);
	const out = JSON.parse(child.stdout);
	assert.equal(out.left, 0, 'no fake token value is left in either file');
	assert.equal(out.env.length, envDump.length, 'the mask keeps the file length, so a writer still appending keeps its offsets');
	assert.equal(out.env.split('\n').length, 4);
	assert.match(out.env, /LINEAR_API_KEY=\S/, 'the variable name stays');
	assert.match(out.env, /HOME=\/home\/x/, 'a value that is no token stays');
	assert.match(out.json, /"PATH":"\/usr\/bin"/);
	assert.match(child.stderr, /token check: masked \d+ token-shaped value\(s\) written straight to sessions\/2026\/12\/03\/0000-idle-sessions\/kernel-env\.txt \(line 1 /);
	assert.ok(![linear, github].some((value) => child.stderr.includes(value)), 'the log names the rule and line, never the value');
});
