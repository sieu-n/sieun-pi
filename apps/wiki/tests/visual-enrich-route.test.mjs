import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// 2026-12-05: auto-sns-agent 9f3f520f8f moved the crawler's stored reads under /api/stored with the handle in the query, and the
// path-key routes such as POST /api/profiles/<username>/visual-enrich go once no caller names them.
test('the visual-enrich playground calls the crawler under /api/stored with the handle in the query', () => {
	const code = readFileSync('src/lib/server/visual-enrich-runs.ts', 'utf8');
	assert.match(code, /\$\{base\}\/api\/stored\/instagram\/profile\/visual-enrich\?handle=\$\{encodeURIComponent\(opts\.username\)\}/);
	assert.doesNotMatch(code, /\/api\/profiles\//);
});
