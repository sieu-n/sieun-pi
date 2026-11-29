/**
 * One duty run as today's chat does it (legacy/prime/user-history/src/chat-duty-run.ts `Duties.run`): run the duty's precheck command with
 * STATE_FILE, LAST_RUNS_FILE, OUTPUT_FILE and PRECHECK_MODE, judge its metrics against the targets, record the run, and when something is
 * due (a miss, a precheck error, an overrun, flagged items or a hand-off) start one duty job with the findings as its brief. On pi-host the
 * duty job is a durable thread filed under the chat, and what it sends with send_message comes back to the chat as an input from the job.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { ChatBoard, PlanItem } from "../web/src/lib/api/types.ts";
import {
  errorStreak, headlineMetric, hostAwayOf, judge, outputReadings, outsideWaitOf, overrunWords, unsampled, verdictMetrics, ERROR_RUNS_TARGET,
  type AfterMeasure, type Duty, type DutyRunRecord, type DutyTrigger, type FixLink, type FlaggedSlice, type ItemOwner, type PastStreaks, type PrecheckOutput,
} from "../web/src/lib/api/shared/chat-duties.ts";
import { effectiveRun, metricStreaks, newestReading, type MetricStreak } from "../web/src/lib/api/shared/duty-streak.ts";
import { BRIEF_ITEMS, briefFindings, cappedLines, plainItem } from "./brief-cap.ts";
import { countedItems, itemOwners, type RunItems, type Unseen } from "./duty-items.ts";
import { isParkedHold, OWNER_PROMPT_HOLD } from "../../../legacy/prime/user-history/src/shared/todo-hold.ts";
import { boardHold } from "../../../legacy/prime/user-history/src/unmoved-steps.ts";

/** A precheck that runs past its own `timeoutMs` keeps running (c98) up to this hard stop: its schedule's gap, a destructive-runaway guard. */
export const intervalMs = (duty: Pick<Duty, "schedule">): number => duty.schedule.kind === "every" ? duty.schedule.minutes * 60_000 : 24 * 60 * 60_000;
export const precheckHardStopMs = (duty: Pick<Duty, "schedule" | "precheck">): number => Math.max(intervalMs(duty), duty.precheck.timeoutMs);

export const runStamp = (at: number): string => {
  const d = new Date(at + 9 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${String(d.getUTCFullYear()).slice(2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
};

/** The name of the job a duty's run at `at` starts, and whether a job's name is one of the duty's. */
const DUTY_JOB = " duty ";
export const dutyJobName = (duty: Pick<Duty, "name">, at: number): string => `${duty.name}${DUTY_JOB}${runStamp(at)}`;
export const isDutyJobName = (duty: Pick<Duty, "name">, name: string): boolean =>
  name.startsWith(duty.name + DUTY_JOB) && /^\d{6}-\d{6}$/.test(name.slice(duty.name.length + DUTY_JOB.length));

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A precheck started outside this server's control group: a transient systemd unit when the server runs under systemd (INVOCATION_ID),
 * else a detached process group. A restart of the server, every 2 to 12 min on 11-22 while d3's precheck takes 8 to 15 min, kills every
 * child in the server's group, so the next server process waits for this one and records it (`waitPrecheck`).
 */
export interface PrecheckLaunch {
  mode: "run" | "after";
  /** The OUTPUT_FILE, the file the wrapper writes the exit code into, stderr, the state copy, and the wrapper script and its env file. */
  output: string; exit: string; stderr: string; nextState: string; script: string; env: string;
  startedAt: number;
  hardStopMs: number;
  runner: { kind: "unit"; unit: string } | { kind: "pid"; pid: number };
}

/** How often a wait reads the exit file and whether the precheck still runs, after a first read at 50 ms that doubles up to it. */
const POLL_MS = 2000;
const run = promisify(execFile);
const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
/** A value of a systemd EnvironmentFile, double-quoted, which keeps newlines and needs these four escaped. */
const envQuote = (text: string): string => '"' + text.replace(/[\\"$`]/g, char => "\\" + char) + '"';
/** The server's own unit variables, which the precheck's unit sets for itself. */
const UNIT_ENV = new Set(["INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "MANAGERPID"]);

/**
 * Starts the precheck in its cwd with STATE_FILE, LAST_RUNS_FILE, OUTPUT_FILE and PRECHECK_MODE, and a run's PRECHECK_TRIGGER, such as
 * `verify` for the run a closed fix step starts. An after-job measure (`after`) has its own files, so it can run beside a run of the same
 * duty. `tag` names the transient unit, such as `ag_agent-d3-251122-153000-run`.
 */
export async function launchPrecheck(duty: Duty, dir: string, outputFile: string, lastRuns: readonly DutyRunRecord[], mode: "run" | "after", tag: string, trigger?: DutyTrigger): Promise<PrecheckLaunch> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(dir, `${duty.id}.state.json`);
  const base = outputFile.replace(/\.json$/, "");
  // Each launch has its own state copy, which `clearPrecheck` deletes after its run is saved. Until 11-23 every run of a duty shared
  // `<duty>.state.next.json`, so a cleanup of one run that landed late deleted the STATE_FILE of the next.
  const nextState = `${base}.next-state.json`;
  const lastRunsFile = join(dir, `${duty.id}.last-runs${mode === "run" ? "" : ".after"}.json`);
  const files = { output: outputFile, exit: `${base}.exit`, stderr: `${base}.stderr.log`, nextState, script: `${base}.sh`, env: `${base}.env` };
  await copyFile(stateFile, nextState).catch(async () => writeFile(nextState, "{}", { mode: 0o600 }));
  await writeFile(lastRunsFile, JSON.stringify(lastRuns), { mode: 0o600 });
  await Promise.all([rm(outputFile, { force: true }), rm(files.exit, { force: true })]);
  const [command, ...args] = duty.precheck.command;
  const file = command === "node" ? process.execPath : command!;
  const env = { ...process.env, STATE_FILE: nextState, LAST_RUNS_FILE: lastRunsFile, OUTPUT_FILE: outputFile, PRECHECK_MODE: mode, PRECHECK_STDERR_FILE: files.stderr,
    ...(trigger ? { PRECHECK_TRIGGER: trigger } : {}) };
  await writeFile(files.script, [
    `${[file, ...args].map(shellQuote).join(" ")} </dev/null >/dev/null 2>${shellQuote(files.stderr)}`,
    `printf '%s\\n' "$?" >${shellQuote(`${files.exit}.part`)}`,
    `mv ${shellQuote(`${files.exit}.part`)} ${shellQuote(files.exit)}`,
  ].join("\n") + "\n", { mode: 0o600 });
  const cwd = duty.precheck.cwd || process.cwd();
  const hardStopMs = precheckHardStopMs(duty);
  const startedAt = Date.now();
  if (process.env.INVOCATION_ID) {
    const lines = Object.entries(env).filter(([key, value]) => value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !UNIT_ENV.has(key));
    await writeFile(files.env, lines.map(([key, value]) => `${key}=${envQuote(value!)}\n`).join(""), { mode: 0o600 });
    const unit = `duty-${tag.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
    await run("systemd-run", ["--user", `--unit=${unit}`, "--collect", "--quiet", `--working-directory=${cwd}`, "-p", `RuntimeMaxSec=${Math.ceil(hardStopMs / 1000)}`,
      "-p", `EnvironmentFile=${files.env}`, "/bin/sh", files.script]);
    return { mode, ...files, startedAt, hardStopMs, runner: { kind: "unit", unit } };
  }
  const child = spawn("/bin/sh", [files.script], { cwd, env, detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  child.unref();
  return { mode, ...files, startedAt, hardStopMs, runner: { kind: "pid", pid: child.pid! } };
}

const readExit = async (file: string): Promise<number | null> => {
  const text = await readFile(file, "utf8").catch(() => null);
  return text === null ? null : Number(text.trim());
};

/**
 * Whether a pid's /proc cmdline (null: no such process) shows the precheck's wrapper; a reused pid runs something else. An empty cmdline is a
 * process inside its execve, before the kernel has set its new arguments, or one that ended and is not reaped yet. Node's spawn event can
 * come inside that window: on 11-23, under load, a first read 36 ms after it was empty, and the run recorded "it ended with no exit code"
 * while its wrapper went on.
 */
export const runsScript = (cmdline: string | null, script: string): boolean => cmdline !== null && (cmdline === "" || cmdline.includes(script));

/** Whether the precheck still runs: its unit is active, or its pid runs its wrapper script (`runsScript`). */
async function running(launch: PrecheckLaunch): Promise<boolean> {
  if (launch.runner.kind === "unit") {
    try {
      const { stdout } = await run("systemctl", ["--user", "show", "-p", "ActiveState", "--value", launch.runner.unit]);
      return ["active", "activating", "deactivating", "reloading"].includes(stdout.trim());
    } catch {
      return true;
    }
  }
  if (existsSync("/proc/self")) return runsScript(await readFile(`/proc/${launch.runner.pid}/cmdline`, "utf8").catch(() => null), launch.script);
  try {
    process.kill(launch.runner.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The precheck's exit code once it ended, or how it ended with none: at its hard stop, or before it. A stop of the server aborts the wait. */
async function ended(launch: PrecheckLaunch, signal?: AbortSignal): Promise<number | "hard stop" | "no exit code"> {
  for (let wait = 50; ; wait = Math.min(wait * 2, POLL_MS)) {
    const code = await readExit(launch.exit);
    if (code !== null) return code;
    const past = Date.now() - launch.startedAt >= launch.hardStopMs;
    if (!(await running(launch))) return (await readExit(launch.exit)) ?? (past ? "hard stop" : "no exit code");
    if (past && launch.runner.kind === "pid") {
      try { process.kill(-launch.runner.pid, "SIGKILL"); } catch { /* it ended meanwhile */ }
      return "hard stop";
    }
    await sleep(wait, undefined, { signal });
  }
}

/**
 * The stderr lines that name a failed precheck's error, for its run's error line: the last line that reads as an error, such as `Error: ...`,
 * `TypeError [ERR_X]: ...` or Python's `ValueError: ...`, else the last 3 lines that are no stack frame and no Node version banner. Node
 * prints a crash's error above its stack and `Node.js v26.12.1` last, so until 11-23 the last 3 lines showed a frame, a blank and the banner.
 */
export function stderrGist(text: string): string {
  const lines = text.split("\n").map(line => line.trimEnd()).filter(line => line.trim() && !/^Node\.js v\d/.test(line) && !/^\s+at /.test(line));
  const error = lines.findLast(line => /^\s*(Uncaught\b|[\w.$]*(Error|Exception)\b)/.test(line));
  return (error ? error.trim() : lines.slice(-3).join(" ")).slice(0, 300);
}

/**
 * Waits for a launched precheck, in this server process or the next one, and returns its parsed OUTPUT_FILE; the state file moves forward
 * only on a good run, and an after-job measure keeps none, so the next run counts from the same point. The exit and output files stay until
 * `clearPrecheck`, which runs after the save that records the run, so a server that stops after the precheck ended and before that save
 * leaves the next server process the same result to read. A stop of the server rejects with the abort.
 */
export async function waitPrecheck(duty: Duty, launch: PrecheckLaunch, log: (line: string) => void = () => {}, signal?: AbortSignal): Promise<PrecheckOutput> {
  const targetIn = launch.startedAt + duty.precheck.timeoutMs - Date.now();
  const pastTarget = targetIn > 0
    ? setTimeout(() => log(`duty ${duty.id}: the precheck is past its ${Math.round(duty.precheck.timeoutMs / 1000)} s target and keeps running`), targetIn) : undefined;
  let code: Awaited<ReturnType<typeof ended>>;
  try {
    code = await ended(launch, signal);
  } finally {
    clearTimeout(pastTarget);
  }
  // A failed run keeps its whole stderr in its own file, which the run record names as its detail (`measure`).
  const failed = async (words: string): Promise<Error> => {
    const gist = stderrGist(await readFile(launch.stderr, "utf8").catch(() => ""));
    return new Error(`${words}${gist ? `: ${gist}` : ""} (all of stderr: ${launch.stderr})`);
  };
  if (code !== 0) throw await failed(code === "hard stop" ? `stopped at its hard stop after ${Math.round(launch.hardStopMs / 60_000)} min` : code === "no exit code" ? "it ended with no exit code" : `exit ${code}`);
  let output: unknown;
  try {
    output = JSON.parse(await readFile(launch.output, "utf8"));
  } catch {
    throw await failed("no valid JSON in OUTPUT_FILE");
  }
  if (typeof output !== "object" || output === null || typeof (output as { metrics?: unknown }).metrics !== "object" || (output as { metrics?: unknown }).metrics === null) {
    throw await failed("OUTPUT_FILE has no metrics object");
  }
  await rm(launch.stderr, { force: true });
  // A server that stopped after this rename leaves no state copy, and the state file already holds it.
  if (launch.mode === "run") await rename(launch.nextState, join(dirname(launch.nextState), `${duty.id}.state.json`)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  return output as PrecheckOutput;
}

/** Deletes a precheck's state copy, wrapper, env file and exit file, once the save that records its run went through. */
export async function clearPrecheck(launch: PrecheckLaunch): Promise<void> {
  await Promise.all([launch.nextState, launch.script, launch.env, launch.exit].map(file => rm(file, { force: true })));
}

/** Where a measure's precheck stands: `resume` is one a stopped server launched, and `launched` hears of a new one before the wait. */
export interface PrecheckHooks {
  resume?: PrecheckLaunch;
  launched?: (launch: PrecheckLaunch) => void;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

/** The precheck's output: of the launch a stopped server left (`resume`), else of a new launch, which `launched` hears of before the wait. */
async function precheckOf(duty: Duty, dir: string, outputFile: string, lastRuns: readonly DutyRunRecord[], mode: "run" | "after", tag: string, hooks: PrecheckHooks, trigger?: DutyTrigger): Promise<PrecheckOutput> {
  let launch = hooks.resume;
  if (!launch) {
    launch = await launchPrecheck(duty, dir, outputFile, lastRuns, mode, tag, trigger);
    hooks.launched?.(launch);
  }
  return waitPrecheck(duty, launch, hooks.log, hooks.signal);
}

/**
 * A run's re-measure after its own job ended (Prime's `Duties.afterMeasure`): the precheck once more in `after` mode, judged against the
 * targets and the duty's last 10 measured runs. A precheck that fails gives an error measure, so the run still records that it was looked at.
 */
export async function measureAfter(input: { duty: Duty; chat: string; dir: string; runs: readonly DutyRunRecord[]; now?: number } & PrecheckHooks): Promise<AfterMeasure> {
  const { duty, dir } = input;
  const at = input.now ?? Date.now();
  const lastRuns = input.runs.filter(run => run.verdict !== "skipped").slice(0, 10);
  try {
    const output = await precheckOf(duty, dir, join(dir, `${duty.id}.after.json`), lastRuns, "after", `${input.chat.slice(0, 8)}-${duty.id}-${runStamp(at)}-after`, input);
    const readings = outputReadings(duty.readings, output);
    const hostAway = hostAwayOf(output);
    return { at, ...judge(duty.metrics, output, { now: at, runs: lastRuns }), ...(readings ? { readings } : {}), ...(hostAway ? { hostAway } : {}) };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return { at, verdict: "error", metrics: {}, summary: `the after-job measure failed: ${message(error).slice(0, 300)}` };
  }
}

/** A measured run as the after-job measure of the run before it (Prime's `launch`), or null for an error or a skip. */
export function asAfter(record: DutyRunRecord): AfterMeasure | null {
  if (record.verdict !== "met" && record.verdict !== "missed") return null;
  return { at: record.at, verdict: record.verdict, metrics: record.metrics, summary: record.summary,
    ...(record.parts ? { parts: record.parts } : {}), ...(record.items ? { items: record.items } : {}), ...(record.readings ? { readings: record.readings } : {}) };
}

function walk(plan: readonly PlanItem[], visit: (item: PlanItem) => void): void {
  for (const item of plan) {
    visit(item);
    walk(item.children, visit);
  }
}

/**
 * The fix step for each missed metric: an open plan step whose `duty` is `<dutyId>/<metricKey>`, with `hold` naming what holds it for the
 * owner as the board reads a hold (`boardHold`, which d9's stuck steps, the fable sweep and d7 read): an open For you todo that links the
 * step or that its wait names, his own sign-in prompt, or a correction of his that parks it. Only he moves such a step, so its miss owes no
 * job (`ownerWait`, `Boards.pushDuty`). Until 11-29 only a todo's `step` field made a hold: Crawler guy's p17 (d6/meta_walk_age_min, blocked)
 * waited for "t4", his open todo with no step field, and the 14 d6 runs from 03:00 KST on 11-27 to 03:14 KST on 11-29 each started a job
 * that could move nothing (~/work/agent-duties/returns-261129/check-fixes.md). A metric that counts flagged
 * items (`items`, per key the names `countedItems` reads from the run) is owned item by item: `owners` says which open step linked to the
 * metric names each one in its text or note, and the metric has a fix only when a step names every item. Until 11-28 the first linked step
 * owned the whole metric: every d17 run from 11-25 read lines_over_pace as fixed by p46 "vercel spend cut", and its PostHog, GeoNode and
 * OpenAI lines had no owner (~/work/bill-check-miss/survey.md).
 */
export function fixesOn(board: ChatBoard | null, dutyId: string, keys: readonly string[], liveJob: (job: string) => boolean,
  items: Readonly<Record<string, readonly string[]>> = {}): { fixes: Record<string, FixLink>; owners: Record<string, ItemOwner[]> } {
  const fixes: Record<string, FixLink> = {};
  const owners: Record<string, ItemOwner[]> = {};
  if (!board) return { fixes, owners };
  const linked = new Map<string, PlanItem[]>();
  walk(board.plan, item => {
    if (item.status === "done" || item.status === "dropped" || !item.duty) return;
    const [id, key] = item.duty.split("/");
    if (id === dutyId && key && keys.includes(key)) linked.set(key, [...linked.get(key) ?? [], item]);
  });
  const link = (item: PlanItem): FixLink => {
    const hold = boardHold(item, board.todos);
    return { step: item.id, ...(item.job ? { job: item.job } : {}), live: item.job ? liveJob(item.job) : false, ...(hold ? { hold } : {}) };
  };
  for (const key of keys) {
    const steps = linked.get(key) ?? [];
    const counted = items[key] ?? [];
    if (!counted.length) {
      if (steps[0]) fixes[key] = link(steps[0]);
      continue;
    }
    owners[key] = itemOwners(steps, counted);
    const first = steps.find(step => owners[key]!.some(owner => owner.step === step.id));
    if (first && owners[key]!.every(owner => owner.step)) fixes[key] = link(first);
  }
  return { fixes, owners };
}

/**
 * The misses of a red duty that nobody holds, which owe a push run (`Boards.pushDuty`). A miss is held while its fix (`fixesOn`) waits on an
 * open For you todo, or while somebody moves its fix by the rule d9 reads a red duty's fix with (`moved`, `movedFix` in
 * legacy/prime/user-history/src/apps-step-owners.ts): an open step linked to the metric, or the step that owns each flagged item of a metric
 * that counts items. The duty's next scheduled run reads a held miss. Until 11-29 only a job at work or a todo held one: API portal's d6
 * got push runs at 18:57Z, 19:25Z, 19:41Z and 19:56Z on 11-28, each with a job that reread vercel_hours_flags 1 from the Vercel billing day
 * that closes at 08:00Z on 11-29, while the chat's own wake for 22:00Z on 11-29 named its fix step p121. Of the 111 push runs with a job in
 * all agents' stored runs of the 3 days to 20:00Z on 11-28, 82 missed only metrics that already had an open fix step, and for at least 17 of
 * them the board and the wakes still showed on 11-28 that a wake, a wait date or a todo held that step before the run.
 */
export function unheldMisses(board: ChatBoard | null, dutyId: string, misses: readonly string[], found: ReturnType<typeof fixesOn>,
  moved: (item: PlanItem) => boolean): string[] {
  const movedSteps = new Map<string, Set<string>>();
  walk(board?.plan ?? [], item => {
    if (item.duty && moved(item)) movedSteps.set(item.duty, new Set([...movedSteps.get(item.duty) ?? [], item.id]));
  });
  return misses.filter(miss => {
    const fix = found.fixes[miss];
    if (!fix) return true;
    if (fix.hold !== undefined) return false;
    const steps = movedSteps.get(`${dutyId}/${miss}`);
    const items = found.owners[miss] ?? [];
    return items.length ? !items.every(owner => owner.step !== undefined && steps?.has(owner.step)) : !steps?.size;
  });
}

/** What a held fix step waits on, in words: the owner's open For you todo, or the sign-in prompt or correction `boardHold` names in full. */
const holdWords = (hold: string): string => hold === OWNER_PROMPT_HOLD || isParkedHold(hold) ? hold : `the owner's open For you todo ${hold}`;

/**
 * What a missed run waits on when the owner holds every metric it missed, like "fix step p17 waits on the owner's open For you todo t4";
 * undefined when a missed metric has no fix step, a fix step nothing holds, or one with a job at work. Such a run starts no job, on a
 * schedule or as a push, and says so in its summary: no job can move the number until he answers, and the next run after the hold ends
 * starts one. A metric the same run left unmeasured does not change that, as Crawler guy's meta_walk_cycle_days had no value while no walk
 * finished; d7 counts such a duty in duties_waiting_on_owner.
 */
export function ownerWait(fixes: Readonly<Record<string, FixLink>> | undefined, missed: readonly string[]): string | undefined {
  const held = missed.map(key => fixes?.[key]).filter((fix): fix is FixLink => fix?.hold !== undefined && !fix.live);
  if (!missed.length || held.length < missed.length) return undefined;
  return [...new Set(held.map(fix => `fix step ${fix.step} waits on ${holdWords(fix.hold!)}`))].join(" and ");
}

/**
 * What a duty's newest reading waits on when the owner holds every metric it missed, on the board as it is now (`ownerWait` over `fixesOn`);
 * undefined for a duty that is not red or has a miss he does not hold. The chat is told nothing for such a duty (`StepOwners.tick`), since a
 * job or a wake on its fix step would move nothing.
 */
export function heldForOwner(board: ChatBoard | null, duty: Pick<Duty, "id" | "metrics">, runs: readonly DutyRunRecord[]): string | undefined {
  const newest = newestReading(runs);
  if (!newest) return undefined;
  const counted = new Set(verdictMetrics(duty.metrics).map(metric => metric.key));
  const missed = Object.entries(effectiveRun(newest).metrics).filter(([key, result]) => !result.met && counted.has(key)).map(([key]) => key);
  const items = Object.fromEntries(Object.entries(newest.owners ?? {}).map(([key, owners]) => [key, owners.map(owner => owner.item)]));
  return ownerWait(fixesOn(board, duty.id, missed, () => false, items).fixes, missed);
}

const flaggedSection = (flagged: readonly FlaggedSlice[]): string =>
  flagged.length ? ["## Flagged", ...flagged.map(slice => `- ${slice.kind}${slice.item ? ` (${slice.item})` : ""}: ${slice.excerpt}`)].join("\n") : "";

export interface DutyRunResult {
  record: DutyRunRecord;
  /** The duty job's brief when something is due, else null (a met run with nothing flagged ends with no job). */
  brief: string | null;
  /** The jobs of earlier runs that hold a hand-off sig this run flags again, so a waiting one among them still has work (`Boards.besideBusyJob`). */
  heldBy: readonly string[];
  /** Every flagged item of the run and its missed metrics, which a job is given once each (server/duty-items.ts). */
  items: RunItems;
  /** The run's findings file, which lists every flagged item; an error run has none. */
  findingsFile?: string;
  /**
   * Set on a verify run whose brief is due only to missed metrics that each have a fix step somebody holds or moves, with those steps in
   * words: such a run starts no job (`Boards.runDutyOnce`).
   */
  owned?: string;
}

/**
 * A precheck output names its sample size as a top-level `n`, one number or one count per metric, so a met run on no input reads as such.
 * On 11-26 agent factory's d7 found 47 duties in 13 agents with no n (skills/board/references/plan-and-duties.md item 9).
 */
const namesN = (output: PrecheckOutput): boolean => {
  const n = (output as { n?: unknown }).n;
  return typeof n === "number" ? Number.isFinite(n) : !!n && typeof n === "object" && Object.values(n).some(value => typeof value === "number" && Number.isFinite(value));
};
export const NO_N_LINE = "This duty's precheck output has no top-level n. In this run, add n, the count of things the run measured, to its output.";
/**
 * What a run tells its job about the counted metrics it read on target from n = 0 (`unsampled` in chat-duties.ts), which `judge` reads as
 * not measured. An error run that names an outside wait leaves it out, since its findings lead with the wait and it starts no job.
 */
export const zeroNLine = (keys: readonly string[]): string =>
  `Not measured, never met: ${keys.join(", ")} read on target from n = 0, so no sample measured ${keys.length === 1 ? "it" : "them"}, and 0 failed of 0 tried is no pass. ` +
  "In this run, make the precheck measure each one on a day with no traffic too, such as with a probe of our own that it counts in n, or have it flag an outside_wait item that names what the samples wait on outside the code.";
/**
 * What a missed run tells its job about those metrics when the precheck names what their samples wait on outside its code (`outsideWaitOf`).
 * The job works the real miss and leaves the precheck alone: on 11-29 chrome extension's d1 read e2e_pass 0 because its rig stopped at
 * sign-in, so its three 24 h counts had no test DM to count, and `zeroNLine` told the job to make the precheck measure them.
 */
const zeroWaitLine = (keys: readonly string[], wait: string): string =>
  `Not measured, with nothing to fix in the precheck: ${keys.join(", ")} read on target from n = 0 because ${keys.length === 1 ? "its" : "their"} samples wait on something outside the precheck: ` +
  `${wait.replace(/[.!?]$/, "")}. Leave the precheck as it is for ${keys.length === 1 ? "it" : "them"} and work only the numbers this run missed.`;
/** A precheck output with no n hands its fix to one job a day, as a hand-off sig does. */
const noNSlice = (dutyId: string): FlaggedSlice => ({ kind: "no_sample_size", excerpt: NO_N_LINE, handOff: true, sig: `${dutyId}/n` });

/**
 * The flagged items a stored run had for its job, read from its detail file as `measure` listed them: the precheck's own, and the no-n
 * hand-off when the output names no n. A run from before run records kept `given` is read this way (`givenTo` in duty-items.ts).
 */
export async function detailItems(detail: string, dutyId: string): Promise<FlaggedSlice[]> {
  const output = JSON.parse(await readFile(detail, "utf8")) as PrecheckOutput;
  return [...output.flagged ?? [], ...namesN(output) ? [] : [noNSlice(dutyId)]];
}

/** Measures one run and writes its detail and findings files into `dir`. */
export async function measure(input: {
  duty: Duty; chat: { id: string; name: string }; dir: string; trigger: DutyTrigger; previous: readonly DutyRunRecord[]; past?: PastStreaks; board: ChatBoard | null;
  liveJob: (job: string) => boolean; boardApi: string; now?: number;
  /** Whether somebody moves an open fix step of the chat's board (`StepOwners.movedFix`), which a verify run reads its misses with. */
  moved?: (item: PlanItem) => boolean;
} & PrecheckHooks): Promise<DutyRunResult> {
  const { duty, dir, trigger } = input;
  // A skipped run measured nothing, so the precheck's LAST_RUNS_FILE and the streaks read the measured runs only, as Prime's `Duties.run` does.
  const previous = input.previous.filter(run => run.verdict !== "skipped");
  const started = input.now ?? Date.now();
  const detail = join(dir, `${duty.id}-${runStamp(started)}.json`);
  const wall = input.resume?.startedAt ?? Date.now();
  const overrunOf = () => {
    const ms = Date.now() - wall;
    return ms > duty.precheck.timeoutMs ? { overrun: { ms, targetMs: duty.precheck.timeoutMs } } : {};
  };
  let record: DutyRunRecord;
  let flagged: FlaggedSlice[] = [];
  let noN = false;
  let noSample: string[] = [];
  let outsideWait: string | undefined;
  try {
    const output = await precheckOf(duty, dir, detail, previous.slice(0, 10), "run", `${input.chat.id.slice(0, 8)}-${duty.id}-${runStamp(started)}-run`, input, trigger);
    const judged = judge(duty.metrics, output, { now: started, runs: previous });
    const readings = outputReadings(duty.readings, output);
    const hostAway = hostAwayOf(output);
    outsideWait = outsideWaitOf(output);
    // Only an error run keeps the wait on its record: `errorStreak`, `waits` below and d7 read a run with waitsOn as one that measured nothing.
    const waitsOn = judged.verdict === "error" ? outsideWait : undefined;
    flagged = output.flagged ?? [];
    noN = !namesN(output);
    noSample = unsampled(duty.metrics, output);
    record = {
      duty: duty.id, at: started, slot: started, trigger, ms: Date.now() - wall, verdict: judged.verdict, metrics: judged.metrics, summary: judged.summary, detail,
      ...(judged.parts ? { parts: judged.parts } : {}), ...(judged.items ? { items: judged.items } : {}), ...(readings ? { readings } : {}),
      ...(judged.verdict === "error" ? { error: judged.summary } : {}), ...overrunOf(), ...(hostAway ? { hostAway } : {}), ...(waitsOn ? { waitsOn } : {}),
    };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    await rm(detail, { force: true });
    // The detail of a failed run is its whole stderr, which `launchPrecheck` writes beside the output file and `waitPrecheck` keeps.
    const stderr = detail.replace(/\.json$/, ".stderr.log");
    record = { duty: duty.id, at: started, slot: started, trigger, ms: Date.now() - wall, verdict: "error", metrics: {}, summary: "the precheck failed", error: message(error).slice(0, 500),
      ...(existsSync(stderr) ? { detail: stderr } : {}), ...overrunOf() };
  }
  const counted = new Set(verdictMetrics(duty.metrics).map(m => m.key));
  const missed = Object.entries(record.metrics).filter(([key, result]) => !result.met && counted.has(key)).map(([key]) => key);
  const found = record.verdict === "missed" ? fixesOn(input.board, duty.id, missed, input.liveJob, Object.fromEntries(missed.map(key => [key, countedItems(key, flagged)]))) : undefined;
  if (found && Object.keys(found.fixes).length) record.fixes = found.fixes;
  if (found && Object.keys(found.owners).length) record.owners = found.owners;
  const misses: MetricStreak[] = record.verdict === "missed" ? metricStreaks([record, ...previous], input.past).filter(streak => counted.has(streak.key)) : [];
  const runNotes = [record.overrun ? `This run went over: ${overrunWords(record.overrun)}. Make the precheck faster or set its timeoutMs to what it needs.` : "",
    noN ? NO_N_LINE : "", !noSample.length || record.waitsOn ? "" : outsideWait ? zeroWaitLine(noSample, outsideWait) : zeroNLine(noSample)].filter(Boolean).join("\n\n");
  let findings: string;
  let findingsFile: string | undefined;
  if (record.verdict === "error" && record.waitsOn) {
    findings = [`No measure: ${record.summary}. It waits on something outside the precheck: ${record.waitsOn} The precheck is not broken, so leave it as it is ` +
      "and start no fix job for it; this run counts toward no error streak.", runNotes].filter(Boolean).join("\n\n");
  } else if (record.verdict === "error") {
    const streak = errorStreak([record, ...previous]);
    findings = [`The precheck failed: ${record.error ?? record.summary}. ${streak >= ERROR_RUNS_TARGET ? `It failed ${streak} runs in a row, over the target of ${ERROR_RUNS_TARGET}: fix the precheck first.` : "Fix the precheck or check the duty by hand."}`, runNotes].filter(Boolean).join("\n\n");
  } else {
    findingsFile = join(dir, `${duty.id}-${runStamp(started)}.findings.md`);
    await writeFile(findingsFile, [`# ${duty.name} run of ${new Date(started).toISOString()}`, `Measured against the targets: ${record.summary}.`, runNotes,
      `The full precheck output is ${detail}.`, flaggedSection(flagged)].filter(Boolean).join("\n\n") + "\n", { mode: 0o600 });
    const headline = headlineMetric(duty.metrics);
    const value = headline ? record.metrics[headline.key] : undefined;
    findings = [briefFindings({ headline: headline && value ? `${headline.label} ${value.value}${headline.unit ?? ""} against ${headline.op} ${headline.target}${headline.unit ?? ""}` : null,
      flagged, ...(headline ? { headlineKey: headline.key } : {}), detail: findingsFile }), runNotes].filter(Boolean).join("\n\n");
  }
  // A hand-off with a sig that an earlier run of this duty already gave a job is not handed again: on 11-26 VP of GTM's Area review started
  // three jobs for the one daily sig ag_vp-of-gtm:2026-11-25. The run keeps the hand-offs it gives in `flagged` for the next run to read.
  // Only a job of the last day counts, so a finding that is still open a day later, such as a page Wiki tidiness flags each day, goes out again.
  // Each handed sig maps to the job that holds it, the newest run's first.
  const handed = new Map<string, string>();
  for (const run of previous) {
    if (!run.job || started - run.at >= 86_400_000) continue;
    for (const slice of run.flagged ?? []) if (slice.handOff && slice.sig && !handed.has(slice.sig)) handed.set(slice.sig, run.job.id);
  }
  const nSlice: FlaggedSlice[] = noN ? [noNSlice(duty.id)] : [];
  const handOffs = [...flagged.filter(slice => slice.handOff && slice.sig), ...nSlice];
  // The record keeps only the sigs this run hands to its job, so d7's `duplicateJobs` reads a job that a missed metric started as no second
  // owner of a sig an earlier job holds: on 11-26 devops guy's d12 verify job read as a duplicate of d12/n.
  if (handOffs.length) record.flagged = handOffs.filter(slice => !handed.has(slice.sig!));
  const heldBy = [...new Set(handOffs.flatMap(slice => handed.get(slice.sig!) ?? []))];
  const acts = [...flagged, ...nSlice].some(slice => slice.item !== undefined || (slice.handOff && !(slice.sig && handed.has(slice.sig))));
  // A run that reads error only because a metric waits outside the precheck or on a box that is away, with every number it read on target,
  // has nothing a job can do.
  const waits = record.verdict === "error" && (record.waitsOn !== undefined || record.hostAway !== undefined) && Object.values(record.metrics).every(result => result.met);
  const ownerHeld = ownerWait(record.fixes, missed);
  const idle = (ownerHeld !== undefined || ((record.verdict === "met" || waits) && !misses.length)) && !record.overrun && !acts;
  if (idle && ownerHeld) record.summary += `; ${ownerHeld}, so this run started no job`;
  // A verify run measures the land of a fix step that closed, so its misses owe a job by the push run's rule (`unheldMisses`): only a miss
  // with no fix step that somebody holds or moves. On 11-29 API portal's d4 ran at 00:33:10Z with a job on org_operation_jumps 2, whose fix
  // step p120 the chat's own wake for 12-01 named. The job ended at 00:33:42Z, the chat closed p94 (d4/slow_route_over_target_s, on target
  // in that run) at 00:33:59Z, and the verify run of 00:34:00Z started a second job on the same reading.
  const owned = trigger === "verify" && !idle && found && input.moved && !record.overrun && !acts && !unheldMisses(input.board, duty.id, missed, found, input.moved).length
    ? [...new Set(missed.map(key => found.fixes[key]!.step))] : [];
  return { record, heldBy, items: { flagged: [...flagged, ...nSlice], missed }, ...(findingsFile ? { findingsFile } : {}),
    ...(owned.length ? { owned: `somebody already holds or moves fix step${owned.length === 1 ? "" : "s"} ${owned.join(" and ")}` } : {}), brief: idle ? null : dutyJobBrief({ duty, chat: input.chat, at: started, measure: record.verdict === "error" ? `no measure (${record.summary})` : record.summary, findings, misses, record, boardApi: input.boardApi }) };
}

/**
 * The brief's line on a number's cause and on what a precheck skips. From 11-15 to 11-24 PostHog's warehouse copy billed $555 while
 * devops guy's bill check listed PostHog as left out, because its source wrote no price, and its onMiss gave a left-out item no step
 * (owner, #1124-cost-management p52: "이런거 있으면 알아서 고쳐야될거 아냐 proactive하게").
 */
const TRACE_LINE = "Trace each missed or flagged number to the workload that makes it, such as a job, cron, sync or caller, and fix that cause today; " +
  "a report of the number is no fix. An item the precheck leaves out or cannot read is not measured, never fine: make the precheck read it and count it.";

/**
 * The brief's line on when a fix step may close. On 11-27 and 11-28 API portal closed its d2 fix steps p90 and p101 when a rerun read on
 * target with nothing shipped for the cause: `GET /v1/search/bing` answers 502 in bursts, 44 of 406 answered calls since 11-24, so a rerun
 * reads green about 9 times in 10 whatever anyone did, and the number came back red 4 times (~/work/agent-duties/returns-261129/api-portal.md).
 */
const CLOSE_LINE = "Close a fix step only on a change that removes the cause, and name that change in the step's note. A rerun that reads on target " +
  "with nothing changed is no fix: keep the step open, and measure how often the number swings and why.";

/**
 * What a run beside the duty's job that still works steers into it: the flagged items and missed metrics no run gave it yet (`unseen` in
 * server/duty-items.ts), at most BRIEF_ITEMS items in words, with the findings file that lists them all.
 */
export function newItemsText(input: { duty: Pick<Duty, "name">; record: DutyRunRecord; fresh: Unseen; findingsFile?: string }): string {
  const { duty, record, fresh, findingsFile } = input;
  const when = new Date(record.at + 9 * 3600_000).toISOString().slice(11, 16);
  const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const parts = [...fresh.flagged.length ? [count(fresh.flagged.length, "flagged item")] : [], ...fresh.missed.length ? [count(fresh.missed.length, "missed metric")] : []].join(" and ");
  return [
    `The ${duty.name} run of ${when} KST measured while you work: ${record.summary}. It found ${parts} that your brief and the runs since did not give you. ` +
      "Work them like your brief's items before you end.",
    ...fresh.missed.length ? [`Newly missed: ${fresh.missed.map(key => { const result = record.metrics[key]; return result ? `${key} ${result.value} (target ${result.op === "<=" ? "at most" : "at least"} ${result.target})` : key; }).join("; ")}.`] : [],
    ...fresh.flagged.length ? [cappedLines(fresh.flagged.map(plainItem), findingsFile)] : [],
    ...findingsFile ? [`Every flagged item of that run is in ${findingsFile}.`] : [],
  ].join("\n\n");
}

/**
 * The section a new job's brief gets when its run replaced a job that held the duty past its stuck limit: which job, how long it held the
 * duty, and its last report, so the new job starts from what the old one found and does not repeat it.
 */
export function replacedSection(input: { job: string; heldMs: number; report: string }): string {
  const report = input.report.trim();
  return ["## The job before you",
    `This run stopped the job "${input.job}": it held this duty for ${Math.round(input.heldMs / 3_600_000)} h with no missed number closer to its target. ` +
      "Do not wait as it did: fix the cause of each miss in this run, or hand what only the owner can decide to a For you todo linked to its fix step.",
    report ? `Its last report:\n\n${report.split("\n").map(line => `> ${line}`).join("\n")}` : "It sent no report."].join("\n\n");
}

/** The duty job's brief, after today's `dutyJobBrief`, with the board and the report through the chat server instead of Prime's tools. */
export function dutyJobBrief(input: { duty: Duty; chat: { id: string; name: string }; at: number; measure: string; findings: string; misses: readonly MetricStreak[]; record: DutyRunRecord; boardApi: string }): string {
  const { duty, chat, at, measure, findings, misses, record, boardApi } = input;
  const headline = headlineMetric(duty.metrics);
  const counted = verdictMetrics(duty.metrics);
  const when = new Date(at + 9 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
  return [
    `# The ${duty.name} duty of the chat "${chat.name}"`,
    `You are the duty job of the chat "${chat.name}" (${chat.id.startsWith("ag_") ? "agent" : "thread"} ${chat.id}), started ${when} KST. The chat server starts one duty job on each run of this duty that ` +
      "has something due, with the precheck below as context. Act as the chat's VP for this duty.",
    "## The duty",
    `Goal: ${duty.goal}`,
    `Owner's words (verbatim):\n\n${duty.ownerWords.split("\n").map(line => `> ${line}`).join("\n")}`,
    ...(duty.onMiss ? [`What to do about a miss: ${duty.onMiss}${duty.boardGoal ? ` Fixes go under the plan item ${duty.boardGoal}.` : ""}`] : []),
    ...(headline ? [`## Headline KPI\nThis run is judged on moving one number: ${headline.label} (${headline.key} ${headline.op} ${headline.target}${headline.unit ?? ""}).`] : []),
    `Targets: ${counted.map(metric => `${metric.key} ${metric.op} ${metric.target}${metric.unit ?? ""} (${metric.label})`).join("; ")}.`,
    "## What the precheck found",
    `Measured against the targets: ${measure}. This is information, not a verdict: check the real state.`,
    findings,
    ...(misses.length ? [`## Missed metrics: each one needs a fix step with a live job\n` + misses.map(streak => {
      const fix = record.fixes?.[streak.key];
      const unowned = (record.owners?.[streak.key] ?? []).filter(owner => !owner.step).map(owner => owner.item);
      const held = fix?.hold !== undefined && !fix.live ? `, which waits on ${holdWords(fix.hold)}: start no job for it and leave ${fix.step} as it is until he answers` : "";
      return `- ${streak.key}: missed ${streak.misses} run${streak.misses === 1 ? "" : "s"} in a row${fix ? `, fix step ${fix.step}${fix.job ? ` (job ${fix.job}${fix.live ? ", working" : ", not working"})` : ""}${held}`
        : unowned.length ? `, and no open fix step names ${unowned.length} of the ${record.owners![streak.key]!.length} flagged items it counts: ${unowned.slice(0, BRIEF_ITEMS).join("; ")}${unowned.length > BRIEF_ITEMS ? `; and ${unowned.length - BRIEF_ITEMS} more` : ""}` : ", no fix step yet"}.`;
    }).join("\n") + "\n\nA miss is never accepted as it stands. A fix step is a plan step with `duty` set to `" + duty.id + "/<metricKey>`. " +
      (Object.keys(record.owners ?? {}).length ? "A metric that counts flagged items is owned item by item: a step owns only the items its text or note names, as the " +
        "findings file writes them, so give each item above a fix step that names it, or add its name to the note of the step that already works on it. " : "") +
      "When a fix step closes, the chat server runs this duty again at once, and while the duty stays red with no job on it, again each check-in interval."] : []),
    "## How to work",
    `The precheck is \`${duty.precheck.command.join(" ")}\` in ${duty.precheck.cwd}; read its script there and its per-run output in the findings file above.`,
    "Search only named folders with rg, and never walk all of home with find, grep -r or a glob: home holds repo copies that take hours to scan (sieun-pi AGENTS.md rule 6).",
    `The chat's board is GET ${boardApi} (JSON with the plan and the owner's todos). Change it with POST ${boardApi} and the body {"actor": "agent", "ops": [...]}, ` +
      "where the ops are the board's plan_add, plan_update, todo_add and the rest; read it first, then check the real state behind it.",
    "Fix what you find, script what can be scripted, and skip nitpicks. Use the subagent tool for each separate part of the work.",
    TRACE_LINE,
    CLOSE_LINE,
    "## Report",
    "End with one plain report of at most 3 lines: the headline number and its gap, what you changed, and what is left. Send it with send_message " +
      "(with no such tool, make it your final answer), and the chat server posts it to the chat; when nothing needs the chat, send nothing.",
  ].join("\n\n");
}
