// scripts/pi-host-release-tests.mjs on temp git repos: which pi-rlm Python and sieun-rules test files a range picks, and red files in test-reds.json.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { holdRun, nodeTests, pythonTests, rulesTests, testEnv } from "../scripts/pi-host-release-tests.mjs";
import { liveLine } from "../scripts/release-checks.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const PY = "packages/pi-rlm/python";

/** A temp git repo; `commit(files, message)` writes the files and returns the new commit. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "pi-host-release-tests-"));
  dirs.push(dir);
  const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = (files, message) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); }
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

test("a range picks a changed Python test file, the test files that import it or name a changed file, and every one on any other change under pi-rlm/python", () => {
  const { dir, commit } = repo();
  const first = commit({ [`${PY}/src/rlm/a.py`]: "A = 1\n", [`${PY}/test/test_a.py`]: "from rlm.a import A\nX = A\n", [`${PY}/test/test_b.py`]: "from test_a import X\n",
    [`${PY}/test/test_c.py`]: 'FIXTURE = Path(__file__).parents[3] / "pi-harness" / "fixtures" / "terms.json"\n', "packages/pi-harness/fixtures/terms.json": "[]\n",
    "packages/other/terms.json": "[]\n", [`${PY}/test/helper.py`]: "", "packages/pi-host/src/x.ts": "export const x = 1;\n" }, "first");
  const testA = commit({ [`${PY}/test/test_a.py`]: "from rlm.a import A\nX = A + 1\n" }, "test_a changes");
  const host = commit({ "packages/pi-host/src/x.ts": "export const x = 2;\n" }, "pi-host only");
  const fixture = commit({ "packages/pi-harness/fixtures/terms.json": "[1]\n" }, "a fixture test_c reads changes");
  const other = commit({ "packages/other/terms.json": "[1]\n" }, "a file of the same name elsewhere changes");
  const src = commit({ [`${PY}/src/rlm/a.py`]: "A = 2\n" }, "a.py changes");
  const lock = commit({ [`${PY}/uv.lock`]: "version = 1\n" }, "uv.lock changes");
  const all = ["test_a.py", "test_b.py", "test_c.py"].map(name => `../pi-rlm/python/test/${name}`);
  assert.deepEqual(pythonTests(dir, dir, first, testA), all.slice(0, 2));
  assert.deepEqual(pythonTests(dir, dir, testA, host), []);
  assert.deepEqual(pythonTests(dir, dir, host, fixture), all.slice(2));
  assert.deepEqual(pythonTests(dir, dir, fixture, other), []);
  assert.deepEqual(pythonTests(dir, dir, other, src), all);
  assert.deepEqual(pythonTests(dir, dir, src, lock), all);
  assert.deepEqual(pythonTests(dir, dir, null, lock), []);
});

test("a range picks the pi-host, pi-rlm and pi-harness node test files that changed or import a changed file", () => {
  const { dir, commit } = repo();
  const RLM = "packages/pi-rlm";
  const first = commit({ [`${RLM}/src/core/kernel.ts`]: "export const k = 1;\n", [`${RLM}/test/helpers.ts`]: "export const h = 1;\n",
    [`${RLM}/test/relay.test.ts`]: 'import "../src/core/kernel.ts";\n', [`${RLM}/test/bus/inbox.test.ts`]: 'import "../helpers.ts";\n',
    "packages/pi-host/src/x.ts": "export const x = 1;\n", "packages/pi-host/test/durable/x.test.ts": 'import "../../src/x.ts";\n',
    "packages/pi-harness/src/core/store.ts": "export const s = 1;\n", "packages/pi-harness/test/store.test.ts": 'import "../src/core/store.ts";\n' }, "first");
  const kernel = commit({ [`${RLM}/src/core/kernel.ts`]: "export const k = 2;\n" }, "kernel.ts changes");
  const helper = commit({ [`${RLM}/test/helpers.ts`]: "export const h = 2;\n" }, "a pi-rlm test helper changes");
  const own = commit({ [`${RLM}/test/relay.test.ts`]: 'import "../src/core/kernel.ts";\n// two\n' }, "relay.test.ts changes");
  const host = commit({ "packages/pi-host/src/x.ts": "export const x = 2;\n" }, "pi-host only");
  const harness = commit({ "packages/pi-harness/src/core/store.ts": "export const s = 2;\n" }, "store.ts changes");
  assert.deepEqual(nodeTests(dir, dir, first, kernel), ["../pi-rlm/test/relay.test.ts"]);
  assert.deepEqual(nodeTests(dir, dir, kernel, helper), ["../pi-rlm/test/bus/inbox.test.ts"]);
  assert.deepEqual(nodeTests(dir, dir, helper, own), ["../pi-rlm/test/relay.test.ts"]);
  assert.deepEqual(nodeTests(dir, dir, own, host), ["test/durable/x.test.ts"]);
  assert.deepEqual(nodeTests(dir, dir, host, harness), ["../pi-harness/test/store.test.ts"]);
  assert.deepEqual(nodeTests(dir, dir, null, host), []);
});

test("a range picks every sieun-rules test file on a change under packages/sieun-rules, and a changed one with the files in tests/ that import it", () => {
  const { dir, commit } = repo();
  const R = "packages/sieun-rules";
  const first = commit({ [`${R}/src/guard.ts`]: "export const g = 1;\n", [`${R}/README.md`]: "guards\n", [`${R}/test/a.test.ts`]: "import \"../src/guard.ts\";\n",
    "tests/global-rules-a.test.mjs": 'await import("../packages/sieun-rules/src/guard.ts");\n', "tests/test_kernel_a.py": 'GUARD = REPO / "packages" / "sieun-rules" / "src"\nX = 1\n',
    "tests/test_kernel_b.py": "from test_kernel_a import X\n# packages/sieun-rules/src/kernel-guard.py\n", "tests/test_other.py": "from test_kernel_a import X\n",
    "tests/other.test.mjs": "export {};\n", "tests/helper.mjs": "// packages/sieun-rules/src/guard.ts\n", "packages/pi-host/src/x.ts": "export const x = 1;\n" }, "first");
  const host = commit({ "packages/pi-host/src/x.ts": "export const x = 2;\n" }, "pi-host only");
  const kernelA = commit({ "tests/test_kernel_a.py": 'GUARD = REPO / "packages" / "sieun-rules" / "src"\nX = 2\n' }, "test_kernel_a changes");
  const mjs = commit({ "tests/global-rules-a.test.mjs": 'await import("../packages/sieun-rules/src/guard.ts");\n// two\n' }, "global-rules-a changes");
  const own = commit({ [`${R}/test/a.test.ts`]: "import \"../src/guard.ts\";\n// two\n" }, "a.test.ts changes");
  const other = commit({ "tests/other.test.mjs": "export {};\n// two\n", "tests/helper.mjs": "// packages/sieun-rules/src/guard.ts, two\n" }, "files that are no sieun-rules test change");
  const readme = commit({ [`${R}/README.md`]: "guards, two\n" }, "README changes");
  const src = commit({ [`${R}/src/guard.ts`]: "export const g = 2;\n" }, "guard.ts changes");
  const all = [`../sieun-rules/test/a.test.ts`, "../../tests/global-rules-a.test.mjs", "../../tests/test_kernel_a.py", "../../tests/test_kernel_b.py"];
  assert.deepEqual(rulesTests(dir, dir, first, host), []);
  assert.deepEqual(rulesTests(dir, dir, host, kernelA), all.slice(2));
  assert.deepEqual(rulesTests(dir, dir, kernelA, mjs), all.slice(1, 2));
  assert.deepEqual(rulesTests(dir, dir, mjs, own), all.slice(0, 1));
  assert.deepEqual(rulesTests(dir, dir, own, other), []);
  assert.deepEqual(rulesTests(dir, dir, other, readme), all);
  assert.deepEqual(rulesTests(dir, dir, readme, src), all);
  assert.deepEqual(rulesTests(dir, dir, null, src), []);
});

/** The --import flags of this process, so a child node runs the same loaders (a test loader hook among them). */
const IMPORTS = process.execArgv.flatMap((arg, at, all) => arg === "--import" ? [arg, all[at + 1]] : arg.startsWith("--import=") ? [arg] : []);
const SCRIPT = new URL("../scripts/pi-host-release-tests.mjs", import.meta.url);

const PYPROJECT = '[project]\nname = "fixture"\nversion = "0"\nrequires-python = ">=3.11"\ndependencies = []\n\n[tool.uv]\npackage = false\n';
const SIGNAL = "import os, signal, unittest\nclass Signal(unittest.TestCase):\n    def test_sigint_is_default(self):\n        self.assertIs(signal.getsignal(signal.SIGINT), signal.default_int_handler)\n" +
  "    def test_no_pythonpath(self):\n        self.assertNotIn('PYTHONPATH', os.environ)\n";
const RED = 'import unittest\nclass Red(unittest.TestCase):\n    def test_fails(self):\n        """It fails on purpose."""\n        self.assertEqual(1, 2)\n    def test_passes(self):\n        pass\n';

/** A pi-rlm Python project with uv.lock, made by uv offline, since it has no dependencies and builds no package. */
function pythonProject(root, tests) {
  const dir = join(root, PY);
  mkdirSync(join(dir, "test"), { recursive: true });
  mkdirSync(join(root, "packages/pi-host"), { recursive: true });
  writeFileSync(join(dir, "pyproject.toml"), PYPROJECT);
  execFileSync("uv", ["lock", "--offline", "--python", "3.11", "--project", dir], { stdio: "ignore" });
  for (const [name, text] of Object.entries(tests)) writeFileSync(join(dir, "test", name), text);
}

test("a named red Python test file reaches a test-reds-named file beside the journal and the live line, and no test inherits an ignored SIGINT or a PYTHONPATH", () => {
  const { dir, commit } = repo();
  pythonProject(dir, { "test_red.py": RED, "test_signal.py": SIGNAL });
  const sha = commit({}, "pi-rlm tests");
  writeFileSync(join(dir, "release.json"), JSON.stringify({ sha }));
  const before = mkdtempSync(join(tmpdir(), "pi-host-release-tests-before-"));
  dirs.push(before);
  pythonProject(before, { "test_signal.py": SIGNAL });
  writeFileSync(join(before, "release.json"), JSON.stringify({ sha }));
  const journal = join(before, "journal/last.jsonl");
  const named = ["test_red.py", "test_signal.py"].map(name => `${PY}/test/${name}`);
  const script = `const { testsAfter } = await import(${JSON.stringify(SCRIPT.href)});\n` +
    `console.log(JSON.stringify(await testsAfter(${JSON.stringify(dir)}, ${JSON.stringify(dir)}, ${JSON.stringify(before)}, ${JSON.stringify(journal)}, ${JSON.stringify(named)})));\n`;
  const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
  const ignored = spawnSync("sh", ["-c", `trap "" INT; exec uv run --no-project --python 3.11 python -c ${quote("import signal; print(signal.getsignal(signal.SIGINT) is signal.SIG_IGN)")}`], { encoding: "utf8" });
  assert.equal(ignored.stdout.trim(), "True", "the shell's trap makes a child it starts directly ignore SIGINT");
  const ran = spawnSync("sh", ["-c", `trap "" INT; PYTHONPATH=/nowhere exec ${[process.execPath, ...IMPORTS, "--input-type=module", "-e", script].map(quote).join(" ")}`], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  const reds = JSON.parse(ran.stdout.trim().split("\n").at(-1));
  assert.deepEqual(reds.files, named);
  assert.deepEqual(reds.failedAlone.map(({ load: _load, ...red }) => red), [{ file: `${PY}/test/test_red.py`, test: "Red.test_fails", testLastChangedBy: sha.slice(0, 7), testLastSubject: "pi-rlm tests",
    importsChangedBy: [sha.slice(0, 7)], since: "range" }]);
  assert.deepEqual([reds.passedAlone, reds.flaked], [[], []]);
  const [name] = readdirSync(dirname(journal)).filter(name => name.startsWith("test-reds-named-"));
  const written = JSON.parse(readFileSync(join(dirname(journal), name), "utf8"));
  assert.deepEqual([written.done, written.failedAlone], [true, reds.failedAlone]);
  assert.ok(!existsSync(join(dir, "test-reds-named.json")) && !existsSync(join(dir, "test-reds.json")), "a named run writes no reds file into the release");
  assert.equal(liveLine("release-abc1234", written), `release-abc1234 is live, with 1 red test file(s) and 0 that flaked: ${PY}/test/test_red.py red from this range`);
  assert.match(ran.stderr, /FAIL: test_fails \(test_red\.Red\.test_fails\)/);
  assert.match(ran.stderr, /test_sigint_is_default \(test_signal\.Signal\.test_sigint_is_default\) \.\.\. ok/);
  assert.match(ran.stderr, /test_no_pythonpath \(test_signal\.Signal\.test_no_pythonpath\) \.\.\. ok/);
  assert.ok(ran.stderr.includes(`\n  ${PY}/test/test_red.py, red from this range: Red.test_fails`), ran.stderr);
  assert.ok(ran.stderr.includes(`is live, with 1 red test file(s) and 0 that flaked: ${PY}/test/test_red.py red from this range\n`), ran.stderr);
});

test("two named runs on one release at once keep both results", async () => {
  const { dir, commit } = repo();
  pythonProject(dir, { "test_red.py": RED, "test_signal.py": SIGNAL });
  const sha = commit({}, "pi-rlm tests");
  writeFileSync(join(dir, "release.json"), JSON.stringify({ sha }));
  const before = mkdtempSync(join(tmpdir(), "pi-host-release-tests-before-"));
  dirs.push(before);
  pythonProject(before, {});
  writeFileSync(join(before, "release.json"), JSON.stringify({ sha }));
  const journal = join(before, "journal/last.jsonl");
  const named = ["test_red.py", "test_signal.py"].map(name => `${PY}/test/${name}`);
  const run = file => new Promise(done => {
    const child = spawn(process.execPath, [...IMPORTS, SCRIPT.pathname, "--release", dir, "--before", before, "--repo", dir, "--tests", file, "--journal", journal], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", status => done({ status, stderr }));
  });
  const ran = await Promise.all(named.map(run));
  for (const each of ran) assert.equal(each.status, 0, each.stderr);
  const files = ran.map(each => each.stderr.match(/^named test reds: (.+)$/m)?.[1]);
  assert.equal(new Set(files).size, 2, ran.map(each => each.stderr).join("\n"));
  const written = files.map(file => JSON.parse(readFileSync(file, "utf8")));
  assert.deepEqual(written.map(reds => [reds.done, reds.files]), [[true, [named[0]]], [true, [named[1]]]]);
  assert.deepEqual(written.map(reds => reds.failedAlone.map(red => red.file)), [[named[0]], []]);
  assert.deepEqual(readdirSync(dirname(journal)).filter(name => name.startsWith("test-reds-named-")).sort(), files.map(file => file.split("/").at(-1)).sort());
});

const ROOT_RED_MJS = 'import { readFileSync } from "node:fs";\nimport { test } from "node:test";\n' +
  'test("reads the guard from the tree root", () => { readFileSync("packages/sieun-rules/src/guard.ts"); });\ntest("fails on purpose", () => { throw new Error("red"); });\n';
const ROOT_GREEN_MJS = 'import { readFileSync } from "node:fs";\nimport { test } from "node:test";\ntest("reads packages/sieun-rules/src/guard.ts", () => { readFileSync("packages/sieun-rules/src/guard.ts"); });\n';
const ROOT_RED_PY = 'import unittest\nfrom pathlib import Path\nGUARD = Path("packages") / "sieun-rules" / "src" / "guard.ts"\nclass Red(unittest.TestCase):\n' +
  '    def test_reads_guard(self):\n        GUARD.read_text()\n    def test_fails(self):\n        self.assertEqual(1, 2)\n';

test("a range that changes packages/sieun-rules runs the files in tests/ from the tree root, and their reds reach test-reds.json and the live line", () => {
  const { dir, git, commit } = repo();
  writeFileSync(join(dir, "pyproject.toml"), PYPROJECT);
  execFileSync("uv", ["lock", "--offline", "--python", "3.11", "--project", dir], { stdio: "ignore" });
  const first = commit({ "packages/sieun-rules/src/guard.ts": "export const g = 1;\n", "packages/pi-host/src/x.ts": "export const x = 1;\n",
    "tests/global-rules-red.test.mjs": ROOT_RED_MJS, "tests/global-rules-green.test.mjs": ROOT_GREEN_MJS, "tests/test_kernel_red.py": ROOT_RED_PY }, "first");
  const sha = commit({ "packages/sieun-rules/src/guard.ts": "export const g = 2;\n" }, "guard.ts changes");
  writeFileSync(join(dir, "release.json"), JSON.stringify({ sha }));
  const before = mkdtempSync(join(tmpdir(), "pi-host-release-tests-before-"));
  dirs.push(before);
  writeFileSync(join(before, "release.json"), JSON.stringify({ sha: first }));
  const journal = join(before, "journal/last.jsonl");
  const script = `const { testsAfter } = await import(${JSON.stringify(SCRIPT.href)});\n` +
    `console.log(JSON.stringify(await testsAfter(${JSON.stringify(dir)}, ${JSON.stringify(dir)}, ${JSON.stringify(before)}, ${JSON.stringify(journal)})));\n`;
  const ran = spawnSync(process.execPath, [...IMPORTS, "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
  const reds = JSON.parse(ran.stdout.trim().split("\n").at(-1));
  const files = ["tests/global-rules-green.test.mjs", "tests/global-rules-red.test.mjs", "tests/test_kernel_red.py"];
  assert.deepEqual(reds.files, files);
  const short = sha.slice(0, 7);
  assert.deepEqual(reds.failedAlone.map(({ load: _load, ...red }) => red), [
    { file: files[1], test: "fails on purpose", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [], since: "range" },
    { file: files[2], test: "Red.test_fails", testLastChangedBy: null, testLastSubject: null, importsChangedBy: [short], since: "range" }]);
  assert.deepEqual([reds.passedAlone, reds.flaked], [[], []]);
  const written = JSON.parse(readFileSync(join(dir, "test-reds.json"), "utf8"));
  assert.deepEqual([written.done, written.range, written.failedAlone], [true, `${first.slice(0, 7)}..${short}`, reds.failedAlone]);
  assert.equal(JSON.parse(readFileSync(journal, "utf8").trim()).sha, sha);
  assert.match(ran.stderr, /test_reads_guard \(test_kernel_red\.Red\.test_reads_guard\) \.\.\. ok/);
  assert.ok(ran.stderr.includes(`is live, with 2 red test file(s) and 0 that flaked: ${files[1]} red from this range, ${files[2]} red from this range\n`), ran.stderr);
  assert.equal(git("status", "--porcelain", "--untracked-files=all").split("\n").filter(line => !/release\.json|test-reds\.json/.test(line)).join(""), "", "the run writes nothing else into the tree");
});

test("--tests refuses a path that is no pi-host, pi-rlm, pi-harness or sieun-rules test file", () => {
  const ran = spawnSync(process.execPath, [...IMPORTS, SCRIPT.pathname, "--release", tmpdir(), "--before", tmpdir(), "--tests", `${PY}/src/rlm/bash.py`], { encoding: "utf8" });
  assert.match(ran.stderr, /--tests takes repo paths of test files/);
});

const systemd = process.platform === "linux" && Boolean(process.env.XDG_RUNTIME_DIR) && spawnSync("systemctl", ["--user", "is-system-running"]).status !== null;
test("a scope bound to the stage's hold service ends, and the run folder goes, once the stage is killed with SIGKILL", { skip: !systemd && "no systemd user manager" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-host-release-tests-hold-"));
  dirs.push(root);
  const stage = spawn("sleep", ["300"], { stdio: "ignore" });
  const hold = holdRun(root, stage.pid);
  assert.match(hold, /^pi-host-tests-run-\d+-\w+\.service$/);
  const env = testEnv(root, hold);
  assert.equal(env.PI_RLM_RELAYS_BIND_TO, hold);
  assert.equal(env.TMPDIR, join(root, "t"));
  const scope = `pi-host-release-tests-relay-${process.pid}-${Date.now()}`;
  const active = unit => spawnSync("systemctl", ["--user", "is-active", "--quiet", unit]).status === 0;
  try {
    const relay = spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--property=BindsTo=${env.PI_RLM_RELAYS_BIND_TO}`, `--property=After=${env.PI_RLM_RELAYS_BIND_TO}`, `--unit=${scope}`, "sleep", "300"], { stdio: "ignore", detached: true });
    relay.unref();
    for (let tries = 0; !active(`${scope}.scope`) && tries < 100; tries++) await new Promise(r => setTimeout(r, 100));
    assert.ok(active(`${scope}.scope`), "the relay stand-in started");
    stage.kill("SIGKILL");
    for (let tries = 0; (active(`${scope}.scope`) || existsSync(root)) && tries < 100; tries++) await new Promise(r => setTimeout(r, 100));
    assert.deepEqual([active(hold), active(`${scope}.scope`), existsSync(root)], [false, false, false]);
  } finally {
    stage.kill("SIGKILL");
    spawnSync("systemctl", ["--user", "stop", hold, `${scope}.scope`], { stdio: "ignore" });
  }
});
