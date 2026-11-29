/**
 * The two page checks agent factory's Area review reads each morning (area-review.ts `OWN_CHECKS`), on the live apps/chat release:
 *   web_type_errors: what svelte-check of apps/chat/web counts, errors plus warnings, since the web's `npm run check` fails on both.
 *   shell_specs_failing: how many spec files under test/shell have a failed test.
 * No release, daily check or duty ran either one. On 11-29 main carried 11 svelte-check errors and one failing spec file
 * (test/shell/first-hello.spec.ts) from four commits of 11-24, 11-25 and 11-29, and one error was a fault the owner saw for 4 days:
 * AgentsPage.svelte sent `working` where the read ahead takes `status`, so each agent's configuration and For list were read ahead once per
 * page load (fix b5a20c318, evidence in ~/work/red-web-checks/).
 *
 * Both read the folder ~/.local/share/sieun-pi-apps-chat/current points at, a clean build of one main commit, so another session's
 * uncommitted edits in the checkout never count. They write nothing into that folder and nothing into the checkout; their scratch is one
 * folder under os.tmpdir(), removed when the run ends. A check that could not run gives its reason and no number (`Measured`).
 *
 * Usage: node <apps/chat>/scripts/duties/web-checks.ts [--release <release folder>]
 * It prints both readings in full, every svelte-check line and every failed test, which the review's items cut to the first few. It runs with
 * plain node (type stripping) and imports only node: modules and files beside it, as area-review.ts does.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { isMain } from "./main-module.ts";

/** What svelte-check counted, and one `file:line message` line per error or warning it printed. */
export interface TypeErrors { errors: number; warnings: number; lines: string[] }
/** The spec files with a failed test, each with the titles of those tests, and how many tests ran. */
export interface SpecFailures { ran: number; failed: { file: string; tests: string[] }[] }
/** A check's result, or why it could not run. A reason never becomes a number: the review leaves the metric's key out, so it reads not measured. */
export type Measured<T> = T | { notMeasured: string };
export interface WebChecks { release: string; types: Measured<TypeErrors>; specs: Measured<SpecFailures> }
interface Flag { kind: string; sig: string; excerpt: string }

const LIVE_RELEASE = (): string => join(homedir(), ".local/share/sieun-pi-apps-chat/current");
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

interface ReportSuite { specs?: { title: string; file: string; tests?: { status?: string }[] }[]; suites?: ReportSuite[] }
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
  const walk = (suite: ReportSuite): void => {
    for (const spec of suite.specs ?? []) {
      if (spec.tests?.some(test => test.status === "unexpected")) failed.set(spec.file, [...(failed.get(spec.file) ?? []), spec.title]);
    }
    suite.suites?.forEach(walk);
  };
  report.suites.forEach(walk);
  return {
    ran,
    failed: [...failed].map(([file, tests]) => ({ file, tests })).sort((a, b) => a.file.localeCompare(b.file)),
  };
}

/**
 * The review's numbers and items from the two results. A check that ran gives its metric, and an item when the count is above 0. One that
 * could not run gives no metric and one `source_error` item with the reason, the kind a run's summary quotes beside "not measured"
 * (chat-duties.ts `sourceReasons`).
 */
export function webCheckReview(agentId: string, checks: WebChecks, command = `node ${join(LIVE_RELEASE(), "apps/chat/scripts/duties/web-checks.ts")}`): { metrics: Record<string, number>; flagged: Flag[] } {
  const metrics: Record<string, number> = {};
  const flagged: Flag[] = [];
  const unread = (key: string, reason: string): void => {
    flagged.push({ kind: "source_error", sig: `${agentId}:${key}:not_measured`, excerpt: cut(`${key} was not measured: ${reason}`, 600) });
  };
  const { types, specs, release } = checks;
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
  if ("notMeasured" in specs) unread("shell_specs_failing", specs.notMeasured);
  else {
    metrics.shell_specs_failing = specs.failed.length;
    if (specs.failed.length) {
      // A test can fail here and pass when its file runs alone. On 11-29 sidebar-sections.spec.ts:75 failed both tries in 1 of 6 runs of the
      // clean release c5ef250, at load 50, and passed in the 5 at load 23 to 44. A spec like that hides a real failure, so the item counts it.
      const names = specs.failed.slice(0, QUOTED).map(({ file, tests }) => `${file} (${cut(tests.join(", "), 200)})`).join("; ");
      flagged.push({
        kind: "shell_specs_failing", sig: `${agentId}:shell_specs_failing:${release}`,
        excerpt: `${some(specs.failed.length, "spec file")} under apps/chat/test/shell ${specs.failed.length === 1 ? "has" : "have"} a failed test on the live release ${release}, of ${some(specs.ran, "test")} run: ${names}. ` +
          `Fix each one today: the page when the spec is right, and the spec when the page changed on purpose or the test passes once its file runs alone. Then release. \`${command}\` prints every failed test.`,
      });
    }
  }
  return { metrics, flagged };
}

/** The first file named `name` in the folders of `path`, else `fallback` when it exists. */
export function findOnPath(name: string, path = process.env.PATH ?? "", fallback = join(homedir(), ".local/bin", name)): string | undefined {
  return [...path.split(delimiter).filter(Boolean).map(dir => join(dir, name)), fallback].find(file => existsSync(file));
}

/**
 * What a check's child process starts with. The precheck inherits the chat server's environment (server/duty-run.ts `launchPrecheck`), which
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
 * The specs under test/shell on the release's own build, started the way scripts/spec-clean.mjs starts a Playwright run with no file
 * swapped in: the release's playwright with scripts/spec-clean/playwright.config.ts, which serves the release's web/dist and keeps vite's
 * cache, the traces and the report in the run's folder. spec-clean.mjs itself asks git what changed since the release, and a release
 * folder is no repo.
 */
async function specFailures(release: string, scratch: string): Promise<Measured<SpecFailures>> {
  const app = join(release, "apps/chat");
  const needs = ["node_modules/@playwright/test/cli.js", "scripts/spec-clean/playwright.config.ts", "web/dist/index.html"].map(file => join(app, file));
  const missing = needs.find(file => !existsSync(file));
  if (missing) return { notMeasured: `${missing} is missing` };
  const report = join(scratch, "report.json");
  const ran = await run(process.execPath, [needs[0]!, "test", "-c", needs[1]!, "test/shell", "--reporter=json"], { cwd: app, env: {
    ...childEnv(), SPEC_CLEAN_RELEASE: app, SPEC_CLEAN_OVERLAY: "{}", SPEC_CLEAN_RUN_DIR: scratch, SPEC_CLEAN_MODE: "redirect", SPEC_CLEAN_WEB_DIR: join(app, "web/dist"),
    SPEC_CLEAN_ADDED_SPECS: "[]", CHAT_SERVER_URL: `http://127.0.0.1:${await freePort()}`, CHAT_WEB_PORT: String(await freePort()), CHAT_PW_OUTPUT: join(scratch, "pw"),
    PLAYWRIGHT_JSON_OUTPUT_NAME: report,
  } });
  return (existsSync(report) ? parseSpecReport(readFileSync(report, "utf8")) : null) ?? { notMeasured: `the spec run wrote no report (${ended(ran)})` };
}

/**
 * Both checks of one release folder, one after the other, so the specs do not run while svelte-check holds 2 cores. Each is a child of
 * this process, and `heavy` passes a TERM on to the run in its unit, so a stop of this process ends the check and removes the scratch
 * folder, as its normal end and a throw do.
 */
export async function runWebChecks(folder = LIVE_RELEASE()): Promise<WebChecks> {
  if (!existsSync(join(folder, "apps/chat"))) {
    const notMeasured = `no apps/chat release at ${folder}`;
    return { release: basename(folder), types: { notMeasured }, specs: { notMeasured } };
  }
  // The folder as it is now, so a release that moves `current` mid-run changes nothing under this run.
  const release = realpathSync(folder);
  const scratch = mkdtempSync(join(tmpdir(), "wc-"));
  const stop = (): void => {
    running?.kill("SIGTERM");
    rmSync(scratch, { recursive: true, force: true });
    process.exit(143);
  };
  process.once("SIGTERM", stop).once("SIGINT", stop);
  try {
    const types = await typeErrors(release, scratch).catch((error: unknown) => ({ notMeasured: `svelte-check did not start: ${error instanceof Error ? error.message : String(error)}` }));
    const specs = await specFailures(release, scratch).catch((error: unknown) => ({ notMeasured: `the spec run did not start: ${error instanceof Error ? error.message : String(error)}` }));
    return { release: basename(release).replace(/^release-/, ""), types, specs };
  } finally {
    process.off("SIGTERM", stop).off("SIGINT", stop);
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { release: { type: "string" } } });
  process.stdout.write(`${JSON.stringify(await runWebChecks(values.release), null, 1)}\n`);
}
