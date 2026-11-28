// The server says which page is open, from the route the request matched, and the browser takes that from the layout's data, so both
// agree at any address the page view is served from. apps/chat serves it at /wiki/<path>, and until 11-29 the layout read the address:
// the server, at /wiki/page/<path>, drew the favorites toggle and the tree's open row, and the browser, at /wiki/<path>, took both out.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openPagePath, PAGE_ROUTE } from '../src/lib/open-page.mjs';

test('the open page is the page route\'s slug', () => {
	assert.equal(openPagePath({ route: { id: PAGE_ROUTE }, params: { slug: 'domains/devops/sw-factory/design/daily-duties-shape.html' } }), 'domains/devops/sw-factory/design/daily-duties-shape.html');
});

test('any other route, and an address no route matched, show no page', () => {
	assert.equal(openPagePath({ route: { id: '/edit/[...slug]' }, params: { slug: 'page/x.html' } }), '');
	assert.equal(openPagePath({ route: { id: null }, params: {} }), '');
});

test('the layout\'s load hands the open page to the browser, and neither the layout nor the error page reads it from the address', () => {
	const read = (file) => readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8');
	assert.match(read('+layout.server.ts'), /openPath = openPagePath\(\{ route, params \}\)/);
	assert.match(read('+layout.server.ts'), /return \{[^}]*\bopenPath\b[^}]*\}/);
	for (const file of ['+layout.svelte', '+error.svelte', '+layout.server.ts']) assert.doesNotMatch(read(file), /pathname\.(startsWith|slice)\(`\$\{base\}\/page\//, file);
	assert.match(read('+layout.svelte'), /data\.openPath/);
	assert.match(read('+error.svelte'), /openPath/);
});
