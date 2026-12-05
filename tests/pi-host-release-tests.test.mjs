// scripts/pi-host-release-tests.mjs on temp git repos: which pi-rlm Python test files a range picks, and a red Python file in test-reds-named.json.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { pythonTests } from "../scripts/pi-host-release-tests.mjs";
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

test("a named red Python test file reaches test-reds-named.json and the live line, and no test inherits an ignored SIGINT or a PYTHONPATH", () => {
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
  const written = JSON.parse(readFileSync(join(dir, "test-reds-named.json"), "utf8"));
  assert.deepEqual([written.done, written.failedAlone], [true, reds.failedAlone]);
  assert.equal(liveLine("release-abc1234", written), `release-abc1234 is live, with 1 red test file(s) and 0 that flaked: ${PY}/test/test_red.py red from this range`);
  assert.match(ran.stderr, /FAIL: test_fails \(test_red\.Red\.test_fails\)/);
  assert.match(ran.stderr, /test_sigint_is_default \(test_signal\.Signal\.test_sigint_is_default\) \.\.\. ok/);
  assert.match(ran.stderr, /test_no_pythonpath \(test_signal\.Signal\.test_no_pythonpath\) \.\.\. ok/);
  assert.ok(ran.stderr.includes(`\n  ${PY}/test/test_red.py, red from this range: Red.test_fails`), ran.stderr);
  assert.ok(ran.stderr.includes(`is live, with 1 red test file(s) and 0 that flaked: ${PY}/test/test_red.py red from this range\n`), ran.stderr);
});

test("--tests refuses a path that is no pi-host or pi-rlm test file", () => {
  const ran = spawnSync(process.execPath, [...IMPORTS, SCRIPT.pathname, "--release", tmpdir(), "--before", tmpdir(), "--tests", `${PY}/src/rlm/bash.py`], { encoding: "utf8" });
  assert.match(ran.stderr, /--tests takes repo paths of test files/);
});
