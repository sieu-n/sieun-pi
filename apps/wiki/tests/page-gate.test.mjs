import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import './no-wiki-config.mjs';
import { assertFixtureRepo, fixtureGitEnv } from './test-git-env.mjs';
import { pageStackRefusal, pageWriteReasons, pageWriteWarnings, updatedFill } from '../scripts/page-gate.mjs';

const LINT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts/prose-lint.mjs');
const DROPS = 'apps/crawler-v3/tiktok-shop-listing-drops/index.html';
const RISKS = 'apps/crawler-v3/tiktok-shop-risks/index.html';
const html = (meta, body = '', h1 = meta.title) => `<!--wiki ${JSON.stringify(meta)}-->\n<h1>${h1}</h1>\n${body}\n`;
const link = (href) => `<p>The <a href="${href}">listing drops page</a> has the history.</p>`;
const DAY = '2026-10-19';
const drops = (status) => html({ title: 'TikTok Shop listings losing views', description: 'd', status, last_verified: DAY });
const hub = (body) => html({ title: 'crawler-v3', description: 'hub', status: 'current', last_verified: DAY }, body);

test('prose-lint --ratchet-git refuses the 8cec86237b commit and passes once the link is gone', (t) => {
	const repo = mkdtempSync(path.join(tmpdir(), 'page-gate-'));
	t.after(() => rmSync(repo, { recursive: true, force: true }));
	const env = fixtureGitEnv(repo);
	const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
	const write = (rel, text) => {
		const file = path.join(repo, 'apps/llm-wiki/content', rel);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, text);
		return `apps/llm-wiki/content/${rel}`;
	};
	git('init', '-q');
	assertFixtureRepo(repo, env);
	git('add', write(DROPS, drops('archived')));
	git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'drops');
	const head = git('rev-parse', 'HEAD').trim();
	const risks = write(RISKS, hub(link('../tiktok-shop-listing-drops/index.html')));
	const lint = () => spawnSync(process.execPath, [LINT, '--ratchet-git', head, risks], { cwd: repo, env, encoding: 'utf8' });
	const refused = lint();
	assert.equal(refused.status, 1, refused.stdout + refused.stderr);
	assert.match(refused.stdout, /page gate: .*\n.*tiktok-shop-risks\/index\.html: it links the retired page/);
	write(RISKS, hub('<p>The duty owns these risks.</p>'));
	const passed = lint();
	assert.equal(passed.status, 0, passed.stdout + passed.stderr);
});

const RUNBOOK = 'domains/devops/deploy-runbook.html';
const runbook = (meta, body = '') => html({ title: 'Deploy runbook', description: 'd', ...meta }, body);

function codeRepo() {
	const repo = mkdtempSync(path.join(tmpdir(), 'page-gate-refs-'));
	const env = { ...fixtureGitEnv(repo), SIEUN_PI_REPO: path.join(repo, 'no-sieun-pi') };
	const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
	const write = (rel, text) => {
		mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
		writeFileSync(path.join(repo, rel), text);
		return rel;
	};
	const page = (rel, text) => write(`apps/llm-wiki/content/${rel}`, text);
	const commit = (...files) => {
		git('add', ...files);
		git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c');
		return git('rev-parse', 'HEAD');
	};
	git('init', '-q');
	assertFixtureRepo(repo, env);
	return { repo, env, git, write, page, commit };
}

// 2026-11-03: session push-verdict-tail-11-03 checked 4 pages against its revert 1e85d90226 only and set last_verified at
// 08:02Z, which hid 65328f3db6 (07:18Z) and 17778738bc (07:26Z) from the stale report. Rule 7 names the hidden commits in the
// page API answer and lets the write through (c98).
test('the page gate warns on a write whose later last_verified hides a commit the page does not name, and lets it through', (t) => {
	const f = codeRepo();
	t.after(() => rmSync(f.repo, { recursive: true, force: true }));
	const at = (when, ...files) => {
		f.git('add', ...files);
		execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c'], {
			cwd: f.repo,
			env: { ...f.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
		});
		return f.git('rev-parse', 'HEAD');
	};
	const PUSH = 'domains/devops/stability-pipeline/push-ci.html';
	const PLAN = 'scripts/ci/plan.mjs';
	const plan = (shards, legs) => `export function searchE2e() {\n\treturn ${shards};\n}\nexport function searchUnit() {\n\treturn ${legs};\n}\n`;
	const push = (verified, body) =>
		html({ title: 'Push CI', description: 'd', last_verified: verified, source_refs: [`${PLAN}::searchE2e`, `${PLAN}::searchUnit`] }, body);
	const before = push('2026-11-03T07:10Z', '<p>search / e2e runs on one leg, and search unit tests on two.</p>');
	at('2026-11-03T07:00:00Z', f.write(PLAN, plan(1, 2)), f.page(PUSH, before));
	const split = at('2026-11-03T07:18:56Z', f.write(PLAN, plan(2, 2)));
	const revert = at('2026-11-03T07:59:38Z', f.write(PLAN, plan(2, 1)));

	const stamped = push('2026-11-03T08:02Z', '<p>search / e2e runs on one leg, and search unit tests on one again since 1e85d90226.</p>');
	assert.deepEqual(pageWriteReasons(f.repo, PUSH, before, stamped), [], 'rule 7 never refuses');
	const warned = pageWriteWarnings(f.repo, PUSH, before, stamped).join('\n');
	assert.match(
		warned,
		new RegExp(`it moves last_verified from 2026-11-03T07:10Z to 2026-11-03T08:02Z past ${split.slice(0, 10)}, ${revert.slice(0, 10)}, which`),
	);
	const named = push('2026-11-03T08:02Z', `<p>search / e2e runs on two shard legs since ${split.slice(0, 10)}, and search unit tests on one since ${revert.slice(0, 10)}.</p>`);
	assert.deepEqual(pageWriteWarnings(f.repo, PUSH, before, named), [], 'a write that names each commit it checked passes');
	assert.deepEqual(
		pageWriteWarnings(f.repo, PUSH, before, stamped, `wiki-dream: checked ${split.slice(0, 10)} and ${revert.slice(0, 10)}`),
		[],
		'a summary that names each commit counts too',
	);
	assert.deepEqual(pageWriteWarnings(f.repo, PUSH, before, before), [], 'a write that keeps last_verified passes');
	const early = push('2026-11-03T07:15Z', '<p>search / e2e runs on one leg.</p>');
	assert.deepEqual(pageWriteWarnings(f.repo, PUSH, before, early), [], 'a last_verified before the commits hides none');
});

// 2026-11-04: the auto-sns-agent tip held addbbf5329 (13:12:35Z) above afc3ff7332 (13:13:02Z), and `git log --since=13:12:40Z`
// stopped at the first, so a write stamped in that window hid the second from both warnings.
test('the page gate warnings find a commit after last_verified below a commit dated before it', (t) => {
	const f = codeRepo();
	t.after(() => rmSync(f.repo, { recursive: true, force: true }));
	const at = (when, ...files) => {
		f.git('add', ...files);
		execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c'], {
			cwd: f.repo,
			env: { ...f.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
		});
		return f.git('rev-parse', 'HEAD');
	};
	const DETAIL = 'apps/crawler-v3/profile-detail.html';
	const CODE = 'apps/crawler-v3/src/index/profile_detail.py';
	const OTHER = 'apps/crawler-v3/src/index/other.py';
	const py = (limit) => `def fetch_detail(x):\n    return x + ${limit}\n`;
	const detail = (verified, refs) => html({ title: 'Profile detail', description: 'd', last_verified: verified, source_refs: refs }, '<p>It adds one.</p>');
	const before = detail('2026-11-04T13:12:40Z', [OTHER, `${CODE}::fetch_detail`]);
	at('2026-11-04T13:00:00Z', f.write(CODE, py(1)), f.write(OTHER, 'x = 1\n'), f.page(DETAIL, before));
	const later = at('2026-11-04T13:13:02Z', f.write(CODE, py(2)));
	at('2026-11-04T13:12:35Z', f.write(OTHER, 'x = 2\n'));
	const stamped = detail('2026-11-04T13:20Z', [OTHER, `${CODE}::fetch_detail`]);
	assert.match(pageWriteWarnings(f.repo, DETAIL, before, stamped).join('\n'), new RegExp(`past ${later.slice(0, 10)}, which`));
	const added = detail('2026-11-04T13:12:40Z', [OTHER, CODE]);
	const reason = new RegExp(`it adds the source_refs ${CODE} \\(changed in ${later.slice(0, 10)} at 2026-11-04T13:13Z\\)`);
	assert.match(pageWriteWarnings(f.repo, DETAIL, detail('2026-11-04T13:12:40Z', [OTHER]), added).join('\n'), reason);
});

// A relative link to a .py or .mjs file in git is a dead_link, because the index serves no .py or .mjs page.
const SCALE = 'projects/multi-platform-crawl-scale/index.html';
const scale = (body) => html({ title: 'Multi-platform crawl scale', description: 'd', last_verified: DAY }, body);

test('the page gate refuses a dead link a commit adds, in commit.mjs and land-object.mjs, and names /raw/<path>', (t) => {
	const f = codeRepo();
	const pi = process.env.SIEUN_PI_REPO;
	process.env.SIEUN_PI_REPO = f.env.SIEUN_PI_REPO;
	t.after(() => {
		if (pi === undefined) delete process.env.SIEUN_PI_REPO;
		else process.env.SIEUN_PI_REPO = pi;
		rmSync(f.repo, { recursive: true, force: true });
	});
	const probe = 'apps/llm-wiki/content/projects/multi-platform-crawl-scale/bench/ig_probe.py';
	const base = f.commit(f.write(probe, 'print(1)\n'), f.page(SCALE, scale('<p>The scale plan.</p>')));
	const page = f.page(SCALE, scale('<p>The scale plan runs <a href="bench/ig_probe.py">the probe</a>.</p>'));
	const lint = () => spawnSync(process.execPath, [LINT, '--ratchet-git', base, page], { cwd: f.repo, env: f.env, encoding: 'utf8' });
	const refused = lint();
	assert.equal(refused.status, 1, refused.stdout + refused.stderr);
	assert.match(refused.stdout, /multi-platform-crawl-scale\/index\.html: it adds 1 link\(s\) that lead to no wiki page: projects\/multi-platform-crawl-scale\/bench\/ig_probe\.py\..*\/raw\/projects\/multi-platform-crawl-scale\/bench\/ig_probe\.py/);
	const landed = f.commit(page);
	assert.match(pageStackRefusal(f.repo, base, landed), /index\.html: it adds 1 link\(s\) that lead to no wiki page/);
	f.page(SCALE, scale('<p>The scale plan runs <a href="/raw/projects/multi-platform-crawl-scale/bench/ig_probe.py">the probe</a>.</p>'));
	const raw = spawnSync(process.execPath, [LINT, '--ratchet-git', landed, page], { cwd: f.repo, env: f.env, encoding: 'utf8' });
	assert.equal(raw.status, 0, `a /raw/ link passes, and the dead link it replaced was old debt\n${raw.stdout}${raw.stderr}`);
	const sibling = f.page('projects/multi-platform-crawl-scale/plan.html', scale('<p>The plan.</p>').replaceAll('Multi-platform crawl scale', 'Plan'));
	f.page(SCALE, scale('<p>The <a href="plan">plan</a> and <a href="bench/ig_probe.py">the probe</a>.</p>'));
	const kept = spawnSync(process.execPath, [LINT, '--ratchet-git', landed, page, sibling], { cwd: f.repo, env: f.env, encoding: 'utf8' });
	assert.equal(kept.status, 0, `a page the same commit adds is a live link, and an old dead link stays editable\n${kept.stdout}${kept.stderr}`);
});

// 2026-10-30: 41017ab1a0 swapped a source_ref of apps/search/enterprise-mock.html to TimeChart.svelte, which efa5e46967 had
// changed after the page's last_verified, and the wiki dream counted the page behind its code the moment it landed.
// Rule 6 warns and lets the write through until the d4 runs show it repeat (c81, c98).
test('the page gate warns on a source_ref a write adds whose file changed after last_verified, and lets it through', (t) => {
	const f = codeRepo();
	t.after(() => rmSync(f.repo, { recursive: true, force: true }));
	const at = (when, ...files) => {
		f.git('add', ...files);
		execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c'], {
			cwd: f.repo,
			env: { ...f.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
		});
		return f.git('rev-parse', 'HEAD');
	};
	const MOCK = 'apps/search/enterprise-mock.html';
	const OLD = 'apps/virev-demo/overlay/src/lib/charts/TimeChart.svelte';
	const NEW = 'apps/search/src/lib/charts/TimeChart.svelte';
	const mock = (ref, verified) =>
		html({ title: 'Enterprise mock', description: 'd', last_verified: verified, source_refs: [ref] }, '<p>The chart kit.</p>');
	const base = at('2026-10-29T23:00:00Z', f.write(OLD, 'a\n'), f.write(NEW, 'a\n'), f.page(MOCK, mock(OLD, '2026-10-29T23:21Z')));
	const changed = at('2026-10-30T15:18:00Z', f.write(NEW, 'b\n'));
	const before = mock(OLD, '2026-10-29T23:21Z');
	const swapped = mock(NEW, '2026-10-29T23:21Z');
	const reason = new RegExp(`it adds the source_refs ${NEW} \\(changed in ${changed.slice(0, 10)} at 2026-10-30T15:18Z\\), which changed after its last_verified 2026-10-29T23:21Z`);
	assert.deepEqual(pageWriteReasons(f.repo, MOCK, before, swapped), [], 'rule 6 never refuses');
	assert.match(pageWriteWarnings(f.repo, MOCK, before, swapped).join('\n'), reason);
	const page = f.page(MOCK, swapped);
	const lint = spawnSync(process.execPath, [LINT, '--ratchet-git', changed, page], { cwd: f.repo, env: f.env, encoding: 'utf8' });
	assert.equal(lint.status, 0, lint.stdout + lint.stderr);
	assert.match(lint.stdout, new RegExp(`page gate warning: apps/llm-wiki/content/${MOCK}: ${reason.source}`));
	const landed = at('2026-10-30T22:50:21Z', page);
	const printed = t.mock.method(process.stderr, 'write', () => true);
	assert.equal(pageStackRefusal(f.repo, changed, landed), null);
	assert.match(printed.mock.calls.map((call) => call.arguments[0]).join(''), reason);
	assert.deepEqual(pageWriteWarnings(f.repo, MOCK, before, mock(NEW, '2026-10-30T22:49Z'), `checked ${changed.slice(0, 10)}`), [], 'a recheck after the change passes');
	assert.deepEqual(pageWriteWarnings(f.repo, MOCK, swapped, swapped), [], 'a ref the page already cited is the stale report\'s');
	f.page(MOCK, before);
	const reverted = at('2026-10-30T22:51:00Z', page);
	f.page(MOCK, swapped);
	f.git('add', page);
	execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'take-in\n\nStaging-Merged: ' + base], {
		cwd: f.repo,
		env: f.env,
	});
	printed.mock.resetCalls();
	assert.equal(pageStackRefusal(f.repo, reverted, f.git('rev-parse', 'HEAD')), null);
	assert.equal(printed.mock.callCount(), 0, 'a take-in carries pages another branch wrote');
	printed.mock.restore();
	const OPS = 'apps/search/src/lib/charts/ticks.ts';
	at('2026-10-30T23:00:00Z', f.write(OPS, 'export function niceTicks() {\n\treturn 1;\n}\nexport const other = 1;\n'));
	f.page(MOCK, before);
	at('2026-10-30T23:01:00Z', page);
	const symbol = mock(`${OPS}::niceTicks`, '2026-10-30T23:05Z');
	at('2026-10-30T23:10:00Z', f.write(OPS, 'export function niceTicks() {\n\treturn 1;\n}\nexport const other = 2;\n'));
	assert.deepEqual(pageWriteWarnings(f.repo, MOCK, before, symbol), [], 'a change to other code in the file passes');
	const moved = at('2026-10-30T23:20:00Z', f.write(OPS, 'export function niceTicks() {\n\treturn 2;\n}\nexport const other = 2;\n'));
	at('2026-10-30T23:30:00Z', f.write(OPS, 'export function niceTicks() {\n\treturn 2;\n}\nexport const other = 3;\n'));
	assert.match(pageWriteWarnings(f.repo, MOCK, before, symbol).join('\n'), new RegExp(`::niceTicks \\(changed in ${moved.slice(0, 10)} at 2026-10-30T23:20Z\\)`));
});

// 2026-11-03: the page API took apps/search/campaigns.html v81 with source_refs on convex/search/campaigns/settledDrains.ts
// while that file sat untracked in the checkout, and the wiki dream precheck counted the page behind its code at once.
test('the page API refuses a ref to a file or definition only the checkout holds, and passes once the code commit lands', (t) => {
	const f = codeRepo();
	const pi = process.env.SIEUN_PI_REPO;
	process.env.SIEUN_PI_REPO = f.env.SIEUN_PI_REPO;
	t.after(() => {
		if (pi === undefined) delete process.env.SIEUN_PI_REPO;
		else process.env.SIEUN_PI_REPO = pi;
		rmSync(f.repo, { recursive: true, force: true });
	});
	const CAMPAIGNS = 'apps/search/campaigns.html';
	const DRAINS = 'convex/search/campaigns/settledDrains.ts';
	const MOVES = 'convex/search/campaigns/moves.ts';
	const campaigns = (refs) =>
		html({ title: 'Campaigns', description: 'd', last_verified: '2026-11-03T15:00Z', source_refs: refs }, '<p>Campaigns.</p>');
	const before = campaigns([MOVES]);
	f.commit(f.write(MOVES, 'export function applyMove() {\n\treturn 1;\n}\n'), f.page(CAMPAIGNS, before));
	f.write(DRAINS, 'export function drainSettledMoves() {\n\treturn 1;\n}\n');
	f.write(MOVES, 'export function applyMove() {\n\treturn 1;\n}\nexport function drainSettledJoins() {\n\treturn 1;\n}\n');
	const v81 = campaigns([MOVES, `${DRAINS}::drainSettledMoves`, `${MOVES}::drainSettledJoins`]);
	const [reason, ...rest] = pageWriteReasons(f.repo, CAMPAIGNS, before, v81);
	assert.deepEqual(rest, []);
	assert.match(
		reason,
		new RegExp(`it cites ${DRAINS}::drainSettledMoves, ${MOVES}::drainSettledJoins, which the checkout holds but its HEAD does not, so the file is not committed yet.*leave the entry out now.*add it after the code commit lands`),
	);
	assert.match(pageWriteReasons(f.repo, CAMPAIGNS, before, campaigns([MOVES, `${MOVES}::nowhere`]))[0], /::nowhere, which git does not have/);
	assert.deepEqual(pageWriteReasons(f.repo, CAMPAIGNS, v81, v81), [], 'a ref the page already had passes as before');
	f.commit(DRAINS, MOVES);
	assert.deepEqual(pageWriteReasons(f.repo, CAMPAIGNS, before, v81), [], 'the write passes once the code commit lands');
});

// 2026-12-06: Crawler guy wrote apps/crawler-v3/adding-a-platform/enrichment.html v23 at 04:38Z with `enrichAsk` and
// `_ENRICH_ASKS` from its uncommitted reads.py edit, whose commit e6d0cf0003 reached dev/sieun at 04:57Z. The wiki dream writer read
// HEAD at 04:44Z, found neither name and wrote v24 back to `enrichState`.
test('the page API refuses a code word only uncommitted edits of a cited file hold, and passes once the code commit lands', (t) => {
	const f = codeRepo();
	const pi = process.env.SIEUN_PI_REPO;
	process.env.SIEUN_PI_REPO = f.env.SIEUN_PI_REPO;
	t.after(() => {
		if (pi === undefined) delete process.env.SIEUN_PI_REPO;
		else process.env.SIEUN_PI_REPO = pi;
		rmSync(f.repo, { recursive: true, force: true });
	});
	const ENRICHMENT = 'apps/crawler-v3/adding-a-platform/enrichment.html';
	const READS = 'apps/crawler-v3/src/platforms/instagram/reads.py';
	const IDENTITY = 'apps/crawler-v3/src/catalog/identity.py';
	const page = (body) =>
		html({ title: 'AI enrichment', description: 'd', last_verified: '2026-12-06T04:30Z', source_refs: [READS] }, body);
	const before = page('<p>Each batch row carries <code>enrichState</code>.</p>');
	f.commit(
		f.write(READS, 'def _batch_row(row):\n    return {"enrichState": row}\n'),
		f.write(IDENTITY, 'RESHARE_NOTE = 1\n'),
		f.page(ENRICHMENT, before),
	);
	f.write(READS, '_ENRICH_ASKS = {"none": "ask"}\n\ndef _batch_row(row):\n    return {"enrichState": row, "enrichAsk": _ENRICH_ASKS[row]}\n');
	const v23 = page('<p>Each batch row carries <code>enrichState</code> and <code>enrichAsk</code>, from <code>_ENRICH_ASKS</code>.</p>');
	const [reason, ...rest] = pageWriteReasons(f.repo, ENRICHMENT, before, v23);
	assert.deepEqual(rest, []);
	assert.match(
		reason ?? '',
		new RegExp(`it names \`_ENRICH_ASKS\`, \`enrichAsk\`, which only uncommitted edits of ${READS} hold.*write these facts after the code commit lands`),
	);
	assert.deepEqual(pageWriteReasons(f.repo, ENRICHMENT, v23, v23), [], 'a word the page already had passes');
	f.write(READS, 'from catalog.identity import RESHARE_NOTE\n\ndef _batch_row(row):\n    return {"enrichState": row}\n');
	const named = page('<p>Each batch row carries <code>enrichState</code> and reads <code>RESHARE_NOTE</code>.</p>');
	assert.deepEqual(pageWriteReasons(f.repo, ENRICHMENT, before, named), [], 'a word HEAD holds in another file of the app passes');
	f.write(READS, '_ENRICH_ASKS = {"none": "ask"}\n\ndef _batch_row(row):\n    return {"enrichState": row, "enrichAsk": _ENRICH_ASKS[row]}\n');
	f.commit(READS);
	assert.deepEqual(pageWriteReasons(f.repo, ENRICHMENT, before, v23), [], 'the write passes once the code commit lands');
});

// 2026-11-09 and 2026-11-10: two wiki dream splits of pages near the read cap made 10 children that kept their parent's dated name,
// such as domains/devops/ci-time/changes-since-10-19-promote.html, and agent factory's core wiki audit of 2026-12-05 (c283) found
// them among 68 leftovers. Rule 11 refuses a new apps/ or domains/ page whose path holds a date and names the path.
test('the page API refuses a new apps/ or domains/ page whose path holds a date, and passes an edit, an undated path and experiments/', (t) => {
	const f = codeRepo();
	t.after(() => rmSync(f.repo, { recursive: true, force: true }));
	const page = html({ title: 'Promote', description: 'd', last_verified: '2026-12-05T00:00Z' }, '<p>Promote runs the land.</p>');
	for (const [dated, date] of [
		['domains/devops/ci-time/changes-since-10-19-promote.html', '10-19'],
		['domains/devops/queue-waits-2026-10-15.html', '2026-10-15'],
		['apps/search/runs/2026/12/05/notes.html', '2026/12/05'],
		['domains/devops/node-security-release-2026-10/index.html', '2026-10'],
	]) {
		const [reason, ...rest] = pageWriteReasons(f.repo, dated, null, page);
		assert.deepEqual(rest, [], dated);
		assert.equal(reason, `its path ${dated} holds the date ${date}; a new page under apps/ or domains/ is named for its subject with no date, so name it for what it covers, and put a dated record such as a study, run or job report in your session or agents/ folder`);
	}
	assert.deepEqual(pageWriteReasons(f.repo, 'domains/devops/ci-time/changes-since-10-19-promote.html', page, page), [], 'an edit of a dated page that exists passes');
	assert.deepEqual(pageWriteReasons(f.repo, 'domains/devops/ci-time/promote.html', null, page), [], 'a path named for its subject passes');
	assert.deepEqual(pageWriteReasons(f.repo, 'apps/crawler-v3/v3-10-workers.html', null, page), [], 'a version number is no date');
	assert.deepEqual(pageWriteReasons(f.repo, 'experiments/2026-12-05-split-names/index.html', null, page), [], 'an experiment keeps its dated folder');
});

// 2026-11-05: the page API took the superseded domains/devops/production-runbook.html v74 with a source_ref on a README
// heading only an uncommitted edit held, because the gate skipped history pages, and the precheck counted the page at once.
test('the page API refuses a source_ref HEAD lacks on a superseded or experiment page, and keeps their <code> paths history', (t) => {
	const f = codeRepo();
	const pi = process.env.SIEUN_PI_REPO;
	process.env.SIEUN_PI_REPO = f.env.SIEUN_PI_REPO;
	t.after(() => {
		if (pi === undefined) delete process.env.SIEUN_PI_REPO;
		else process.env.SIEUN_PI_REPO = pi;
		rmSync(f.repo, { recursive: true, force: true });
	});
	const PROD = 'domains/devops/production-runbook.html';
	const README = 'apps/infra/metal/README.md';
	const runbookAt = (refs, body = '<p>Runbook.</p>', meta = { status: 'superseded' }) =>
		html({ title: 'Production runbook', description: 'd', last_verified: '2026-11-05T00:40Z', ...meta, source_refs: refs }, body);
	const before = runbookAt([`${README}::Staging crawler mode`]);
	f.commit(f.write(README, '# Metal\n\n## Staging crawler mode\n\nOne mode.\n'), f.page(PROD, before));
	f.write(README, '# Metal\n\n## Staging crawler containers\n\nTwo containers.\n');
	const v74 = runbookAt([`${README}::Staging crawler containers`]);
	const [reason, ...rest] = pageWriteReasons(f.repo, PROD, before, v74);
	assert.deepEqual(rest, []);
	assert.match(reason, new RegExp(`it cites ${README}::Staging crawler containers, which the checkout holds but its HEAD does not.*leave the entry out now`));
	assert.deepEqual(pageWriteReasons(f.repo, PROD, before, runbookAt([])), [], 'dropping the entry passes');
	const EXP = 'experiments/2026-11-05-metal-split/index.html';
	const exp = (refs, body) => runbookAt(refs, body, { kind: 'experiment' });
	assert.match(pageWriteReasons(f.repo, EXP, exp([]), exp(['apps/infra/metal/split.sh']))[0], /split\.sh, which git does not have/);
	assert.deepEqual(
		pageWriteReasons(f.repo, EXP, exp([]), exp([], '<p>It ran <code>apps/infra/metal/split.sh</code> once.</p>')),
		[],
		'a <code> path on an experiment page stays history',
	);
	f.commit(README);
	assert.deepEqual(pageWriteReasons(f.repo, PROD, before, v74), [], 'the write passes once the code commit lands');
});

// 2026-11-30: the page API took domains/devops/sw-factory/how-to/skill-setup.html v6 with a sieun-pi:...::prime_sync
// source_ref whose name skills-and-tools.ts lacks, because the gate read the prefixed file in the code repo, found no blob
// there, and counted the name as defined.
test('the page API refuses a sieun-pi:path::name ref whose name the sieun-pi HEAD lacks, and passes one that resolves', (t) => {
	const f = codeRepo();
	const pi = process.env.SIEUN_PI_REPO;
	process.env.SIEUN_PI_REPO = f.env.SIEUN_PI_REPO;
	t.after(() => {
		if (pi === undefined) delete process.env.SIEUN_PI_REPO;
		else process.env.SIEUN_PI_REPO = pi;
		rmSync(f.repo, { recursive: true, force: true });
	});
	const piRepo = f.env.SIEUN_PI_REPO;
	const DUTY = 'legacy/prime/user-history/scripts/duties/skills-and-tools.ts';
	mkdirSync(path.join(piRepo, path.dirname(DUTY)), { recursive: true });
	writeFileSync(path.join(piRepo, DUTY), 'export function skillLinks() {\n\treturn 1;\n}\n');
	const piGit = (...args) => execFileSync('git', args, { cwd: piRepo, env: fixtureGitEnv(piRepo), encoding: 'utf8' });
	piGit('init', '-q');
	piGit('add', DUTY);
	piGit('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'c');
	const SETUP = 'domains/devops/sw-factory/how-to/skill-setup.html';
	const setup = (refs) => html({ title: 'Skill setup', description: 'd', last_verified: '2026-11-30T15:40Z', source_refs: refs }, '<p>Setup.</p>');
	const before = setup([`sieun-pi:${DUTY}`]);
	f.commit(f.page(SETUP, before));
	const [reason, ...rest] = pageWriteReasons(f.repo, SETUP, before, setup([`sieun-pi:${DUTY}`, `sieun-pi:${DUTY}::prime_sync`]));
	assert.deepEqual(rest, []);
	assert.match(reason, /::prime_sync, which git does not have/);
	assert.deepEqual(pageWriteReasons(f.repo, SETUP, before, setup([`sieun-pi:${DUTY}`, `sieun-pi:${DUTY}::skillLinks`])), []);
});

// 2026-10-20: a bare last_verified day cannot tell a second check on the same day from no check, so a check sets the UTC time.
test('a last_verified UTC time passes the last_verified rule, and a time in another form does not', () => {
	const verified = (lastVerified) => runbook({ last_verified: lastVerified });
	assert.deepEqual(pageWriteReasons('.', RUNBOOK, null, verified('2026-10-20T15:02Z')), []);
	assert.deepEqual(pageWriteReasons('.', RUNBOOK, null, verified(DAY)), []);
	assert.match(pageWriteReasons('.', RUNBOOK, null, verified('2026-10-20 15:02'))[0], /new page with no last_verified/);
});

// 2026-11-16 08:01Z: a session saved domains/architecture/telemetry-map.html v160 with "At 08:01Z on 2026-11-16 `d60109b34` had not
// landed on staging", though staging land c2cb3f9c81 (`land: dev/sieun 47461624d`, 06:18Z) carried it. A land has one parent, so
// `git merge-base --is-ancestor d60109b34 origin/staging` failed, and the precheck counted the page from wiki-health.mjs landedClaims at once.
test('the page API refuses a write that adds a not-landed line about a commit a staging land already carries', (t) => {
	const f = codeRepo();
	t.after(() => rmSync(f.repo, { recursive: true, force: true }));
	const at = (message, when) => {
		execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', message], {
			cwd: f.repo,
			env: { ...f.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
		});
		return f.git('rev-parse', 'HEAD');
	};
	f.git('checkout', '-q', '-b', 'dev/sieun');
	const fix = at('fix: log the crash', '2026-11-16T06:00:00Z');
	f.git('checkout', '-q', '--orphan', 'staging');
	at('staging root', '2026-11-15T00:00:00Z');
	const land = at(`land: dev/sieun ${fix.slice(0, 9)}`, '2026-11-16T06:18:00Z');
	f.git('update-ref', 'refs/remotes/origin/staging', land);
	f.git('checkout', '-q', 'dev/sieun');
	const later = at('later: not landed', '2026-11-16T07:00:00Z');
	assert.notEqual(spawnSync('git', ['merge-base', '--is-ancestor', fix, 'origin/staging'], { cwd: f.repo, env: f.env }).status, 0);

	const MAP = 'domains/architecture/telemetry-map.html';
	const map = (lines) =>
		html({ title: 'Telemetry map', description: 'd', last_verified: '2026-11-16T08:01Z' }, `<ol>${lines.map((l) => `<li>${l}</li>`).join('')}</ol>`);
	const unlanded = (sha) => `At 08:01Z on 2026-11-16 <code>${sha.slice(0, 9)}</code> had not landed on staging, so the supervisor logs the crash.`;
	const before = map(['The crawler logs each crash.']);

	const [reason, ...rest] = pageWriteReasons(f.repo, MAP, before, map(['The crawler logs each crash.', unlanded(fix)]));
	assert.deepEqual(rest, []);
	assert.match(reason, new RegExp(`had not landed on staging.*staging land ${land.slice(0, 10)} \\(land: dev/sieun ${fix.slice(0, 9)}, 2026-11-16T06:18Z\\) already carried ${fix.slice(0, 9)}; rewrite the line`));
	assert.match(reason, /git merge-base --is-ancestor <sha> <dev sha the newest land names>/);

	assert.deepEqual(pageWriteReasons(f.repo, MAP, before, map(['The crawler logs each crash.', unlanded(later)])), [], 'a commit no land carries passes');
	const held = map(['The crawler logs each crash.', unlanded(fix)]);
	assert.deepEqual(pageWriteReasons(f.repo, MAP, held, held.replace('logs each crash', 'logs every crash')), [], 'a line the page already held passes');
	assert.deepEqual(
		pageWriteReasons(f.repo, MAP, held, map([`Staging land <code>${land.slice(0, 10)}</code> carried <code>${fix.slice(0, 9)}</code> at 06:18Z.`])),
		[],
		'the fix of that line passes',
	);
});

// 2026-11-17: the wiki dream runs at 00:19Z and 01:06Z rewrote census-scheduling, profile-read, python-and-task-order,
// search-legs-and-build and line-judge-and-wording again, because each held a not-landed line the land after its last write made
// false. Rule 9 warns on a not-landed line a write adds, names the dev-sha phrasing, and lets the write through (c98).
test('the page API warns on a write that adds a not-landed line, names the dev-sha phrasing, and lets it through', (t) => {
	const f = codeRepo();
	t.after(() => rmSync(f.repo, { recursive: true, force: true }));
	const PAGE = 'apps/crawler-v3/platforms/instagram/census-scheduling.html';
	const page = (lines) =>
		html({ title: 'Census scheduling', description: 'd', last_verified: '2026-11-17T01:06Z' }, `<ol>${lines.map((l) => `<li>${l}</li>`).join('')}</ol>`);
	const base = 'The census queues each profile once a day.';
	const before = page([base]);
	const unlanded = page([base, 'At 01:06Z on 2026-11-17 <code>8c1f60df87</code> had not landed, so staging still queues each profile twice.']);
	const prod = page([base, 'The fix <code>8c1f60df87</code> is not on prod yet.']);

	const [warning, ...rest] = pageWriteWarnings(f.repo, PAGE, before, unlanded);
	assert.deepEqual(rest, []);
	assert.match(warning, /it adds "At 01:06Z on 2026-11-17 8c1f60df87 had not landed, so staging still queues each profile twice\.", which says 8c1f60df87 has not reached staging/);
	assert.match(warning, /"on dev\/sieun since 8c1f60df87"/);
	assert.match(pageWriteWarnings(f.repo, PAGE, before, prod).join('\n'), /which says 8c1f60df87 has not reached prod/);
	assert.deepEqual(pageWriteReasons(f.repo, PAGE, before, unlanded), [], 'the line is a warning, never a refusal');
	// The 2026-11-17 02:15Z dream run wrote these two forms on workers.html and accounts-and-exits.html, and rule 9 missed both.
	for (const line of [
		'Since <code>ab983c134d</code> the role runs the box keeper.</li><li>That commit was on dev/sieun at 02:15Z on 2026-11-17, and no staging land had carried it yet.',
		'Staging land 98295cce5b, the newest at 02:15Z on 2026-11-17, did not carry <code>ab983c134d</code>.',
	])
		assert.match(pageWriteWarnings(f.repo, PAGE, before, page([base, line])).join('\n'), /which says ab983c134d has not reached staging/);

	assert.deepEqual(pageWriteWarnings(f.repo, PAGE, unlanded, unlanded.replace('once a day', 'each day')), [], 'a line the page already held passes');
	assert.deepEqual(
		pageWriteWarnings(f.repo, PAGE, before, page([base, 'On dev/sieun since <code>8c1f60df87</code>, the census queues each profile once.'])),
		[],
		'the dev-sha phrasing passes',
	);
});

test('a write that leaves out updated keeps the old one when only the meta changed, and gets the write time when the body changed', () => {
	// 2026-11-24 02:27Z to 03:00Z: w088, w114 and w115 rewrote 8 curated pages with no updated.
	const meta = { title: 'Discovery', description: 'd', updated: '2026-11-23T15:11:05Z', last_verified: '2026-11-23T15:11Z' };
	const { updated: _dropped, ...rest } = meta;
	const old = html(meta, '<p>Old body.</p>');
	const now = Date.parse('2026-11-24T02:32:57.386Z');
	const stamp = updatedFill(old, html({ ...rest, last_verified: '2026-11-24T02:30Z' }, '<p>Old body.</p>'), now);
	assert.deepEqual(JSON.parse(/<!--wiki (.*)-->/.exec(stamp.html)[1]), { ...rest, last_verified: '2026-11-24T02:30Z', updated: meta.updated });
	assert.equal(stamp.kept, true);
	const body = updatedFill(old, html(rest, '<p>New body.</p>'), now);
	assert.equal(body.updated, '2026-11-24T02:32:57Z');
	assert.equal(body.kept, false);
	assert.ok(body.html.endsWith('<h1>Discovery</h1>\n<p>New body.</p>\n'), body.html);
	assert.equal(updatedFill(null, html(rest), now).updated, '2026-11-24T02:32:57Z');
	assert.equal(updatedFill(old, html({ ...meta, updated: '2026-11-24T02:00Z' }, '<p>New body.</p>'), now), null);
});
