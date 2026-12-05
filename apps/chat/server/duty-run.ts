/**
 * One duty run: the duty's helper runs in the agent's home folder, in its own systemd unit, with STATE_FILE, LAST_RUNS_FILE, OUTPUT_FILE
 * and DUTY_AGENT, and the run keeps the lights it printed (`helperRun`). The run then starts one job with the brief below, or sends the
 * lights to the duty's last job when that job still works (`Boards.runDutyOnce`). The job decides what the lights need.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { gapMs, parseAway, parseLights, parseRed, type Duty, type DutyRun, type Light } from "../web/src/lib/api/shared/duty.ts";

/** A run's time as the owner's clock reads it: `261130-063000` for file and job names, and "2026-11-30 06:30" for a brief. */
const KST_MS = 9 * 3600_000;
export const runStamp = (at: number): string => new Date(at + KST_MS).toISOString().slice(2, 19).replace(/[-:]/g, "").replace("T", "-");
const kstTime = (at: number): string => new Date(at + KST_MS).toISOString().slice(0, 16).replace("T", " ");

/** The name of the job a duty's run at `at` starts, and whether a job's name is one of the duty's. */
const DUTY_JOB = " duty ";
export const dutyJobName = (duty: Pick<Duty, "name">, at: number): string => `${duty.name}${DUTY_JOB}${runStamp(at)}`;
export const isDutyJobName = (duty: Pick<Duty, "name">, name: string): boolean =>
  name.startsWith(duty.name + DUTY_JOB) && /^\d{6}-\d{6}$/.test(name.slice(duty.name.length + DUTY_JOB.length));

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A helper started outside this server's control group: a transient systemd unit when the server runs under systemd (INVOCATION_ID),
 * else a detached process group. A restart of the server, every 2 to 12 min on 11-22 while one duty's helper took 8 to 15 min, kills every
 * child in the server's group, so the next server process waits for this one and records it (`waitHelper`).
 */
export interface HelperLaunch {
  /** The OUTPUT_FILE, the file the wrapper writes the exit code into, stderr, the state copy, and the wrapper script and its env file. */
  output: string; exit: string; stderr: string; nextState: string; script: string; env: string;
  startedAt: number;
  hardStopMs: number;
  runner: { kind: "unit"; unit: string } | { kind: "pid"; pid: number };
}

/** How often a wait reads the exit file and whether the helper still runs, after a first read at 50 ms that doubles up to it. */
const POLL_MS = 2000;
const run = promisify(execFile);
const shellQuote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
/** A value of a systemd EnvironmentFile, double-quoted, which keeps newlines and needs these four escaped. */
const envQuote = (text: string): string => '"' + text.replace(/[\\"$`]/g, char => "\\" + char) + '"';
/** The server's own unit variables, which the helper's unit sets for itself. */
const UNIT_ENV = new Set(["INVOCATION_ID", "JOURNAL_STREAM", "SYSTEMD_EXEC_PID", "MANAGERPID"]);

/**
 * The cgroup folder of a helper's unit in the user manager's app.slice. systemd makes it when the unit starts and removes it once the unit is
 * inactive or failed, so it exists while the unit is activating, active, reloading or deactivating. A wait reads it instead of running
 * `systemctl show`: every child process forks the 1 GB server on its loop, 12.7 s of loop holds over the 24 h to 01:30Z 12-05.
 */
export const unitCgroup = (unit: string): string => {
  const uid = process.getuid!();
  return `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}.service`;
};
const exists = (path: string): Promise<boolean> => access(path).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");

/**
 * Starts the duty's helper with /bin/sh in `cwd`, the agent's home folder, with STATE_FILE, LAST_RUNS_FILE and OUTPUT_FILE, and the folder
 * of this server's node first in PATH. DUTY_AGENT is the id of the agent whose duty it is (`duty.agent`), so a helper reads its own agent
 * from the run and types no agent, room or chat id of its own; a duty of no agent runs with no DUTY_AGENT. `tag` names the transient
 * unit, such as `ag_agent-d3-261122-153000`. The helper is stopped once it has run for the duty's schedule gap (`gapMs`), since one helper
 * per duty runs at a time.
 */
export async function launchHelper(duty: Pick<Duty, "id" | "schedule"> & { helper: string; agent?: string }, cwd: string, dir: string, outputFile: string, lastRuns: readonly DutyRun[], tag: string, wrap: readonly string[] = []): Promise<HelperLaunch> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(dir, `${duty.id}.state.json`);
  const base = outputFile.replace(/\.json$/, "");
  // Each launch has its own state copy, which `clearHelper` deletes after its run is saved, so a late cleanup of one run never deletes the
  // STATE_FILE of the next.
  const nextState = `${base}.next-state.json`;
  const lastRunsFile = join(dir, `${duty.id}.last-runs.json`);
  const files = { output: outputFile, exit: `${base}.exit`, stderr: `${base}.stderr.log`, nextState, script: `${base}.sh`, env: `${base}.env` };
  await copyFile(stateFile, nextState).catch(async () => writeFile(nextState, "{}", { mode: 0o600 }));
  await writeFile(lastRunsFile, JSON.stringify(lastRuns), { mode: 0o600 });
  await Promise.all([rm(outputFile, { force: true }), rm(files.exit, { force: true })]);
  // An undefined DUTY_AGENT leaves the variable out of both the unit's env file and a spawned child's env, a server's own value too.
  const env = { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter), STATE_FILE: nextState, LAST_RUNS_FILE: lastRunsFile, OUTPUT_FILE: outputFile, DUTY_AGENT: duty.agent };
  await writeFile(files.script, [
    `${[...wrap, "/bin/sh", "-c", duty.helper].map(shellQuote).join(" ")} </dev/null >/dev/null 2>${shellQuote(files.stderr)}`,
    `printf '%s\\n' "$?" >${shellQuote(`${files.exit}.part`)}`,
    `mv ${shellQuote(`${files.exit}.part`)} ${shellQuote(files.exit)}`,
  ].join("\n") + "\n", { mode: 0o600 });
  const hardStopMs = gapMs(duty.schedule);
  const startedAt = Date.now();
  if (process.env.INVOCATION_ID) {
    const lines = Object.entries(env).filter(([key, value]) => value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !UNIT_ENV.has(key));
    await writeFile(files.env, lines.map(([key, value]) => `${key}=${envQuote(value!)}\n`).join(""), { mode: 0o600 });
    const unit = `duty-${tag.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
    await run("systemd-run", ["--user", `--unit=${unit}`, "--slice=app.slice", "--collect", "--quiet", `--working-directory=${cwd}`, "-p", `RuntimeMaxSec=${Math.ceil(hardStopMs / 1000)}`,
      "-p", `EnvironmentFile=${files.env}`, "/bin/sh", files.script]);
    // systemd-run returns once the unit started, so its cgroup is there unless the wrapper already ended and wrote its exit file.
    if (!(await exists(unitCgroup(unit))) && !(await exists(files.exit))) throw new Error(`unit ${unit} started, and its cgroup ${unitCgroup(unit)} is not there`);
    return { ...files, startedAt, hardStopMs, runner: { kind: "unit", unit } };
  }
  const child = spawn("/bin/sh", [files.script], { cwd, env, detached: true, stdio: "ignore" });
  await new Promise<void>((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  child.unref();
  return { ...files, startedAt, hardStopMs, runner: { kind: "pid", pid: child.pid! } };
}

const readExit = async (file: string): Promise<number | null> => {
  const text = await readFile(file, "utf8").catch(() => null);
  return text === null ? null : Number(text.trim());
};

/**
 * Whether a pid's /proc cmdline (null: no such process) shows the helper's wrapper; a reused pid runs something else. An empty cmdline is a
 * process inside its execve, before the kernel has set its new arguments, or one that ended and is not reaped yet. Node's spawn event can
 * come inside that window: on 11-23, under load, a first read 36 ms after it was empty, and the run recorded "it ended with no exit code"
 * while its wrapper went on.
 */
export const runsScript = (cmdline: string | null, script: string): boolean => cmdline !== null && (cmdline === "" || cmdline.includes(script));

/** Whether the helper still runs: its unit's cgroup is there (`unitCgroup`), or its pid runs its wrapper script (`runsScript`). */
async function running(launch: HelperLaunch): Promise<boolean> {
  if (launch.runner.kind === "unit") return exists(unitCgroup(launch.runner.unit));
  if (existsSync("/proc/self")) return runsScript(await readFile(`/proc/${launch.runner.pid}/cmdline`, "utf8").catch(() => null), launch.script);
  try {
    process.kill(launch.runner.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The helper's exit code once it ended, or how it ended with none: at its hard stop, or before it. A stop of the server aborts the wait. */
async function ended(launch: HelperLaunch, signal?: AbortSignal): Promise<number | "hard stop" | "no exit code"> {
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
 * The stderr lines that name a failed helper's error, for its run's error line: the last line that reads as an error, such as `Error: ...`,
 * `TypeError [ERR_X]: ...` or Python's `ValueError: ...`, else the last 3 lines that are no stack frame and no Node version banner, since
 * Node prints a crash's error above its stack and `Node.js v26.12.1` last.
 */
export function stderrGist(text: string): string {
  const lines = text.split("\n").map(line => line.trimEnd()).filter(line => line.trim() && !/^Node\.js v\d/.test(line) && !/^\s+at /.test(line));
  const error = lines.findLast(line => /^\s*(Uncaught\b|[\w.$]*(Error|Exception)\b)/.test(line));
  return (error ? error.trim() : lines.slice(-3).join(" ")).slice(0, 300);
}

/**
 * Waits for a launched helper, in this server process or the next one, and returns the lights and red rows of its OUTPUT_FILE; the state file moves
 * forward only on a run whose lights were read. The exit and output files stay until `clearHelper`, which runs after the save that records
 * the run, so a server that stops after the helper ended and before that save leaves the next server process the same result to read. A
 * helper that exits non-zero, reaches its hard stop or writes no lights rejects with what failed; a stop of the server rejects with the abort.
 */
export async function waitHelper(duty: Pick<Duty, "id">, launch: HelperLaunch, signal?: AbortSignal): Promise<Pick<DutyRun, "lights" | "red" | "away">> {
  const code = await ended(launch, signal);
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
  let lights: Light[];
  try {
    lights = parseLights(output);
  } catch (error) {
    throw await failed(`OUTPUT_FILE: ${message(error)}`);
  }
  await rm(launch.stderr, { force: true });
  // A server that stopped after this rename leaves no state copy, and the state file already holds it.
  await rename(launch.nextState, join(dirname(launch.nextState), `${duty.id}.state.json`)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  const red = parseRed(output);
  const away = parseAway(output);
  return { lights, ...(red ? { red } : {}), ...(away ? { away } : {}) };
}

/** Deletes a helper's state copy, wrapper, env file and exit file, once the save that records its run went through. */
export async function clearHelper(launch: HelperLaunch): Promise<void> {
  await Promise.all([launch.nextState, launch.script, launch.env, launch.exit].map(file => rm(file, { force: true })));
}

/**
 * The run of a duty at `at`: its helper's lights with the output file as the run's detail, or the helper's failure as the run's error. A
 * duty with no helper has a run with no lights. `resume` is the launch a stopped server left, and `launched` hears of a new one before the
 * wait, so the caller stores it for the next server process.
 */
export async function helperRun(input: {
  duty: Duty; cwd: string; dir: string; at: number; trigger: DutyRun["trigger"]; lastRuns: readonly DutyRun[]; tag: string;
  /** The id of the agent whose duty it is, the helper's DUTY_AGENT. */
  agent?: string;
  resume?: HelperLaunch; launched?: (launch: HelperLaunch) => void; signal?: AbortSignal;
  /** The argv a test agent's helper runs under, its fence (`Boards.helperFence`); a real agent's helper runs as it is. */
  wrap?: () => Promise<readonly string[]>;
}): Promise<DutyRun> {
  const { duty, at, trigger } = input;
  if (!duty.helper) return { at, trigger, ms: 0, lights: [] };
  const detail = join(input.dir, `${duty.id}-${runStamp(at)}.json`);
  const started = input.resume?.startedAt ?? Date.now();
  try {
    let launch = input.resume;
    if (!launch) {
      launch = await launchHelper({ ...duty, helper: duty.helper, ...(input.agent ? { agent: input.agent } : {}) }, input.cwd, input.dir, detail, input.lastRuns, input.tag, await input.wrap?.() ?? []);
      input.launched?.(launch);
    }
    const reading = await waitHelper(duty, launch, input.signal);
    return { at, trigger, ms: Date.now() - started, ...reading, detail };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return { at, trigger, ms: Date.now() - started, lights: [], error: message(error).slice(0, 500), ...(existsSync(detail) ? { detail } : {}) };
  }
}

/** A run's lights, one line each: `- red   slowest api p90 ms: 1305 (target at most 1000)`. */
export const lightLines = (lights: readonly Light[]): string =>
  lights.map(light => `- ${light.color.padEnd(5)} ${light.label}: ${light.value}${light.target ? ` (target ${light.target})` : ""}`).join("\n");

const redLines = (red: DutyRun["red"]): string[] => !red ? [] : [
  ...red.rows.map(row => `- red   ${row.kind}: ${row.excerpt}`),
  ...red.more ? [`and ${red.more} more red ${red.more === 1 ? "row" : "rows"} in the file`] : [],
];

/** What a run read, for its job: the lights, its red rows and where the helper's full output is, or the helper's error; nothing for a duty with no helper. */
function readingOf(duty: Pick<Duty, "helper">, run: DutyRun): string {
  if (!duty.helper) return "";
  if (run.error !== undefined) return `The helper failed: ${run.error}. The helper: ${duty.helper}.`;
  return [...run.lights.length ? [lightLines(run.lights)] : ["The helper printed no lights."], ...redLines(run.red), `The helper's full output: ${run.detail}. The helper: ${duty.helper}.`].join("\n");
}

/**
 * Whether the server passes a duty or check-in job's send_message text on to the work thread (boards.ts `relaySends`): every text but
 * the bare words "nothing to report", the way a job's brief said to send nothing before it said to make no call. The fable sweep's
 * headline reads the same rule, so a send the relay drops never reads as a report that owes a post.
 */
export const relayed = (text: string): boolean => !/^nothing to report\.?$/i.test(text.trim());

/** The brief of the job a duty run starts: the duty's text, this run's lights, and that the job decides what they need. */
export function dutyBrief(input: { duty: Duty; agent: string; run: DutyRun; boardApi: string; stalled?: { name: string; at: number } }): string {
  const { duty, agent, run, boardApi, stalled } = input;
  const reading = readingOf(duty, run);
  return [
    `# The ${duty.name} duty of ${agent}`,
    duty.text,
    ...stalled ? [`The run of ${kstTime(stalled.at)} KST went to the job ${stalled.name}, which got no model turn after it, so that job was ended and this job takes the duty.`] : [],
    ...reading ? [`## This run's lights (${kstTime(run.at)} KST)\n${reading}`] : [],
    "You decide what this needs: find the cause of anything wrong and fix it, or end at once when nothing needs work. A light is the helper's reading, " +
      `so check the real state. Your board is GET ${boardApi}.`,
    "End with a report of at most 3 lines, sent with send_message; when nothing needs the agent, send nothing.",
  ].join("\n\n");
}

/** The one message a run sends the duty's last job when that job still works: this run's lights. */
export function lightsMessage(input: { duty: Pick<Duty, "name" | "helper">; run: DutyRun }): string {
  const { duty, run } = input;
  const head = `The ${duty.name} run of ${kstTime(run.at).slice(11)} KST`;
  if (!duty.helper) return `${head} came due while you work. The duty has no helper, so it has no new lights.`;
  if (run.error !== undefined) return `${head}: the helper failed: ${run.error}.`;
  return [`${head} read:`, run.lights.length ? lightLines(run.lights) : "no lights", ...redLines(run.red), `Full output: ${run.detail}.`].join("\n");
}
