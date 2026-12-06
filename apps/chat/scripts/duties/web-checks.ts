/**
 * The two page checks the platform agent's Area review reads each morning (area-review.ts `OWN_CHECKS`), on the live apps/chat release:
 *   web_type_errors: what svelte-check of apps/chat/web counts, errors plus warnings, since the web's `npm run check` fails on both.
 *   spec_files_red: how many Playwright spec files under test/ have a test that fails when its file runs alone. The whole folder runs once
 *     with no retry, and each file with a failed test runs again alone; spec_files_flaked counts the files that then passed. Until 12-02 this
 *     ran test/shell only, and on 12-02 7 files under test/channel failed alone on main with no check that said so (p523). All of test/ took
 *     1,456 s on 12-02, so it runs in its own unit, `SPEC_RUN.unit`, which the review starts after it reads the last run's result from
 *     `SPEC_RUN.file` (`specRunReview`); the review itself reads and starts, and waits for no spec.
 * No release, daily check or duty ran either one. On 11-29 main carried 11 svelte-check errors and one failing spec file
 * (test/shell/first-hello.spec.ts) from four commits of 11-24, 11-25 and 11-29, and one error was a fault the owner saw for 4 days:
 * AgentsPage.svelte sent `working` where the read ahead takes `status`, so each agent's configuration and For list were read ahead once per
 * page load (fix b5a20c318, evidence in ~/work/red-web-checks/).
 *
 * Both read the folder ~/.local/share/sieun-pi-apps-chat/current points at, a clean build of one main commit, so another session's
 * uncommitted edits in the checkout never count. They write nothing into that folder and nothing into the checkout; their scratch is one
 * folder under os.tmpdir(), removed when the run ends. A check that could not run gives its reason and no number (`Measured`).
 *
 * A third reading starts nothing: `readTestReds` reads test-reds.json of a live release, which the release writes once the tests of its
 * changed files have ended, and `testRedsReview` makes the light "test files red on the live <name> release" from it. It also lists the
 * files that flaked on that release, and from the release journal (`readFlakeHistory`) in how many of the last releases each file flaked.
 * `liveTestsReview` reads it for each row of `TESTED_RELEASES`, the chat app and pi-host, with the same two readers, one light per release.
 *
 * Usage: node <apps/chat>/scripts/duties/web-checks.ts [--release <chat app release folder>] | --tests | --spec-run [--release <folder>]
 * `--tests` prints only the test files lights of the live releases with their items and the flake counts, under the id of the agent that
 * holds the platform role in chat.sqlite (`roleHolder`), and starts no check. `--spec-run`
 * runs every spec and writes ~/`SPEC_RUN.file`, as the unit `SPEC_RUN.unit` does. Without either the script prints svelte-check in full and
 * the last spec run's result, which the review's items cut to the first few. It runs with
 * plain node (type stripping) and imports only node: modules and files beside it, as area-review.ts does.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, loadavg, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import { agentRecords, roleHolder } from "./role-holder.ts";

/** What svelte-check counted, and one `file:line message` line per error or warning it printed. */
export interface TypeErrors { errors: number; warnings: number; lines: string[] }
/**
 * One failed test as the run saw it: the first line of its error, the spec line it stopped at (`where`, file:line) with that line's code,
 * how long it ran and when it started, in ms after the run's first test. `run` says which run failed it: the folder run of every spec, or
 * the file's run alone. `waiting` is the call a timed-out test still waited on, such as "locator.click waiting for getByRole('button')",
 * and is left out when the report names none.
 */
export interface TestError { run: "folder" | "alone"; file: string; test: string; error: string; where: string | null; code: string | null; waiting?: string; ms: number; start: number }
/**
 * The spec files with a failed test, each with the titles of those tests, and how many tests ran. `flaked` names the files of `failed` in a
 * folder run that passed when they ran alone; `specFailures` sets it, and a single report leaves it out. `errors` holds each failed test's
 * first error, the folder run's ones first, and is left out when no test failed.
 */
export interface SpecFailures { ran: number; failed: { file: string; tests: string[] }[]; flaked?: string[]; errors?: TestError[] }
/** A check's result, or why it could not run. A reason never becomes a number: the review leaves the metric's key out, so it reads not measured. */
export type Measured<T> = T | { notMeasured: string };
export interface WebChecks { release: string; types: Measured<TypeErrors> }
/**
 * One ended run of every spec on a release (`runSpecRun`), as `SPEC_RUN.file` holds it: the release, when it started and how long it took.
 * `load` is the box's 1-minute load at the start and each minute after, since 12-05: the run of 12-04 ran at box load 200 to 777 and had
 * 110 files fail only in the folder run, where the two runs before it, at load 10 to 60, had 7 and 10.
 */
export interface SpecRun { release: string; at: string; ms: number; specs: Measured<SpecFailures>; load?: number[] }
/**
 * The daily spec run: its systemd user unit and its result file under the home folder. The review starts the unit, and the unit writes the
 * file when its run ends, so a review reads the run the review before it started.
 */
export const SPEC_RUN = { unit: "apps-chat-spec-run", file: "work/apps-chat-spec-run/last.json" } as const;
/** A result older than this reads not measured: the review runs once a day, so its run is one day old, and two days means a run was missed. */
const SPEC_RUN_STALE_MS = 2 * 24 * 3_600_000;
/**
 * The median box load over which a spec run says nothing of the files: twice the box's 80 cores, so each runnable thread gets under half a
 * core. The daily runs of 12-02 and 12-03 ran at load 10 to 60 and had 7 and 10 files fail only in the folder run; the run of 12-04 ran
 * at 200 to 777 and had 110 (sar, p595).
 */
const UNREADABLE_LOAD = 160;
/** `count` and `of` are on a `test_file_flaky` item: the releases the file flaked in, of the releases read. */
interface Flag { kind: string; sig: string; excerpt: string; count?: number; of?: number }

/**
 * A release whose changed tests run once it is live. `current` is the link to its live release folder, which holds test-reds.json, and
 * `journal` the file with one line per release, both as paths under the home folder. `keys` starts each metric key and item sig of the
 * release, so the numbers of two releases never share a key.
 */
export interface TestedRelease { name: string; keys: string; current: string; journal: string }
/** The chat app's release writes its two files from scripts/release-apps-chat.mjs, after the hand-over. */
export const CHAT_APP: TestedRelease = { name: "chat app", keys: "", current: ".local/share/sieun-pi-apps-chat/current", journal: "work/apps-chat-release-tests/last.jsonl" };
/** A pi-host install writes its two files from scripts/pi-host-release-tests.mjs, in a unit it starts once `current` points at the release. */
export const PI_HOST: TestedRelease = { name: "pi-host", keys: "pi_host_", current: ".local/share/pi-host/current", journal: "work/pi-host-release-tests/last.jsonl" };
export const TESTED_RELEASES: readonly TestedRelease[] = [CHAT_APP, PI_HOST];

const LIVE_RELEASE = (): string => join(homedir(), CHAT_APP.current);
/** How many lines of a reading its item quotes; the item names the command that prints the rest. */
const QUOTED = 5;
const cut = (text: string, length: number): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
const some = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;
/** One line of a tool's message, without the colour codes Playwright writes into its errors. */
const plain = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim();

/**
 * Reads svelte-check's `--output machine-verbose` text: one `<ms> {json}` line per error or warning, whose `start.line` counts from 0, then
 * `<ms> COMPLETED <n> FILES <e> ERRORS <w> WARNINGS <f> FILES_WITH_PROBLEMS` (svelte-check 4.7.7, read on 11-29). Null without that last
 * line, which a run that crashed or was killed never prints.
 */
export function parseSvelteCheck(stdout: string): TypeErrors | null {
  const lines: string[] = [];
  let done: TypeErrors | null = null;
  for (const raw of stdout.split("\n")) {
    const text = raw.replace(/^\d+ /, "");
    const completed = /^COMPLETED \d+ FILES (\d+) ERRORS (\d+) WARNINGS /.exec(text);
    if (completed) done = { errors: Number(completed[1]), warnings: Number(completed[2]), lines };
    if (!text.startsWith("{")) continue;
    try {
      const found = JSON.parse(text) as { type?: string; filename?: string; start?: { line?: number }; message?: string };
      lines.push(`${found.filename}:${(found.start?.line ?? 0) + 1} ${found.type === "WARNING" ? "warning: " : ""}${plain(found.message ?? "")}`);
    } catch {
      // A line that is no JSON is no diagnostic; the COMPLETED line still carries the counts.
    }
  }
  return done;
}

interface ReportError { message?: string; location?: { file?: string; line?: number }; snippet?: string }
interface ReportResult { status?: string; duration?: number; startTime?: string; error?: ReportError; errors?: ReportError[] }
interface ReportSuite { specs?: { title: string; file: string; tests?: { status?: string; results?: ReportResult[] }[] }[]; suites?: ReportSuite[] }

/**
 * The spec line an error stopped at, as file:line under test/, and its code, the line Playwright marks with ">" in the error's snippet or,
 * in `errors[]`, which has no snippet field, in its message.
 */
function errorPlace(error: ReportError, file: string): { where: string | null; code: string | null } {
  const line = error.location?.line;
  const at = error.location?.file?.split("/test/").pop() ?? file;
  const marked = (error.snippet ?? error.message ?? "").split("\n").map(plain).find(text => text.startsWith(">"));
  return { where: line ? `${at}:${line}` : null, code: marked ? marked.replace(/^>\s*\d+\s*\|\s*/, "") : null };
}
/**
 * The call a timed-out test waited on, from the error Playwright adds for it next to "Test timeout of 30000ms exceeded.": its first line
 * without "Error: " and the timeout, and the last "waiting for" line of its call log, such as "locator.click waiting for getByRole('button')".
 */
function pendingCall(error: ReportError): string | undefined {
  const lines = (error.message ?? "").split("\n").map(plain);
  const call = lines[0]?.replace(/^Error: /, "").replace(/:? ?Test timeout of \d+ms exceeded\.$/, "");
  const waitingFor = lines.filter(text => text.startsWith("- waiting for ")).pop()?.slice(2);
  return [call, waitingFor].filter(Boolean).join(" ") || undefined;
}
/**
 * Reads Playwright's JSON report. A test counts as failed when its status is `unexpected`, which is what makes a run exit 1; a `flaky` one
 * failed and then passed on the config's one retry. Null when the text is no report. A run whose fixture server never came up reports 0
 * tests with its error, and 0 failed tests of none run is no reading.
 */
export function parseSpecReport(text: string): Measured<SpecFailures> | null {
  let report: { stats?: { expected?: number; unexpected?: number; flaky?: number }; suites?: ReportSuite[]; errors?: { message?: string }[] };
  try {
    report = JSON.parse(text);
  } catch {
    return null;
  }
  if (!report || typeof report.stats?.expected !== "number" || !Array.isArray(report.suites)) return null;
  const ran = report.stats.expected + (report.stats.unexpected ?? 0) + (report.stats.flaky ?? 0);
  if (!ran) return { notMeasured: `the spec run ran no test${report.errors?.[0]?.message ? `: ${plain(report.errors[0].message)}` : ""}` };
  const failed = new Map<string, string[]>();
  const errors: (Omit<TestError, "run" | "start"> & { startedAt: number | null })[] = [];
  let first = Infinity;
  const walk = (suite: ReportSuite): void => {
    for (const spec of suite.specs ?? []) {
      for (const result of (spec.tests ?? []).flatMap(test => test.results ?? [])) if (result.startTime) first = Math.min(first, Date.parse(result.startTime));
      const unexpected = spec.tests?.filter(test => test.status === "unexpected") ?? [];
      if (!unexpected.length) continue;
      failed.set(spec.file, [...(failed.get(spec.file) ?? []), spec.title]);
      const result = unexpected.flatMap(test => test.results ?? [])[0];
      if (!result) continue;
      const error = result.error ?? result.errors?.[0] ?? {};
      const line = error.message?.split("\n").map(plain).find(Boolean);
      // On a timeout `error` is "Test timeout of 30000ms exceeded." with no place, and `errors` holds a second error from the call that
      // was in flight, with its spec line and the timeout in its text (Playwright 1.64, read on 12-06). When a `finally` makes a call
      // after the timeout, its "has been closed" error replaces the hung call's, and the report holds no trace of the hung call.
      const located = [error, ...(result.errors ?? [])].filter(one => one.location?.line);
      const inFlight = located.find(one => one.message?.includes("Test timeout of"));
      const placed = inFlight ?? located[0] ?? error;
      const waiting = result.status !== "timedOut" || placed === error ? undefined
        : inFlight ? pendingCall(inFlight)
        : `no call named: ${pendingCall(placed) ?? "the error at this line"} came after the timeout, such as cleanup in a finally, and hid the hung call`;
      errors.push({
        file: spec.file, test: spec.title, error: cut(line ?? `the test ended ${result.status ?? "with no status"}`, 300), ...errorPlace(placed, spec.file),
        ...(waiting ? { waiting: cut(waiting, 300) } : {}), ms: result.duration ?? 0, startedAt: result.startTime ? Date.parse(result.startTime) : null,
      });
    }
    suite.suites?.forEach(walk);
  };
  report.suites.forEach(walk);
  const timed: TestError[] = errors.map(({ startedAt, ...error }) => ({ run: "folder", ...error, start: startedAt === null ? 0 : startedAt - first }));
  return {
    ran,
    failed: [...failed].map(([file, tests]) => ({ file, tests })).sort((a, b) => a.file.localeCompare(b.file)),
    ...(timed.length ? { errors: timed } : {}),
  };
}

/**
 * The review's numbers and items from the two results. A check that ran gives its metric, and an item when the count is above 0. One that
 * could not run gives no metric and one `source_error` item with the reason.
 */
export function webCheckReview(agentId: string, checks: WebChecks, command = `node ${join(LIVE_RELEASE(), "apps/chat/scripts/duties/web-checks.ts")}`): { metrics: Record<string, number>; flagged: Flag[] } {
  const metrics: Record<string, number> = {};
  const flagged: Flag[] = [];
  const unread = (key: string, reason: string): void => {
    flagged.push({ kind: "source_error", sig: `${agentId}:${key}:not_measured`, excerpt: cut(`${key} was not measured: ${reason}`, 600) });
  };
  const { types, release } = checks;
  if ("notMeasured" in types) unread("web_type_errors", types.notMeasured);
  else {
    const count = types.errors + types.warnings;
    metrics.web_type_errors = count;
    if (count) {
      flagged.push({
        kind: "web_type_errors", sig: `${agentId}:web_type_errors:${release}`,
        excerpt: `svelte-check of apps/chat/web on the live release ${release} counts ${some(types.errors, "error")} and ${some(types.warnings, "warning")}, and the web's \`npm run check\` fails on both. ` +
          `${types.lines.length > QUOTED ? `The first ${QUOTED}` : "In full"}: ${types.lines.slice(0, QUOTED).map(line => cut(line, 200)).join("; ")}. ` +
          `Fix each one today by editing only its own lines, since other sessions hold uncommitted edits in these files, and release. \`${command}\` prints every line.`,
      });
    }
  }
  return { metrics, flagged };
}

/**
 * The spec run's unit at the review: still active from an earlier call (waiting for its hour or running), started by this review with the
 * time its run begins, or why neither could be read or done.
 */
export type SpecRunState = "running" | { startsAt: number } | { notRead: string };

/**
 * The light "spec files red alone in the daily spec run", with its numbers and items, from the last ended run and the unit's state. The
 * light's target text names when the run it reads was made, in KST, since the run goes at 11:00Z and the review reads it at 06:32 KST the
 * next morning, and says so when this review's run starts at once because the newest result was over 26 hours old. A missing, unreadable
 * or failed run, and a run older than two days, are amber, so a unit that never ends lets its result age into amber. Otherwise the light
 * counts the files red alone, and one item
 * names each with its failed tests and the run's release. The files that failed in the folder run and passed alone (`flaked`) get one item
 * of their own kind, which names each with its first error and the box's load over the run, and no light of their own: the card shows a
 * headline and 3 lights (c133). A run at a median box load over `UNREADABLE_LOAD` reads amber, "not measured at load N", red or green on
 * no file (p595, 12-05: 110 such files on 12-04 at load 200 to 777, against 7 and 10 at load 10 to 60 on the two runs before).
 */
export function specRunReview(agentId: string, run: Measured<SpecRun>, state: SpecRunState, now = Date.now()): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  const label = "spec files red alone in the daily spec run";
  const startsNow = typeof state === "object" && "startsAt" in state && state.startsAt <= now;
  const target = (madeAt?: string): string =>
    ["at most 0", ...madeAt ? [`run of ${kstStamp(Date.parse(madeAt))} KST`] : [], ...startsNow ? ["newest result over 26 h old, a new run started now"] : []].join(", ");
  const amber = (reason: string, madeAt?: string) => ({
    metrics: {}, lights: [{ ...light(label, undefined, "<=", 0), target: target(madeAt) }],
    flagged: [{ kind: "source_error", sig: `${agentId}:spec_files_red:not_measured`, excerpt: cut(`spec_files_red was not measured: ${reason}`, 600) }],
  });
  if ("notMeasured" in run) return amber(run.notMeasured);
  const { specs, release, at, ms } = run;
  if ("notMeasured" in specs) return amber(`the run of ${at} on release ${release}: ${specs.notMeasured}`, at);
  const age = now - Date.parse(at);
  if (!(age <= SPEC_RUN_STALE_MS)) return amber(`the last run, on release ${release}, started ${at}, more than two days ago`, at);
  const load = run.load?.length ? [...run.load].sort((a, b) => a - b)[Math.floor(run.load.length / 2)]! : undefined;
  if (load !== undefined && load > UNREADABLE_LOAD) return amber(`not measured at load ${load}: the run of ${at} on release ${release} ran at a median box load of ${load}, over ${UNREADABLE_LOAD}, where every page step slows and its failures say nothing of the files`, at);
  const flagged: Flag[] = [];
  if (specs.failed.length) {
    const names = specs.failed.slice(0, QUOTED).map(({ file, tests }) => `${file} (${cut(tests.join(", "), 200)})`).join("; ");
    flagged.push({
      kind: "spec_files_red", sig: `${agentId}:spec_files_red:${release}`,
      excerpt: `${some(specs.failed.length, "spec file")} under apps/chat/test ${specs.failed.length === 1 ? "has" : "have"} a test that fails when its file runs alone on release ${release}, in the daily spec run of ${at}, of ${some(specs.ran, "test")} run: ${names}. ` +
        `Fix each one today: the page when the spec is right, and the spec when the page changed on purpose. Then release. ${SPEC_RUN.file} under the home folder holds every failed test.`,
    });
  }
  const flaked = specs.flaked ?? [];
  if (flaked.length) {
    const firstError = (file: string) => specs.errors?.find(error => error.run === "folder" && error.file === file);
    const names = flaked.slice(0, QUOTED).map(file => {
      const error = firstError(file);
      return error ? `${file} (${cut(error.test, 120)}: ${cut(error.error, 160)}${error.where ? ` at ${error.where}` : ""}${error.waiting ? `, waiting on ${cut(error.waiting, 160)}` : ""})` : file;
    }).join("; ");
    const range = run.load?.length ? ` The box's 1-minute load during the run went from ${Math.min(...run.load)} to ${Math.max(...run.load)}.` : "";
    flagged.push({
      kind: "spec_files_flaked", sig: `${agentId}:spec_files_flaked:${release}`,
      excerpt: `${some(flaked.length, "spec file")} under apps/chat/test failed in the daily spec run of ${at} on release ${release} and passed when ${flaked.length === 1 ? "it" : "each"} ran alone: ${names}.${range} ` +
        `Fix each at its cause, such as state another spec file shares or a wait on wall time, and never with a longer limit. ${SPEC_RUN.file} under the home folder holds every failed test's first error.`,
    });
  }
  if (typeof state === "object" && "notRead" in state) flagged.push({ kind: "source_error", sig: `${agentId}:spec_run:not_started`, excerpt: cut(`the next daily spec run did not start: ${state.notRead}`, 600) });
  return {
    metrics: { spec_files_red: specs.failed.length, spec_files_flaked: flaked.length, spec_run_s: Math.round(ms / 1000) },
    lights: [{ ...light(label, specs.failed.length, "<=", 0), target: target(at) }],
    flagged,
  };
}

/** The last ended spec run in `file`, or why there is none to read. */
export function readSpecRun(file = join(homedir(), SPEC_RUN.file)): Measured<SpecRun> {
  if (!existsSync(file)) return { notMeasured: `${file} is missing: no daily spec run has ended yet` };
  try {
    const run = JSON.parse(readFileSync(file, "utf8")) as Partial<SpecRun>;
    if (typeof run.release === "string" && typeof run.at === "string" && typeof run.ms === "number" && run.specs && typeof run.specs === "object") return run as SpecRun;
  } catch {
    // An unreadable file reads as not measured below.
  }
  return { notMeasured: `${file} holds no spec run` };
}

/** The UTC hour the daily spec run starts: the box's calmest over 12-02 to 12-04 (sar, mean load 40, max 92; p595, agent factory's pick). */
export const SPEC_RUN_HOUR_UTC = 11;
/** A newest result older than this makes the review's run start at once instead of at the next `SPEC_RUN_HOUR_UTC`. */
const SPEC_RUN_FRESH_MS = 26 * 3_600_000;

/**
 * When a run the review starts at `now` begins: at once when there is no result or the newest one ended over 26 hours ago, else at the
 * next 11:00Z, today when that is still ahead.
 */
export function specRunStart(now: number, newestEnd: number | null): number {
  if (newestEnd === null || now - newestEnd > SPEC_RUN_FRESH_MS) return now;
  const next = new Date(now);
  next.setUTCHours(SPEC_RUN_HOUR_UTC, 0, 0, 0);
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime();
}

/** "12-05 20:00": a time in KST, as the duty card names the run its light reads. */
const kstStamp = (ms: number): string => new Date(ms + 9 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");

const shellWord = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;

/**
 * Starts the daily spec run in its own systemd user unit unless the unit is still active, and says which it found. The unit sleeps until
 * `specRunStart` and then runs this script's `--spec-run` under `heavy 16G` (rule 6 for a whole test suite; the run of 12-02 ended under
 * 16G). The script's path goes through `current`, so the run tests the release live when it begins, not at the review, and last.json
 * names that release. The wait is a plain sleep in the unit, and a unit a restart ended is started again by the next review.
 */
export function startSpecRun(newest: Measured<SpecRun>, now = Date.now(), script = join(LIVE_RELEASE(), "apps/chat/scripts/duties/web-checks.ts")): SpecRunState {
  const active = spawnSync("systemctl", ["--user", "is-active", "--quiet", SPEC_RUN.unit]);
  if (active.error) return { notRead: `systemctl did not run: ${active.error.message}` };
  if (active.status === 0) return "running";
  const startsAt = specRunStart(now, "notMeasured" in newest ? null : Date.parse(newest.at) + newest.ms);
  const heavy = findOnPath("heavy");
  const command = [...heavy ? [heavy, "16G", "--"] : [], process.execPath, script, "--spec-run"].map(shellWord).join(" ");
  const shell = `sleep ${Math.max(0, Math.round((startsAt - now) / 1000))} && exec ${command}`;
  const started = spawnSync("systemd-run", ["--user", `--unit=${SPEC_RUN.unit}`, "--collect", "-E", "PATH", "-E", "HOME", "sh", "-c", shell], { encoding: "utf8" });
  if (started.error || started.status !== 0) return { notRead: `systemd-run ${SPEC_RUN.unit} failed: ${started.error?.message ?? started.stderr.trim().slice(-300)}` };
  return { startsAt };
}

/**
 * One test file that fails when it runs alone on a release, with its failing tests. `since` is "range" when the file passes on the release
 * before, "before" when it was red there too, and "unknown" when the file does not say. `testLastChangedBy` is the last commit of the
 * release's range that changed the test file, null when none did, which need not be the commit that broke it, and `importsChangedBy` the
 * newest 5 commits of the range that changed a file the test imports, the likely causes.
 */
export interface RedFile {
  file: string; tests: string[]; since: "range" | "before" | "unknown"; testLastChangedBy: string | null; testLastSubject: string | null; importsChangedBy: string[];
}
/** A test file that failed alone once on a release and passed its second alone run, with the box's 1-minute load at both runs, null where unread. */
export interface Flake { file: string; test: string; load: (number | null)[] }
/**
 * A release's test-reds.json once its tests have ended: the released sha, the release before it, the test files run, the red ones and the
 * flakes. `files` names each test file the release ran, null for a file written before 12-02, which named none.
 */
export interface TestReds { sha: string; base: string; range: string; ran: number; files: string[] | null; red: RedFile[]; flaked: Flake[] }
/** A test file whose last run in the journal failed alone, with the release that ran it. */
export interface StillRed { red: RedFile; sha: string; base: string; range: string }

const SINCE_ORDER = ["before", "unknown", "range"] as const;
const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * Reads the text of a release's test-reds.json, `{ sha, base, range, ran, failedAlone: [{ file, test, testLastChangedBy, testLastSubject,
 * importsChangedBy?, since? }],
 * flaked?: [{ file, test, load }], done }` (scripts/release-checks.mjs `recordTestReds`). The release writes it with `done: false` and
 * empty lists when its tests start, so that state and any other shape is not measured. A file with several failing tests is one red
 * file: "range" when one of its entries says so, else "unknown" when one names no `since`. A file with no `flaked` list has no flake. A file
 * written before 12-03 names the test file's last commit as `commit` and `subject`.
 */
export function parseTestReds(text: string, file: string): Measured<TestReds> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { notMeasured: `${file} is no JSON` };
  }
  const { sha, base, range, ran, done, files, failedAlone, flaked = [] } = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (typeof done !== "boolean" || !Array.isArray(failedAlone)) return { notMeasured: `${file} has no done flag or no failedAlone list` };
  if (!done) return { notMeasured: `the tests of this release have not ended: ${file} says done is false` };
  if (typeof sha !== "string" || typeof base !== "string" || typeof range !== "string" || typeof ran !== "number") return { notMeasured: `${file} lacks sha, base, range or ran` };
  const red = new Map<string, RedFile>();
  for (const [index, entry] of (failedAlone as (Record<string, unknown> | null)[]).entries()) {
    if (typeof entry?.file !== "string" || typeof entry.test !== "string") return { notMeasured: `${file}: failedAlone[${index}] has no file or no test` };
    const since = entry.since === "range" || entry.since === "before" ? entry.since : "unknown";
    const seen = red.get(entry.file);
    red.set(entry.file, {
      file: entry.file, tests: [...seen?.tests ?? [], entry.test],
      since: seen && SINCE_ORDER.indexOf(seen.since) > SINCE_ORDER.indexOf(since) ? seen.since : since,
      testLastChangedBy: seen?.testLastChangedBy ?? stringOrNull(entry.testLastChangedBy ?? entry.commit),
      testLastSubject: seen?.testLastSubject ?? stringOrNull(entry.testLastSubject ?? entry.subject),
      importsChangedBy: seen?.importsChangedBy ?? (Array.isArray(entry.importsChangedBy) ? entry.importsChangedBy.filter((each): each is string => typeof each === "string") : []),
    });
  }
  if (!Array.isArray(flaked)) return { notMeasured: `${file}: flaked is no list` };
  const flakes: Flake[] = [];
  for (const [index, entry] of (flaked as (Record<string, unknown> | null)[]).entries()) {
    if (typeof entry?.file !== "string" || typeof entry.test !== "string") return { notMeasured: `${file}: flaked[${index}] has no file or no test` };
    flakes.push({ file: entry.file, test: entry.test, load: Array.isArray(entry.load) ? entry.load.map(each => (typeof each === "number" ? each : null)) : [] });
  }
  const ranFiles = Array.isArray(files) && files.every(each => typeof each === "string") ? files as string[] : null;
  return { sha, base, range, ran, files: ranFiles, red: [...red.values()], flaked: flakes };
}

/** test-reds.json of the folder `folder` points at, by default the live folder of `release`. A missing release or file is not measured. */
export function readTestReds(release: TestedRelease, folder = join(homedir(), release.current)): Measured<TestReds> {
  if (!existsSync(folder)) return { notMeasured: `no ${release.name} release at ${folder}` };
  const file = join(realpathSync(folder), "test-reds.json");
  return existsSync(file) ? parseTestReds(readFileSync(file, "utf8"), file) : { notMeasured: `${file} is missing` };
}

/**
 * Per test file, in how many of the releases read it flaked, highest first. `unread` counts the journal lines that are no ended test run.
 * `red` holds each file whose last run in the journal failed alone: a later line clears a file only when its `files` names it, since a
 * release runs only the tests its range changed, and a line with no `files` clears none.
 */
export interface FlakeHistory { releases: number; unread: number; files: { file: string; count: number }[]; red: StillRed[] }

/**
 * The flakes of the releases in the text of the release journal, one test-reds.json per line, oldest first. The journal keeps 20 lines
 * (scripts/release-checks.mjs `recordTestReds`), and this reads every line it holds. A file counts once per release.
 */
export function parseFlakeHistory(text: string, file: string): Measured<FlakeHistory> {
  const counts = new Map<string, number>();
  const red = new Map<string, StillRed>();
  let releases = 0;
  let unread = 0;
  for (const line of text.split("\n").filter(Boolean)) {
    const reds = parseTestReds(line, file);
    if ("notMeasured" in reds) { unread += 1; continue; }
    releases += 1;
    for (const name of new Set(reds.flaked.map(flake => flake.file))) counts.set(name, (counts.get(name) ?? 0) + 1);
    for (const ran of reds.files ?? []) red.delete(ran);
    for (const each of reds.red) red.set(each.file, { red: each, sha: reds.sha, base: reds.base, range: reds.range });
  }
  if (!releases) return { notMeasured: `${file} holds no line of a release whose tests ended` };
  return { releases, unread, files: [...counts].map(([name, count]) => ({ file: name, count })).sort((a, b) => b.count - a.count || a.file.localeCompare(b.file)), red: [...red.values()] };
}

/** The flake history of the release journal `file`, by default the journal of `release`. A missing journal is not measured. */
export function readFlakeHistory(release: TestedRelease, file = join(homedir(), release.journal)): Measured<FlakeHistory> {
  return existsSync(file) ? parseFlakeHistory(readFileSync(file, "utf8"), file) : { notMeasured: `${file} is missing` };
}

/** The numbers and items of a flake history: one `test_file_flaky` item per file that flaked, highest count first. They move no light. */
function flakeHistoryReview(agentId: string, { name, keys }: TestedRelease, history: Measured<FlakeHistory> | undefined): { metrics: Record<string, number>; flagged: Flag[] } {
  if (!history) return { metrics: {}, flagged: [] };
  if ("notMeasured" in history) return { metrics: {}, flagged: [{ kind: "source_error", sig: `${agentId}:${keys}test_files_flaked_recent:not_measured`, excerpt: cut(`${keys}test_files_flaked_recent was not measured: ${history.notMeasured}`, 600) }] };
  return {
    metrics: { [`${keys}test_files_flaked_recent`]: history.files.length, [`${keys}test_releases_read`]: history.releases, [`${keys}test_release_lines_unread`]: history.unread },
    flagged: history.files.map(({ file, count }) => ({
      kind: "test_file_flaky", sig: `${agentId}:${keys}test_file_flaky:${file}`, count, of: history.releases,
      excerpt: `${file} flaked in ${count} of the last ${some(history.releases, `${name} release`)}: it failed alone once and passed its second alone run.`,
    })),
  };
}

/**
 * The light "test files red on the live <name> release" of one release, with its numbers and items. It counts every test file whose last
 * run failed alone: the reds of this release, and each file `history` holds red that this release did not run. A release runs only the
 * tests its range changed, so on 12-01 a release that ran 0 files hid api-md.test.ts and drain.test.ts, red on main for a day, and a
 * file red before this release moved no count. The files this release broke come first, then the files red before it. A
 * reading that is not measured gives an amber light, no number and one `source_error` item with the reason. The files that flaked on this
 * release and the flake counts of `history` follow as numbers and items, and move no light. Each item names the release, and each key and
 * sig starts with the release's `keys`.
 */
export function testRedsReview(agentId: string, release: TestedRelease, reds: Measured<TestReds>, history?: Measured<FlakeHistory>): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  const { name, keys } = release;
  const label = `test files red on the live ${name} release`;
  const past = flakeHistoryReview(agentId, release, history);
  if ("notMeasured" in reds) {
    return {
      metrics: past.metrics, lights: [light(label, undefined, "<=", 0)],
      flagged: [{ kind: "source_error", sig: `${agentId}:${keys}test_files_red:not_measured`, excerpt: cut(`${keys}test_files_red was not measured: ${reds.notMeasured}`, 600) }, ...past.flagged],
    };
  }
  const loadAt = (flake: Flake, run: number): string => `box load ${flake.load[run] ?? "unknown"}`;
  const flakes = reds.flaked.map((flake): Flag => ({
    kind: "test_file_flaked", sig: `${agentId}:${keys}test_file_flaked:${reds.sha}:${flake.file}`,
    excerpt: cut(`${flake.file} flaked on the live ${name} release ${reds.sha}: "${cut(flake.test, 200)}" failed when the file ran alone at ${loadAt(flake, 0)}, and the file passed its second alone run at ${loadAt(flake, 1)}.`, 900),
  }));
  const still = new Map<string, StillRed>();
  if (history && !("notMeasured" in history)) for (const each of history.red) still.set(each.red.file, each);
  for (const ran of reds.files ?? []) still.delete(ran);
  for (const red of reds.red) still.set(red.file, { red, sha: reds.sha, base: reds.base, range: reds.range });
  const isBefore = (each: StillRed): boolean => each.sha !== reds.sha || each.red.since === "before";
  const counted = [...still.values()].filter(each => !isBefore(each));
  const before = [...still.values()].filter(isBefore);
  const item = ({ red, sha, base, range }: StillRed): Flag => ({
    kind: isBefore({ red, sha, base, range }) ? "test_file_red_before" : "test_file_red", sig: `${agentId}:${keys}test_file_red:${sha}:${red.file}`,
    excerpt: cut((sha === reds.sha ? `${red.file} fails when it runs alone on the live ${name} release ${sha}` : `${red.file} failed alone on the ${name} release ${sha}, and no release since ran it`) +
      `${red.since === "before" ? `, and it was red before ${sha === reds.sha ? "this" : "that"} release, on ${base}` : red.since === "range" ? `, and it passes on ${base}, the release before` : ""}. ` +
      `Its failing ${red.tests.length === 1 ? "test" : "tests"}: ${red.tests.map(test => `"${cut(test, 200)}"`).join(", ")}. ` +
      (red.testLastChangedBy ? `The last commit of ${range} that changed the test file is ${red.testLastChangedBy}${red.testLastSubject ? ` "${cut(red.testLastSubject, 160)}"` : ""}.` : `No commit of ${range} changed the test file itself.`) +
      (red.importsChangedBy.length ? ` Commits of ${range} that changed a file it imports: ${red.importsChangedBy.join(", ")}.` : ""), 900),
  });
  return {
    metrics: { [`${keys}test_files_red`]: counted.length + before.length, [`${keys}test_files_red_before`]: before.length, [`${keys}test_files_flaked`]: flakes.length, [`${keys}test_files_run`]: reds.ran, ...past.metrics },
    lights: [light(label, counted.length + before.length, "<=", 0)],
    flagged: [...[...counted, ...before].map(item), ...flakes, ...past.flagged],
  };
}

/**
 * The test lights, numbers and items of each release in `TESTED_RELEASES` as it is live under `home`, the chat app's first: one light per
 * release, so a release whose file is missing or not done reads amber beside the other's count and hides none of it. It reads four files
 * and starts nothing.
 */
export function liveTestsReview(agentId: string, home = homedir()): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  const reviews = TESTED_RELEASES.map(release => testRedsReview(agentId, release, readTestReds(release, join(home, release.current)), readFlakeHistory(release, join(home, release.journal))));
  return { metrics: Object.assign({}, ...reviews.map(review => review.metrics)), flagged: reviews.flatMap(review => review.flagged), lights: reviews.flatMap(review => review.lights) };
}

/** The first file named `name` in the folders of `path`, else `fallback` when it exists. */
export function findOnPath(name: string, path = process.env.PATH ?? "", fallback = join(homedir(), ".local/bin", name)): string | undefined {
  return [...path.split(delimiter).filter(Boolean).map(dir => join(dir, name)), fallback].find(file => existsSync(file));
}

/**
 * What a check's child process starts with. The helper inherits the chat server's environment, which
 * on 11-29 held APPS_CHAT_DB_KINDS, NOTIFY_SOCKET and WATCHDOG_USEC among 37 names, and a spec run's fixture server reads all three
 * (server/config.ts, server/handoff.ts). The specs must run as a job's spec run does, so the child gets only these.
 */
const childEnv = (): NodeJS.ProcessEnv => Object.fromEntries(["HOME", "PATH", "LANG", "USER", "LOGNAME", "SHELL", "XDG_RUNTIME_DIR", "TMPDIR"].flatMap(name => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));

interface Ran { code: number | null; stdout: string; stderr: string }
/** The check that runs now, which a stop of this process ends too (`runWebChecks`). */
let running: ChildProcess | undefined;
function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Ran> {
  return new Promise(done => {
    const child = running = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => done({ code: null, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", code => done({ code, stdout, stderr }));
  });
}
const ended = (ran: Ran): string => `exit ${ran.code ?? "by a signal"}${ran.stderr.trim() ? `, stderr ending "${ran.stderr.trim().slice(-300)}"` : ""}`;

/**
 * A copy of the release made of links: every entry is a symlink to the release's, except the folders down to apps/chat/web/node_modules,
 * which are real. svelte.config.js runs vitePreprocess, which has vite bundle vite.config.ts into the nearest node_modules/.vite-temp: a
 * svelte-check run inside the release on 11-29 left that folder in the release's web/node_modules, and a run in this copy left it in the
 * copy's, with the same 991 files and 0 errors.
 */
function linkedCopy(release: string, copy: string): string {
  const real = ["apps", "apps/chat", "apps/chat/web", "apps/chat/web/node_modules"];
  const fill = (path: string): void => {
    mkdirSync(join(copy, path));
    for (const name of readdirSync(join(release, path))) {
      const child = path ? `${path}/${name}` : name;
      if (real.includes(child)) fill(child);
      else symlinkSync(join(release, child), join(copy, child));
    }
  };
  fill("");
  return join(copy, "apps/chat/web");
}

/**
 * svelte-check of the release's web client, as its `npm run check` runs it. It runs under `heavy 8G`, the box's wrapper for a run known to
 * be heavy, which kills that run alone past 8 GiB: this one peaked at 1.06 GiB and took 17 s on 11-29 at load 34.
 */
async function typeErrors(release: string, scratch: string): Promise<Measured<TypeErrors>> {
  const bin = "node_modules/svelte-check/bin/svelte-check";
  if (!existsSync(join(release, "apps/chat/web", bin))) return { notMeasured: `${join(release, "apps/chat/web", bin)} is missing` };
  const heavy = findOnPath("heavy");
  if (!heavy) return { notMeasured: `heavy is in no folder of PATH (${process.env.PATH ?? ""}) and not at ${join(homedir(), ".local/bin/heavy")}` };
  const web = linkedCopy(release, join(scratch, "copy"));
  const ran = await run(heavy, ["8G", "--", process.execPath, bin, "--tsconfig", "./tsconfig.json", "--fail-on-warnings", "--output", "machine-verbose"], { cwd: web, env: childEnv() });
  return parseSvelteCheck(ran.stdout) ?? { notMeasured: `svelte-check printed no COMPLETED line (${ended(ran)})` };
}

const freePort = (): Promise<number> => new Promise((done, fail) => {
  const server = createServer().once("error", fail).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => done(port));
  });
});

/**
 * Every spec under test/ on the release's own build, started the way scripts/spec-clean.mjs starts a Playwright run with no file swapped
 * in: the release's playwright with scripts/spec-clean/playwright.config.ts, which serves the release's web/dist and keeps vite's cache,
 * the traces and the report in the run's folder. spec-clean.mjs itself asks git what changed since the release, and a release folder is
 * no repo. The folder runs once with no retry, then each file with a failed test runs alone up to twice, and only a file that fails both counts:
 * on 12-02 a run of test/channel, test/shell and test/agents at box load 79 to 144 failed 23 tests in 17.0 min, in 10 files on the base,
 * and 3 of those 10 passed alone (~/work/p466-mac-memory/base-reds).
 */
async function specFailures(release: string, scratch: string): Promise<Measured<SpecFailures>> {
  const app = join(release, "apps/chat");
  const needs = ["node_modules/@playwright/test/cli.js", "scripts/spec-clean/playwright.config.ts", "web/dist/index.html"].map(file => join(app, file));
  const missing = needs.find(file => !existsSync(file));
  if (missing) return { notMeasured: `${missing} is missing` };
  const specRun = async (name: string, filter: string[]): Promise<Measured<SpecFailures>> => {
    const report = join(scratch, `${name}.json`);
    const ran = await run(process.execPath, [needs[0]!, "test", "-c", needs[1]!, ...filter, "--retries=0", "--reporter=json"], { cwd: app, env: {
      ...childEnv(), SPEC_CLEAN_RELEASE: app, SPEC_CLEAN_OVERLAY: "{}", SPEC_CLEAN_RUN_DIR: scratch, SPEC_CLEAN_MODE: "redirect", SPEC_CLEAN_WEB_DIR: join(app, "web/dist"),
      SPEC_CLEAN_ADDED_SPECS: "[]", CHAT_SERVER_URL: `http://127.0.0.1:${await freePort()}`, CHAT_WEB_PORT: String(await freePort()), CHAT_PW_OUTPUT: join(scratch, `pw-${name}`),
      PLAYWRIGHT_JSON_OUTPUT_NAME: report,
    } });
    return (existsSync(report) ? parseSpecReport(readFileSync(report, "utf8")) : null) ?? { notMeasured: `the spec run ${filter.join(" ") || "of test/"} wrote no report (${ended(ran)})` };
  };
  const folder = await specRun("all", []);
  if ("notMeasured" in folder) return folder;
  const failed: SpecFailures["failed"] = [];
  const flaked: string[] = [];
  const errors: TestError[] = [...folder.errors ?? []];
  for (const [n, { file }] of folder.failed.entries()) {
    // Two alone runs: on 12-02 at box load 205 to 321 timeline.spec.ts, upload-progress.spec.ts, hop-frames.spec.ts and layer-tree.spec.ts
    // failed one alone run on release 9940343, whose web code matched b4572c3, where the first three passed alone and the fourth never failed.
    let alone: Measured<SpecFailures> | undefined;
    for (const run of [1, 2]) {
      alone = await specRun(`alone-${n}-${run}`, [`test/${file}`]);
      if (!("notMeasured" in alone) && !alone.failed.length) break;
    }
    if (!alone || "notMeasured" in alone) failed.push(folder.failed[n]!);
    else if (alone.failed.length) {
      failed.push(...alone.failed);
      errors.push(...(alone.errors ?? []).map(error => ({ ...error, run: "alone" as const })));
    } else flaked.push(file);
  }
  return { ran: folder.ran, failed, flaked, ...(errors.length ? { errors } : {}) };
}

/**
 * A run in a scratch folder that is removed when it ends, also by a TERM or INT: the check that runs is a child of this process, and `heavy`
 * passes a TERM on to the run in its unit.
 */
async function inScratch<T>(work: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), "wc-"));
  const stop = (): void => {
    running?.kill("SIGTERM");
    rmSync(scratch, { recursive: true, force: true });
    process.exit(143);
  };
  process.once("SIGTERM", stop).once("SIGINT", stop);
  try {
    return await work(scratch);
  } finally {
    process.off("SIGTERM", stop).off("SIGINT", stop);
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every spec of the release `folder` points at, written to `file` when it ends (`SpecRun`), through a rename so a review never reads half a file. */
export async function runSpecRun(folder = LIVE_RELEASE(), file = join(homedir(), SPEC_RUN.file)): Promise<SpecRun> {
  const release = realpathSync(folder);
  const at = new Date();
  const load = [Math.round(loadavg()[0]!)];
  const sample = setInterval(() => load.push(Math.round(loadavg()[0]!)), 60_000);
  const specs = await inScratch(scratch => specFailures(release, scratch)).catch((error: unknown) => ({ notMeasured: `the spec run did not start: ${error instanceof Error ? error.message : String(error)}` }));
  clearInterval(sample);
  const run: SpecRun = { release: basename(release).replace(/^release-/, ""), at: at.toISOString(), ms: Date.now() - at.getTime(), specs, load };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(run, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
  return run;
}

/** svelte-check of one release folder. */
export async function runWebChecks(folder = LIVE_RELEASE()): Promise<WebChecks> {
  if (!existsSync(join(folder, "apps/chat"))) return { release: basename(folder), types: { notMeasured: `no apps/chat release at ${folder}` } };
  // The folder as it is now, so a release that moves `current` mid-run changes nothing under this run.
  const release = realpathSync(folder);
  const types = await inScratch(scratch => typeErrors(release, scratch)).catch((error: unknown) => ({ notMeasured: `svelte-check did not start: ${error instanceof Error ? error.message : String(error)}` }));
  return { release: basename(release).replace(/^release-/, ""), types };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { release: { type: "string" }, tests: { type: "boolean" }, "spec-run": { type: "boolean" } } });
  if (values.tests && values.release) {
    process.stderr.write("--tests reads the live chat app and pi-host releases and takes no --release\n");
    process.exit(2);
  }
  const output = values["spec-run"] ? await runSpecRun(values.release)
    : values.tests ? liveTestsReview(roleHolder(agentRecords(), "platform").id)
    : { ...await runWebChecks(values.release), specRun: readSpecRun(), tests: readTestReds(CHAT_APP, values.release), piHostTests: readTestReds(PI_HOST) };
  process.stdout.write(`${JSON.stringify(output, null, 1)}\n`);
}
