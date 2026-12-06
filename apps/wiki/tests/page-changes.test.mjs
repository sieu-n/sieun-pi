import './no-wiki-config.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
	assert.match(quiet, /Commits touched these refs and nothing the page states, or for a whole file only comments: src\/gate\.ts::admit, src\/gate\.ts/);

	code_.write('src/gate.ts', code(20, 'a comment only'));
	const sha = code_.commit('2026-11-30T10:20:00Z', 'raise the gate to 20').slice(0, 10);
	tools.write('src/run.sh', 'echo admitLimit two\n');
	const toolSha = tools.commit('2026-11-30T10:30:00Z', 'run two').slice(0, 10);
	const behind = pageChanges(input);
	assert.match(behind, new RegExp(`3 of 3 refs changed what the page states, or for a whole-file or folder ref its code\\. Name these shas in the write summary: ${sha}, ${toolSha}\\.`));
	assert.match(behind, new RegExp(`## src/gate\\.ts::admit\\n\\n- ${sha} 2026-11-30T10:20Z: raise the gate to 20\\n- 1 more commit\\(s\\) touched the file and nothing the page states\\.\\n\\n\`\`\`diff\\n@@`));
	assert.match(behind, /-  return n < 10;\n\+  return n < 20;/);
	// 2026-12-03: auto-sns-agent 9177aafa8d rewrote the deadline verdict of apps/crawler-v3/src/http/routes/crawl.py, which made
	// two rows of apps/crawler-v3/architecture/crawl-door.html wrong, and this listed the whole-file ref as touching nothing the
	// page states, because no changed line held a `<code>` word of the page.
	assert.match(
		behind,
		new RegExp(`## src/gate\\.ts\\n\\n- ${sha} 2026-11-30T10:20Z: raise the gate to 20\\n- 1 more commit\\(s\\) touched only comments\\.\\n\\n\`\`\`diff\\n[\\s\\S]*-  return n < 10;\\n\\+  return n < 20;`),
		'a whole-file ref shows every commit that changed its code, with the diff',
	);
	assert.doesNotMatch(behind, /Commits touched these refs/);
	assert.match(behind, /## tools:src\/run\.sh[\s\S]*-echo one\n\+echo admitLimit two/);
	assert.match(behind, /Read at 2026-11-30T12:00:00Z: stamp last_verified with this time/);
	assert.match(behind, new RegExp(`auto-sns-agent HEAD [0-9a-f]{40}`));
});

// 2026-12-02: auto-sns-agent 1fd7b692e0 added `"customer-mail"` to `INTEGRATIONS` in apps/vent/src/vent/tables/integrations.py,
// which made the row "every other integration, not billed" of domains/architecture/outside-calls/attribution.html wrong, and
// page-changes.mjs listed the ref as touching nothing the page states, since the page names other keys and the rule followed
// only their entries.
const table = (rows) => `export const INTEGRATIONS = {\n${rows.map((row) => `  '${row}': { billed: ${row === 'gemini-llm'} },`).join('\n')}\n};\n`;
const tablePage = (others) =>
	`<!--wiki ${JSON.stringify({ title: 't', last_verified: '2026-11-30T10:05:00Z', source_refs: ['src/table.ts::INTEGRATIONS'] })}-->\n` +
	'<h1>t</h1>\n<table>\n<tr><td><code>gemini-llm</code></td><td>billed</td></tr>\n' +
	(others ? '<tr><td>every other integration</td><td>not billed</td></tr>\n' : '') +
	'</table>\n';

test('a row added to a table the page names a key of is behind only when the page states a fact about the other rows', (t) => {
	const code_ = pageRepo(t, 'page-changes-table-');
	code_.init();
	code_.write('src/table.ts', table(['gemini-llm', 'cold-mail']));
	code_.commit('2026-11-30T10:00:00Z', 'table');
	code_.write('src/table.ts', table(['gemini-llm', 'cold-mail', 'customer-mail']));
	const sha = code_.commit('2026-11-30T10:20:00Z', 'add customer-mail').slice(0, 10);
	const input = (others) => ({
		page: 'apps/t.html',
		html: tablePage(others),
		repos: new Map([['auto-sns-agent', code_.dir]]),
		codeRepo: 'auto-sns-agent',
		now: new Date('2026-11-30T12:00:00Z'),
	});

	const behind = pageChanges(input(true));
	assert.match(behind, new RegExp(`1 of 1 refs changed what the page states, or for a whole-file or folder ref its code\\. Name these shas in the write summary: ${sha}\\.`));
	assert.match(behind, /\+  'customer-mail': \{ billed: false \},/);
	assert.match(pageChanges(input(false)), /Commits touched these refs and nothing the page states, or for a whole file only comments: src\/table\.ts::INTEGRATIONS/);
});

// 2026-12-03: auto-sns-agent f73a96ecd8 landed on staging as d942900e9b at 15:27Z, and three wiki dream writers at 15:50Z wrote
// "not on staging yet" on their pages from this report, because a land is a new commit with one parent, so a landed dev commit is
// no ancestor of origin/staging.
test('a dev commit that a staging land carries reads as on origin/staging via that land', (t) => {
	const code_ = pageRepo(t, 'page-changes-land-');
	code_.init();
	code_.write('src/gate.ts', code(10, 'first'));
	const base = code_.commit('2026-11-30T10:00:00Z', 'gate');
	code_.write('src/gate.ts', code(20, 'first'));
	const landed = code_.commit('2026-11-30T10:20:00Z', 'raise the gate to 20');
	const git = (...args) => execFileSync('git', args, { cwd: code_.dir, env: code_.env }).toString().trim();
	const land = git('commit-tree', 'HEAD^{tree}', '-p', base, '-m', `land: dev/sieun ${landed.slice(0, 10)}\n\nLand-From: dev/sieun ${landed}`);
	git('update-ref', 'refs/remotes/origin/staging', land);
	code_.write('src/gate.ts', code(30, 'first'));
	const later = code_.commit('2026-11-30T10:40:00Z', 'raise the gate to 30');
	const out = pageChanges({ page: 'apps/t.html', html: page('2026-11-30T10:05:00Z'), repos: new Map([['auto-sns-agent', code_.dir]]), codeRepo: 'auto-sns-agent' });
	assert.match(out, new RegExp(`- ${landed.slice(0, 10)} 2026-11-30T10:20Z, on origin/staging via land ${land.slice(0, 10)}: raise the gate to 20`));
	assert.match(out, new RegExp(`- ${later.slice(0, 10)} 2026-11-30T10:40Z, not on origin/staging yet: raise the gate to 30`));
});

// 2026-12-05: auto-sns-agent d26c11228d added billStop to convex/apiPortal/keyRefs.ts after apps/api-portal/platform/billing.html
// was checked, and the page already cited convex/apiPortal/keyRefs.ts::billStop. This listed the ref as touching nothing the page
// states, because the rule read no definition before the commit as no change, while the stale report flags it.
test('a commit that adds a definition the page cites changes what the page states', (t) => {
	const code_ = pageRepo(t, 'page-changes-added-');
	code_.init();
	code_.write('src/keys.ts', 'export function rowStop(row) {\n  return row.revoked;\n}\n');
	code_.commit('2026-11-30T10:00:00Z', 'rowStop');
	const html =
		`<!--wiki ${JSON.stringify({ title: 't', last_verified: '2026-11-30T10:05:00Z', source_refs: ['src/keys.ts::billStop'] })}-->\n` +
		'<h1>t</h1>\n<p>Only dataset walks stop on a revoked key, see <code>billStop</code>.</p>\n';
	code_.write('src/keys.ts', 'export function billStop(job) {\n  return job.key.revoked || job.member.left;\n}\n');
	const sha = code_.commit('2026-11-30T10:20:00Z', 'one billStop for every job kind').slice(0, 10);
	const out = pageChanges({ page: 'apps/t.html', html, repos: new Map([['auto-sns-agent', code_.dir]]), codeRepo: 'auto-sns-agent' });
	assert.match(out, new RegExp(`1 of 1 refs changed what the page states[^\\n]*: ${sha}\\.`));
	assert.match(out, /## src\/keys\.ts::billStop[\s\S]*\+export function billStop\(job\) \{/);
	assert.doesNotMatch(out, /Commits touched these refs/);
});

// 2026-12-05: commit.mjs wrote auto-sns-agent 14ce15357b's README Checks edit into the checkout and moved dev/sieun at 23:55:38Z,
// 26 s after a wiki dream writer ran this on apps/crawler-v3/crm-jobs.html. The report listed apps/crm-jobs/README.md::Checks as
// touching nothing the page states and named the README only as a file with uncommitted changes, so the writer stamped the page
// and learned of the change from the write warning.
test('an uncommitted change inside a cited Markdown section is named with its ref', (t) => {
	const code_ = pageRepo(t, 'page-changes-pending-');
	code_.init();
	const readme = (checks) => `# jobs\n\n## Passes\n\nThe runner scans the queue.\n\n## Checks\n\n\`\`\`bash\n${checks}\n\`\`\`\n`;
	code_.write('README.md', readme('uv run ruff check <file>'));
	code_.commit('2026-11-30T10:00:00Z', 'readme');
	const html =
		`<!--wiki ${JSON.stringify({ title: 't', last_verified: '2026-11-30T10:05:00Z', source_refs: ['README.md::Passes', 'README.md::Checks'] })}-->\n` +
		'<h1>t</h1>\n<p>The runner scans the queue.</p>\n<pre><code>uv run ruff check &lt;file&gt;\n</code></pre>\n';
	const input = { page: 'apps/t.html', html, repos: new Map([['auto-sns-agent', code_.dir]]), codeRepo: 'auto-sns-agent' };
	assert.match(pageChanges(input), /Unchanged since the check: README\.md::Passes, README\.md::Checks/);

	code_.write('README.md', readme('uv run ruff check <file>\nuv run ruff format --check <file>'));
	const pending = pageChanges(input);
	assert.match(pending, /Uncommitted changes in the checkout change what the page states through these refs[^\n]*: README\.md::Checks\./);
	assert.match(pending, /Unchanged since the check: README\.md::Passes\n/);

	const sha = code_.commit('2026-11-30T10:20:00Z', 'Checks lists the format check').slice(0, 10);
	const landed = pageChanges(input);
	assert.match(landed, new RegExp(`## README\\.md::Checks\\n\\n- ${sha} 2026-11-30T10:20Z: Checks lists the format check`));
	assert.doesNotMatch(landed, /Uncommitted changes/);
});
