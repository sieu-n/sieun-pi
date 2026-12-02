import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// 2026-12-02: POST /api/agent/activity answered 403 "skill activity ingestion is local-only" to every read-skill view since
// 11-03, because its guard read Vite's `dev`, which the adapter-node build the box runs (node server.mjs) always sets false.
// The other write routes check EDITABLE (dev or WIKI_EDITABLE=true), which the box's wiki service sets.
const FILE = 'src/lib/server/agent-api.ts';
const source = readFileSync(new URL(`../${FILE}`, import.meta.url), 'utf8');

test('the skill view route is guarded by EDITABLE, not by the dev flag a built server never sets', () => {
	const start = source.indexOf('async function recordSkillRead(');
	assert.ok(start >= 0, `${FILE} has no recordSkillRead`);
	const guard = source.slice(start).split('\n')[1].trim();
	assert.equal(guard, "if (!EDITABLE) return fail('skill activity ingestion is local-only', 403);", `${FILE} recordSkillRead guard: ${guard}`);
	assert.match(source, /const EDITABLE = dev \|\| env\.WIKI_EDITABLE === 'true';/, `${FILE} no longer defines EDITABLE as dev or WIKI_EDITABLE`);
});
