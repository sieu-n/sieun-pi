/**
 * The checks a release runs on its commit before anything goes live, for scripts/release-apps-chat.mjs and scripts/install-pi-host-box.mjs.
 * sieun-pi has no CI, so a test failed only when somebody ran it: from 11-25 to 11-29 11 svelte-check errors and one red page spec sat on
 * main for 4 days (agent factory's board p426, p427). A failed check ends the command with the failing files and, for each, the commit of
 * the released range that last changed it (owner rule c261: fail loudly and name the file).
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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
  /** utils/http1-fetch/entries.test.mjs names each wrong file on its own line: `  apps/x.mjs:12 aborts a fetch ...` or `  apps/main.ts (name) imports ...`. */
  http1Fetch: output => [...output.matchAll(/^ {2}([\w@.-][\w@./-]*\.[cm]?[jt]s)(?::(\d+))? (.+)$/gm)].map(([, file, line, what]) => ({ file, line: line && Number(line), what })),
  /**
   * unittest's report under -v: `FAIL: test_name (test_bash.Class.test_name)`, `ERROR: setUpClass (test_bash.Class)`, and
   * `ERROR: test_bash (unittest.loader._FailedTest.test_bash)` for a test module that did not import.
   */
  unittest: output => [...output.matchAll(/^(?:FAIL|ERROR): (\S+) \(([\w.]+)\)/gm)].map(([, name, id]) => id.startsWith("unittest.")
    ? { file: `${name}.py`, what: `${name} did not import` } : { file: `${id.split(".")[0]}.py`, what: `${id.split(".")[1]}.${name}` }),
};

/** The box's 1-minute load, the first field of /proc/loadavg, rounded; null where /proc is absent. */
const boxLoad = () => { try { return Math.round(Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0])); } catch { return null; } };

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

export const HTTP1_FETCH_TEST = "utils/http1-fetch/entries.test.mjs";

/**
 * Runs HTTP1_FETCH_TEST on the commit `sha` from its copy `tree`: each long-lived service imports utils/http1-fetch/http1-fetch.mjs first, so
 * no fetch of ours goes over HTTP/2 (nodejs/node#67363 held pi-host's loop 13 min on 12-01). It rejects with CheckFailed naming each file, and
 * resolves at once for a commit from before the test.
 */
export function http1FetchCheck({ repo, sha, tree, env, range = rangeOf(null, sha) }) {
  if (!existsSync(join(tree, HTTP1_FETCH_TEST))) return Promise.resolve();
  return check({ name: "http1 fetch entries", command: process.execPath, args: ["--test", "--test-force-exit", "--test-isolation=none", HTTP1_FETCH_TEST], cwd: tree,
    env: { ...env, HTTP1_FETCH_REPO: repo, HTTP1_FETCH_SHA: sha }, parse: parsers.http1Fetch, tree, repo, range, scope: ["utils/http1-fetch"] });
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
  const error = new CheckFailed([head, ...lines, ...commits].join("\n"), [...files.keys()].map(path => relative(cwd, resolve(tree, path))), lines, commits);
  error.tests = new Map([...files].map(([path, { what }]) => [relative(cwd, resolve(tree, path)), what]));
  return error;
}

/**
 * Runs one check with its output passed through to stderr. A failure rejects with CheckFailed, whose message lists each failing file as a
 * path of `repo` (the check runs in `cwd`, inside the folder `tree` that holds the commit) with the commit of `range` that last changed it.
 * `scope` names the repo paths the check reads, for the commits to list when a failing file did not change itself. The child gets no
 * NODE_TEST_CONTEXT: a check started inside a node test file under process isolation inherits it, and a `node --test` child then
 * reports to that file's runner and exits 0 over a failing test, so 4 cases of release-checks.test.mjs failed in a multi-file run (12-05).
 */
export function check({ name, command, args, cwd, env = process.env, parse, tree, repo, range, scope }) {
  process.stderr.write(`${name}: ${command} ${args.join(" ")} (in ${cwd})\n`);
  const { NODE_TEST_CONTEXT: _context, ...clean } = env;
  const child = spawn(command, args, { cwd, env: clean, stdio: ["ignore", "pipe", "pipe"] });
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
 * How `testReds` runs node test files: all in one node test runner process. A runner is { test, each, command, parse, imports }: `test`
 * matches the files it runs, and a runner with none runs the files no other runner's `test` matches. `each` runs one process per file,
 * all at once, `command(files, { cwd, tree })` is the argv, `parse` reads the failing tests from the output, and `imports(tree, file)`
 * names the repo paths whose commits likely broke a file.
 */
export const NODE_TESTS = { parse: parsers.nodeTest,
  command: files => ["node", "--import", "tsx", "--test", "--test-force-exit", "--test-concurrency=16", ...(files.length === 1 ? ["--test-isolation=none"] : []), ...files] };

/**
 * Runs the test files `tests` (paths relative to `cwd`) with the runner of `runners` that matches each, all runners at once, and returns
 * their reds; it rejects only when a run could not start. With NODE_TESTS, one file runs with --test-isolation=none, because under
 * --test-force-exit the default isolation drops trailing cases (nodejs/node#64857). 16 files run at once: at the runner's default of one per core, 79 on us-metal02, pi-host's suite passed 8 GiB in
 * 11 s on 11-25, and at 16 its 325 tests took 168 to 360 s.
 *
 * A file that fails beside the others runs once more alone: on 11-29 at a load of 300 apps/chat's drain, for-you and request-late tests
 * failed among 223 files and passed alone a minute later (~/work/p457-loud-checks/a/apps-chat-alone.tsv). A file that fails alone runs
 * alone once more in `baseline`, the folder of the release before (`cwd`, `tree` and `sha`), with the same environment and flags, and then
 * a second time in the new folder, `secondRunAfterMs` after its first alone run. One that fails that second run too is red: broken by the
 * range ("since": "range") when the release before passed it, and red before this release ("since": "before") when the release before
 * failed it too, as search-same-results.test.ts did on 11-29 in the release's own TMPDIR on every commit. One that passes its second run
 * flaked, whatever the release before did: on 11-30 pi-host's context-reads.test.ts failed one alone run on each release at a load of 194
 * and read as red before the range. A file the release before does not hold, and any file that fails alone when there is no `baseline`,
 * counts as broken by the range after its one alone run.
 *
 * Returns { ran, files, failedAlone: [{ file, test, testLastChangedBy, testLastSubject, importsChangedBy, since, load }], passedAlone: [file],
 * passedAloneRuns: { [file]: { run: 1, load } }, flaked: [{ file, test, load, before }] }, `files` the test files it ran, each file as a path of
 * the repo, `testLastChangedBy` and `testLastSubject` the commit of `range` that last changed the test file itself or null, which need not be
 * the commit that broke it, `importsChangedBy` the newest 5 commits of `range` that changed a file the test imports (`importsOf`), the likely
 * causes, `load` the box's 1-minute load at each alone run in the new folder, in order, and `before` "failed" or "passed" for
 * what the release before did with a file that flaked.
 */
export async function testReds({ tests, name, baseline, secondRunAfterMs = SECOND_RUN_AFTER_MS, runners = [NODE_TESTS], ...rest }) {
  const runnerOf = file => runners.find(runner => runner.test?.test(file)) ?? runners.find(runner => !runner.test);
  const once = async (runner, files, title, where) => {
    const [command, ...args] = runner.command(files, { ...rest, ...where });
    const named = output => runner.parse(output).map(({ what }) => ({ file: files[0], what }));
    const parse = runner.each ? output => named(output).length ? named(output) : [{ file: files[0], what: "its run failed and named no test" }] : runner.parse;
    const error = await check({ ...rest, ...where, name: title, command, args, parse }).then(() => null, error => error);
    if (error && !(error instanceof CheckFailed)) throw error;
    return error;
  };
  const run = async (files, title, where = rest) => {
    const groups = runners.flatMap(runner => {
      const mine = files.filter(file => runnerOf(file) === runner);
      return (runner.each ? mine.map(file => [file]) : mine.length ? [mine] : []).map(group => [runner, group]);
    });
    const errors = (await Promise.all(groups.map(([runner, group]) => once(runner, group, title, where)))).filter(Boolean);
    if (errors.length > 1) Object.assign(errors[0], { failing: errors.flatMap(error => error.failing), tests: new Map(errors.flatMap(error => [...error.tests])) });
    return errors[0] ?? null;
  };
  const inRepo = file => relative(rest.tree, resolve(rest.cwd, file));
  const reds = { ran: tests.length, files: tests.map(inRepo), failedAlone: [], passedAlone: [], passedAloneRuns: {}, flaked: [] };
  process.stderr.write(`${name}: ${tests.length} test file(s) to run for ${rest.range}\n`);
  if (!tests.length) return reds;
  const firstLoad = boxLoad();
  const failure = await run(tests, name);
  if (!failure) return reds;
  const red = (file, failed, since, load) => {
    const [commit, subject] = git(rest.repo, ["log", "-1", "--format=%h%x09%s", rest.range, "--", inRepo(file)]).split("\t");
    const imported = (runnerOf(file).imports ?? importsOf)(rest.tree, resolve(rest.cwd, file));
    const importsChangedBy = imported.length ? git(rest.repo, ["log", "-n", "5", "--format=%h", rest.range, "--", ...imported]).split("\n").filter(Boolean) : [];
    reds.failedAlone.push({ file: inRepo(file), test: failed.tests.get(file) ?? "its run failed and named no test", testLastChangedBy: commit || null, testLastSubject: subject ?? null, importsChangedBy, since, load });
  };
  const again = [];
  for (const file of failure.failing.length ? failure.failing : tests) {
    const load = [tests.length === 1 ? firstLoad : boxLoad()];
    const at = Date.now();
    const alone = tests.length === 1 ? failure : await run([file], `${name}, ${file} alone`);
    if (!alone) { reds.passedAlone.push(inRepo(file)); reds.passedAloneRuns[inRepo(file)] = { run: 1, load }; continue; }
    const held = baseline && existsSync(join(baseline.cwd, file));
    const before = held && await run([file], `${name}, ${file} alone on ${baseline.sha.slice(0, 7)}, the release before`, { cwd: baseline.cwd, tree: baseline.tree });
    if (held) again.push({ file, alone, load, at, since: before ? "before" : "range" });
    else red(file, alone, "range", load);
  }
  for (const { file, alone, load, at, since } of again) {
    await new Promise(done => setTimeout(done, Math.max(0, at + secondRunAfterMs - Date.now())));
    load.push(boxLoad());
    const second = await run([file], `${name}, ${file} alone a second time`);
    if (second) red(file, second, since, load);
    else reds.flaked.push({ file: inRepo(file), test: alone.tests.get(file) ?? "its run failed and named no test", load, before: since === "before" ? "failed" : "passed" });
  }
  for (const list of [reds.failedAlone, reds.flaked]) list.sort((a, b) => a.file.localeCompare(b.file));
  return reds;
}

/**
 * The repo paths of the files the test file `test` imports by relative path, `import type` lines left out. On 12-03 a pi-host release named
 * 0e150c3b4, the last commit that changed fence-egress-log.test.ts, for its red, while d60c6f1e1 had changed test-fence.ts, which the test
 * imports, and broke it; the commits of the range that changed these files are the likely causes.
 */
function importsOf(tree, test) {
  let text = "";
  try { text = readFileSync(test, "utf8").replace(/^import type [^;]*;/gm, ""); } catch { return []; }
  const found = new Set();
  for (const [, , spec] of text.matchAll(/(?:\bfrom|\bimport\(?)\s*(["'])(\.{1,2}\/[^"']+)\1/g)) {
    const base = resolve(dirname(test), spec.split(/[?#]/)[0]);
    const hit = [base, base.replace(/\.m?js$/, ".ts"), `${base}.ts`, `${base}.mjs`, `${base}/index.ts`].find(path => existsSync(path) && statSync(path).isFile());
    const path = hit && relative(tree, hit);
    if (path && !path.startsWith("..")) found.add(path);
  }
  return [...found];
}

/**
 * How long after a file's first alone run its second one starts: 3 min. On 11-29 search-boxes.test.ts failed beside the others and alone
 * within 90 s of the 19:44Z hand-over at a load of 250 to 280, and passed alone 3 of 3 at a load of 178 minutes later. The 1-minute load
 * decays with a time constant of 60 s, so after 3 min it holds 5% of what the first run saw, and the new server's first minute is over.
 */
const SECOND_RUN_AFTER_MS = 180_000;

const loads = load => load?.length && load.every(each => each !== null) ? ` (box load ${load.join(", then ")})` : "";

/** The lines that close a test run's log: each file the range broke with its commit, each file red before it, each file that flaked, each that passed alone. */
export function redsLines({ name, range, scope, repo, baseline }, reds) {
  const broken = reds.failedAlone.filter(red => red.since === "range");
  const before = reds.failedAlone.filter(red => red.since === "before");
  const lines = [`${name}: ${reds.ran} test file(s) ran for ${range}: ${broken.length} broken by the range, ${before.length} red before it, ${reds.flaked.length} flaked, ${reds.passedAlone.length} passed alone.`];
  if (broken.length) lines.push(`${broken.length} test file(s) broken by ${range}${baseline ? `: each fails alone, and ${baseline.sha.slice(0, 7)}, the release before, passes it or does not hold it` : ""}:`,
    ...broken.flatMap(red => [`  ${red.file}, red from this range: ${red.test}${loads(red.load)}`,
      `    ${red.testLastChangedBy ? `the test file was last changed by ${red.testLastChangedBy} ${red.testLastSubject}` : `the test file did not change in ${range}`}`,
      ...(red.importsChangedBy?.length ? [`    files it imports changed in ${range} by ${red.importsChangedBy.join(", ")}${red.importsChangedBy.length === 5 ? " and maybe more" : ""}`] : [])]));
  if (broken.some(red => !red.testLastChangedBy && !red.importsChangedBy?.length)) lines.push(`Commits of ${range} under ${scope.join(", ")}:`, ...git(repo, ["log", "--format=%h %s", range, "--", ...scope]).split("\n").map(line => `  ${line}`));
  if (before.length) lines.push(`${before.length} test file(s) red before this release, on ${baseline.sha.slice(0, 7)} too:`, ...before.map(red => `  ${red.file}, red before this range: ${red.test}${loads(red.load)}`));
  if (reds.flaked.length) lines.push(`${reds.flaked.length} test file(s) flaked: failed alone once and passed alone on a second run:`,
    ...reds.flaked.map(flake => `  ${flake.file} ${flake.test}: failed alone at load ${flake.load[0] ?? "unknown"}, passed alone at load ${flake.load[1] ?? "unknown"}${flake.before === "failed" ? ", and failed once on the release before too" : ""}`));
  if (reds.passedAlone.length) lines.push(`${reds.passedAlone.length} test file(s) failed beside the other files and passed alone:`, ...reds.passedAlone.map(file => `  ${file} passed alone${loads(reds.passedAloneRuns?.[file]?.load)}`));
  return lines;
}

/**
 * The last line of a live release's test run, which names each red file and whether its range made it red or it was red before, so the job
 * that released reads which red it fixes and which it sends to its parent. On 12-01 a release's log ended "live, with 3 red test file(s)",
 * two of them red before its range, and its job told nobody; they stood red on main for a day.
 */
export function liveLine(release, reds) {
  const named = reds.failedAlone.map(red => `${red.file} red ${red.since === "before" ? "before" : "from"} this range`);
  return `${release} is live, with ${reds.failedAlone.length} red test file(s) and ${reds.flaked.length} that flaked${named.length ? `: ${named.join(", ")}` : ""}`;
}

/** Runs `tests` as a gate: it rejects with CheckFailed, whose message is `redsLines`, when the range broke a file. */
export async function checkTests(options) {
  const reds = await testReds(options);
  const lines = redsLines(options, reds).join("\n");
  if (reds.failedAlone.some(red => red.since === "range")) throw new CheckFailed(lines, reds.failedAlone.map(red => red.file));
  if (reds.failedAlone.length || reds.passedAlone.length || reds.flaked.length) process.stderr.write(`${lines}\n`);
  return reds;
}

/**
 * A release's test run cut down to the test files `named`, repo paths that match `pattern`, for a file the daily review reads red because no
 * release has run it since it failed: a release runs only the tests its range reaches. scripts/pi-host-release-tests.mjs and
 * scripts/release-apps-chat.mjs take the list as --tests and pass the result to `recordTestReds`. It runs on the live release with the
 * release before as `baseline`, which the review needs as the journal line's base (web-checks.ts parseTestReds), writes `redsFile` beside
 * the install's test-reds.json, and its line's `files` clears each named file that passes (web-checks.ts parseFlakeHistory).
 */
export function namedTestRun(run, named, dir, pattern, sha) {
  const wrong = named.filter(path => !pattern.test(path));
  if (!named.length || wrong.length) throw new Error(`--tests takes repo paths of test files under ${dir}, such as ${dir}/test/x.test.ts: ${wrong.join(", ") || "none named"}`);
  if (!run.baseline) throw new Error("--tests needs --before <release folder>, the release before the live one");
  return { ...run, name: `named tests on ${sha.slice(0, 7)}`, tests: named.map(path => relative(dir, path)), range: rangeOf(null, sha), redsFile: "test-reds-named.json" };
}

/**
 * Runs `tests` for a release that is live already and records the reds: `file` holds { sha, base, range, at, ran, files, failedAlone, passedAlone,
 * passedAloneRuns, flaked, done }, `files` the test files it ran, which lets a reader of the journal tell a file a later release ran green
 * from one no release ran since it failed (web-checks.ts `parseFlakeHistory`), with "done": false and empty lists while the tests run, so a reader can tell a run that has not ended from one with no red, and
 * `journal` gets one line per release, the last 20 kept. Returns the reds; a failing test rejects nothing.
 */
export async function recordTestReds({ file, journal, sha, base, ...options }) {
  const record = (reds, done) => ({ sha, base, range: options.range, at: new Date().toISOString(), ran: reds.ran, files: reds.files, failedAlone: reds.failedAlone, passedAlone: reds.passedAlone, passedAloneRuns: reds.passedAloneRuns, flaked: reds.flaked, done });
  const write = body => { try { writeFileSync(`${file}.${process.pid}`, `${JSON.stringify(body, null, 1)}\n`); renameSync(`${file}.${process.pid}`, file); } catch (error) { process.stderr.write(`${file}: ${error.message}\n`); } };
  write(record({ ran: options.tests.length, files: [], failedAlone: [], passedAlone: [], passedAloneRuns: {}, flaked: [] }, false));
  const reds = await testReds(options);
  const done = record(reds, true);
  write(done);
  try {
    mkdirSync(dirname(journal), { recursive: true });
    let kept = [];
    try { kept = readFileSync(journal, "utf8").split("\n").filter(Boolean); } catch {}
    writeFileSync(journal, `${[...kept, JSON.stringify(done)].slice(-20).join("\n")}\n`);
  } catch (error) { process.stderr.write(`${journal}: ${error.message}\n`); }
  process.stderr.write(`${redsLines(options, reds).join("\n")}\n`);
  return reds;
}
