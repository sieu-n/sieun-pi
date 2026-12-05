/**
 * pathTokens gives the tokens the old file-move regex gave, in time that grows with the text. On 2026-12-05 the old regex took
 * minutes on pages with inline base64 screenshots and stalled every wiki request (src/lib/path-tokens.mjs).
 */
import './no-wiki-config.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt } from 'node:crypto';
import { pathTokens } from '../src/lib/path-tokens.mjs';

const OLD = /[\w./%~@+-]*\.[A-Za-z][\w]*/g;
const ALPHABET = 'ab1_./%~@+-" =<>';

test('pathTokens gives the old regex tokens', () => {
	for (const text of ['<img src="../run/chart.png">', '<a href="/raw/ev/run.txt?x=1">', 'a.png-b', 'x.1.y', '.a', 'a..b.c_d-e', 'no dots here']) {
		assert.deepEqual(pathTokens(text), [...text.matchAll(OLD)].map(([token]) => token), text);
	}
	for (let i = 0; i < 20000; i++) {
		const text = Array.from({ length: randomInt(1, 24) }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
		assert.deepEqual(pathTokens(text), [...text.matchAll(OLD)].map(([token]) => token), text);
	}
});

test('a tag with a 300 KB base64 image gives only its file name', () => {
	const body = Array.from({ length: 300_000 }, (_, i) => 'Aa0+/'[i % 5]).join('');
	assert.deepEqual(pathTokens(`<img src="data:image/webp;base64,${body}" alt="shot.png">`), ['shot.png']);
});
