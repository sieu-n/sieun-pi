/**
 * Converts a duty written in the Prime chat's form (legacy/prime/user-history/src/shared/chat-duties.ts: the owner's words, a goal, metrics
 * with targets and a precheck argv) into the duty model of web/src/lib/api/shared/duty.ts: a text, a schedule and one helper command line
 * that prints lights. Pure functions over stored JSON. The server converts a board's stored duties file with `fromOldFile`, and a Prime
 * chat's duties moved into sw factory go through `fromOldDuty`.
 */
import { isAbsolute, posix } from "node:path";
import { isDuty, isDutyRun, KEPT_RUNS, type Duty, type DutyJobRef, type DutyRecords, type DutyRun, type DutySchedule, type Light } from "../web/src/lib/api/shared/duty.ts";
import { keyLabel, targetWords, thresholdArg, type Op } from "../scripts/duties/light.ts";

export interface OldMetric { key: string; op: Op; target: number; unit?: string; headline?: true }
export interface OldDuty {
  id: string; name: string; ownerWords?: string; goal?: string; metrics?: OldMetric[]; schedule: DutySchedule;
  precheck?: { command?: string[]; cwd?: string }; firingCall?: string;
  status: "active" | "paused"; createdAt: number; updatedAt: number; runCount: number; lastRunAt?: number;
}
interface OldMeasure { verdict: string; metrics?: Record<string, { value: number; target: number; op: Op; met: boolean }>; summary?: string }
export interface OldRun extends OldMeasure {
  at: number; trigger: string; ms: number; error?: string; detail?: string; job?: DutyJobRef;
  /** The measure taken after the run's job ended, which the duty's card showed in place of the run's own. */
  after?: OldMeasure;
}

export interface ConvertOptions {
  /** The lights.mjs a helper line runs a `{ metrics }` precheck through, such as `<live app folder>/scripts/duties/lights.mjs`. */
  lightsPath: string;
  /** The agent's home folder, where the runner starts a helper: a precheck that ran there needs no `cd`. */
  home?: string;
}

/** The scripts of apps/chat/scripts/duties that write `lights` themselves, so their helper line runs them as they are. */
const OWN_LIGHTS = new Set(["agent-boards.ts", "agent-memory.ts", "api-speed.ts", "area-review.ts", "docs-current.ts", "fable-sweep.ts", "owner-style.ts", "pi-current.ts", "relay-posts.ts"]);
const OWN_FOLDER = "/apps/chat/scripts/duties";

const printsLights = (command: readonly string[], cwd: string): boolean => command.some(arg => {
  const path = posix.normalize(isAbsolute(arg) ? arg : posix.join(cwd, arg));
  return posix.dirname(path).endsWith(OWN_FOLDER) && OWN_LIGHTS.has(posix.basename(path));
});

/** One word of a /bin/sh command line. */
export const shellQuote = (arg: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);

/** A duty's metrics with its headline first, the order of its lights. */
const headlineFirst = (metrics: readonly OldMetric[]): OldMetric[] => {
  const lead = metrics.find(metric => metric.headline) ?? metrics[0];
  return lead ? [lead, ...metrics.filter(metric => metric !== lead)] : [];
};

const inFolder = (cwd: string | undefined, home: string | undefined, line: string): string => (cwd && cwd !== home ? `cd ${shellQuote(cwd)} && ${line}` : line);

/**
 * The duty in the model of shared/duty.ts. The text is the owner's words, a blank line and the goal. The helper runs the precheck's argv in
 * its folder: as it is for a script that writes its own lights, else through lights.mjs with one threshold per metric, the headline first.
 * The onMiss text, the metric labels, the readings and the precheck's time target have no place in the model and go.
 */
export function fromOldDuty(old: OldDuty, opts: ConvertOptions): Duty {
  const text = [old.ownerWords, old.goal].map(part => part?.trim()).filter(Boolean).join("\n\n") || old.name;
  const command = old.precheck?.command ?? [];
  const cwd = old.precheck?.cwd;
  const argv = command.map(shellQuote).join(" ");
  const thresholds = headlineFirst(old.metrics ?? []).map(metric => `'${thresholdArg(metric)}'`);
  const helper = !command.length ? undefined
    : inFolder(cwd, opts.home, printsLights(command, cwd ?? "/") ? argv : ["node", shellQuote(opts.lightsPath), ...thresholds, "--", argv].join(" "));
  return {
    id: old.id, name: old.name, text, schedule: old.schedule, ...(helper ? { helper } : {}),
    ...(old.firingCall ? { firingCall: inFolder(cwd, opts.home, old.firingCall) } : {}),
    status: old.status, createdAt: old.createdAt, updatedAt: old.updatedAt, runCount: old.runCount, ...(old.lastRunAt !== undefined ? { lastRunAt: old.lastRunAt } : {}),
  };
}

const jobRef = ({ id, name, submission, reported }: DutyJobRef): DutyJobRef =>
  ({ id, name, ...(submission !== undefined ? { submission } : {}), ...(reported !== undefined ? { reported } : {}) });

/** What every run keeps: when, how long, who started it, its detail file and its job. */
const kept = (old: OldRun): Omit<DutyRun, "lights"> => ({
  at: old.at, trigger: old.trigger === "owner" ? "hand" : "schedule", ms: old.ms,
  ...(old.detail ? { detail: old.detail } : {}), ...(old.job ? { job: jobRef(old.job) } : {}),
});

/**
 * The run in the model of shared/duty.ts, or null for a skipped run, which measured nothing. Its lights are the run's metrics in the
 * order of `metrics`, the duty's, each with the target it was read against: green when it met it and red when not. A run with an
 * after-job measure shows that measure. An error run keeps its error and has no lights.
 */
export function fromOldRun(old: OldRun, metrics: readonly OldMetric[] = []): DutyRun | null {
  if (old.verdict === "skipped") return null;
  const shown = old.after ?? old;
  if (shown.verdict === "error") return { ...kept(old), lights: [], error: old.error ?? shown.summary ?? "the precheck failed" };
  const results = shown.metrics ?? {};
  const units = new Map(metrics.map(metric => [metric.key, metric.unit]));
  const keys = [...new Set([...headlineFirst(metrics).map(metric => metric.key), ...Object.keys(results)])];
  const lights = keys.flatMap((key): Light[] => {
    const result = results[key];
    return typeof result?.value === "number" ? [{ label: keyLabel(key), value: result.value, target: targetWords(result.op, result.target, units.get(key)), color: result.met ? "green" : "red" }] : [];
  });
  return { ...kept(old), lights };
}

const CHECK_IN_LIGHTS = [["goal_gaps", "open goals no live job works on"], ["stuck_steps", "open steps nobody is moving"]] as const;

/** A check-in run in the model of shared/duty.ts: one light per count the run has, green at 0. A skipped check-in stays, with no lights. */
export function fromOldCheckInRun(old: OldRun): DutyRun {
  const lights = CHECK_IN_LIGHTS.flatMap(([key, label]): Light[] => {
    const value = old.metrics?.[key]?.value;
    return typeof value === "number" ? [{ label, value, target: "at most 0", color: value === 0 ? "green" : "red" }] : [];
  });
  return { ...kept(old), lights, ...(old.error ? { error: old.error } : {}) };
}

/** The runs list a board's file keeps for its check-in, beside one list per duty id. */
const CHECK_IN = "checkin";

type Converted<File> = Omit<File, "duties" | "runs" | "past"> & DutyRecords;

/**
 * A board's stored duties file in the model of shared/duty.ts: each duty and each duty's newest runs converted, newest first, and the rest of the file
 * (the check-in's state, `hidden`, `lastId`) as it is. The prechecks at work, the job starts still to try and the streak counts of a file in
 * the Prime chat's form go, since they name records of that form. A file with every duty and run in the model already, and no streak
 * counts, comes back as it is, so converting twice changes nothing.
 */
export function fromOldFile<File extends { duties: unknown[]; runs?: Record<string, unknown[]> }>(file: File, opts: ConvertOptions): Converted<File> {
  const lists = Object.entries(file.runs ?? {});
  if (file.duties.every(isDuty) && lists.every(([, runs]) => runs.every(isDutyRun)) && !("past" in file)) return file as unknown as Converted<File>;
  const { duties: _duties, runs: _runs, pending: _pending, starts: _starts, past: _past, ...rest } = file as File & Record<"pending" | "starts" | "past", unknown>;
  const old = new Map(file.duties.filter(duty => !isDuty(duty)).map(duty => [(duty as OldDuty).id, duty as OldDuty]));
  const runs = Object.fromEntries(lists.map(([id, list]) => [id, list.flatMap((run): DutyRun[] => {
    if (isDutyRun(run)) return [run];
    const converted = id === CHECK_IN ? fromOldCheckInRun(run as OldRun) : fromOldRun(run as OldRun, old.get(id)?.metrics);
    return converted ? [converted] : [];
  }).sort((a, b) => b.at - a.at).slice(0, KEPT_RUNS)]));
  return { ...rest, duties: file.duties.map(duty => (isDuty(duty) ? duty : fromOldDuty(duty as OldDuty, opts))), runs } as Converted<File>;
}
