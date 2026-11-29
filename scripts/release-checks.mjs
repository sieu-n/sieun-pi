/**
 * The checks a release runs on its commit before anything goes live, for scripts/release-apps-chat.mjs and scripts/install-pi-host-box.mjs.
 * sieun-pi has no CI, so a test failed only when somebody ran it: from 11-25 to 11-29 11 svelte-check errors and one red page spec sat on
 * main for 4 days (agent factory's board p426, p427). A failed check ends the command with the failing files and, for each, the commit of
 * the released range that last changed it (owner rule c261: fail loudly and name the file).
 */
import { spawn, spawnSync } from "node:child_process";
import { relative, resolve } from "node:path";
import { testsFor } from "./release-chat-scope.mjs";

/**
 * A check that failed. `message` names each failing file and its commit, `failing` lists the files as the check's own working directory
 * sees them, `files` holds the message's lines per file and `commits` its closing list of the range's commits, empty when each file changed.
 */
export class CheckFailed extends Error {
  constructor(message, failing, files = [], commits = []) { super(message); Object.assign(this, { failing, files, commits }); }
}

const ANSI = /\u001b\[[0-9;]*m/g;

/** Each reads a failed check's output and returns its failing spots, the file as the tool printed it. */
export const parsers = {
  /** `server/app.ts(12,5): error TS2322: Type ...` */
  tsc: output => [...output.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+: .*)$/gm)].map(([, file, line, what]) => ({ file, line: Number(line), what })),
  /** `/abs/web/src/App.svelte:12:5` and `Error: ...` on the next line; a warning fails too under --fail-on-warnings. */
  svelteCheck: output => [...output.replace(ANSI, "").matchAll(/^(\/.+?):(\d+):\d+\n(?:Error|Warn): (.*)$/gm)].map(([, file, line, what]) => ({ file, line: Number(line), what })),
  /**
   * The node test runner's closing list: `test at test/x.test.ts:1:552` and `✖ the test's name (3ms)` on the next line. It gives no line,
   * because tsx hands the runner each file as one line.
   */
  nodeTest(output) {
    const list = output.slice(Math.max(0, output.lastIndexOf("✖ failing tests:")));
    return [...list.matchAll(/^test at (?:file:\/\/)?(.+?):\d+:\d+\n✖ (.*?)(?: \([\d.]+ms\))?$/gm)].map(([, file, what]) => ({ file, what }));
  },
};

const git = (repo, args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }).stdout?.trim() ?? "";

/** The released range as git reads it: `<from>..<to>`, or `<to>` alone when nothing is live to compare with. */
export const rangeOf = (from, to) => from ? `${from.slice(0, 7)}..${to.slice(0, 7)}` : to.slice(0, 7);

/**
 * The commit a release of `sha` compares with: the one the live release and `sha` both hold, or null when nothing is live or `sha` is that
 * commit already, as in a rollback.
 */
export function baseOf(repo, live, sha) {
  const base = live ? git(repo, ["merge-base", live, sha]) : "";
  return base && base !== sha ? base : null;
}

/** The files under `dir` of `repo` that differ between the commits `from` and `to`, as paths relative to `dir`. */
export function changedIn(repo, from, to, dir) {
  const listed = spawnSync("git", ["-C", repo, "diff", "--name-only", "--no-renames", from, to, "--", dir], { encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git diff --name-only ${rangeOf(from, to)} -- ${dir} failed: ${listed.stderr.trim()}`);
  return listed.stdout.split("\n").filter(Boolean).map(path => relative(dir, path));
}

/**
 * The test files under `dir` of the commit's `tree` that reach a file changed from `from` to `to`, picked as a :5182 release picks its own
 * (scripts/release-chat-scope.mjs `testsFor`): a changed test, a test that imports a changed file and a test that names one. None with no `from`.
 * A test's text names a file by its folder and name, because by name alone test/agents/helpers.ts reached the 130 importers of
 * test/server/helpers.ts, and a type-only import reaches nothing, because web/src/lib/api/types.ts alone reached 114 test files of 223
 * (~/work/p457-loud-checks/a/scope-why.mjs, 11-29).
 */
export function changedTests(repo, tree, dir, from, to, roots, test = /^test\/.+\.test\.ts$/) {
  if (!from) return [];
  const changed = changedIn(repo, from, to, dir);
  return changed.length ? testsFor(resolve(tree, dir), changed, { roots, test, typesErased: true, name: file => file.split("/").slice(-2).join("/") }) : [];
}

function failure({ name, status, output, parse, cwd, tree, repo, range, scope }) {
  const files = new Map();
  for (const { file, line, what } of parse(output)) {
    const path = relative(tree, resolve(cwd, file));
    const seen = files.get(path);
    if (seen) seen.more++; else files.set(path, { line, what, more: 0 });
  }
  const head = `${name} failed (${status}) for ${range}${files.size ? `, in ${files.size} file(s):` : "; its output above names no file."}`;
  const lines = [];
  let unchanged = !files.size;
  for (const [path, { line, what, more }] of files) {
    const last = git(repo, ["log", "-1", "--format=%h %s", range, "--", path]);
    if (!last) unchanged = true;
    lines.push(`  ${path}${line ? `:${line}` : ""} ${what}${more ? ` (and ${more} more)` : ""}`, `    ${last ? `last changed by ${last}` : `not changed in ${range}, so a file it reads changed`}`);
  }
  const commits = unchanged ? [`Commits of ${range} under ${scope.join(", ")}:`, ...git(repo, ["log", "--format=%h %s", range, "--", ...scope]).split("\n").map(line => `  ${line}`)] : [];
  return new CheckFailed([head, ...lines, ...commits].join("\n"), [...files.keys()].map(path => relative(cwd, resolve(tree, path))), lines, commits);
}

/**
 * Runs one check with its output passed through to stderr. A failure rejects with CheckFailed, whose message lists each failing file as a
 * path of `repo` (the check runs in `cwd`, inside the folder `tree` that holds the commit) with the commit of `range` that last changed it.
 * `scope` names the repo paths the check reads, for the commits to list when a failing file did not change itself.
 */
export function check({ name, command, args, cwd, env, parse, tree, repo, range, scope }) {
  process.stderr.write(`${name}: ${command} ${args.join(" ")} (in ${cwd})\n`);
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const stop = () => child.kill("SIGTERM");
  process.once("exit", stop);
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", chunk => { process.stderr.write(chunk); output += chunk; });
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", (status, signal) => {
      process.off("exit", stop);
      if (status === 0) done();
      else fail(failure({ name, status: signal ?? `exit ${status}`, output, parse, cwd, tree, repo, range, scope }));
    });
  });
}

/**
 * Runs the test files `tests` (paths relative to `cwd`) with the node test runner. One file runs with --test-isolation=none, because under
 * --test-force-exit the default isolation drops trailing cases (nodejs/node#64857). 16 files run at once: at the runner's default of one per
 * core, 79 on us-metal02, pi-host's suite passed 8 GiB in 11 s on 11-25, and at 16 its 325 tests took 168 to 360 s.
 * A file that fails beside the others runs once more alone, and only a file that fails alone too fails the check: on 11-29 at a load of 300
 * apps/chat's drain, for-you and request-late tests failed among 223 files and passed alone a minute later
 * (~/work/p457-loud-checks/a/apps-chat-alone.tsv). The failure's last lines list every file that failed alone, with its commit, and every
 * file that passed alone, so a reader needs no log; a run in which every such file passed alone prints that list and passes.
 */
export async function checkTests({ tests, name, ...rest }) {
  const run = (files, title) => check({ ...rest, name: title, command: "node", parse: parsers.nodeTest,
    args: ["--import", "tsx", "--test", "--test-force-exit", "--test-concurrency=16", ...(files.length === 1 ? ["--test-isolation=none"] : []), ...files] });
  try { await run(tests, name); } catch (error) {
    if (!(error instanceof CheckFailed) || tests.length === 1 || !error.failing.length) throw error;
    const inRepo = file => relative(rest.tree, resolve(rest.cwd, file));
    const failed = [], passed = [];
    for (const file of error.failing) {
      try { await run([file], `${name}, ${file} alone`); passed.push(`  ${inRepo(file)} passed alone`); } catch (again) {
        if (!(again instanceof CheckFailed)) throw again;
        failed.push(again.files.length ? again : new CheckFailed("", [file], [`  ${inRepo(file)} failed alone, and its output above names no test`], again.commits));
      }
    }
    const passedAlone = passed.length ? [`${passed.length} test file(s) failed beside the other files and passed alone:`, ...passed] : [];
    if (!failed.length) { process.stderr.write(`${name} passes. ${passedAlone.join("\n")}\n`); return; }
    throw new CheckFailed([`${name} failed for ${rest.range}. ${failed.length} test file(s) failed alone:`, ...failed.flatMap(each => each.files), ...passedAlone,
      ...(failed.find(each => each.commits.length)?.commits ?? [])].join("\n"), failed.flatMap(each => each.failing));
  }
}
