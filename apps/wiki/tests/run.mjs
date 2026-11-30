// `npm test` and `npm run test:content` for the wiki engine: a file that imports ./wiki-base.mjs calls a wiki server, so it
// runs under test:content; any other file runs under test.
//
// test reads no wiki config: WIKI_CONFIG names a file that does not exist, so a test that builds its own content root or
// repo never reaches the live content. test:content starts the engine from this checkout's source (vite dev) on a free
// loopback port over a content root it makes in a temp dir, hands its address to the tests as WIKI_TEST_BASE, and stops it
// and removes the dir at the end. No test reads or writes the live wiki on :5176 (p1731): until 12-01 these files opened
// session folders there and page-invariants.test.mjs wrote apps/llm-wiki/index.html.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const content = process.argv.includes('--content');
const CALLS_SERVER = /from '\.\/wiki-base\.mjs'/;
const only = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const files = (only.length ? only : readdirSync('tests').filter((name) => name.endsWith('.test.mjs')).map((name) => `tests/${name}`))
	.sort()
	.filter((file) => CALLS_SERVER.test(readFileSync(file, 'utf8')) === content);

const env = { ...process.env };
delete env.WIKI_TEST_BASE;
if (!content) {
	env.WIKI_CONFIG = join(tmpdir(), 'wiki-test-has-no-config.json');
	delete env.WIKI_CONTENT_ROOT;
	delete env.WIKI_AGENTS_ROOT;
}

const run = (childEnv) => {
	const child = spawn(process.execPath, ['--test', '--test-force-exit', '--test-reporter=spec', '--test-timeout=300000', ...files], {
		stdio: 'inherit',
		env: childEnv,
	});
	for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
	return new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 1)));
};

/** A free loopback port: the OS picks one for a listener that closes at once. */
const freePort = () =>
	new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once('error', reject);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});

/** The engine from this checkout's source over a content root in a temp dir, and the address the tests call. */
async function tempServer() {
	const root = mkdtempSync(join(tmpdir(), 'wiki-test-content-'));
	const contentRoot = join(root, 'content');
	mkdirSync(join(contentRoot, 'sessions'), { recursive: true });
	writeFileSync(join(contentRoot, 'index.html'), '<!--wiki {"title":"Test wiki","description":"temp content root"}-->\n<h1>Test wiki</h1>\n');
	const port = await freePort();
	const serverEnv = {
		...process.env,
		WIKI_CONFIG: join(root, 'no-config.json'),
		WIKI_CONTENT_ROOT: contentRoot,
		WIKI_AGENTS_ROOT: join(root, '.no-mounts'),
	};
	const server = spawn(
		process.execPath,
		['node_modules/vite/bin/vite.js', 'dev', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
		{ env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] },
	);
	let log = '';
	server.stdout.on('data', (chunk) => (log += chunk));
	server.stderr.on('data', (chunk) => (log += chunk));
	const base = `http://127.0.0.1:${port}/wiki`;
	const stop = () => {
		server.kill('SIGTERM');
		rmSync(root, { recursive: true, force: true });
	};
	const started = Date.now();
	// 3 cold vite dev starts on us-metal02 on 12-01 answered in 5.9 to 6.2 s, so a server silent for 120 s, 20 times that,
	// is broken, and the run stops with its log instead of hanging.
	const deadline = started + 120_000;
	while (Date.now() < deadline) {
		if (server.exitCode !== null) break;
		const ok = await fetch(`${base}/api/agent/find?glob=*`, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) })
			.then((r) => r.ok)
			.catch(() => false);
		if (ok) return { base, stop, contentRoot, readyMs: Date.now() - started };
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	stop();
	throw new Error(`the test wiki server on ${base} did not answer:\n${log.slice(-2000)}`);
}

let code;
if (content) {
	const server = await tempServer();
	console.log(`test wiki server on ${server.base} over ${server.contentRoot}, ready in ${server.readyMs} ms`);
	try {
		code = await run({ ...env, WIKI_TEST_BASE: server.base });
	} finally {
		server.stop();
	}
} else {
	code = await run(env);
}
process.exit(code);
