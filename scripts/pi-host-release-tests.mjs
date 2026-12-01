#!/usr/bin/env node
/**
 * The tests of a pi-host release, for scripts/install-pi-host-box.mjs: the pi-host test files that changed since the release before or
 * that import or name a file that did (scripts/release-checks.mjs). They stop no install, since a check that holds a release over 10 min
 * does not gate (owner rule c108): on 11-29 on us-metal02, at a load of 180 to 390, the suite's 99 files were not done after 13 min at 16
 * files at once (~/work/p457-loud-checks/a/pi-host-full.time), and no apps/chat release went live for 91 min behind a test stage.
 *
 *   node scripts/pi-host-release-tests.mjs --release <release folder> [--before <release folder>] [--repo <checkout>] [--tests <repo path>,...]
 *
 * --tests runs the named test files on the release instead of its range, for a file the review reads red because no release ran it since
 * it failed. Run it from the checkout against the live release, with the release before it as --before, in a unit of your own:
 *   systemd-run --user --unit=pi-host-tests-named --collect --same-dir -E PATH -E HOME sh -c 'node scripts/pi-host-release-tests.mjs \
 *     --release "$(readlink -f ~/.local/share/pi-host/current)" --before ~/.local/share/pi-host/release-<sha7> \
 *     --tests packages/pi-host/test/durable/comm.test.ts > /tmp/named.log 2>&1'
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
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { baseOf, changedTests, checkTests, liveLine, rangeOf, recordTestReds } from "./release-checks.mjs";

const ROOTS = ["packages", "legacy/prime/user-history/src", "apps/chat/server", "components/prime-relay"];
const TEST = /^packages\/pi-host\/test\/.+\.test\.ts$/;

const shaOf = release => { try { return JSON.parse(readFileSync(join(release, "release.json"), "utf8")).sha; } catch { return undefined; } };

/**
 * This shell's environment with a TMPDIR of its own, /tmp/x<pid>/t, a path that spells no word a test's search could match. The rest
 * stays, the HOME too: on 11-29 21 of 44 test files failed with a private HOME, most on a Python kernel that never started, and 31 cases
 * failed with the real HOME and only PATH and the locale passed on; all 21 files passed alone in a shell's own environment
 * (~/work/p457-loud-checks/a/pi-host-private-home.log, pi-host-restricted-env.log, pi-host-alone-realhome.tsv).
 */
function testEnv(root) {
  const TMPDIR = join(root, "t");
  mkdirSync(TMPDIR, { recursive: true, mode: 0o700 });
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "NODE_PATH"].includes(key))), TMPDIR };
}

/** What a run of the tests that reach a file changed between the release folder `before` and `sha` takes, in the folder `tree` that holds `sha`. */
function changedTestRun(repo, tree, before, sha, env, named) {
  const beforeSha = before && shaOf(before);
  const from = named ? null : baseOf(repo, beforeSha, sha);
  const range = rangeOf(from, sha);
  const tests = (named ?? changedTests(repo, tree, ".", from, sha, ROOTS, TEST)).map(test => relative("packages/pi-host", test));
  return { name: `pi-host tests of the files changed in ${range}`, tests, cwd: join(tree, "packages/pi-host"), env, tree, repo, range, scope: ["packages", "legacy/prime/user-history/src"],
    baseline: beforeSha ? { tree: before, cwd: join(before, "packages/pi-host"), sha: beforeSha } : undefined };
}

/** Runs the changed tests of `sha` in its export `tree` as a gate, for --checks-only: it rejects with CheckFailed when the commit broke a test file. */
export async function changedTestsCheck(repo, sha, tree, before, platform = process.platform) {
  if (platform !== "linux") { process.stderr.write("pi-host tests: none on macOS; they run on the Linux install of this commit\n"); return; }
  const root = join("/tmp", `x${process.pid}`);
  try { await checkTests(changedTestRun(repo, tree, before, sha, testEnv(root))); } finally { rmSync(root, { recursive: true, force: true }); }
}

/**
 * Runs the changed tests of the live release folder `release` against the release folder `before`, and records the reds. Rejects nothing a
 * test did. `named`, repo paths of test files, runs those files instead, writes test-reds-named.json, and leaves the install's test-reds.json
 * alone. Its journal line's `files` clears each named file that passes from the review's red light, since a release runs only its range.
 */
export async function testsAfter(repo, release, before, journal = join(homedir(), "work/pi-host-release-tests/last.jsonl"), named = undefined) {
  const sha = shaOf(release);
  const root = join("/tmp", `x${process.pid}`);
  try {
    const run = changedTestRun(repo, release, before, sha, testEnv(root), named);
    const reds = await recordTestReds({ ...run, file: join(release, named ? "test-reds-named.json" : "test-reds.json"), journal, sha, base: run.baseline?.sha ?? null });
    process.stderr.write(`${liveLine(basename(release), reds)}\n`);
    return reds;
  } finally {
    rmSync(root, { recursive: true, force: true });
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
  const { values } = parseArgs({ options: { release: { type: "string" }, before: { type: "string" }, repo: { type: "string", default: resolve(dirname(fileURLToPath(import.meta.url)), "..") }, tests: { type: "string" } } });
  if (!values.release) { console.error("usage: node scripts/pi-host-release-tests.mjs --release <release folder> [--before <release folder>] [--repo <checkout>] [--tests <repo path>,...]"); process.exit(2); }
  const named = values.tests?.split(",").filter(Boolean);
  if (named?.some(test => !TEST.test(test))) { console.error(`--tests takes repo paths of pi-host test files, such as packages/pi-host/test/durable/comm.test.ts: ${values.tests}`); process.exit(2); }
  // The review reads a journal line only with a release before as its base (web-checks.ts parseTestReds), and a red file runs there too.
  if (named && !values.before) { console.error("--tests needs --before <release folder>, the release before the live one"); process.exit(2); }
  try {
    await testsAfter(values.repo, resolve(values.release), values.before && resolve(values.before), undefined, named);
  } catch (error) {
    process.stderr.write(`${basename(values.release)} is live, and its tests did not run: ${error.message}\n`);
  }
}
