/**
 * Agent factory's Area review reads svelte-check and the shell specs on the live release (scripts/duties/web-checks.ts): on 11-29 main had
 * carried 11 svelte-check errors and one failing spec file since 11-24, and nothing ran either check. These tests read saved tool output,
 * so they start no svelte-check and no browser. The svelte-check texts are what 4.7.7 printed on 11-29 for release c5ef250 and for a copy
 * with one planted error.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/web-checks.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OWN_CHECKS, runAreaReview } from "../../scripts/duties/area-review.ts";
import { findOnPath, parseSpecReport, parseSvelteCheck, parseTestReds, readTestReds, runWebChecks, testRedsReview, webCheckReview, type WebChecks } from "../../scripts/duties/web-checks.ts";

const CLEAN = `1795960922446 START "/release/apps/chat/web"\n1795960922454 COMPLETED 991 FILES 0 ERRORS 0 WARNINGS 0 FILES_WITH_PROBLEMS\n`;
const PLANTED = `1795961048459 START "/copy/apps/chat/web"
1795961048464 {"type":"ERROR","filename":"src/pages/agents/AgentsPage.svelte","start":{"line":2,"character":8},"end":{"line":2,"character":25},"message":"Type 'string' is not assignable to type 'number'.","code":2322,"source":"ts"}
1795961048470 COMPLETED 991 FILES 1 ERRORS 0 WARNINGS 1 FILES_WITH_PROBLEMS
`;

test("svelte-check's machine-verbose text reads as its counts and one file:line line per problem", () => {
  assert.deepEqual(parseSvelteCheck(CLEAN), { errors: 0, warnings: 0, lines: [] });
  assert.deepEqual(parseSvelteCheck(PLANTED), { errors: 1, warnings: 0, lines: ["src/pages/agents/AgentsPage.svelte:3 Type 'string' is not assignable to type 'number'."] });
  const mixed = parseSvelteCheck([
    `1 START "/w"`,
    `2 {"type":"WARNING","filename":"src/App.svelte","start":{"line":9,"character":0},"message":"Unused CSS selector\\n  \\".old\\"","source":"svelte"}`,
    `3 {"type":"ERROR","filename":"../test/shell/nav.spec.ts","start":{"line":0,"character":0},"message":"Cannot find name 'x'."}`,
    `4 COMPLETED 12 FILES 1 ERRORS 1 WARNINGS 2 FILES_WITH_PROBLEMS`,
  ].join("\n"));
  assert.deepEqual(mixed, { errors: 1, warnings: 1, lines: ['src/App.svelte:10 warning: Unused CSS selector ".old"', "../test/shell/nav.spec.ts:1 Cannot find name 'x'."] });
});

test("svelte-check text with no COMPLETED line is no result", () => {
  assert.equal(parseSvelteCheck(""), null);
  assert.equal(parseSvelteCheck(`1 START "/w"\n2 {"type":"ERROR","filename":"a.ts","start":{"line":0},"message":"m"}\n`), null, "a run killed mid-way printed errors and no count");
  assert.equal(parseSvelteCheck("Error: Cannot find module 'svelte'\n"), null);
});

const spec = (file: string, title: string, ...status: string[]) => ({ title, file, tests: status.map(s => ({ status: s })) });
const report = (stats: object, specs: object[], errors: object[] = []) => JSON.stringify({ stats, errors, suites: [{ title: "shell", specs: [], suites: [{ specs }] }] });

test("a Playwright report reads as the spec files with a failed test, and a flaky test is no failure", () => {
  assert.deepEqual(parseSpecReport(report({ expected: 2, unexpected: 0, flaky: 0 }, [spec("shell/nav.spec.ts", "a", "expected"), spec("shell/ui.spec.ts", "b", "expected")])), { ran: 2, failed: [] });
  const red = parseSpecReport(report({ expected: 1, unexpected: 2, flaky: 1 }, [
    spec("shell/nav.spec.ts", "a", "expected"),
    spec("shell/sidebar.spec.ts", "passed on its retry", "flaky"),
    spec("shell/first-hello.spec.ts", "a hello fills the sidebar", "unexpected"),
    spec("shell/first-hello.spec.ts", "a second hello", "unexpected"),
  ]));
  assert.deepEqual(red, { ran: 4, failed: [{ file: "shell/first-hello.spec.ts", tests: ["a hello fills the sidebar", "a second hello"] }] });
});

test("a report of no test run, or text that is no report, is no result", () => {
  const none = parseSpecReport(report({ expected: 0, unexpected: 0, flaky: 0 }, [], [{ message: "\u001b[31mError: Timed out waiting 120000ms from config.webServer.\u001b[39m" }]));
  assert.deepEqual(none, { notMeasured: "the spec run ran no test: Error: Timed out waiting 120000ms from config.webServer." });
  assert.equal(parseSpecReport("Error: browser closed"), null);
  assert.equal(parseSpecReport("{}"), null);
});

const clean: WebChecks = { release: "c5ef250", types: { errors: 0, warnings: 0, lines: [] }, specs: { ran: 132, failed: [] } };

test("a clean release reads 0 for both and flags nothing", () => {
  assert.deepEqual(webCheckReview("ag_agent-factory", clean), { metrics: { web_type_errors: 0, shell_specs_failing: 0 }, flagged: [] });
});

test("errors read as their count with one item that quotes the first 5 lines and names the command for the rest", () => {
  const lines = Array.from({ length: 11 }, (_, n) => `src/pages/P${n}.svelte:${n + 1} Type 'string' is not assignable to type 'number'.`);
  const review = webCheckReview("ag_agent-factory", { ...clean, types: { errors: 10, warnings: 1, lines } }, "node web-checks.ts");
  assert.deepEqual(review.metrics, { web_type_errors: 11, shell_specs_failing: 0 });
  assert.equal(review.flagged.length, 1);
  const [item] = review.flagged;
  assert.equal(item!.kind, "web_type_errors");
  assert.equal(item!.sig, "ag_agent-factory:web_type_errors:c5ef250");
  assert.match(item!.excerpt, /release c5ef250 counts 10 errors and 1 warning, /);
  assert.match(item!.excerpt, /The first 5: src\/pages\/P0\.svelte:1 Type 'string'/);
  assert.ok(item!.excerpt.includes("src/pages/P4.svelte:5") && !item!.excerpt.includes("src/pages/P5.svelte:6"));
  assert.match(item!.excerpt, /Fix each one today.*`node web-checks\.ts` prints every line\./);
  const one = webCheckReview("ag_agent-factory", { ...clean, types: { errors: 1, warnings: 0, lines: lines.slice(0, 1) } });
  assert.match(one.flagged[0]!.excerpt, /In full: src\/pages\/P0\.svelte:1 /);
});

test("failing spec files read as their count with one item that names each file and its failed tests", () => {
  const review = webCheckReview("ag_agent-factory", { ...clean, specs: { ran: 132, failed: [{ file: "shell/first-hello.spec.ts", tests: ["a hello fills the sidebar"] }] } });
  assert.deepEqual(review.metrics, { web_type_errors: 0, shell_specs_failing: 1 });
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [["shell_specs_failing", "ag_agent-factory:shell_specs_failing:c5ef250"]]);
  assert.match(review.flagged[0]!.excerpt, /^1 spec file under apps\/chat\/test\/shell has a failed test on the live release c5ef250, of 132 tests run: shell\/first-hello\.spec\.ts \(a hello fills the sidebar\)\. /);
});

test("a check that could not run leaves its key out and flags one source_error with the reason", () => {
  const reasons = [
    "no apps/chat release at /none",
    "/release/apps/chat/web/node_modules/svelte-check/bin/svelte-check is missing",
    "heavy is in no folder of PATH (/usr/bin) and not at /home/x/.local/bin/heavy",
    "svelte-check printed no COMPLETED line (exit 137)",
  ];
  for (const notMeasured of reasons) {
    const review = webCheckReview("ag_agent-factory", { ...clean, types: { notMeasured } });
    assert.deepEqual(review.metrics, { shell_specs_failing: 0 }, notMeasured);
    assert.deepEqual(review.flagged, [{ kind: "source_error", sig: "ag_agent-factory:web_type_errors:not_measured", excerpt: `web_type_errors was not measured: ${notMeasured}` }]);
  }
  for (const notMeasured of ["the spec run wrote no report (exit 1, stderr ending \"Error: spawn ENOENT\")", "the spec run ran no test: Error: Timed out waiting 120000ms from config.webServer."]) {
    const review = webCheckReview("ag_agent-factory", { ...clean, specs: { notMeasured } });
    assert.deepEqual(review.metrics, { web_type_errors: 0 }, notMeasured);
    assert.deepEqual(review.flagged, [{ kind: "source_error", sig: "ag_agent-factory:shell_specs_failing:not_measured", excerpt: `shell_specs_failing was not measured: ${notMeasured}` }]);
  }
});

test("a missing release folder is not measured for both checks, and nothing runs", async () => {
  const none = join(tmpdir(), "no-such-release-web-checks");
  const checks = await runWebChecks(none);
  assert.deepEqual(checks, { release: "no-such-release-web-checks", types: { notMeasured: `no apps/chat release at ${none}` }, specs: { notMeasured: `no apps/chat release at ${none}` } });
  assert.deepEqual(Object.keys(webCheckReview("ag_agent-factory", checks).metrics), []);
});

const reds = (failedAlone: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({
  sha: "abc1234", base: "edb042f", range: "edb042f..abc1234", at: "2026-11-29T19:10:00Z", ran: 14, failedAlone, passedAlone: ["apps/chat/test/server/z.test.ts"], done: true, ...extra,
});
const RED_LABEL = "test files red on the live release";

test("two test files this release broke read red as 2, and each item names the file, its failing test and the commit", () => {
  const review = testRedsReview("ag_agent-factory", parseTestReds(reds([
    { file: "apps/chat/test/server/x.test.ts", test: "a send lands once", commit: "1a2b3c4", subject: "feat(apps/chat): sends", since: "range" },
    { file: "apps/chat/test/server/y.test.ts", test: "a room opens", commit: null, subject: null },
    { file: "apps/chat/test/server/x.test.ts", test: "a retry lands once", commit: "1a2b3c4", subject: "feat(apps/chat): sends", since: "before" },
    { file: "apps/chat/test/server/old.test.ts", test: "an old case", commit: null, subject: null, since: "before" },
  ]), "/r/test-reds.json"));
  assert.deepEqual(review.lights, [{ label: RED_LABEL, value: 2, target: "at most 0", color: "red" }]);
  assert.deepEqual(review.metrics, { test_files_red: 2, test_files_red_before: 1, test_files_run: 14 });
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [
    ["test_file_red", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/x.test.ts"],
    ["test_file_red", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/y.test.ts"],
    ["test_file_red_before", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/old.test.ts"],
  ]);
  assert.equal(review.flagged[0]!.excerpt, 'apps/chat/test/server/x.test.ts fails when it runs alone on the live release abc1234, and it passes on edb042f, the release before. ' +
    'Its failing tests: "a send lands once", "a retry lands once". The last commit of edb042f..abc1234 that changed the file is 1a2b3c4 "feat(apps/chat): sends".');
  assert.equal(review.flagged[1]!.excerpt, 'apps/chat/test/server/y.test.ts fails when it runs alone on the live release abc1234. Its failing test: "a room opens". No commit of edb042f..abc1234 changed the file itself.');
  assert.match(review.flagged[2]!.excerpt, /^apps\/chat\/test\/server\/old\.test\.ts fails when it runs alone on the live release abc1234, and it was red before this release, on edb042f\. /);
});

test("no red test file reads green as 0, and a file red before this release moves no count", () => {
  assert.deepEqual(testRedsReview("ag_agent-factory", parseTestReds(reds([]), "/r/test-reds.json")),
    { metrics: { test_files_red: 0, test_files_red_before: 0, test_files_run: 14 }, lights: [{ label: RED_LABEL, value: 0, target: "at most 0", color: "green" }], flagged: [] });
  const old = testRedsReview("ag_agent-factory", parseTestReds(reds([{ file: "apps/chat/test/server/old.test.ts", test: "an old case", commit: null, subject: null, since: "before" }]), "/r/test-reds.json"));
  assert.equal(old.lights[0]!.color, "green");
  assert.deepEqual(old.flagged.map(flag => flag.kind), ["test_file_red_before"]);
});

test("tests that have not ended, a missing file and a file of another shape read not measured, amber, and never green", () => {
  const amber = { label: RED_LABEL, value: "not measured", target: "at most 0", color: "amber" };
  const unread = (reason: string) => ({ metrics: {}, lights: [amber], flagged: [{ kind: "source_error", sig: "ag_agent-factory:test_files_red:not_measured", excerpt: `test_files_red was not measured: ${reason}` }] });
  const review = (text: string) => testRedsReview("ag_agent-factory", parseTestReds(text, "/r/test-reds.json"));
  assert.deepEqual(review(reds([], { done: false, ran: 0, passedAlone: [] })), unread("the tests of this release have not ended: /r/test-reds.json says done is false"));
  assert.deepEqual(review("{"), unread("/r/test-reds.json is no JSON"));
  assert.deepEqual(review(JSON.stringify({ sha: "abc1234", failedAlone: [] })), unread("/r/test-reds.json has no done flag or no failedAlone list"));
  assert.deepEqual(review(reds([], { ran: undefined })), unread("/r/test-reds.json lacks sha, base, range or ran"));
  assert.deepEqual(review(reds([{ file: "apps/chat/test/server/x.test.ts" }])), unread("/r/test-reds.json: failedAlone[0] has no file or no test"));

  const release = mkdtempSync(join(tmpdir(), "test-reds-"));
  assert.deepEqual(testRedsReview("ag_agent-factory", readTestReds(release)), unread(`${join(realpathSync(release), "test-reds.json")} is missing`));
  assert.deepEqual(testRedsReview("ag_agent-factory", readTestReds(join(release, "none"))), unread(`no apps/chat release at ${join(release, "none")}`));
  writeFileSync(join(release, "test-reds.json"), reds([{ file: "apps/chat/test/server/x.test.ts", test: "a send lands once", commit: "1a2b3c4", subject: "feat(apps/chat): sends", since: "range" }]));
  assert.deepEqual(testRedsReview("ag_agent-factory", readTestReds(release)).lights, [{ label: RED_LABEL, value: 1, target: "at most 0", color: "red" }]);
});

test("heavy is found in a PATH folder, then at its fallback, else not at all", () => {
  const dir = mkdtempSync(join(tmpdir(), "find-on-path-"));
  writeFileSync(join(dir, "heavy"), "#!/bin/sh\n");
  assert.equal(findOnPath("heavy", `/no-such-dir:${dir}`, "/no-such-file"), join(dir, "heavy"));
  assert.equal(findOnPath("heavy", "/no-such-dir", join(dir, "heavy")), join(dir, "heavy"));
  assert.equal(findOnPath("heavy", "", "/no-such-file"), undefined);
});

test("only an agent in the table gets the web numbers, and another agent's review is what it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-checks-"));
  const db = new DatabaseSync(join(dir, "chat.sqlite"));
  db.exec("CREATE TABLE agents_agents (id TEXT PRIMARY KEY, body TEXT); CREATE TABLE posts (room TEXT, ord INTEGER, body TEXT)");
  for (const id of ["ag_probe", "ag_owner"]) db.prepare("INSERT INTO agents_agents VALUES (?, ?)").run(id, JSON.stringify({ id, slug: id.slice(3), name: id.slice(3), room: `dm_${id.slice(3)}` }));
  db.prepare("INSERT INTO posts VALUES (?, ?, ?)").run("dm_probe", 1, JSON.stringify({ id: "p1", author: "owner", text: "hi", at: 1_000 }));
  db.close();
  const read = (agent: string, ownChecks?: typeof OWN_CHECKS) => runAreaReview({ agent, db: join(dir, "chat.sqlite"), agentsDir: join(dir, "agents"), ledger: join(dir, "none.json"), now: 2_000, ...(ownChecks ? { ownChecks } : {}) });
  const ran: string[] = [];
  const table: typeof OWN_CHECKS = { ag_owner: async agentId => {
    ran.push(agentId);
    return { ...webCheckReview(agentId, { ...clean, types: { errors: 1, warnings: 0, lines: ["src/App.svelte:3 Type 'string' is not assignable to type 'number'."] }, specs: { notMeasured: "the spec run wrote no report (exit 1)" } }),
      lights: testRedsReview(agentId, { notMeasured: "/r/test-reds.json is missing" }).lights };
  } };

  // The live table names agent factory alone, so this read of another agent starts no check.
  assert.deepEqual(Object.keys(OWN_CHECKS), ["ag_agent-factory"]);
  const before = await read("ag_probe", {});
  assert.equal(JSON.stringify(await read("ag_probe")), JSON.stringify(before));
  assert.equal(JSON.stringify(await read("ag_probe", table)), JSON.stringify(before));
  assert.deepEqual(ran, []);
  assert.ok(!("web_type_errors" in before.metrics) && !("shell_specs_failing" in before.metrics));
  assert.deepEqual(before.flagged.map(flag => flag.kind), ["area_review", "owner_post"]);

  const owner = await read("ag_owner", table);
  const plain = await read("ag_owner", {});
  assert.deepEqual(ran, ["ag_owner"]);
  assert.deepEqual(owner.metrics, { ...plain.metrics, web_type_errors: 1 });
  assert.equal(owner.n, plain.n);
  assert.deepEqual(owner.lights, [...plain.lights, { label: RED_LABEL, value: "not measured", target: "at most 0", color: "amber" }]);
  assert.equal(plain.lights.length, 1);
  assert.deepEqual(owner.flagged.map(flag => flag.kind), [...plain.flagged.map(flag => flag.kind), "web_type_errors", "source_error"]);
});
