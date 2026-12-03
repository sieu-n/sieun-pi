/**
 * Every wiki write that adds a strong token shape answers 422 naming the line and rule, and changes no byte: a page POST and
 * PATCH, a session log event and a data-file upload. The fake key is built at run time, so this file passes the secrets job.
 * On 12-03 a scan of sessions/ found 191 files with a strong token shape. betterleaks, the page scan then, passed a
 * Clerk secret key inside <pre>, and session events and uploads had no scan at all.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { wikiBase } from './wiki-base.mjs';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const FAKE_KEY = ['sk', '_live_', ...Array.from({ length: 31 }, () => ALNUM[randomInt(ALNUM.length)]), '7'].join('');
const LEAK = `<pre>${FAKE_KEY}</pre>\n`;
const PAGE =
	'<!--wiki {"title":"Secret gate fixture","description":"secret gate fixture"} -->\n<h1>Secret gate fixture</h1>\n';

let BASE = '';
let folder = '';

const send = (method, route, body) =>
	fetch(`${BASE}${route}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const raw = (p) => fetch(`${BASE}/raw/${p}`).then((r) => r.text());

before(async () => {
	BASE = (await wikiBase()) ?? '';
	const opened = await send('POST', '/api/agent/sessions', {
		slug: `page-secret-gate-${Date.now().toString(36)}`,
		goal: 'Automated fixture workspace for the page secret gate test run.',
		apps: ['llm-wiki'],
		tags: ['test-fixture'],
	}).then((r) => r.json());
	folder = String(opened.id ?? '');
	assert.ok(folder, `fixture session must open: ${JSON.stringify(opened).slice(0, 200)}`);
	assert.equal((await send('POST', '/api/agent/page', { path: `${folder}/notes.html`, content: PAGE })).status, 201);
});

after(async () => {
	if (!folder) return;
	await send('POST', `/api/agent/sessions/${folder}/close`, {
		outcome: 'automated page secret gate fixtures',
		no_durable_knowledge: true,
	}).catch(() => {});
});

async function assertRefused(res, line) {
	const text = await res.text();
	assert.equal(res.status, 422, text);
	assert.ok(!text.includes(FAKE_KEY), 'the refusal never prints the key');
	const body = JSON.parse(text);
	assert.match(body.error, new RegExp(`token check: .*line ${line} stripe-or-clerk-secret-key.*Replace each value with the name of the variable`), body.error);
	assert.deepEqual(body.findings, [{ line, rule: 'stripe-or-clerk-secret-key' }]);
}

test('a POST whose content adds a token answers 422 with the line and rule', async () => {
	await assertRefused(await send('POST', '/api/agent/page', { path: `${folder}/notes.html`, content: PAGE + LEAK }), 3);
	assert.equal(await raw(`${folder}/notes.html`), PAGE, 'a refused write changes no byte');
});

test('a PATCH that adds a token answers 422 with the line and rule', async () => {
	const edits = [{ old_string: '</h1>\n', new_string: `</h1>\n${LEAK}` }];
	await assertRefused(await send('PATCH', '/api/agent/page', { path: `${folder}/notes.html`, edits }), 3);
	assert.equal(await raw(`${folder}/notes.html`), PAGE, 'a refused write changes no byte');
});

test('the same page with the variable name in place of the token saves', async () => {
	const res = await send('POST', '/api/agent/page', { path: `${folder}/notes.html`, content: `${PAGE}<pre>$CLERK_SECRET_KEY</pre>\n` });
	assert.equal(res.status, 201, await res.text());
});

test('a session log event that adds a token answers 422, though the log skips the prose lint', async () => {
	const log = await raw(`${folder}/index.html`);
	const res = await send('POST', `/api/agent/sessions/${folder}/events`, { summary: 'fixture event', html: LEAK });
	assert.equal(res.status, 422, await res.clone().text());
	assert.ok(!(await res.text()).includes(FAKE_KEY));
	assert.equal(await raw(`${folder}/index.html`), log, 'a refused event changes no byte of the log');
});

test('a data file upload that holds a token answers 422, and a clean one saves', async () => {
	const upload = (name, text) => {
		const form = new FormData();
		form.set('path', `${folder}/${name}`);
		form.set('file', new Blob([text], { type: 'text/plain' }), name);
		return fetch(`${BASE}/api/agent/assets`, { method: 'POST', body: form });
	};
	const refused = await upload('env.txt', `HOME=/home/x\n${FAKE_KEY}\n`);
	await assertRefused(refused, 2);
	assert.equal((await fetch(`${BASE}/raw/${folder}/env.txt`)).status, 404, 'a refused upload writes no file');
	const saved = await upload('env.txt', 'HOME=/home/x\nCLERK_SECRET_KEY=$CLERK_SECRET_KEY\n');
	assert.equal(saved.status, 201, await saved.text());
});
