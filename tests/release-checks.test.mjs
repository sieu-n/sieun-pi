// scripts/release-checks.mjs on a temp git repo: a failed check names each failing file and the commit of the range that last changed it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { baseOf, changedTests, check, CheckFailed, checkTests, liveLine, parsers, rangeOf, recordTestReds, redsLines, testReds } from "../scripts/release-checks.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A repo with app/src/a.ts and app/test/a.test.ts, then a second commit that changes a.ts; returns both commits. */
function repoWithTwoCommits() {
  const repo = mkdtempSync(join(tmpdir(), "release-checks-"));
  dirs.push(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(repo, "app/src"), { recursive: true });
  mkdirSync(join(repo, "app/test/deep"), { recursive: true });
  writeFileSync(join(repo, "app/src/a.ts"), "export const a: number = 1;\n");
  writeFileSync(join(repo, "app/src/b.ts"), "export const b = 2;\n");
  writeFileSync(join(repo, "app/test/a.test.ts"), 'import { a } from "../src/a.ts";\n');
  writeFileSync(join(repo, "app/test/deep/b.test.ts"), 'import { b } from "../../src/b.ts";\n');
  git("add", ".");
  git("commit", "-qm", "first");
  const first = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app/src/a.ts"), 'export const a: number = "one";\n');
  git("commit", "-qam", "a becomes a string");
  return { repo, first, second: git("rev-parse", "HEAD") };
}

test("each parser reads the failing file, and the line where the tool gives one", () => {
  assert.deepEqual(parsers.tsc("server/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n"),
    [{ file: "server/app.ts", line: 12, what: "TS2322: Type 'string' is not assignable to type 'number'." }]);
  assert.deepEqual(parsers.svelteCheck("/r/web/\u001b[32msrc/App.svelte\u001b[39m:3:9\n\u001b[31mError\u001b[39m: Type 'string' is not assignable to type 'number'. (ts)\n"),
    [{ file: "/r/web/src/App.svelte", line: 3, what: "Type 'string' is not assignable to type 'number'. (ts)" }]);
  assert.deepEqual(parsers.nodeTest("✖ early (1ms)\n✖ failing tests:\n\ntest at test/server/x.test.ts:1:552\n✖ a name (3.5ms)\n  Error: no\n"),
    [{ file: "test/server/x.test.ts", what: "a name" }]);
  const unittest = ["setUpClass (test_demo.Broken) ... ERROR", "test_fails (test_demo.Things.test_fails)", "Docstring line. ... FAIL", "",
    "=".repeat(70), "ERROR: setUpClass (test_demo.Broken)", "-".repeat(70), "RuntimeError: setup", "", "=".repeat(70),
    "FAIL: test_fails (test_demo.Things.test_fails)", "Docstring line.", "-".repeat(70), "AssertionError: 1 != 2", "", "=".repeat(70),
    "ERROR: test_imp (unittest.loader._FailedTest.test_imp)", "-".repeat(70), "ImportError: Failed to import test module: test_imp", "", "FAILED (failures=1, errors=2)"].join("\n");
  assert.deepEqual(parsers.unittest(unittest), [{ file: "test_demo.py", what: "Broken.setUpClass" }, { file: "test_demo.py", what: "Things.test_fails" },
    { file: "test_imp.py", what: "test_imp did not import" }]);
});

test("a failed check names the file, its line and the commit of the range that last changed it", async () => {
  const { repo, first, second } = repoWithTwoCommits();
  const failing = { name: "typecheck", command: "sh", args: ["-c", "echo \"src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\"; exit 2"],
    cwd: join(repo, "app"), env: process.env, parse: parsers.tsc, tree: repo, repo, range: rangeOf(first, second), scope: ["app"] };
  await assert.rejects(check(failing), error => {
    assert.ok(error instanceof CheckFailed);
    assert.deepEqual(error.failing, ["src/a.ts"]);
    assert.match(error.message, /^typecheck failed \(exit 2\) for [0-9a-f]{7}\.\.[0-9a-f]{7}, in 1 file\(s\):\n {2}app\/src\/a\.ts:1 TS2322: /);
    assert.match(error.message, new RegExp(`last changed by ${second.slice(0, 7)}\\S* a becomes a string$`));
    return true;
  });
  await assert.rejects(check({ ...failing, args: ["-c", "echo \"src/b.ts(1,1): error TS1: no\"; exit 1"] }), error => {
    assert.match(error.message, /app\/src\/b\.ts:1 TS1: no\n {4}not changed in [0-9a-f.]+, so a file it reads changed\nCommits of [0-9a-f.]+ under app:\n {2}[0-9a-f]+ a becomes a string$/);
    return true;
  });
  await check({ ...failing, args: ["-c", "exit 0"] });
});

test("the changed tests are the ones that reach a file changed in the range, in any folder under test", () => {
  const { repo, first, second } = repoWithTwoCommits();
  assert.deepEqual(changedTests(repo, repo, "app", first, second, ["src", "test"]), ["test/a.test.ts"]);
  assert.deepEqual(changedTests(repo, repo, "app", null, second, ["src", "test"]), []);
  assert.equal(baseOf(repo, first, second), first);
  assert.equal(baseOf(repo, second, first), null);
  assert.equal(baseOf(repo, undefined, second), null);
});

const FAILING = 'import { test } from "node:test";\ntest("fails", () => { throw new Error("no"); });\n';
const PASSING = 'import { test } from "node:test";\ntest("passes", () => {});\n';
const ONCE = 'import { existsSync, writeFileSync } from "node:fs";\nimport { test } from "node:test";\n' +
  'test("fails on its first run", () => { if (!existsSync("ran-once")) { writeFileSync("ran-once", ""); throw new Error("first run"); } });\n';

/** The two-commit repo as the release's folder and a folder for the release before, each with the named test files under app/test. */
function releaseAndBefore(now, before) {
  const made = repoWithTwoCommits();
  const live = mkdtempSync(join(tmpdir(), "release-checks-before-"));
  dirs.push(live);
  for (const [dir, files] of [[made.repo, now], [live, before]]) {
    symlinkSync(join(import.meta.dirname, "../node_modules"), join(dir, "node_modules"));
    mkdirSync(join(dir, "app/test"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, `app/test/${name}.test.mjs`), text);
  }
  const range = rangeOf(made.first, made.second);
  return { ...made, live, range, suite: { name: "suite", cwd: join(made.repo, "app"), env: process.env, tree: made.repo, repo: made.repo, range, scope: ["app"],
    baseline: { cwd: join(live, "app"), tree: live, sha: made.first } } };
}

const TWICE = 'import { appendFileSync, readFileSync } from "node:fs";\nimport { test } from "node:test";\n' +
  'test("fails on its first two runs", () => { appendFileSync("ran-twice", "x"); if (readFileSync("ran-twice", "utf8").length < 3) throw new Error("early run"); });\n';
const LATE = 'import { appendFileSync, readFileSync } from "node:fs";\nimport { test } from "node:test";\n' +
  'test("fails on its first two runs here", () => { appendFileSync("ran-late", "x"); if (readFileSync("ran-late", "utf8").length < 3) throw new Error("early run"); });\n';
const withoutLoad = reds => ({ ...reds, failedAlone: reds.failedAlone.map(({ load: _load, ...red }) => red), flaked: reds.flaked.map(({ load: _load, ...flake }) => flake),
  passedAlone: [...reds.passedAlone].sort(), passedAloneRuns: Object.fromEntries(Object.entries(reds.passedAloneRuns).map(([file, { run }]) => [file, run])) });

test("the reds split into files the range broke, files red on the release before too and files that passed alone", async () => {
  const { suite, range, first, second } = releaseAndBefore({ red: FAILING, broken: FAILING, added: FAILING, once: ONCE, twice: TWICE, late: LATE, ok: PASSING },
    { red: FAILING, broken: PASSING, twice: PASSING, late: FAILING });
  const tests = ["red", "broken", "added", "once", "twice", "late", "ok"].map(name => `test/${name}.test.mjs`);
  const started = Date.now();
  const reds = await testReds({ ...suite, tests, secondRunAfterMs: 1500 });
  assert.ok(Date.now() - started >= 1500, "the second alone run waits for its time");
  assert.deepEqual(withoutLoad(reds), { ran: 7, files: tests.map(test => `app/${test}`), passedAlone: ["app/test/once.test.mjs"], passedAloneRuns: { "app/test/once.test.mjs": 1 },
    flaked: [{ file: "app/test/late.test.mjs", test: "fails on its first two runs here", before: "failed" },
      { file: "app/test/twice.test.mjs", test: "fails on its first two runs", before: "passed" }], failedAlone: [
      { file: "app/test/added.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "range" },
      { file: "app/test/broken.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "range" },
      { file: "app/test/red.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "before" },
    ] });
  const loadCounts = Object.fromEntries([...reds.failedAlone, ...reds.flaked].map(red => [red.file, red.load.length]).concat(Object.entries(reds.passedAloneRuns).map(([file, { load }]) => [file, load.length])));
  assert.deepEqual(loadCounts, { "app/test/added.test.mjs": 1, "app/test/broken.test.mjs": 2, "app/test/red.test.mjs": 2, "app/test/once.test.mjs": 1, "app/test/twice.test.mjs": 2, "app/test/late.test.mjs": 2 });
  const before = first.slice(0, 7);
  const fixed = { ran: 6, passedAlone: ["app/test/once.test.mjs"], passedAloneRuns: { "app/test/once.test.mjs": { run: 1, load: [120] } },
    flaked: [{ file: "app/test/twice.test.mjs", test: "fails on its first two runs", load: [283, 190], before: "passed" },
      { file: "app/test/late.test.mjs", test: "fails on its first two runs here", load: [194, 72], before: "failed" }], failedAlone: [
      { file: "app/test/added.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "range", load: [200] },
      { file: "app/test/broken.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "range", load: [280, 250] },
      { file: "app/test/red.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "before", load: [null, null] },
    ] };
  assert.deepEqual(redsLines(suite, fixed), [
    `suite: 6 test file(s) ran for ${range}: 2 broken by the range, 1 red before it, 2 flaked, 1 passed alone.`,
    `2 test file(s) broken by ${range}: each fails alone, and ${before}, the release before, passes it or does not hold it:`,
    "  app/test/added.test.mjs, red from this range: fails (box load 200)", `    the test file did not change in ${range}`,
    "  app/test/broken.test.mjs, red from this range: fails (box load 280, then 250)", `    the test file did not change in ${range}`,
    `Commits of ${range} under app:`, `  ${second.slice(0, 7)} a becomes a string`,
    `1 test file(s) red before this release, on ${before} too:`, "  app/test/red.test.mjs, red before this range: fails",
    "2 test file(s) flaked: failed alone once and passed alone on a second run:",
    "  app/test/twice.test.mjs fails on its first two runs: failed alone at load 283, passed alone at load 190",
    "  app/test/late.test.mjs fails on its first two runs here: failed alone at load 194, passed alone at load 72, and failed once on the release before too",
    "1 test file(s) failed beside the other files and passed alone:", "  app/test/once.test.mjs passed alone (box load 120)",
  ]);
  assert.equal(liveLine("release-abc1234", fixed), "release-abc1234 is live, with 3 red test file(s) and 2 that flaked: " +
    "app/test/added.test.mjs red from this range, app/test/broken.test.mjs red from this range, app/test/red.test.mjs red before this range");
  assert.equal(liveLine("release-abc1234", { failedAlone: [], flaked: [] }), "release-abc1234 is live, with 0 red test file(s) and 0 that flaked");
});

test("a failing file names the commit of the range that last changed it, and with no release before it counts as broken by the range", async () => {
  const { repo, first, second } = repoWithTwoCommits();
  symlinkSync(join(import.meta.dirname, "../node_modules"), join(repo, "node_modules"));
  writeFileSync(join(repo, "app/test/a.test.ts"), 'import { test } from "node:test";\nimport { a } from "../src/a.ts";\nimport type { B } from "../src/b.ts";\ntest("a is a number", () => { throw new Error(String(a)); });\n');
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("commit", "-qam", "the a test fails");
  const third = git("rev-parse", "HEAD");
  const suite = { name: "suite", cwd: join(repo, "app"), env: process.env, tree: repo, repo, range: rangeOf(first, third), scope: ["app"], tests: ["test/a.test.ts"] };
  assert.deepEqual(withoutLoad(await testReds(suite)).failedAlone, [{ file: "app/test/a.test.ts", test: "a is a number", testLastChangedBy: third.slice(0, 7), testLastSubject: "the a test fails", importsChangedBy: [second.slice(0, 7)], since: "range" }]);
  await assert.rejects(checkTests(suite), error => {
    assert.ok(error instanceof CheckFailed);
    assert.match(error.message, new RegExp(`1 test file\\(s\\) broken by ${suite.range}:\n  app/test/a\\.test\\.ts, red from this range: a is a number \\(box load \\d+\\)\n    the test file was last changed by ${third.slice(0, 7)} the a test fails\n    files it imports changed in ${suite.range} by ${second.slice(0, 7)}$`));
    return true;
  });
  assert.notEqual(second, third);
});

test("as a gate, only a file the range broke fails the check", async () => {
  const { suite } = releaseAndBefore({ red: FAILING, broken: FAILING, once: ONCE, ok: PASSING }, { red: FAILING, broken: PASSING });
  assert.equal((await checkTests({ ...suite, secondRunAfterMs: 0, tests: ["test/red.test.mjs", "test/once.test.mjs", "test/ok.test.mjs"] })).failedAlone.length, 1);
  await checkTests({ ...suite, secondRunAfterMs: 0, tests: ["test/red.test.mjs"] });
  await assert.rejects(checkTests({ ...suite, secondRunAfterMs: 0, tests: ["test/broken.test.mjs"] }), /1 test file\(s\) broken by /);
  await assert.rejects(checkTests({ ...suite, baseline: undefined, tests: ["test/red.test.mjs"] }), /1 test file\(s\) broken by /);
});

test("a live release's reds go to test-reds.json, not done while the tests run, and to a journal of the last 20 releases", async () => {
  const { suite, range, first, second, repo } = releaseAndBefore({ red: FAILING, ok: PASSING }, { red: FAILING });
  const file = join(repo, "test-reds.json");
  const journal = join(repo, "journal/last.jsonl");
  mkdirSync(join(repo, "journal"));
  writeFileSync(journal, Array.from({ length: 25 }, (_, n) => `{"n":${n}}\n`).join(""));
  writeFileSync(join(repo, "app/test/reads.test.mjs"), `import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nimport { test } from "node:test";\n` +
    `test("the file says not done", () => { const now = JSON.parse(readFileSync(${JSON.stringify(file)}, "utf8")); assert.deepEqual([now.done, now.failedAlone, now.passedAlone, now.ran], [false, [], [], 3]); });\n`);
  const reds = await recordTestReds({ ...suite, secondRunAfterMs: 0, tests: ["test/red.test.mjs", "test/ok.test.mjs", "test/reads.test.mjs"], file, journal, sha: second, base: first });
  const written = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(written), ["sha", "base", "range", "at", "ran", "files", "failedAlone", "passedAlone", "passedAloneRuns", "flaked", "done"]);
  assert.deepEqual({ ...written, at: "", failedAlone: withoutLoad(written).failedAlone }, { sha: second, base: first, range, at: "", ran: 3, files: ["app/test/red.test.mjs", "app/test/ok.test.mjs", "app/test/reads.test.mjs"], passedAlone: [], passedAloneRuns: {}, flaked: [], done: true,
    failedAlone: [{ file: "app/test/red.test.mjs", test: "fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "before" }] });
  assert.equal(written.failedAlone[0].load.length, 2);
  assert.deepEqual(reds.failedAlone, written.failedAlone);
  const lines = readFileSync(journal, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.length, 20);
  assert.deepEqual([lines[0], lines[19]], [{ n: 6 }, written]);
});
