#!/usr/bin/env node
/**
 * The tests of a pi-host release, for scripts/install-pi-host-box.mjs: the pi-host, pi-rlm and pi-harness node test files that changed since the release before or
 * that import or name a file that did (scripts/release-checks.mjs), and the pi-rlm Python test files the range reaches (`pythonTests`),
 * which ship in the same release and which no other check runs. They stop no install, since a check that holds a release over 10 min
 * does not gate (owner rule c108): on 11-29 on us-metal02, at a load of 180 to 390, the suite's 99 files were not done after 13 min at 16
 * files at once (~/work/p457-loud-checks/a/pi-host-full.time), and no apps/chat release went live for 91 min behind a test stage.
 *
 *   node scripts/pi-host-release-tests.mjs --release <release folder> [--before <release folder>] [--repo <checkout>] [--tests <repo path>,...]
 *     [--journal <file>]
 *
 * --tests runs the named test files on the release instead of its range, for a file the review reads red because no release ran it since
 * it failed. Run it from the checkout against the live release, with the release before it as --before, in a unit of your own:
 *   systemd-run --user --unit=pi-host-tests-named --collect --same-dir -E PATH -E HOME sh -c 'node scripts/pi-host-release-tests.mjs \
 *     --release "$(readlink -f ~/.local/share/pi-host/current)" --before ~/.local/share/pi-host/release-<sha7> \
 *     --tests packages/pi-host/test/durable/comm.test.ts > ~/work/<job>/named.log 2>&1'
 * --tests takes pi-rlm's and pi-harness's node test files and pi-rlm's Python test files too, such as packages/pi-rlm/test/relay-epipe.test.ts and packages/pi-rlm/python/test/test_bash.py. A named run writes its reds to
 * test-reds-named-<pid>-<time>.json beside its journal, so two named runs never share a file; on 12-06 two runs on release-8531cc7 shared
 * the release's one test-reds-named.json and the second overwrote the first (p614). Its journal line still clears each named file that
 * passes from the review's red light. --journal <file> names the journal instead of the live ~/work/pi-host-release-tests/last.jsonl,
 * for a run whose line the review must not read, such as a check of this script.
 *
 * An install starts this command from the new release's own folder, in a systemd unit of its own, once `current` points at the release
 * (`startTestsAfter`), so the relay restart that follows the install command does not wait for the tests. It writes
 * <release folder>/test-reds.json, with "done": false while the tests run, and one line per release to
 * ~/work/pi-host-release-tests/last.jsonl. Its log ends with each test file the range broke, with its failing test and the commit that
 * last changed it, each file that is red on the release before too, each file that flaked, each file that passed alone, and
 * "release-<sha7> is live, with N red test file(s) and M that flaked", then each red file and whether it is red from this range or before it. It exits 0 whatever the tests say.
 *
 * A first install has no range and runs none. macOS runs none: the Mac installs a commit us-metal02 tested, 9 Linux-only tests failed
 * there on 10-21, and test runs stay off the owner's Mac (AGENTS.md rule 6).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { baseOf, changedIn, changedTests, checkTests, liveLine, namedTestRun, NODE_TESTS, parsers, rangeOf, recordTestReds } from "./release-checks.mjs";

const ROOTS = ["packages", "legacy/prime/user-history/src", "apps/chat/server", "components/prime-relay"];
const TEST = /^packages\/(?:pi-host|pi-rlm|pi-harness)\/test\/.+\.test\.ts$/;
const PYTHON = "packages/pi-rlm/python";
const PYTHON_ENV = ["PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "VIRTUAL_ENV"];
const RULES = "packages/sieun-rules";
const ROOT_TEST = /^(?:[\w.-]+\.test\.mjs|test_\w+\.py)$/;
const NAMED = /^packages\/(?:pi-host|pi-rlm|pi-harness)\/test\/.+\.test\.ts$|^packages\/pi-rlm\/python\/test\/test_\w+\.py$|^packages\/sieun-rules\/test\/[^/]+\.test\.ts$|^tests\/(?:[\w.-]+\.test\.mjs|test_\w+\.py)$/;

/**
 * The node test files of pi-host, pi-rlm and pi-harness that the range `from`..`to` reaches, as paths from packages/pi-host: each that
 * changed, imports a changed file or names it. pi-rlm's kernel, children and bus and pi-harness's store and refine ship in each pi-host
 * release, and before 12-06 the stage picked pi-host's own tests only, so release-2ea2c45 ran no pi-rlm test, relay-epipe.test.ts among
 * them, though its range changed core/kernel.ts. pi-history and pi-pool install by their own commands, and pi-pool's runs its Python tests.
 */
export function nodeTests(repo, tree, from, to) {
  return changedTests(repo, tree, ".", from, to, ROOTS, TEST).map(test => relative("packages/pi-host", test));
}

/**
 * The pi-rlm Python test files that the range `from`..`to` reaches, as paths from packages/pi-host: a changed test file, each test file
 * that imports it by name (test_lazy_restore.py imports test_repl.py), each test file whose text names a changed file outside
 * packages/pi-rlm/python by its folder and name (test_memory_store.py reads packages/pi-harness/test/fixtures/memory-terms.json, written
 * as Path parts), and every test file when anything else under packages/pi-rlm/python changed. A module graph would pick the same:
 * rlm/__init__.py imports bash.py and harness.py, which reach every module but mcp.py, so on 12-05 each test file reached every src
 * change but one. From 10-27 to 12-05 test_bash.py sat red, since no check ran these files.
 */
export function pythonTests(repo, tree, from, to) {
  const dir = join(tree, PYTHON, "test");
  if (!from || !existsSync(dir)) return [];
  const changed = changedIn(repo, from, to, ".");
  const inside = changed.filter(path => path.startsWith(`${PYTHON}/`)).map(path => relative(PYTHON, path));
  const all = readdirSync(dir).filter(name => /^test_\w+\.py$/.test(name)).sort();
  const hit = inside.some(path => !/^test\/test_\w+\.py$/.test(path)) ? all : all.filter(name => inside.includes(`test/${name}`));
  const text = name => readFileSync(join(dir, name), "utf8").replace(/["']\s*\/\s*["']/g, "/");
  const reaches = name => hit.includes(name) || hit.some(each => new RegExp(`^\\s*(?:from|import) ${basename(each, ".py")}\\b`, "m").test(text(name)))
    || changed.some(path => !path.startsWith(`${PYTHON}/`) && text(name).includes(path.split("/").slice(-2).join("/")));
  return all.filter(reaches).map(name => `../pi-rlm/python/test/${name}`);
}

/**
 * How a pi-rlm Python test file runs: unittest, one process per file, all at once, in Python 3.11, the one pi-host's kernel runs
 * (packages/pi-rlm/src/core/python.ts), from the tree's own uv.lock, in a venv of each tree's own under `root`, since uv installs the tree's
 * src editable, so nothing lands in the release folder. The test folder is the working directory, because test_lazy_restore.py imports
 * test_repl.py. Node starts each child with SIGINT at its default (libuv resets every signal), so a test sees default_int_handler even
 * when the unit's shell ignores SIGINT; three test_repl.py SIGINT tests failed every time under `sh -c '... &'` on 12-04. The child drops
 * PYTHON_ENV: a unit a job starts carries the job's PYTHONPATH, which names the live release's packages/pi-rlm/python/src and
 * sieun-rules' python-child folder, so on 12-05 a test run imported rlm from the live release instead of the tree under test.
 */
export function pythonRunner(root) {
  const venvs = new Map();
  return { test: /\.py$/, each: true, parse: parsers.unittest, imports: () => [`${PYTHON}/src`, `${PYTHON}/pyproject.toml`, `${PYTHON}/uv.lock`],
    command([file], { cwd, tree }) {
      if (!venvs.has(tree)) venvs.set(tree, join(root, `venv${venvs.size}`));
      return ["env", ...PYTHON_ENV.flatMap(name => ["-u", name]), `UV_PROJECT_ENVIRONMENT=${venvs.get(tree)}`, "uv", "run", "--directory", resolve(cwd, dirname(file)),
        "--locked", "--python", "3.11", "--project", "..", "python", "-B", "-m", "unittest", "-v", basename(file, ".py")];
    } };
}

/**
 * The test files of the guards in packages/sieun-rules that the range `from`..`to` reaches, as paths from packages/pi-host. They are the
 * test files in packages/sieun-rules/test and each test file in tests/ whose text holds "sieun-rules", 42 of 88 on 12-05, in whatever form
 * it names the folder (test_kernel_send_guard.py builds `REPO / "packages" / "sieun-rules" / "src"`). A range that changes any other file under
 * packages/sieun-rules runs every one, and otherwise each that changed runs with the files in tests/ that import it by name
 * (test_kernel_cpu_burner.py imports test_kernel_send_guard.py). The guards ship in each pi-host release and judge every tool call and
 * kernel cell, and release-56c48db, whose range af1e126..56c48db changed cpu-burner.ts, guard.ts, kernel-guard.py and send-check.ts, ran
 * none of them, since `changedTests` picks pi-host's own tests only.
 */
export function rulesTests(repo, tree, from, to) {
  if (!from) return [];
  const list = dir => existsSync(join(tree, dir)) ? readdirSync(join(tree, dir)).sort() : [];
  const text = path => readFileSync(join(tree, path), "utf8");
  const all = [...list(`${RULES}/test`).filter(name => name.endsWith(".test.ts")).map(name => `${RULES}/test/${name}`),
    ...list("tests").filter(name => ROOT_TEST.test(name)).map(name => `tests/${name}`).filter(path => text(path).includes("sieun-rules"))];
  const changed = changedIn(repo, from, to, ".");
  const hit = changed.some(path => path.startsWith(`${RULES}/`) && !all.includes(path)) ? all : all.filter(path => changed.includes(path));
  const reaches = path => hit.includes(path) || hit.some(each => each.endsWith(".py") && new RegExp(`^\\s*(?:from|import) ${basename(each, ".py")}\\b`, "m").test(text(path)));
  return all.filter(reaches).map(path => relative("packages/pi-host", path));
}

/**
 * How a test file in tests/ runs: from the tree's root, as scripts/check.mjs runs it, since global-rules-guard.test.mjs and
 * test_kernel_node.py read paths such as packages/sieun-rules/src from the working directory. The node files run in one node test runner
 * process, whose report names each file from the tree root, so `parse` names it from packages/pi-host, the stage's `cwd` in either tree.
 * Each Python file runs alone with unittest
 * discover in Python 3.11, the one the kernel runs kernel-guard.py in, from the tree's own uv.lock, in a venv of each tree's own under
 * `root`, with PYTHON_ENV dropped as in `pythonRunner`.
 */
export function rootRunners(root) {
  const venvs = new Map();
  const node = { test: /^\.\.\/\.\.\/tests\/[^/]+\.test\.mjs$/, parse: output => parsers.nodeTest(output).map(red => ({ ...red, file: join("../..", red.file) })),
    command: (files, { cwd, tree }) => ["env", "-C", tree, "node", "--test", "--test-force-exit", "--test-concurrency=16", ...(files.length === 1 ? ["--test-isolation=none"] : []), ...files.map(file => resolve(cwd, file))] };
  const python = { test: /^\.\.\/\.\.\/tests\/test_\w+\.py$/, each: true, parse: parsers.unittest, imports: () => [`${RULES}/src`, "tests", "pyproject.toml", "uv.lock"],
    command([file], { tree }) {
      if (!venvs.has(tree)) venvs.set(tree, join(root, `root-venv${venvs.size}`));
      return ["env", ...PYTHON_ENV.flatMap(name => ["-u", name]), `UV_PROJECT_ENVIRONMENT=${venvs.get(tree)}`, "uv", "run", "--directory", tree, "--locked", "--python", "3.11",
        "python", "-B", "-m", "unittest", "discover", "-v", "-s", "tests", "-p", basename(file)];
    } };
  return [node, python];
}

const shaOf = release => { try { return JSON.parse(readFileSync(join(release, "release.json"), "utf8")).sha; } catch { return undefined; } };

/**
 * This shell's environment with a TMPDIR of its own, /tmp/x<pid>/t, a path that spells no word a test's search could match. The rest
 * stays, the HOME too: on 11-29 21 of 44 test files failed with a private HOME, most on a Python kernel that never started, and 31 cases
 * failed with the real HOME and only PATH and the locale passed on; all 21 files passed alone in a shell's own environment
 * (~/work/p457-loud-checks/a/pi-host-private-home.log, pi-host-restricted-env.log, pi-host-alone-realhome.tsv).
 */
export function testEnv(root, hold) {
  const TMPDIR = join(root, "t");
  mkdirSync(TMPDIR, { recursive: true, mode: 0o700 });
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "NODE_PATH"].includes(key))), TMPDIR,
    ...hold ? { PI_RLM_RELAYS_BIND_TO: hold } : {} };
}

/**
 * Starts a service that waits for the process `pid` to end and then removes `root`, and returns its unit, or undefined off Linux or where
 * it did not start. Each test the stage runs gets the unit as PI_RLM_RELAYS_BIND_TO (`testEnv`), which binds every kernel relay scope it
 * starts to the service (packages/pi-rlm/src/core/kernel.ts), so a relay a test leaves ends with the stage, also when the stage is killed.
 * On 12-06 4 relays of packages/sieun-rules/test/extensions.test.ts ran 7 to 9 h after their runs, one from an install's test stage (p606).
 */
export function holdRun(root, pid = process.pid) {
  if (process.platform !== "linux" || !process.env.XDG_RUNTIME_DIR) return undefined;
  const unit = `pi-host-tests-run-${pid}-${Date.now().toString(36)}.service`;
  const started = spawnSync("systemd-run", ["--user", "--quiet", "--collect", `--unit=${unit}`, `--property=ExecStopPost=/bin/rm -rf "${root}"`, "tail", `--pid=${pid}`, "-f", "/dev/null"],
    { encoding: "utf8" });
  if (started.status === 0) return unit;
  process.stderr.write(`pi-host tests: no service ends the kernel relays a test leaves: ${(started.stderr || started.error?.message || "").trim()}\n`);
  return undefined;
}

const endRun = (root, hold) => {
  if (hold) spawnSync("systemctl", ["--user", "stop", hold], { stdio: "ignore" });
  rmSync(root, { recursive: true, force: true });
};

/**
 * What a run of the tests that reach a file changed between the release folder `before` and `sha` takes, in the folder `tree` that holds
 * `sha`, with `root` for its TMPDIR and venvs. The Python files run beside the node files: all 11 took 205 to 215 s at a load of 200 to
 * 350 with a peak of 371 MB on 12-05, test_repl.py alone 198 to 211 s (~/work/p588-pytest-stage/measure).
 */
function changedTestRun(repo, tree, before, sha, root, named, hold) {
  const beforeSha = before && shaOf(before);
  const baseline = beforeSha ? { tree: before, cwd: join(before, "packages/pi-host"), sha: beforeSha } : undefined;
  const common = { cwd: join(tree, "packages/pi-host"), env: testEnv(root, hold), tree, repo, scope: ["packages", "legacy/prime/user-history/src"], baseline, runners: [NODE_TESTS, ...rootRunners(root), pythonRunner(root)] };
  if (named) return namedTestRun(common, named, "packages/pi-host", NAMED, sha);
  const from = baseOf(repo, beforeSha, sha);
  const range = rangeOf(from, sha);
  const tests = [...nodeTests(repo, tree, from, sha), ...pythonTests(repo, tree, from, sha), ...rulesTests(repo, tree, from, sha)];
  return { ...common, name: `pi-host tests of the files changed in ${range}`, tests, range };
}

/** Runs the changed tests of `sha` in its export `tree` as a gate, for --checks-only: it rejects with CheckFailed when the commit broke a test file. */
export async function changedTestsCheck(repo, sha, tree, before, platform = process.platform) {
  if (platform !== "linux") { process.stderr.write("pi-host tests: none on macOS; they run on the Linux install of this commit\n"); return; }
  const root = join("/tmp", `x${process.pid}`);
  const hold = holdRun(root);
  try { await checkTests(changedTestRun(repo, tree, before, sha, root, undefined, hold)); } finally { endRun(root, hold); }
}

/**
 * Runs the changed tests of the live release folder `release` against the release folder `before`, and records the reds. Rejects nothing a
 * test did. `named`, repo paths of test files, runs those files instead, writes test-reds-named-<pid>-<time>.json beside `journal`, and
 * leaves the install's test-reds.json alone. Its journal line's `files` clears each named file that passes from the review's red light,
 * since a release runs only its range.
 */
export async function testsAfter(repo, release, before, journal = join(homedir(), "work/pi-host-release-tests/last.jsonl"), named = undefined) {
  const sha = shaOf(release);
  const root = join("/tmp", `x${process.pid}`);
  const hold = holdRun(root);
  try {
    const run = changedTestRun(repo, release, before, sha, root, named, hold);
    const { redsFile: _redsFile, ...tests } = run;
    const file = named ? join(dirname(journal), `test-reds-named-${process.pid}-${Date.now().toString(36)}.json`) : join(release, "test-reds.json");
    if (named) mkdirSync(dirname(journal), { recursive: true });
    const reds = await recordTestReds({ ...tests, file, journal, sha, base: run.baseline?.sha ?? null });
    if (named) process.stderr.write(`named test reds: ${file}\n`);
    process.stderr.write(`${liveLine(basename(release), reds)}\n`);
    return reds;
  } finally {
    endRun(root, hold);
  }
}

/**
 * Starts `testsAfter` for the live release folder `release` in a systemd user unit of its own, with the release's own copy of this file,
 * and returns the unit and its log. Null on macOS and when no release was live before.
 */
export function startTestsAfter(repo, release, before, platform = process.platform) {
  if (platform !== "linux" || !before || before === release) return null;
  const unit = `pi-host-tests-${basename(release).replace(/^release-/, "")}-${Date.now()}`;
  const log = join(release, "test-reds.log");
  const command = `exec ${JSON.stringify(process.execPath)} scripts/pi-host-release-tests.mjs --release ${JSON.stringify(release)} --before ${JSON.stringify(before)} --repo ${JSON.stringify(repo)} > ${JSON.stringify(log)} 2>&1`;
  // The unit is the release's, so it drops the tag of the job that ran the install (pi-host owner-tag.ts LC_PRIME_JOB), whose end would stop it.
  const started = spawnSync("env", ["-u", "LC_PRIME_JOB", "systemd-run", "--user", `--unit=${unit}`, "--collect", `--working-directory=${release}`, "-E", `PATH=${process.env.PATH}`, "-E", `HOME=${homedir()}`, "sh", "-c", command],
    { encoding: "utf8" });
  if (started.status !== 0) { process.stderr.write(`pi-host tests did not start: ${(started.stderr || started.error?.message || "").trim()}\n`); return null; }
  return { unit: `${unit}.service`, log, reds: join(release, "test-reds.json") };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { release: { type: "string" }, before: { type: "string" }, repo: { type: "string", default: resolve(dirname(fileURLToPath(import.meta.url)), "..") }, tests: { type: "string" }, journal: { type: "string" } } });
  if (!values.release) { console.error("usage: node scripts/pi-host-release-tests.mjs --release <release folder> [--before <release folder>] [--repo <checkout>] [--tests <repo path>,...] [--journal <file>]"); process.exit(2); }
  const named = values.tests?.split(",").filter(Boolean);
  try {
    await testsAfter(values.repo, resolve(values.release), values.before && resolve(values.before), values.journal && resolve(values.journal), named);
  } catch (error) {
    process.stderr.write(`${basename(values.release)} is live, and its tests did not run: ${error.message}\n`);
  }
}
