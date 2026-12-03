/**
 * The wiki's token list refuses strong shapes and passes loose ones. Every token here is built at run time from random
 * characters, so this file holds no token-shaped literal for a secret scanner to flag. On 12-03 a scan of sessions/ found
 * 191 files with a strong token shape, and betterleaks, the write path's scan then, found 5 of 12 fake tokens inside <pre>.
 */
import './no-wiki-config.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { addedStrongTokens, findStrongTokens, maskStrongTokens, strongTokenRefusal } from '../src/lib/strong-tokens.mjs';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEX = '0123456789abcdef';
// The last character is a digit, because the list passes a value with no digit as a placeholder.
const pick = (n, alphabet = ALNUM) =>
	Array.from({ length: n - 1 }, () => alphabet[randomInt(alphabet.length)]).join('') + [...alphabet.replace(/\D/g, '')][randomInt(alphabet.replace(/\D/g, '').length)];
const join = (...parts) => parts.join('');

const STRONG = {
	'github-token': () => join('gh', 'p_', pick(36)),
	'github-token (oauth)': () => join('gh', 'o_', pick(36)),
	'github-fine-grained-pat': () => join('github', '_pat_', pick(22), '_', pick(59)),
	'slack-token': () => join('xo', 'xb-', pick(12, '0123456789'), '-', pick(13, '0123456789'), '-', pick(24)),
	'stripe-or-clerk-secret-key': () => join('sk', '_live_', pick(32)),
	'stripe-or-clerk-secret-key (test)': () => join('sk', '_test_', pick(40)),
	'anthropic-key': () => join('sk', '-ant-', 'api03-', pick(93, `${ALNUM}_-`)),
	'openai-key': () => join('sk', '-proj-', pick(60, `${ALNUM}_-`)),
	'langfuse-secret-key': () => join('sk', '-lf-', pick(8, HEX), '-', pick(4, HEX), '-', pick(4, HEX), '-', pick(4, HEX), '-', pick(12, HEX)),
	'linear-api-key': () => join('lin', '_api_', pick(40)),
	'grafana-service-account-token': () => join('gl', 'sa_', pick(32), '_', pick(8, HEX)),
	'aws-access-key-id': () => join('AK', 'IA', pick(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')),
	'google-api-key': () => join('AI', 'za', pick(35, `${ALNUM}_-`)),
	'private-key': () => join('-----BEGIN ', 'RSA PRIVATE KEY-----\n', pick(64), '\n', pick(64), '\n-----END ', 'RSA PRIVATE KEY-----'),
	'env-secret-line': () => join('export MY_SERVICE', '_TOKEN=', pick(40)),
};

const ruleOf = (name) => name.replace(/ \(.*\)$/, '');

for (const [name, make] of Object.entries(STRONG)) {
	test(`${name} is refused in prose, in <pre> and in a code line`, () => {
		const value = make();
		for (const page of [`<p>use ${value} here</p>`, `<pre>${value}</pre>`, `<p>a</p>\n<code>${value}</code>`]) {
			const found = findStrongTokens(page);
			assert.deepEqual(
				found.map((f) => f.rule),
				[ruleOf(name)],
				page.replace(value, '<value>'),
			);
			assert.ok(!JSON.stringify(found).includes(value), 'a finding never holds the value');
		}
	});
}

const LOOSE = {
	'sk slugs in prose': 'the sk-v1 model and the sk-a-thing-like-this-one-2024 slug',
	'a generic sk- string': join('sk', '-', pick(40)),
	'a commit hash': `commit ${pick(40, HEX)}`,
	'a uuid': `id ${pick(8, HEX)}-${pick(4, HEX)}-${pick(4, HEX)}-${pick(4, HEX)}-${pick(12, HEX)}`,
	'a json key pair': `{"api_key": "${pick(32)}", "token": "${pick(40)}"}`,
	'a placeholder token': join('GITHUB_TOKEN=gh', 'p_', 'x'.repeat(36)),
	'a too-short test fake': join('gh', 'o_FAKE', pick(30)),
	'an env reference': 'GITHUB_TOKEN=${GITHUB_TOKEN}',
	'an env path': 'GOOGLE_KEY_FILE=/home/sieun/.config/key-2024.json',
	'a public env key': join('CLERK_PUBLISHABLE_KEY=pk', '_live_', pick(30)),
	'an encrypted env value': `API_KEY="encrypted:${pick(60)}"`,
	'a code constant with spaces': `CAP_KEY = "crawler.engage.caps_v1_${pick(8, HEX)}"`,
	'a masked env value': `RESEND_API_KEY=re_${pick(20)}…`,
};

for (const [name, text] of Object.entries(LOOSE)) {
	test(`${name} passes`, () => {
		assert.deepEqual(findStrongTokens(text), []);
	});
}

test('a write is refused only for a token the page did not hold, with line and rule and no value', () => {
	const old = STRONG['github-token']();
	const added = STRONG['slack-token']();
	const before = `<h1>Page</h1>\n<p>${old}</p>\n`;
	assert.deepEqual(addedStrongTokens(before, `${before}<p>more prose</p>\n`), [], 'an old token keeps the page editable');
	const found = addedStrongTokens(before, `${before}<p>more</p>\n<pre>${added}</pre>\n`);
	assert.deepEqual(found, [{ line: 4, rule: 'slack-token' }]);
	const text = strongTokenRefusal(found);
	assert.match(text, /line 4 slack-token/);
	assert.match(text, /Replace each value with the name of the variable/);
	assert.ok(!text.includes(added));
});

test('a mask keeps the length, hides every value and leaves nothing the check finds again', () => {
	const values = Object.values(STRONG).map((make) => make());
	const text = values.map((v) => `<pre>${v}</pre>`).join('\n');
	const masked = maskStrongTokens(text);
	assert.equal(masked.findings.length, values.length);
	assert.equal(masked.text.length, text.length);
	for (const v of values) assert.ok(!masked.text.includes(v));
	assert.deepEqual(findStrongTokens(masked.text), []);
});

// devops guy, 12-03: a presigned S3 URL writes X-Amz-Credential%3D before the key id, and `\b` fails between `D` and `A`.
for (const name of ['aws-access-key-id', 'github-token', 'slack-token']) {
	for (const escape of ['%3D', '%22', '%2C']) {
		test(`${name} after ${escape} in a URL is refused and masked`, () => {
			const value = STRONG[name]();
			const page = `<p>a</p>\n<pre>https://b.s3.amazonaws.com/k?X-Amz-Credential${escape}${value}%2F20251201%2Fus-east-1&amp;x=1</pre>`;
			const found = findStrongTokens(page);
			assert.deepEqual(found, [{ line: 2, rule: name }]);
			const masked = maskStrongTokens(page);
			assert.equal(masked.text.length, page.length);
			assert.ok(!masked.text.includes(value));
			assert.ok(masked.text.includes(`${escape}${value.slice(0, 4)}*`), 'the escape and the first 4 characters stay');
			assert.deepEqual(findStrongTokens(masked.text), []);
		});
	}
}

for (const before of ['%0A', '%22', '%20export%20']) {
	test(`an env line written as NAME%3Dvalue after ${before} is refused and masked`, () => {
		const secret = pick(40);
		const page = `line one\nline two\nbody=${before}MY_SERVICE_TOKEN%3D${secret.slice(0, 20)}%2F${secret.slice(20)}%22`;
		assert.deepEqual(findStrongTokens(page), [{ line: 3, rule: 'env-secret-line' }]);
		const masked = maskStrongTokens(page);
		assert.equal(masked.text.length, page.length);
		assert.ok(masked.text.includes('MY_SERVICE_TOKEN%3D*'), 'the name and its escaped = stay');
		assert.ok(!masked.text.includes(secret.slice(0, 20)) && !masked.text.includes(secret.slice(20)));
		assert.deepEqual(findStrongTokens(masked.text), []);
	});
}

test('URL-encoded prose and ids pass', () => {
	const text = [
		`https://example.com/search?q%3Dsk-v1%20model%2C%22hello%22&id%3D${pick(40, HEX)}`,
		`%0AGITHUB_TOKEN%3D%24%7BGITHUB_TOKEN%7D%0A`,
		`X-Amz-Credential%3DAKIA${'X'.repeat(16)}%2F20251201`,
	].join('\n');
	assert.deepEqual(findStrongTokens(text), []);
	assert.equal(maskStrongTokens(text).text, text);
});
