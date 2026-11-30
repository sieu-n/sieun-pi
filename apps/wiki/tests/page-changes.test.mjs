import './no-wiki-config.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageChanges } from '../scripts/page-changes.mjs';
import { pageRepo } from './page-repo.mjs';

// 2026-12-01: in the 7.6 days to 2026-11-30 14:41Z a Wiki dream writer made 12.4 calls on a page it only stamped and 19.7 on a
// page it rewrote, many of them git log, show and status reads of the refs the stale report flagged. page-changes.mjs prints
// those reads in one command, scoped by the stale report's own rules.
const code = (limit, note) => `export function admit(n) {\n  return n < ${limit};\n}\n\n// ${note}\nexport const OTHER = 1;\n`;
const page = (verified) =>
	`<!--wiki ${JSON.stringify({ title: 't', last_verified: verified, source_refs: ['src/gate.ts::admit', 'src/gate.ts', 'tools:src/run.sh'] })}-->\n` +
	'<h1>t</h1>\n<p>The gate admits a call while <code>n</code> is under 10, see <code>admitLimit</code>.</p>\n';

test('a writer gets the commits and the scoped diff behind its page, and none for a change the page does not state', (t) => {
	const code_ = pageRepo(t, 'page-changes-code-');
	code_.init();
	code_.write('src/gate.ts', code(10, 'first'));
	code_.commit('2026-11-30T10:00:00Z', 'gate');
	const tools = pageRepo(t, 'page-changes-tools-');
	tools.init();
	tools.write('src/run.sh', 'echo one\n');
	tools.commit('2026-11-30T10:00:00Z', 'run');
	const repos = new Map([['auto-sns-agent', code_.dir], ['tools', tools.dir]]);
	const input = { page: 'apps/t.html', html: page('2026-11-30T10:05:00Z'), repos, codeRepo: 'auto-sns-agent', now: new Date('2026-11-30T12:00:00Z') };

	assert.match(pageChanges(input), /No ref changed what the page states since the check/);

	code_.write('src/gate.ts', code(10, 'a comment only'));
	code_.commit('2026-11-30T10:10:00Z', 'comment');
	const quiet = pageChanges(input);
	assert.match(quiet, /No ref changed what the page states/);
	assert.match(quiet, /Commits touched these refs and nothing the page states: src\/gate\.ts::admit, src\/gate\.ts/);

	code_.write('src/gate.ts', code(20, 'a comment only'));
	const sha = code_.commit('2026-11-30T10:20:00Z', 'raise the gate to 20').slice(0, 10);
	tools.write('src/run.sh', 'echo admitLimit two\n');
	const toolSha = tools.commit('2026-11-30T10:30:00Z', 'run two').slice(0, 10);
	const behind = pageChanges(input);
	assert.match(behind, new RegExp(`2 of 3 refs changed what the page states\\. Name these shas in the write summary: ${sha}, ${toolSha}\\.`));
	assert.match(behind, new RegExp(`## src/gate\\.ts::admit\\n\\n- ${sha} 2026-11-30T10:20Z: raise the gate to 20\\n- 1 more commit\\(s\\) touched the file and nothing the page states\\.\\n\\n\`\`\`diff\\n@@`));
	assert.match(behind, /-  return n < 10;\n\+  return n < 20;/);
	assert.match(behind, /Commits touched these refs and nothing the page states: src\/gate\.ts\n/, 'a whole-file ref counts a commit only when a changed line holds a word the page cites');
	assert.match(behind, /## tools:src\/run\.sh[\s\S]*-echo one\n\+echo admitLimit two/);
	assert.match(behind, /Read at 2026-11-30T12:00:00Z: stamp last_verified with this time/);
	assert.match(behind, new RegExp(`auto-sns-agent HEAD [0-9a-f]{40}`));
});
