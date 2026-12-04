/**
 * Readings of agent factory's duty "Agents keep their duties" (d7, agent-boards.ts), by the owner's ask in
 * #1124-cost-management p60 (msg mx0bgshc, 11-28): "daily monitor yourself of whether children agents are doing fine and fixing recurring
 * issues, duties not being kept due to poor Duty system implementation?". It followed p56 (msg mx0b5pkg): devops guy's daily bill duty d17
 * let a PostHog sync cost up to $80 a day from 11-15 to 11-26 and never named it.
 *
 * 1. `blindChecks`: real past problems (the past-problems file) that the owning agent's helper would still miss, each proved by a replay.
 * 2. `redAgain`: lights that turned red again after a green run, 2 or more times in 14 days.
 * 3. `dutiesNotKept`: duties the duty system did not keep, with a helper that failed in the newest run or a run its job left unanswered when the next was due.
 * 4. `dutyColors`: per agent, the duties whose newest run shows red or amber, a list with no light of its own.
 *
 * Each reading is a number with its items, which d7's job reads. No code acts on one.
 *
 * Fable auditor's d6 "Waste and silent problems get found and fixed" (agents/fable-auditor/duties/find-waste.py) finds new waste across
 * the app; this file judges whether each agent's own checks and fixes work, and counts no vendor line, program or storage itself.
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { worst, type DutyRow, type DutyRun, type Light } from "../../web/src/lib/api/shared/duty.ts";
import type { Flag } from "./agent-boards.ts";
import { light } from "./light.ts";

const DAY_MS = 86_400_000;
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
/** A time as "MM-DD HH:MM" in KST, the zone run stamps and board notes use. */
export const kst = (at: number): string => new Date(at + 9 * 3_600_000).toISOString().slice(5, 16).replace("T", " ");

interface Named { id: string; name: string }
const named = (entry: { agent: string }, agent: Named): boolean => entry.agent === agent.id || entry.agent === agent.name;

/** One reading of d7: its light, the counts behind it and the items its job reads. */
export interface Reading { light: Light; counts: Record<string, number>; flagged: Flag[] }
/** An agent with its rows of `GET /api/agents/:id/duties`. */
export interface AgentDuties { agent: Named; duties: readonly DutyRow[] }

/**
 * One real problem an agent's duty covered and did not name on the day: an entry of ~/work/agent-duties/past-problems.json. `source` is the
 * owner's post or the report that found it. `replay` is a shell command that feeds that day's stored numbers to the duty's helper as it
 * is today; null while nobody has written one.
 */
export interface PastProblem { id: string; agent: string; duty: string; what: string; when: string; source: string; replay: string | null }

/** What a replay proved: today's check flags the old problem, misses it, or the replay did not run to an answer. */
export type Replayed = { result: "flagged" } | { result: "missed" } | { result: "not_measured"; why: string };

/** The past-problems file, or no entry when it is absent. Any other shape throws, so a bad write never reads as "nothing to replay". */
export function readPastProblems(file: string): PastProblem[] {
  if (!existsSync(file)) return [];
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
  const valid = (entry: Partial<PastProblem> | null): boolean => !!entry && text(entry.id) && text(entry.agent) && text(entry.duty) && text(entry.what)
    && text(entry.when) && text(entry.source) && (entry.replay === null || text(entry.replay));
  if (!Array.isArray(data) || !data.every(valid) || new Set(data.map((entry: PastProblem) => entry.id)).size !== data.length) {
    throw new Error(`${file} is not a list of {id, agent, duty, what, when, source, replay} with one entry per id; replay is a command or null`);
  }
  return data as PastProblem[];
}

/**
 * A replay may run this long. The three replays seeded on 11-28 took 0.2 to 3.7 s each and the replays run side by side, so one that hangs
 * costs d7's helper 60 s and reads not measured.
 */
export const REPLAY_STOP_MS = 60_000;
/** The variables a helper run gets (server/duty-run.ts). A replay starts a helper of its own, which must not write into d7's files. */
const RUN_ENV = ["OUTPUT_FILE", "STATE_FILE", "LAST_RUNS_FILE"];

/**
 * Runs one replay command with `sh -c` in `cwd`. Exit 0 means the helper flagged the old problem and exit 1 that it ran and did not.
 * Any other end (another exit code, a signal, the stop at `stopMs`, no command) proves neither, so it reads not measured.
 */
export function replay(command: string | null, cwd: string, stopMs = REPLAY_STOP_MS): Promise<Replayed> {
  if (command === null) return Promise.resolve({ result: "not_measured", why: "it has no replay command yet" });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !RUN_ENV.includes(key)));
  return new Promise(resolve => {
    execFile("sh", ["-c", command], { cwd, env, timeout: stopMs, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (!error) return resolve({ result: "flagged" });
      if (error.code === 1) return resolve({ result: "missed" });
      const last = squash(String(stderr)).slice(-160);
      const how = error.killed ? `its replay did not end in ${Math.round(stopMs / 1000)} s` : `its replay ended with ${typeof error.code === "number" ? `exit ${error.code}` : error.signal ?? String(error.code)}`;
      resolve({ result: "not_measured", why: `${how}${last ? ` (${last})` : ""}` });
    });
  });
}

/**
 * Reading 1, checks that read fine while the problem is there: the past problems whose replay ran and did not flag them. The light is red
 * with one or more, and amber while none is missed and a past problem has no replay that ran to an answer, or the file holds no problem,
 * so a problem nobody replayed never reads green.
 */
export function blindChecks(problems: readonly (PastProblem & { replayed: Replayed })[], agents: readonly Named[]): Reading {
  const flagged: Flag[] = [];
  let missed = 0;
  let unmeasured = 0;
  for (const problem of problems) {
    const owner = agents.find(agent => named(problem, agent))?.name ?? problem.agent;
    const about = `${owner} ${problem.duty}, ${problem.when}: ${squash(problem.what).slice(0, 220)} (${problem.source})`;
    if (problem.replayed.result === "missed") {
      missed += 1;
      flagged.push({ kind: "check_blind", sig: `past/${problem.id}`, excerpt: `Today's helper would still miss this past problem. ${about}. Replay: ${problem.replay}` });
    } else if (problem.replayed.result === "not_measured") {
      unmeasured += 1;
      flagged.push({ kind: "replay_not_measured", sig: `past/${problem.id}/replay`, excerpt: `past problem ${problem.id} is not measured, because ${problem.replayed.why}. ${about}` });
    }
  }
  const replayed = problems.length - unmeasured;
  const label = "past problems a helper would still miss";
  return {
    light: missed === 0 && unmeasured > 0
      ? { label, value: `0 of ${replayed} replayed, ${unmeasured} not measured`, target: "at most 0", color: "amber" }
      : light(label, missed, "<=", 0, "", problems.length),
    counts: { checks_blind: missed, past_problems: problems.length, past_problems_not_measured: unmeasured },
    flagged,
  };
}

/** One reading of a light in one run: when, and whether it showed red. */
export interface LightRead { at: number; red: boolean }

/** The readings of each light of a duty by its label, oldest first. An amber light and a run whose helper failed read nothing. */
export function lightReads(runs: readonly DutyRun[]): Map<string, LightRead[]> {
  const reads = new Map<string, LightRead[]>();
  for (const run of [...runs].sort((a, b) => a.at - b.at)) {
    for (const each of run.lights) {
      if (each.color !== "amber") reads.set(each.label, [...reads.get(each.label) ?? [], { at: run.at, red: each.color === "red" }]);
    }
  }
  return reads;
}

/**
 * The sorted-returns file, ~/work/agent-duties/returns.json, which d7's job writes once it found why a light keeps coming back. `lasting`
 * names the lasting cause it fixed and when, and returns before `at` no longer count. `new_work` names a light that turns red whenever new
 * work arrives, such as unposted findings or pages behind the day's commits, where each fix is that day's work and no cause is left to
 * find. `light` is the light's label. Without the file a light with 2 returns would stay listed for 14 days whatever the job did.
 */
export interface SortedReturns {
  lasting: readonly { agent: string; duty: string; light: string; at: string; why: string }[];
  new_work: readonly { agent: string; duty: string; light: string; why: string }[];
}
export const NO_SORTED_RETURNS: SortedReturns = { lasting: [], new_work: [] };

/** The sorted-returns file, or empty lists when it is absent. Any other shape throws. */
export function readReturns(file: string): SortedReturns {
  if (!existsSync(file)) return NO_SORTED_RETURNS;
  const data = JSON.parse(readFileSync(file, "utf8")) as { lasting?: unknown; new_work?: unknown } | null;
  const entries = (list: unknown, dated: boolean): boolean => Array.isArray(list) && list.every((entry: Record<string, unknown> | null) =>
    !!entry && ["agent", "duty", "light", "why"].every(key => typeof entry[key] === "string") && (!dated || (typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at)))));
  if (!data || !entries(data.lasting, true) || !entries(data.new_work, false)) throw new Error(`${file} is not {lasting: [{agent, duty, light, at, why}], new_work: [{agent, duty, light, why}]}`);
  return data as SortedReturns;
}

/** The window and the count come from agent factory's reading of p60: red again within 14 days, 2 or more times. */
export const RETURN_WINDOW_MS = 14 * DAY_MS;
export const RETURNS_FLAGGED = 2;

/**
 * The times a light came back: a red reading right after a green one, in the last 14 days and after `since`. A light that stays red never
 * left, so it has no return. The readings come from the runs the server keeps per duty, its newest 20, which hold 14 days of a daily duty.
 */
export function returnsOf(reads: readonly LightRead[], now: number, since = 0): number[] {
  return reads.flatMap((read, index) => read.red && reads[index - 1]?.red === false && read.at > since && now - read.at <= RETURN_WINDOW_MS ? [read.at] : []);
}

/**
 * Reading 2, problems that come back: the lights of duties that are not paused with 2 or more returns (`returnsOf`) that the sorted-returns
 * file does not settle, worst first, each with the times it came back.
 */
export function redAgain(reads: readonly AgentDuties[], sorted: SortedReturns = NO_SORTED_RETURNS, now = Date.now()): Reading {
  const found: { agent: Named; duty: Named; label: string; returns: number[] }[] = [];
  let newWork = 0;
  let lights = 0;
  for (const { agent, duties } of reads) {
    for (const row of duties) {
      if (row.duty.status === "paused") continue;
      for (const [label, series] of lightReads(row.runs)) {
        lights += 1;
        const same = (entry: { agent: string; duty: string; light: string }): boolean => named(entry, agent) && entry.duty === row.duty.id && entry.light === label;
        const since = Math.max(0, ...sorted.lasting.filter(same).map(entry => Date.parse(entry.at)));
        const returns = returnsOf(series, now, since);
        if (returns.length < RETURNS_FLAGGED) continue;
        if (sorted.new_work.some(same)) newWork += 1;
        else found.push({ agent, duty: row.duty, label, returns });
      }
    }
  }
  found.sort((a, b) => b.returns.length - a.returns.length);
  return {
    light: light("lights red again 2 or more times in 14 days", found.length, "<=", 0, "", lights),
    counts: { lights_red_again: found.length, returns_new_work: newWork, lights_read: lights },
    flagged: found.map(({ agent, duty, label, returns }) => ({
      kind: "red_again", sig: `again/${agent.id}/${duty.id}/${label}`,
      excerpt: `${agent.name} ${duty.id} "${duty.name}": the light "${label}" turned red again ${returns.length} times in 14 days, at ${returns.map(kst).join(", ")} KST`,
    })),
  };
}

/**
 * Reading 3, duties the duty system did not keep, per duty that is not paused and has a run:
 * - helper_failed: the helper of its newest run failed, so the card shows no number and the job got the error alone.
 * - run_unanswered: the newest run that started a job has no answer from it (its job is not `reported`), and the next run is due: a later
 *   run came, or `nextAt` passed. The job's status does not matter. Until 12-01 this counted only a job that read working over a day, and 15
 *   of 16 Fable duty jobs that had left a run unanswered for 22 to 26 h read sleeping, so the light stayed green (p483).
 *   A job that sends no report but made a model call after its run started works on it, so `lastCall` (the job's newest model call with
 *   output) moves the test to the newest run that reached the job: it counts only when no call came after that run and the run after it is
 *   due. On 12-02 agent factory's d2 job e39b76ee read unanswered for 50 h while it closed steps and fixed specs every night. A job with no
 *   call since its start, or a `lastCall` that could not be read (undefined), keeps the test above.
 * They are agent factory's to fix in the shared duty code or text, and put no agent off the pattern.
 */
export function dutiesNotKept(reads: readonly AgentDuties[], now = Date.now(), lastCall: (job: string) => number | null | undefined = () => undefined): Reading {
  const flagged: Flag[] = [];
  let failed = 0;
  let unanswered = 0;
  let duties = 0;
  for (const { agent, duties: rows } of reads) {
    for (const row of rows) {
      const newest = row.runs[0];
      if (row.duty.status === "paused" || !newest) continue;
      duties += 1;
      const about = `${agent.name} ${row.duty.id} "${row.duty.name}"`;
      if (newest.error !== undefined) {
        failed += 1;
        flagged.push({ kind: "helper_failed", sig: `${agent.id}/${row.duty.id}/helper`, excerpt: `${about}: its helper failed in the run of ${kst(newest.at)} KST: ${squash(newest.error).slice(0, 200)}` });
      }
      const start = row.runs.find(run => run.job && !run.sent);
      const called = start?.job ? lastCall(start.job.id) : undefined;
      // The newest run that reached the start's job, by its start or by a send of its lights.
      const judged = start?.job && typeof called === "number" && called >= start.at ? row.runs.find(run => run.job?.id === start.job!.id) ?? start : start;
      const due = judged && (judged !== newest || (row.nextAt !== null && row.nextAt <= now)) && !(typeof called === "number" && called >= judged.at);
      if (start?.job && due && !start.job.reported) {
        unanswered += 1;
        flagged.push({ kind: "run_unanswered", sig: `${agent.id}/${row.duty.id}/job/${start.job.id}`, excerpt: `${about}: its job ${start.job.name} has not answered the run of ${kst(start.at)} KST, ${Math.round((now - start.at) / 3_600_000)} h ago, and the next run is due` });
      }
    }
  }
  return {
    light: light("duties with a failed helper or a run its job left unanswered", failed + unanswered, "<=", 0, "", duties),
    counts: { helpers_failed: failed, duty_runs_unanswered: unanswered, duties_with_a_run: duties },
    flagged,
  };
}

/** A light that reads no number: "not measured", or amber with no digit, such as "its job has sent nothing yet". */
export const unmeasured = (each: Light): boolean => /^\s*not measured/i.test(String(each.value)) || (each.color === "amber" && !/\d/.test(String(each.value)));

/**
 * The readings of the light at `index` of the newest run, newest first. An older run gives the light of the same label. When no older run
 * holds that label, the helper renamed it: the run gives the light at the same position, if no newer run shows that light's label.
 * API portal d1 "prod checks failing now" became "prod checks failing" on 11-30, and one light, not two, read on.
 */
export function lightHistory(runs: readonly DutyRun[], index: number): { at: number; light: Light }[] {
  let label = runs[0]?.lights[index]?.label;
  let at = index;
  const history: { at: number; light: Light }[] = [];
  const newer = new Set<string>();
  runs.forEach((run, i) => {
    let found = run.lights.findIndex(each => each.label === label);
    const before = run.lights[at];
    if (found < 0 && history.length && before && !newer.has(before.label) && !runs.slice(i).some(older => older.lights.some(each => each.label === label))) {
      found = at;
      label = before.label;
    }
    if (found >= 0) {
      history.push({ at: run.at, light: run.lights[found]! });
      at = found;
    }
    for (const each of run.lights) newer.add(each.label);
  });
  return history;
}

/** A light reads quiet after this many runs in a row with no number. */
export const QUIET_RUNS = 2;
/** It counts while its last number is at most this old, so a light that went quiet long ago stays an item of its own duty. */
export const QUIET_WINDOW_MS = 7 * DAY_MS;
/** A light of a duty that read a number and stopped: its label now, and the last run that read a number, under the label it had then. */
export interface QuietLight { label: string; value: Light["value"]; lastAt: number; lastLabel: string; lastValue: Light["value"] }

/**
 * The lights that went quiet: a light that read a number in a run of the last 7 days and reads no number (`unmeasured`) in the duty's 2
 * newest runs that have lights, matched across renames (`lightHistory`). A light that never read a number is not quiet, and a paused duty has
 * none. A run whose helper failed shows no light, and counts as a failed helper instead. On 12-03 and 12-04 six lights read not measured
 * after their helpers changed to read prod code that ships only with the next promote, and d7 read helpers_failed 0 (p569).
 */
export function quietLights(row: DutyRow, now: number): QuietLight[] {
  if (row.duty.status === "paused") return [];
  const runs = row.runs.filter(run => run.error === undefined && run.lights.length > 0);
  if (runs.length < QUIET_RUNS) return [];
  return runs[0]!.lights.flatMap((each, index) => {
    const history = lightHistory(runs, index);
    const newest = history.slice(0, QUIET_RUNS);
    if (newest.length < QUIET_RUNS || newest.some((read, i) => read.at !== runs[i]!.at || !unmeasured(read.light))) return [];
    const last = history.find(read => !unmeasured(read.light));
    return last && now - last.at <= QUIET_WINDOW_MS ? [{ label: each.label, value: each.value, lastAt: last.at, lastLabel: last.light.label, lastValue: last.light.value }] : [];
  });
}

/** The sieun-pi checkout that a chat release folder, such as ~/.local/share/sieun-pi-chat/current, is a copy of. */
export const SIEUN_PI_CHECKOUT = join(homedir(), "src/sieun-pi");
const RELEASE_FOLDER = /\/\.local\/share\/sieun-pi-[^/]+\/[^/]+\/(.+)$/;

/** The script a duty's helper command runs: its last .ts, .mjs, .js, .py or .sh word, in the folder its `cd` names or the agent's home. */
export function helperScript(helper: string, home: string): string | null {
  const tilde = (path: string): string => path.replace(/^~(?=\/)/, homedir());
  const cd = /^\s*cd (\S+) &&/.exec(helper)?.[1];
  const cwd = cd ? resolve(home, tilde(cd)) : home;
  const script = helper.split(/\s+/).map(word => word.replace(/^['"]|['"]$/g, "")).filter(word => /\.(ts|mts|mjs|js|py|sh)$/.test(word) && !word.endsWith("/lights.mjs")).at(-1);
  return script ? resolve(cwd, tilde(script)) : null;
}

/**
 * The commits to a duty's helper script after `since`, oldest first, from the git checkout it sits in; a script in a chat release folder is
 * read in the sieun-pi checkout. Null when the script or its history cannot be read.
 */
export function helperCommits(helper: string, home: string, since: number): { script: string; commits: string[] } | null {
  const found = helperScript(helper, home);
  if (!found) return null;
  const inRelease = RELEASE_FOLDER.exec(found)?.[1];
  const file = inRelease ? join(SIEUN_PI_CHECKOUT, inRelease) : found;
  try {
    const log = execFileSync("git", ["-C", dirname(file), "log", "--format=%h", "--abbrev=10", "--reverse", `--since=@${Math.floor(since / 1000)}`, "--", basename(file)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    return { script: file, commits: log.split("\n").filter(Boolean) };
  } catch {
    return null;
  }
}

/**
 * Each job's newest model call with output, from the usage rows of pi-host's index (packages/pi-host/src/durable/index-db.ts), over every
 * conversation of its thread, subagents included; a job with none maps to null. A failed call writes a row with 0 output, so it is left
 * out. Null when the index cannot be read, so `dutiesNotKept` keeps its test by reports alone.
 */
export function lastCalls(indexFile: string, jobs: readonly string[]): Map<string, number | null> | null {
  try {
    const db = new DatabaseSync(indexFile, { readOnly: true });
    try {
      const newest = db.prepare("SELECT max(at) AS at FROM usage WHERE thread = ? AND output > 0");
      return new Map([...new Set(jobs)].map(job => [job, (newest.get(job) as { at: number | null } | undefined)?.at ?? null] as const));
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * Reading 4, how each agent's duties read now: the duties that are not paused by the worst light of their newest run, and one item per
 * agent with a red or amber duty that names each one, how many runs in a row it has shown that colour and the lights behind it.
 */
export function dutyColors(reads: readonly AgentDuties[]): { counts: Record<string, number>; flagged: Flag[] } {
  const counts = { duties_red: 0, duties_amber: 0, duties_green: 0 };
  const flagged: Flag[] = [];
  for (const { agent, duties } of reads) {
    const off: { red: boolean; line: string }[] = [];
    for (const row of duties) {
      const color = row.duty.status === "paused" || !row.runs[0] ? null : worst(row.runs[0].lights);
      if (!color) continue;
      counts[`duties_${color}`] += 1;
      if (color === "green") continue;
      const other = row.runs.findIndex(run => worst(run.lights) !== color);
      const streak = other < 0 ? row.runs.length : other;
      const shown = row.runs[0]!.lights.filter(each => each.color === color).map(each => `${each.label} ${each.value}${each.target ? ` (target ${each.target})` : ""}`);
      const runs = other < 0 && streak > 1 ? `all ${streak} runs the server keeps` : `its newest ${streak === 1 ? "run" : `${streak} runs`}`;
      off.push({ red: color === "red", line: `${row.duty.id} "${row.duty.name}" ${color} in ${runs}, since ${kst(row.runs[streak - 1]!.at)} KST: ${shown.join(", ")}` });
    }
    if (off.length) flagged.push({ kind: "duties_red_or_amber", sig: `${agent.id}/colors`, excerpt: `${agent.name}: ${off.sort((a, b) => Number(b.red) - Number(a.red)).map(each => each.line).join("; ")}` });
  }
  return { counts, flagged };
}
