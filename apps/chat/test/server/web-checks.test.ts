/**
 * Agent factory's Area review reads svelte-check and the Playwright specs on the live release (scripts/duties/web-checks.ts): on 11-29 main had
 * carried 11 svelte-check errors and one failing spec file since 11-24, and nothing ran either check. These tests read saved tool output,
 * so they start no svelte-check and no browser. The svelte-check texts are what 4.7.7 printed on 11-29 for release c5ef250 and for a copy
 * with one planted error.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/web-checks.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OWN_CHECKS, runAreaReview } from "../../scripts/duties/area-review.ts";
import { CHAT_APP, findOnPath, liveTestsReview, parseFlakeHistory, parseSpecReport, parseSvelteCheck, parseTestReds, PI_HOST, readFlakeHistory, readSpecRun, readTestReds, runWebChecks, specRunReview, specRunStart, testRedsReview, webCheckReview, type SpecRun, type TestedRelease, type WebChecks } from "../../scripts/duties/web-checks.ts";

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

test("a failed test keeps its first error line, the spec line it stopped at with its code, its time and when it started", () => {
  const failedResult = (startTime: string, error: object) => ({ status: "unexpected", results: [{ status: "timedOut", duration: 30_012, startTime, error }] });
  const text = JSON.stringify({
    stats: { expected: 1, unexpected: 2, flaky: 0 }, errors: [],
    suites: [{ title: "shell", specs: [], suites: [{ specs: [
      { title: "passes", file: "shell/nav.spec.ts", tests: [{ status: "expected", results: [{ status: "passed", duration: 900, startTime: "2026-12-04T21:36:20.000Z" }] }] },
      { title: "opens", file: "shell/nav.spec.ts", tests: [failedResult("2026-12-04T21:40:20.000Z", {
        message: "\u001b[31mTest timeout of 30000ms exceeded.\u001b[39m\n\nCall log:\n  - waiting for locator",
        location: { file: "/home/sieun/.local/share/sieun-pi-apps-chat/release-811e4ea/apps/chat/test/shell/nav.spec.ts", line: 46, column: 3 },
        snippet: "  45 |   await page.goto(\"/\");\n\u001b[31m> 46 |\u001b[39m   await expect(page.getByRole(\"navigation\")).toBeVisible();\n     |   ^",
      })] },
      { title: "no error object", file: "shell/ui.spec.ts", tests: [{ status: "unexpected", results: [{ status: "failed", duration: 12, startTime: "2026-12-04T21:36:21.000Z" }] }] },
    ] }] }],
  });
  assert.deepEqual(parseSpecReport(text), {
    ran: 3,
    failed: [{ file: "shell/nav.spec.ts", tests: ["opens"] }, { file: "shell/ui.spec.ts", tests: ["no error object"] }],
    errors: [
      { run: "folder", file: "shell/nav.spec.ts", test: "opens", error: "Test timeout of 30000ms exceeded.", where: "shell/nav.spec.ts:46", code: 'await expect(page.getByRole("navigation")).toBeVisible();', ms: 30_012, start: 240_000 },
      { run: "folder", file: "shell/ui.spec.ts", test: "no error object", error: "the test ended failed", where: null, code: null, ms: 12, start: 1_000 },
    ],
  });
});

test("a report of no test run, or text that is no report, is no result", () => {
  const none = parseSpecReport(report({ expected: 0, unexpected: 0, flaky: 0 }, [], [{ message: "\u001b[31mError: Timed out waiting 120000ms from config.webServer.\u001b[39m" }]));
  assert.deepEqual(none, { notMeasured: "the spec run ran no test: Error: Timed out waiting 120000ms from config.webServer." });
  assert.equal(parseSpecReport("Error: browser closed"), null);
  assert.equal(parseSpecReport("{}"), null);
});

const clean: WebChecks = { release: "c5ef250", types: { errors: 0, warnings: 0, lines: [] } };

test("a clean release reads 0 and flags nothing", () => {
  assert.deepEqual(webCheckReview("ag_agent-factory", clean), { metrics: { web_type_errors: 0 }, flagged: [] });
});

test("errors read as their count with one item that quotes the first 5 lines and names the command for the rest", () => {
  const lines = Array.from({ length: 11 }, (_, n) => `src/pages/P${n}.svelte:${n + 1} Type 'string' is not assignable to type 'number'.`);
  const review = webCheckReview("ag_agent-factory", { ...clean, types: { errors: 10, warnings: 1, lines } }, "node web-checks.ts");
  assert.deepEqual(review.metrics, { web_type_errors: 11 });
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

const AT = "2026-12-02T05:22:00.000Z";
const NOW = Date.parse(AT) + 86_400_000;
const SPEC_LABEL = "spec files red alone in the daily spec run";
const specRun = (specs: SpecRun["specs"], at = AT): SpecRun => ({ release: "b4572c3", at, ms: 1_456_000, specs });
/** This review started the next run, which waits for its hour. */
const WAITS = { startsAt: NOW + 3_600_000 };
const MADE = "at most 0, run of 12-02 14:22 KST";

test("spec files red alone in the last daily run read red with one item that names each file and its failed tests, and a file that passed alone only counts as flaked", () => {
  const review = specRunReview("ag_agent-factory", specRun({ ran: 768, failed: [{ file: "channel/kept-pages.spec.ts", tests: ["a reload shows the room"] }], flaked: ["shell/sidebar-sections.spec.ts"] }), WAITS, NOW);
  assert.deepEqual(review.metrics, { spec_files_red: 1, spec_files_flaked: 1, spec_run_s: 1456 });
  assert.deepEqual(review.lights, [{ label: SPEC_LABEL, value: 1, target: MADE, color: "red" }]);
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [["spec_files_red", "ag_agent-factory:spec_files_red:b4572c3"], ["spec_files_flaked", "ag_agent-factory:spec_files_flaked:b4572c3"]]);
  assert.match(review.flagged[0]!.excerpt, /^1 spec file under apps\/chat\/test has a test that fails when its file runs alone on release b4572c3, in the daily spec run of 2026-12-02T05:22:00\.000Z, of 768 tests run: channel\/kept-pages\.spec\.ts \(a reload shows the room\)\. /);
  const flakedOnly = specRunReview("ag_agent-factory", specRun({ ran: 768, failed: [], flaked: ["shell/sidebar-sections.spec.ts"] }), WAITS, NOW);
  assert.deepEqual([flakedOnly.metrics, flakedOnly.lights.map(one => one.color), flakedOnly.flagged.map(flag => flag.kind)], [{ spec_files_red: 0, spec_files_flaked: 1, spec_run_s: 1456 }, ["green"], ["spec_files_flaked"]]);
  const clean = specRunReview("ag_agent-factory", specRun({ ran: 768, failed: [], flaked: [] }), WAITS, NOW);
  assert.deepEqual([clean.lights.map(one => one.color), clean.flagged], [["green"], []]);
});

// The shape of Playwright 1.64's JSON report for a test that timed out, cut from a run of a throwaway spec on 12-06: `error` and
// `errors[0]` are the timeout with no place, and `errors[1]` is the call in flight, with its spec line in `location` and its code in the
// message, as `errors[]` has no snippet field. A test stuck on a plain promise has no second error. When a finally makes a call after
// the timeout, its "has been closed" error is the only located one, and the hung call is in no error.
test("a timed-out test names the spec line and the call it still waited on", () => {
  const at = "/home/sieun/.local/share/sieun-pi-apps-chat/release-fcec3eb/apps/chat/test/agents/config.spec.ts";
  const timeout = "\u001b[31mTest timeout of 30000ms exceeded.\u001b[39m";
  const timedOut = (title: string, startTime: string, ...inFlight: object[]) => ({ title, file: "agents/config.spec.ts", tests: [{ status: "unexpected", results: [{
    status: "timedOut", duration: 30_040, startTime, error: { message: timeout, stack: timeout }, errors: [{ message: timeout }, ...inFlight],
  }] }] });
  const text = JSON.stringify({
    stats: { expected: 0, unexpected: 4, flaky: 0 }, errors: [],
    suites: [{ title: "agents/config.spec.ts", specs: [
      timedOut("a click", "2026-12-06T11:02:15.040Z", {
        location: { file: at, column: 52, line: 41 },
        message: `Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n\u001b[2m  - waiting for getByRole('tab', { name: 'Memory' })\u001b[22m\n\n\n  40 |   await page.goto("/agents/vent");\n> 41 |   await page.getByRole("tab", { name: "Memory" }).click();\n     |                                                    ^\n  42 | });\n    at ${at}:41:52`,
      }),
      timedOut("an expect", "2026-12-06T11:02:00.000Z", {
        location: { file: at, column: 62, line: 58 },
        message: `Error: \u001b[2mexpect(\u001b[22m\u001b[31mlocator\u001b[39m\u001b[2m).\u001b[22mtoBeVisible\u001b[2m(\u001b[22m\u001b[2m)\u001b[22m failed\n\nLocator: getByRole('heading', { name: 'Board' })\nExpected: visible\nError: element(s) not found\n\nCall log:\n\u001b[2m  - Expect "toBeVisible" getByRole('heading', { name: 'Board' }) with timeout 10000ms\u001b[22m\n\u001b[2m  - waiting for getByRole('heading', { name: 'Board' })\u001b[22m\n\u001b[2m  - Test timeout of 30000ms exceeded.\u001b[22m\n\n\n  57 |   await page.goto("/agents/vent");\n> 58 |   await expect(page.getByRole("heading", { name: "Board" })).toBeVisible({ timeout: 10000 });\n     |                                                              ^\n  59 | });\n    at ${at}:58:62`,
      }),
      timedOut("a plain promise", "2026-12-06T11:03:00.000Z"),
      timedOut("a finally", "2026-12-06T11:04:00.000Z", {
        location: { file: at, column: 19, line: 56 },
        message: `Error: apiRequestContext.patch: Target page, context or browser has been closed\n\n  54 |     await read;\n  55 |   } finally {\n> 56 |     await request.patch(\`\${chatServer}/api/c/\${agent.room}\`, { data: { archived: true } });\n     |                   ^\n  57 |   }\n    at ${at}:56:19`,
      }),
    ] }],
  });
  const read = parseSpecReport(text);
  assert.ok(read && !("notMeasured" in read));
  assert.deepEqual(read.errors?.map(({ test, error, where, code, waiting }) => ({ test, error, where, code, waiting })), [
    { test: "a click", error: "Test timeout of 30000ms exceeded.", where: "agents/config.spec.ts:41", code: 'await page.getByRole("tab", { name: "Memory" }).click();', waiting: "locator.click waiting for getByRole('tab', { name: 'Memory' })" },
    { test: "an expect", error: "Test timeout of 30000ms exceeded.", where: "agents/config.spec.ts:58", code: 'await expect(page.getByRole("heading", { name: "Board" })).toBeVisible({ timeout: 10000 });', waiting: "expect(locator).toBeVisible() failed waiting for getByRole('heading', { name: 'Board' })" },
    { test: "a plain promise", error: "Test timeout of 30000ms exceeded.", where: null, code: null, waiting: undefined },
    {
      test: "a finally", error: "Test timeout of 30000ms exceeded.", where: "agents/config.spec.ts:56", code: "await request.patch(`${chatServer}/api/c/${agent.room}`, { data: { archived: true } });",
      waiting: "no call named: apiRequestContext.patch: Target page, context or browser has been closed came after the timeout, such as cleanup in a finally, and hid the hung call",
    },
  ]);
  const run = { ...specRun({ ran: 768, failed: [], flaked: ["agents/config.spec.ts"], errors: read.errors }), load: [96, 152, 229] };
  assert.match(specRunReview("ag_agent-factory", run, WAITS, NOW).flagged[0]!.excerpt, /agents\/config\.spec\.ts \(a click: Test timeout of 30000ms exceeded\. at agents\/config\.spec\.ts:41, waiting on locator\.click waiting for getByRole\('tab', \{ name: 'Memory' \}\)\)/);
});

test("a file that failed only in the full run is named with its first error and the box's load over the run", () => {
  const error = { run: "folder" as const, file: "channel/drafts.spec.ts", test: "a half-written message marks its room", error: "Error: expect(locator).toBeVisible() failed", where: "channel/drafts.spec.ts:41", code: null, ms: 7_700, start: 60_000 };
  const run = { ...specRun({ ran: 768, failed: [], flaked: ["channel/drafts.spec.ts"], errors: [error] }), load: [12, 60, 34] };
  const [item] = specRunReview("ag_agent-factory", run, WAITS, NOW).flagged;
  assert.equal(item!.kind, "spec_files_flaked");
  assert.match(item!.excerpt, /^1 spec file under apps\/chat\/test failed in the daily spec run of 2026-12-02T05:22:00\.000Z on release b4572c3 and passed when it ran alone: channel\/drafts\.spec\.ts \(a half-written message marks its room: Error: expect\(locator\)\.toBeVisible\(\) failed at channel\/drafts\.spec\.ts:41\)\. The box's 1-minute load during the run went from 12 to 60\. /);
  assert.match(item!.excerpt, /never with a longer limit/);
});

test("a run at a median box load over 160 reads amber, not measured at that load, and names no file", () => {
  const busy = { ...specRun({ ran: 769, failed: [{ file: "channel/composer.spec.ts", tests: ["a send waits"] }], flaked: ["channel/drafts.spec.ts"] }), load: [212, 777, 340, 410, 150] };
  const review = specRunReview("ag_agent-factory", busy, WAITS, NOW);
  assert.deepEqual(review.lights, [{ label: SPEC_LABEL, value: "not measured", target: MADE, color: "amber" }]);
  assert.deepEqual(review.metrics, {});
  assert.deepEqual(review.flagged.map(flag => flag.kind), ["source_error"]);
  assert.match(review.flagged[0]!.excerpt, /not measured at load 340: the run of 2026-12-02T05:22:00\.000Z on release b4572c3 ran at a median box load of 340, over 160/);
  const calm = specRunReview("ag_agent-factory", { ...busy, load: [12, 160, 40] }, WAITS, NOW);
  assert.deepEqual(calm.lights.map(one => one.color), ["red"]);
});

test("the spec light is amber, never green, when the last run is missing, failed or two days old, and its target names when that run was made", () => {
  const green = specRun({ ran: 768, failed: [] });
  const cases: [Parameters<typeof specRunReview>[1], string, RegExp][] = [
    [{ notMeasured: "/h/work/apps-chat-spec-run/last.json is missing: no daily spec run has ended yet" }, "at most 0", /last\.json is missing/],
    [specRun({ notMeasured: "the spec run ran no test: Error: Timed out waiting 120000ms from config.webServer." }), MADE, /the run of 2026-12-02T05:22:00\.000Z on release b4572c3: the spec run ran no test/],
    [specRun({ ran: 768, failed: [] }, "2026-11-29T05:22:00.000Z"), "at most 0, run of 11-29 14:22 KST", /more than two days ago/],
  ];
  for (const [run, target, reason] of cases) {
    const review = specRunReview("ag_agent-factory", run, WAITS, NOW);
    assert.deepEqual(review.metrics, {});
    assert.deepEqual(review.lights, [{ label: SPEC_LABEL, value: "not measured", target, color: "amber" }]);
    assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [["source_error", "ag_agent-factory:spec_files_red:not_measured"]]);
    assert.match(review.flagged[0]!.excerpt, reason);
  }
  const notStarted = specRunReview("ag_agent-factory", green, { notRead: "systemd-run apps-chat-spec-run failed: no bus" }, NOW);
  assert.deepEqual([notStarted.lights.map(one => one.color), notStarted.flagged.map(flag => flag.sig)], [["green"], ["ag_agent-factory:spec_run:not_started"]]);
  // A unit still active, waiting for its hour or running, leaves the last ended run to read.
  assert.deepEqual(specRunReview("ag_agent-factory", green, "running", NOW).lights, [{ label: SPEC_LABEL, value: 0, target: MADE, color: "green" }]);
  // A review whose run starts at once, since the newest result was over 26 hours old, says so on the light.
  assert.deepEqual(specRunReview("ag_agent-factory", green, { startsAt: NOW }, NOW).lights[0]!.target, `${MADE}, newest result over 26 h old, a new run started now`);
});

test("the review's run starts at the next 11:00Z, today while that is ahead, and at once with no result or one over 26 hours old", () => {
  const at = (iso: string) => Date.parse(iso);
  const ended = at("2026-12-05T11:21:00.000Z");
  assert.equal(specRunStart(at("2026-12-05T21:32:00.000Z"), ended), at("2026-12-06T11:00:00.000Z"), "the 06:32 KST review waits for the evening");
  assert.equal(specRunStart(at("2026-12-06T08:00:00.000Z"), ended), at("2026-12-06T11:00:00.000Z"), "a review before 11:00Z runs the same day");
  assert.equal(specRunStart(at("2026-12-06T11:00:00.000Z"), ended), at("2026-12-07T11:00:00.000Z"), "11:00Z itself is past");
  assert.equal(specRunStart(at("2026-12-06T13:22:00.000Z"), ended), at("2026-12-06T13:22:00.000Z"), "26 h after the last run ended it runs at once");
  assert.equal(specRunStart(at("2026-12-06T13:20:00.000Z"), ended), at("2026-12-07T11:00:00.000Z"), "under 26 h it waits");
  assert.equal(specRunStart(at("2026-12-05T21:32:00.000Z"), null), at("2026-12-05T21:32:00.000Z"), "with no result it runs at once");
});

test("a spec run's file reads back as the run, and a missing or foreign file is not measured", () => {
  const dir = mkdtempSync(join(tmpdir(), "spec-run-"));
  const file = join(dir, "last.json");
  assert.match((readSpecRun(file) as { notMeasured: string }).notMeasured, /is missing: no daily spec run has ended yet$/);
  writeFileSync(file, JSON.stringify(specRun({ ran: 1, failed: [] })));
  assert.deepEqual(readSpecRun(file), specRun({ ran: 1, failed: [] }));
  writeFileSync(file, "{}");
  assert.deepEqual(readSpecRun(file), { notMeasured: `${file} holds no spec run` });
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
    assert.deepEqual(review.metrics, {}, notMeasured);
    assert.deepEqual(review.flagged, [{ kind: "source_error", sig: "ag_agent-factory:web_type_errors:not_measured", excerpt: `web_type_errors was not measured: ${notMeasured}` }]);
  }
});

test("a missing release folder is not measured, and nothing runs", async () => {
  const none = join(tmpdir(), "no-such-release-web-checks");
  const checks = await runWebChecks(none);
  assert.deepEqual(checks, { release: "no-such-release-web-checks", types: { notMeasured: `no apps/chat release at ${none}` } });
  assert.deepEqual(Object.keys(webCheckReview("ag_agent-factory", checks).metrics), []);
});

const reds = (failedAlone: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({
  sha: "abc1234", base: "edb042f", range: "edb042f..abc1234", at: "2026-11-29T19:10:00Z", ran: 14, failedAlone, passedAlone: ["apps/chat/test/server/z.test.ts"], done: true, ...extra,
});
const RED_LABEL = "test files red on the live chat app release";
const PI_HOST_LABEL = "test files red on the live pi-host release";

test("two test files this release broke and one red before it read red as 3, and each item names the file, its failing test and the commit", () => {
  const review = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(reds([
    { file: "apps/chat/test/server/x.test.ts", test: "a send lands once", testLastChangedBy: "1a2b3c4", testLastSubject: "feat(apps/chat): sends", importsChangedBy: ["5d6e7f8", "1a2b3c4"], since: "range" },
    { file: "apps/chat/test/server/y.test.ts", test: "a room opens", commit: null, subject: null },
    { file: "apps/chat/test/server/x.test.ts", test: "a retry lands once", commit: "1a2b3c4", subject: "feat(apps/chat): sends", since: "before" },
    { file: "apps/chat/test/server/old.test.ts", test: "an old case", commit: null, subject: null, since: "before" },
  ]), "/r/test-reds.json"));
  assert.deepEqual(review.lights, [{ label: RED_LABEL, value: 3, target: "at most 0", color: "red" }]);
  assert.deepEqual(review.metrics, { test_files_red: 3, test_files_red_before: 1, test_files_flaked: 0, test_files_run: 14 });
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [
    ["test_file_red", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/x.test.ts"],
    ["test_file_red", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/y.test.ts"],
    ["test_file_red_before", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/old.test.ts"],
  ]);
  assert.equal(review.flagged[0]!.excerpt, 'apps/chat/test/server/x.test.ts fails when it runs alone on the live chat app release abc1234, and it passes on edb042f, the release before. ' +
    'Its failing tests: "a send lands once", "a retry lands once". The last commit of edb042f..abc1234 that changed the test file is 1a2b3c4 "feat(apps/chat): sends". ' +
    'Commits of edb042f..abc1234 that changed a file it imports: 5d6e7f8, 1a2b3c4.');
  assert.equal(review.flagged[1]!.excerpt, 'apps/chat/test/server/y.test.ts fails when it runs alone on the live chat app release abc1234. Its failing test: "a room opens". No commit of edb042f..abc1234 changed the test file itself.');
  assert.match(review.flagged[2]!.excerpt, /^apps\/chat\/test\/server\/old\.test\.ts fails when it runs alone on the live chat app release abc1234, and it was red before this release, on edb042f\. /);
});

test("no red test file reads green as 0, and a file red before this release counts and reads red", () => {
  assert.deepEqual(testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(reds([]), "/r/test-reds.json")),
    { metrics: { test_files_red: 0, test_files_red_before: 0, test_files_flaked: 0, test_files_run: 14 }, lights: [{ label: RED_LABEL, value: 0, target: "at most 0", color: "green" }], flagged: [] });
  const old = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(reds([{ file: "apps/chat/test/server/old.test.ts", test: "an old case", commit: null, subject: null, since: "before" }]), "/r/test-reds.json"));
  assert.deepEqual(old.lights, [{ label: RED_LABEL, value: 1, target: "at most 0", color: "red" }]);
  assert.deepEqual(old.flagged.map(flag => flag.kind), ["test_file_red_before"]);
});

test("tests that have not ended, a missing file and a file of another shape read not measured, amber, and never green", () => {
  const amber = { label: RED_LABEL, value: "not measured", target: "at most 0", color: "amber" };
  const unread = (reason: string) => ({ metrics: {}, lights: [amber], flagged: [{ kind: "source_error", sig: "ag_agent-factory:test_files_red:not_measured", excerpt: `test_files_red was not measured: ${reason}` }] });
  const review = (text: string) => testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(text, "/r/test-reds.json"));
  assert.deepEqual(review(reds([], { done: false, ran: 0, passedAlone: [] })), unread("the tests of this release have not ended: /r/test-reds.json says done is false"));
  assert.deepEqual(review("{"), unread("/r/test-reds.json is no JSON"));
  assert.deepEqual(review(JSON.stringify({ sha: "abc1234", failedAlone: [] })), unread("/r/test-reds.json has no done flag or no failedAlone list"));
  assert.deepEqual(review(reds([], { ran: undefined })), unread("/r/test-reds.json lacks sha, base, range or ran"));
  assert.deepEqual(review(reds([{ file: "apps/chat/test/server/x.test.ts" }])), unread("/r/test-reds.json: failedAlone[0] has no file or no test"));

  const release = mkdtempSync(join(tmpdir(), "test-reds-"));
  assert.deepEqual(testRedsReview("ag_agent-factory", CHAT_APP, readTestReds(CHAT_APP, release)), unread(`${join(realpathSync(release), "test-reds.json")} is missing`));
  assert.deepEqual(testRedsReview("ag_agent-factory", CHAT_APP, readTestReds(CHAT_APP, join(release, "none"))), unread(`no chat app release at ${join(release, "none")}`));
  writeFileSync(join(release, "test-reds.json"), reds([{ file: "apps/chat/test/server/x.test.ts", test: "a send lands once", commit: "1a2b3c4", subject: "feat(apps/chat): sends", since: "range" }]));
  assert.deepEqual(testRedsReview("ag_agent-factory", CHAT_APP, readTestReds(CHAT_APP, release)).lights, [{ label: RED_LABEL, value: 1, target: "at most 0", color: "red" }]);
});

const WAKES = "apps/chat/test/server/wakes.test.ts";
const flake = (file = WAKES, load: unknown = [530, 390]) => ({ file, test: "a check that never passes wakes the conversation at its deadline with its last output", load });

test("a file that flaked on the live release is a number and an item after the reds with the load at both runs, and adds no count", () => {
  const text = reds([{ file: "apps/chat/test/server/old.test.ts", test: "an old case", commit: null, subject: null, since: "before", load: [577] }],
    { flaked: [flake(), flake("apps/chat/test/server/drain.test.ts", [null])] });
  const review = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(text, "/r/test-reds.json"));
  assert.deepEqual(review.lights, [{ label: RED_LABEL, value: 1, target: "at most 0", color: "red" }]);
  assert.deepEqual(review.metrics, { test_files_red: 1, test_files_red_before: 1, test_files_flaked: 2, test_files_run: 14 });
  assert.deepEqual(review.flagged.map(flag => flag.kind), ["test_file_red_before", "test_file_flaked", "test_file_flaked"]);
  assert.equal(review.flagged[1]!.sig, `ag_agent-factory:test_file_flaked:abc1234:${WAKES}`);
  assert.equal(review.flagged[1]!.excerpt, `${WAKES} flaked on the live chat app release abc1234: "a check that never passes wakes the conversation at its deadline with its last output" ` +
    "failed when the file ran alone at box load 530, and the file passed its second alone run at box load 390.");
  assert.match(review.flagged[2]!.excerpt, /ran alone at box load unknown, and the file passed its second alone run at box load unknown\.$/);

  const bad = (flaked: unknown) => testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(reds([], { flaked }), "/r/test-reds.json"));
  assert.equal(bad("none").flagged[0]!.excerpt, "test_files_red was not measured: /r/test-reds.json: flaked is no list");
  assert.equal(bad([{ file: WAKES }]).flagged[0]!.excerpt, "test_files_red was not measured: /r/test-reds.json: flaked[0] has no file or no test");
  assert.equal(bad([{ file: WAKES }]).lights[0]!.color, "amber");
});

test("the release journal gives each file's flake count over the releases it holds, highest first, with no line drawn", () => {
  const SEARCH = "apps/chat/test/server/search-boxes.test.ts";
  const journal = [
    reds([{ file: SEARCH, test: "the Mac's threads are found", commit: null, subject: null, since: "range" }]),
    reds([], { files: [SEARCH, WAKES], flaked: [flake(SEARCH), flake()] }),
    reds([], { flaked: [flake(), flake()], done: true }),
    "{ cut off",
    reds([], { done: false, flaked: [flake(SEARCH)] }),
    reds([], { flaked: [flake()] }),
  ].join("\n");
  const history = parseFlakeHistory(`${journal}\n`, "/w/last.jsonl");
  assert.deepEqual(history, { releases: 4, unread: 2, files: [{ file: WAKES, count: 3 }, { file: SEARCH, count: 1 }], red: [] });

  const review = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(reds([], { flaked: [flake()] }), "/r/test-reds.json"), history);
  assert.equal(review.lights[0]!.color, "green");
  assert.deepEqual(review.metrics, { test_files_red: 0, test_files_red_before: 0, test_files_flaked: 1, test_files_run: 14, test_files_flaked_recent: 2, test_releases_read: 4, test_release_lines_unread: 2 });
  assert.deepEqual(review.flagged.slice(1), [
    { kind: "test_file_flaky", sig: `ag_agent-factory:test_file_flaky:${WAKES}`, count: 3, of: 4, excerpt: `${WAKES} flaked in 3 of the last 4 chat app releases: it failed alone once and passed its second alone run.` },
    { kind: "test_file_flaky", sig: `ag_agent-factory:test_file_flaky:${SEARCH}`, count: 1, of: 4, excerpt: `${SEARCH} flaked in 1 of the last 4 chat app releases: it failed alone once and passed its second alone run.` },
  ]);
  assert.deepEqual(parseFlakeHistory(reds([]), "/w/last.jsonl"), { releases: 1, unread: 0, files: [], red: [] });

  const unread = testRedsReview("ag_agent-factory", CHAT_APP, { notMeasured: "/r/test-reds.json is missing" }, history);
  assert.equal(unread.lights[0]!.color, "amber");
  assert.deepEqual(unread.flagged.map(flag => flag.kind), ["source_error", "test_file_flaky", "test_file_flaky"]);
  assert.deepEqual(unread.metrics, { test_files_flaked_recent: 2, test_releases_read: 4, test_release_lines_unread: 2 });
});

test("a missing or empty release journal reads not measured, with one item that says why", () => {
  const dir = mkdtempSync(join(tmpdir(), "flake-journal-"));
  const none = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(reds([]), "/r/test-reds.json"), readFlakeHistory(CHAT_APP, join(dir, "last.jsonl")));
  assert.deepEqual(none.metrics, { test_files_red: 0, test_files_red_before: 0, test_files_flaked: 0, test_files_run: 14 });
  assert.deepEqual(none.flagged, [{ kind: "source_error", sig: "ag_agent-factory:test_files_flaked_recent:not_measured", excerpt: `test_files_flaked_recent was not measured: ${join(dir, "last.jsonl")} is missing` }]);
  assert.equal(none.lights[0]!.color, "green");
  writeFileSync(join(dir, "last.jsonl"), `${reds([], { done: false })}\n`);
  assert.deepEqual(readFlakeHistory(CHAT_APP, join(dir, "last.jsonl")), { notMeasured: `${join(dir, "last.jsonl")} holds no line of a release whose tests ended` });
  writeFileSync(join(dir, "last.jsonl"), `${reds([], { flaked: [flake()] })}\n`);
  assert.deepEqual(readFlakeHistory(CHAT_APP, join(dir, "last.jsonl")), { releases: 1, unread: 0, files: [{ file: WAKES, count: 1 }], red: [] });
});

const CONTEXT_READS = "packages/pi-host/test/durable/context-reads.test.ts";
const DIGEST = "packages/pi-host/test/durable/digest-off-loop.test.ts";
/** What scripts/pi-host-release-tests.mjs wrote into release-e6e30a5 on 11-30, with the commit ids cut to 7 characters. */
const PI_HOST_E6E30A5 = JSON.stringify({
  sha: "e6e30a5", base: "41ce503", range: "41ce503..e6e30a5", at: "2026-11-30T05:43:56.488Z", ran: 15,
  failedAlone: [{ file: CONTEXT_READS, test: "a context read of 72 MB gives the loop a turn between small reads, and every page is the page one read gives", commit: null, subject: null, since: "before", load: [194] }],
  passedAlone: [], passedAloneRuns: {}, flaked: [], done: true,
});
const piHostReds = (failedAlone: unknown[], extra: Record<string, unknown> = {}): string => JSON.stringify({ ...JSON.parse(PI_HOST_E6E30A5), failedAlone, ...extra });
const broken = { file: DIGEST, test: "a digest of 400 entries leaves the loop free", commit: "9f8e7d6", subject: "perf(pi-host): digest", since: "range", load: [212, 180] };

test("pi-host's test-reds.json reads through the same reader into its own light and keys, and each item names pi-host, the file, the test and the commit", () => {
  const live = testRedsReview("ag_agent-factory", PI_HOST, parseTestReds(PI_HOST_E6E30A5, "/p/test-reds.json"));
  assert.deepEqual(live.lights, [{ label: PI_HOST_LABEL, value: 1, target: "at most 0", color: "red" }]);
  assert.deepEqual(live.metrics, { pi_host_test_files_red: 1, pi_host_test_files_red_before: 1, pi_host_test_files_flaked: 0, pi_host_test_files_run: 15 });
  assert.deepEqual(live.flagged, [{
    kind: "test_file_red_before", sig: `ag_agent-factory:pi_host_test_file_red:e6e30a5:${CONTEXT_READS}`,
    excerpt: `${CONTEXT_READS} fails when it runs alone on the live pi-host release e6e30a5, and it was red before this release, on 41ce503. ` +
      'Its failing test: "a context read of 72 MB gives the loop a turn between small reads, and every page is the page one read gives". No commit of 41ce503..e6e30a5 changed the test file itself.',
  }]);

  const text = piHostReds([broken, JSON.parse(PI_HOST_E6E30A5).failedAlone[0]], { flaked: [{ file: "packages/pi-host/test/durable/wake.test.ts", test: "a wake fires once", load: [240, 150], before: "failed" }] });
  const history = parseFlakeHistory([piHostReds([], { flaked: [{ file: DIGEST, test: "a digest", load: [300, 90], before: "passed" }] }), PI_HOST_E6E30A5, piHostReds([], { done: false })].join("\n"), "/w/last.jsonl");
  const review = testRedsReview("ag_agent-factory", PI_HOST, parseTestReds(text, "/p/test-reds.json"), history);
  assert.deepEqual(review.lights, [{ label: PI_HOST_LABEL, value: 2, target: "at most 0", color: "red" }]);
  assert.deepEqual(review.metrics, {
    pi_host_test_files_red: 2, pi_host_test_files_red_before: 1, pi_host_test_files_flaked: 1, pi_host_test_files_run: 15,
    pi_host_test_files_flaked_recent: 1, pi_host_test_releases_read: 2, pi_host_test_release_lines_unread: 1,
  });
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [
    ["test_file_red", `ag_agent-factory:pi_host_test_file_red:e6e30a5:${DIGEST}`],
    ["test_file_red_before", `ag_agent-factory:pi_host_test_file_red:e6e30a5:${CONTEXT_READS}`],
    ["test_file_flaked", "ag_agent-factory:pi_host_test_file_flaked:e6e30a5:packages/pi-host/test/durable/wake.test.ts"],
    ["test_file_flaky", `ag_agent-factory:pi_host_test_file_flaky:${DIGEST}`],
  ]);
  assert.equal(review.flagged[0]!.excerpt, `${DIGEST} fails when it runs alone on the live pi-host release e6e30a5, and it passes on 41ce503, the release before. ` +
    'Its failing test: "a digest of 400 entries leaves the loop free". The last commit of 41ce503..e6e30a5 that changed the test file is 9f8e7d6 "perf(pi-host): digest".');
  assert.equal(review.flagged[2]!.excerpt, 'packages/pi-host/test/durable/wake.test.ts flaked on the live pi-host release e6e30a5: "a wake fires once" failed when the file ran alone at box load 240, and the file passed its second alone run at box load 150.');
  assert.equal(review.flagged[3]!.excerpt, `${DIGEST} flaked in 1 of the last 2 pi-host releases: it failed alone once and passed its second alone run.`);
});

const PY_BASH = "packages/pi-rlm/python/test/test_bash.py";
const PY_REPL = "packages/pi-rlm/python/test/test_repl.py";

test("a pi-rlm Python test file reads like a node file: its repo path is the item, a later release that ran it clears it, and a flake counts", () => {
  const sigkill = { file: PY_BASH, test: "test_construction_cleanup_uses_windows_signal_without_sigkill", commit: "464774e", subject: "fix(pi-rlm): bash cleanup", since: "range", load: [12] };
  const earlier = piHostReds([{ file: PY_REPL, test: "test_sigint_interrupts_a_cell", commit: null, subject: null, since: "before" }], { sha: "aaaaaaa", files: [PY_REPL] });
  const history = parseFlakeHistory([earlier, piHostReds([], { sha: "bbbbbbb", files: [PY_REPL], flaked: [{ file: PY_REPL, test: "test_sigint_interrupts_a_cell", load: [300, 20] }] })].join("\n"), "/w/last.jsonl");
  const review = testRedsReview("ag_agent-factory", PI_HOST, parseTestReds(piHostReds([sigkill], { files: [PY_BASH] }), "/p/test-reds.json"), history);
  assert.deepEqual(review.lights, [{ label: PI_HOST_LABEL, value: 1, target: "at most 0", color: "red" }]);
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [
    ["test_file_red", `ag_agent-factory:pi_host_test_file_red:e6e30a5:${PY_BASH}`],
    ["test_file_flaky", `ag_agent-factory:pi_host_test_file_flaky:${PY_REPL}`],
  ]);
  assert.equal(review.flagged[0]!.excerpt, `${PY_BASH} fails when it runs alone on the live pi-host release e6e30a5, and it passes on 41ce503, the release before. ` +
    'Its failing test: "test_construction_cleanup_uses_windows_signal_without_sigkill". The last commit of 41ce503..e6e30a5 that changed the test file is 464774e "fix(pi-rlm): bash cleanup".');
});

/** A home folder with a live release of `release` that holds `testReds`, and its journal with the lines `journal`; each part is left out when undefined. */
function liveUnder(home: string, release: TestedRelease, testReds: string | undefined, journal?: string): void {
  const folder = join(home, release.current, "..", "release-abc1234");
  mkdirSync(folder, { recursive: true });
  symlinkSync(folder, join(home, release.current));
  if (testReds !== undefined) writeFileSync(join(folder, "test-reds.json"), testReds);
  if (journal === undefined) return;
  mkdirSync(join(home, release.journal, ".."), { recursive: true });
  writeFileSync(join(home, release.journal), `${journal}\n`);
}
const X_BROKEN = { file: "apps/chat/test/server/x.test.ts", test: "a send lands once", commit: "1a2b3c4", subject: "feat(apps/chat): sends", since: "range" };

test("the live review reads both releases under one home: one light each, the chat app's first, and the two share no key and no sig", () => {
  const home = mkdtempSync(join(tmpdir(), "tested-releases-"));
  liveUnder(home, CHAT_APP, reds([X_BROKEN], { flaked: [flake()] }), reds([], { flaked: [flake()] }));
  liveUnder(home, PI_HOST, piHostReds([broken]), piHostReds([], { flaked: [{ file: DIGEST, test: "a digest", load: [300, 90] }] }));
  const review = liveTestsReview("ag_agent-factory", home);
  assert.deepEqual(review.lights, [
    { label: RED_LABEL, value: 1, target: "at most 0", color: "red" },
    { label: PI_HOST_LABEL, value: 1, target: "at most 0", color: "red" },
  ]);
  assert.deepEqual(review.metrics, {
    test_files_red: 1, test_files_red_before: 0, test_files_flaked: 1, test_files_run: 14, test_files_flaked_recent: 1, test_releases_read: 1, test_release_lines_unread: 0,
    pi_host_test_files_red: 1, pi_host_test_files_red_before: 0, pi_host_test_files_flaked: 0, pi_host_test_files_run: 15,
    pi_host_test_files_flaked_recent: 1, pi_host_test_releases_read: 1, pi_host_test_release_lines_unread: 0,
  });
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [
    ["test_file_red", "ag_agent-factory:test_file_red:abc1234:apps/chat/test/server/x.test.ts"],
    ["test_file_flaked", `ag_agent-factory:test_file_flaked:abc1234:${WAKES}`],
    ["test_file_flaky", `ag_agent-factory:test_file_flaky:${WAKES}`],
    ["test_file_red", `ag_agent-factory:pi_host_test_file_red:e6e30a5:${DIGEST}`],
    ["test_file_flaky", `ag_agent-factory:pi_host_test_file_flaky:${DIGEST}`],
  ]);
  assert.deepEqual(review.flagged.map(flag => / on the live (chat app|pi-host) release | of the last 1 (chat app|pi-host) release:/.exec(flag.excerpt)?.slice(1).find(Boolean)), ["chat app", "chat app", "chat app", "pi-host", "pi-host"]);

  const same = mkdtempSync(join(tmpdir(), "tested-releases-"));
  for (const release of [CHAT_APP, PI_HOST]) liveUnder(same, release, reds([X_BROKEN], { flaked: [flake()] }), reds([], { flaked: [flake()] }));
  const both = liveTestsReview("ag_agent-factory", same);
  assert.equal(Object.keys(both.metrics).length, 14, "the same file in both releases still gives each release its own 7 numbers");
  assert.equal(new Set(both.flagged.map(flag => flag.sig)).size, both.flagged.length);
});

test("a pi-host release with no link, no file or tests not ended reads not measured, amber, beside the chat app's count, and never green", () => {
  const amber = { label: PI_HOST_LABEL, value: "not measured", target: "at most 0", color: "amber" };
  const chatRed = { label: RED_LABEL, value: 1, target: "at most 0", color: "red" };
  const under = (piHost?: (home: string) => void) => {
    const home = mkdtempSync(join(tmpdir(), "tested-releases-"));
    liveUnder(home, CHAT_APP, reds([X_BROKEN]), reds([]));
    piHost?.(home);
    return { home, review: liveTestsReview("ag_agent-factory", home) };
  };
  const reasons = (review: ReturnType<typeof liveTestsReview>) => review.flagged.filter(flag => flag.kind === "source_error").map(flag => [flag.sig, flag.excerpt]);

  const none = under();
  assert.deepEqual(none.review.lights, [chatRed, amber]);
  assert.deepEqual(reasons(none.review), [
    ["ag_agent-factory:pi_host_test_files_red:not_measured", `pi_host_test_files_red was not measured: no pi-host release at ${join(none.home, PI_HOST.current)}`],
    ["ag_agent-factory:pi_host_test_files_flaked_recent:not_measured", `pi_host_test_files_flaked_recent was not measured: ${join(none.home, PI_HOST.journal)} is missing`],
  ]);
  assert.deepEqual(Object.keys(none.review.metrics).filter(key => key.startsWith("pi_host_")), []);
  assert.equal(none.review.metrics.test_files_red, 1);

  const noFile = under(home => liveUnder(home, PI_HOST, undefined, PI_HOST_E6E30A5));
  assert.deepEqual(noFile.review.lights, [chatRed, amber]);
  assert.deepEqual(reasons(noFile.review), [["ag_agent-factory:pi_host_test_files_red:not_measured", `pi_host_test_files_red was not measured: ${join(realpathSync(join(noFile.home, PI_HOST.current)), "test-reds.json")} is missing`]]);
  assert.deepEqual(Object.keys(noFile.review.metrics).filter(key => key.startsWith("pi_host_")), ["pi_host_test_files_flaked_recent", "pi_host_test_releases_read", "pi_host_test_release_lines_unread"]);

  const running = under(home => liveUnder(home, PI_HOST, piHostReds([], { done: false }), PI_HOST_E6E30A5));
  assert.deepEqual(running.review.lights, [chatRed, amber]);
  assert.match(reasons(running.review)[0]![1]!, /^pi_host_test_files_red was not measured: the tests of this release have not ended: .+\/test-reds\.json says done is false$/);

  const piHostOnly = mkdtempSync(join(tmpdir(), "tested-releases-"));
  liveUnder(piHostOnly, PI_HOST, piHostReds([broken], { files: [DIGEST, CONTEXT_READS] }), PI_HOST_E6E30A5);
  assert.deepEqual(liveTestsReview("ag_agent-factory", piHostOnly).lights, [{ label: RED_LABEL, value: "not measured", target: "at most 0", color: "amber" }, { label: PI_HOST_LABEL, value: 1, target: "at most 0", color: "red" }]);
});

test("a file red on release A that release B did not run reads red until release C runs it green", () => {
  const OLD = "apps/chat/test/server/api-md.test.ts";
  const OTHER = "apps/chat/test/server/other.test.ts";
  const a = reds([{ file: OLD, test: "API.md lists every live event", commit: null, subject: null, since: "before" }], { sha: "aaaaaaa", base: "0000000", range: "0000000..aaaaaaa", files: [OLD, OTHER] });
  const b = reds([], { sha: "bbbbbbb", base: "aaaaaaa", range: "aaaaaaa..bbbbbbb", ran: 1, files: [OTHER], passedAlone: [] });
  const c = reds([], { sha: "ccccccc", base: "bbbbbbb", range: "bbbbbbb..ccccccc", ran: 1, files: [OLD], passedAlone: [] });
  const onB = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(b, "/r/test-reds.json"), parseFlakeHistory([a, b].join("\n"), "/w/last.jsonl"));
  assert.deepEqual(onB.lights, [{ label: RED_LABEL, value: 1, target: "at most 0", color: "red" }]);
  assert.deepEqual(onB.metrics, { test_files_red: 1, test_files_red_before: 1, test_files_flaked: 0, test_files_run: 1, test_files_flaked_recent: 0, test_releases_read: 2, test_release_lines_unread: 0 });
  assert.deepEqual(onB.flagged.map(flag => [flag.kind, flag.sig]), [["test_file_red_before", `ag_agent-factory:test_file_red:aaaaaaa:${OLD}`]]);
  assert.equal(onB.flagged[0]!.excerpt, `${OLD} failed alone on the chat app release aaaaaaa, and no release since ran it, and it was red before that release, on 0000000. ` +
    'Its failing test: "API.md lists every live event". No commit of 0000000..aaaaaaa changed the test file itself.');
  const onBWithoutJournal = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(b, "/r/test-reds.json"));
  assert.equal(onBWithoutJournal.lights[0]!.color, "green");
  const onC = testRedsReview("ag_agent-factory", CHAT_APP, parseTestReds(c, "/r/test-reds.json"), parseFlakeHistory([a, b, c].join("\n"), "/w/last.jsonl"));
  assert.deepEqual(onC.lights, [{ label: RED_LABEL, value: 0, target: "at most 0", color: "green" }]);
  assert.deepEqual(onC.flagged, []);
  const journalOnly = parseFlakeHistory([a, b, c].join("\n"), "/w/last.jsonl");
  assert.deepEqual("notMeasured" in journalOnly ? null : journalOnly.red, []);
});

test("heavy is found in a PATH folder, then at its fallback, else not at all", () => {
  const dir = mkdtempSync(join(tmpdir(), "find-on-path-"));
  writeFileSync(join(dir, "heavy"), "#!/bin/sh\n");
  assert.equal(findOnPath("heavy", `/no-such-dir:${dir}`, "/no-such-file"), join(dir, "heavy"));
  assert.equal(findOnPath("heavy", "/no-such-dir", join(dir, "heavy")), join(dir, "heavy"));
  assert.equal(findOnPath("heavy", "", "/no-such-file"), undefined);
});

test("only the agent whose record holds the table's role gets the web numbers, and another agent's review is what it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-checks-"));
  const db = new DatabaseSync(join(dir, "chat.sqlite"));
  db.exec("CREATE TABLE agents_agents (id TEXT PRIMARY KEY, body TEXT); CREATE TABLE posts (room TEXT, ord INTEGER, body TEXT)");
  for (const id of ["ag_probe", "ag_owner"]) db.prepare("INSERT INTO agents_agents VALUES (?, ?)").run(id, JSON.stringify({ id, slug: id.slice(3), name: id.slice(3), room: `dm_${id.slice(3)}`, ...(id === "ag_owner" ? { roles: ["platform"] } : {}) }));
  db.prepare("INSERT INTO posts VALUES (?, ?, ?)").run("dm_probe", 1, JSON.stringify({ id: "p1", author: "owner", text: "hi", at: 1_000 }));
  db.close();
  const read = (agent: string, ownChecks?: typeof OWN_CHECKS) => runAreaReview({ agent, db: join(dir, "chat.sqlite"), agentsDir: join(dir, "agents"), ledger: join(dir, "none.json"), now: 2_000, jobStarts: async () => ({ jobs: [] }), agentModel: async () => "claude-fable-5-2", ...(ownChecks ? { ownChecks } : {}) });
  const ran: string[] = [];
  const table: typeof OWN_CHECKS = { platform: async agentId => {
    ran.push(agentId);
    return { ...webCheckReview(agentId, { ...clean, types: { errors: 1, warnings: 0, lines: ["src/App.svelte:3 Type 'string' is not assignable to type 'number'."] } }),
      lights: testRedsReview(agentId, CHAT_APP, { notMeasured: "/r/test-reds.json is missing" }).lights };
  } };

  // The live table names the platform role alone, which only ag_owner's record holds, so this read of another agent starts no check.
  assert.deepEqual(Object.keys(OWN_CHECKS), ["platform"]);
  const before = await read("ag_probe", {});
  assert.equal(JSON.stringify(await read("ag_probe")), JSON.stringify(before));
  assert.equal(JSON.stringify(await read("ag_probe", table)), JSON.stringify(before));
  assert.deepEqual(ran, []);
  assert.ok(!("web_type_errors" in before.metrics) && !("spec_files_red" in before.metrics));
  assert.deepEqual(before.flagged.map(flag => flag.kind), ["area_review", "owner_post"]);

  const owner = await read("ag_owner", table);
  const plain = await read("ag_owner", {});
  assert.deepEqual(ran, ["ag_owner"]);
  assert.deepEqual(owner.metrics, { ...plain.metrics, web_type_errors: 1 });
  assert.equal(owner.n, plain.n);
  assert.deepEqual(owner.lights, [...plain.lights, { label: RED_LABEL, value: "not measured", target: "at most 0", color: "amber" }]);
  assert.equal(plain.lights.length, 2);
  assert.deepEqual(owner.flagged.map(flag => flag.kind), [...plain.flagged.map(flag => flag.kind), "web_type_errors"]);
});

test("while no live agent's record holds a role of the table, every review says so in an item and on stderr, and no agent id stands in (c281)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "own-checks-unheld-"));
  const db = new DatabaseSync(join(dir, "chat.sqlite"));
  db.exec("CREATE TABLE agents_agents (id TEXT PRIMARY KEY, body TEXT); CREATE TABLE posts (room TEXT, ord INTEGER, body TEXT)");
  const rows = [{ id: "ag_agent-factory" }, { id: "ag_old", roles: ["platform"], archived: true }, { id: "ag_walk", roles: ["platform"], test: true }];
  for (const row of rows) db.prepare("INSERT INTO agents_agents VALUES (?, ?)").run(row.id, JSON.stringify({ ...row, slug: row.id.slice(3), name: row.id.slice(3), room: `dm_${row.id.slice(3)}` }));
  db.close();
  const ran: string[] = [];
  const table: typeof OWN_CHECKS = { platform: async agentId => (ran.push(agentId), { metrics: { web_type_errors: 0 }, flagged: [] }) };
  const written: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => (written.push(String(chunk)), true)) as typeof process.stderr.write;
  let review;
  try {
    review = await runAreaReview({ agent: "ag_agent-factory", db: join(dir, "chat.sqlite"), agentsDir: join(dir, "agents"), ledger: join(dir, "none.json"), now: 2_000, jobStarts: async () => ({ jobs: [] }), agentModel: async () => "claude-fable-5-2", ownChecks: table });
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(ran, [], "agent factory's id runs no role's checks");
  assert.ok(!("web_type_errors" in review.metrics));
  const item = review.flagged.find(flag => flag.sig === "ag_agent-factory:role_unheld:platform");
  assert.equal(item?.kind, "source_error");
  assert.match(item!.excerpt, /no live agent holds the platform role, so no Area review runs its checks; the owner sets it with PUT \/api\/agents\/:id\/roles/);
  assert.ok(written.some(line => line.startsWith("area-review: no live agent holds the platform role")), written.join(""));
});
