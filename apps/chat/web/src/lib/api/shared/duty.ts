/**
 * The duty model, shared by the server and the page. A duty is a name, a few lines of plain text in the owner's words, a schedule and an
 * optional helper command. At each scheduled time the runner (server/duty-run.ts, server/boards.ts) runs the helper, saves the lights it
 * prints as a `DutyRun` and starts one job of the agent with the text and the lights. The job decides everything else. When the duty's
 * last job still works, the run sends that job the lights as one message and starts no second job.
 */

export type DutySchedule = { kind: "daily"; at: string } | { kind: "every"; minutes: number };
export type LightColor = "red" | "amber" | "green";
/** One number of a helper: what it is, its value, the target in words, and its colour. The first light is the headline. */
export interface Light { label: string; value: number | string; target?: string; color: LightColor }

export interface Duty {
  id: string; name: string;
  /** His words first, then what to keep working and how he would check it. Plain text, a few lines. */
  text: string;
  schedule: DutySchedule;
  /**
   * One shell command line, run with /bin/sh in the agent's home folder, with the folder of the server's own node first in PATH, so `node`
   * in it is the node the server runs on. Optional: a duty with none gives its job the text alone.
   */
  helper?: string;
  /**
   * The command line that writes this duty's fault call for one alert firing of the agent, with `<key>` where the firing key goes, run in
   * the agent's home folder. The alert bridge of the Prime chat reads it from the duty's row (`DutyRow.duty.faultCall`) and names it in
   * each alert message it sends the agent.
   */
  firingCall?: string;
  status: "active" | "paused";
  createdAt: number; updatedAt: number; runCount: number; lastRunAt?: number;
}
/** A duty job: its thread and name, its first input (`submission`), and `reported` once its report reached the agent's work thread. */
export interface DutyJobRef { id: string; name: string; submission?: number; reported?: boolean }
export interface DutyRun {
  at: number; trigger: "schedule" | "hand"; ms: number;
  lights: Light[];
  /** Set when the helper failed: its exit, the error line of its stderr and the stderr file. The job still starts and reads it. */
  error?: string;
  /** The helper's full output file. */
  detail?: string;
  /** The helper's first red flagged rows, which the job reads under the lights, and how many more red rows the output file holds. */
  red?: { rows: RedRow[]; more: number };
  /** The job this run started, or the working job it sent its lights to (`sent`). */
  job?: DutyJobRef; sent?: true;
  /**
   * The box a `host_away` row of the helper's output names (`parseAway`): the helper could not reach it, such as the owner's sleeping Mac,
   * so the runner reruns the duty once that box's link is up after this run (`hostBackDue` in server/boards.ts).
   */
  away?: string;
  /** On such a rerun, the `at` of the run it reruns. */
  rerunOf?: number;
}
/** A red row of a helper's `flagged` list as a job reads it: its kind, or "flagged" without one, and its excerpt. */
export interface RedRow { kind: string; excerpt: string }
/** A duty as the page gets it: when it runs next (null while paused), whether a run goes now, and its runs, newest first. */
export interface DutyRow { duty: Duty & { faultCall?: { command: string; cwd: string } }; nextAt: number | null; running: boolean; runs: DutyRun[] }
/** What a duties file keeps per board: the duties and each duty's runs, newest first. The server's file adds its own run state. */
export interface DutyRecords { duties: Duty[]; runs: Record<string, DutyRun[]> }

/** The key of the check-in's runs in a board's duties file, beside its duties' ids, and the duty id in a check-in step's link. */
export const CHECK_IN_DUTY_ID = "checkin";

/** The runs a duty keeps, newest first: the card's last runs, and the helper's LAST_RUNS_FILE reads the newest 10 of them. */
export const KEPT_RUNS = 20;
/** The lights a card shows of a run, its headline first (c133); a helper may print more, and they stay in the run's detail file. */
export const CARD_LIGHTS = 4;

const COLORS: readonly LightColor[] = ["green", "amber", "red"];
/** The card's colour: the worst light of the newest run; null with no run or no lights. */
export const worst = (lights: readonly Light[]): LightColor | null =>
  lights.length ? COLORS[Math.max(...lights.map(light => COLORS.indexOf(light.color)))]! : null;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const filled = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * The lights of a helper's output, `{ "lights": [ { label, value, target?, color } ] }`. Throws with the first thing that is wrong, which
 * becomes the run's error: a helper whose output cannot be read fails where its job reads it.
 */
export function parseLights(output: unknown): Light[] {
  if (!isRecord(output) || !Array.isArray(output.lights)) throw new Error("the output has no lights list");
  return output.lights.map((light: unknown, index): Light => {
    const at = `lights[${index}]`;
    if (!isRecord(light)) throw new Error(`${at} is no object`);
    if (!filled(light.label)) throw new Error(`${at} has no label`);
    const { value, target, color } = light;
    if (!(typeof value === "number" && Number.isFinite(value)) && typeof value !== "string") throw new Error(`${at} (${light.label}): value is a number or a string`);
    if (target !== undefined && typeof target !== "string") throw new Error(`${at} (${light.label}): target is the target in words, a string`);
    if (color !== "red" && color !== "amber" && color !== "green") throw new Error(`${at} (${light.label}): color is red, amber or green`);
    return { label: light.label.trim(), value, ...(target?.trim() ? { target: target.trim() } : {}), color };
  });
}

// owner rule c80: a duty job's text holds at most 3 items and the detail file's path.
const RED_ROWS = 3;
// measured: the longest failed_send excerpt in 1,561 saved helper outputs on 12-01 was 225 characters.
const EXCERPT_CHARS = 300;

/**
 * The red rows of a helper's output, `{ "flagged": [ { kind?, color: "red", excerpt } ] }`, the first `RED_ROWS` with each excerpt cut at
 * `EXCERPT_CHARS`; undefined with none. A row of another colour or with no excerpt stays in the output file alone, and no row fails the run.
 */
export function parseRed(output: unknown): DutyRun["red"] {
  const flagged = isRecord(output) && Array.isArray(output.flagged) ? output.flagged : [];
  const red = flagged.filter((row): row is Record<string, unknown> & { excerpt: string } => isRecord(row) && row.color === "red" && filled(row.excerpt));
  if (!red.length) return undefined;
  const cut = (text: string): string => (text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS - 1)}…` : text);
  return {
    rows: red.slice(0, RED_ROWS).map(row => ({ kind: filled(row.kind) ? row.kind.trim() : "flagged", excerpt: cut(row.excerpt.trim()) })),
    more: Math.max(0, red.length - RED_ROWS),
  };
}

/** The box the first `host_away` row of a helper's output names, `{ "flagged": [ { kind: "host_away", host } ] }` (mac-reach.ts); undefined with none. */
export function parseAway(output: unknown): string | undefined {
  const flagged = isRecord(output) && Array.isArray(output.flagged) ? output.flagged : [];
  const row = flagged.find((one): one is Record<string, unknown> & { host: string } => isRecord(one) && one.kind === "host_away" && filled(one.host));
  return row?.host.trim();
}

/** The owner's zone, KST: a daily time is a time of his day. */
const ZONE_MS = 9 * 3600_000;
const DAY_MS = 24 * 3600_000;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** A schedule's first run after `from`: `minutes` later, or the next time his clock reads the daily time. */
export function nextRun(schedule: DutySchedule, from: number): number {
  if (schedule.kind === "every") return from + schedule.minutes * 60_000;
  const [, hours, minutes] = HHMM.exec(schedule.at)!;
  const day = Math.floor((from + ZONE_MS) / DAY_MS) * DAY_MS - ZONE_MS;
  const at = day + Number(hours) * 3600_000 + Number(minutes) * 60_000;
  return at > from ? at : at + DAY_MS;
}
/** When a duty runs next, counted from its last run, or from when it was made; null while paused. */
export const nextRunAt = (duty: Pick<Duty, "schedule" | "status" | "createdAt" | "lastRunAt">): number | null =>
  duty.status === "paused" ? null : nextRun(duty.schedule, duty.lastRunAt ?? duty.createdAt);
/** Whether a duty's scheduled run is due at `now`. */
export const due = (duty: Pick<Duty, "schedule" | "status" | "createdAt" | "lastRunAt">, now: number): boolean => {
  const at = nextRunAt(duty);
  return at !== null && at <= now;
};
/** The time between two scheduled runs. One helper per duty runs at a time, so a helper still at work after this long is stopped. */
export const gapMs = (schedule: DutySchedule): number => (schedule.kind === "every" ? schedule.minutes * 60_000 : DAY_MS);

/** The window a new duty's daily time comes from, 06:00 to 07:39 as minutes of the day, and where the times after a full window end, 10:59. */
const MORNING: readonly [number, number] = [360, 459];
const MORNING_END = 659;
const clock = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
/**
 * A new duty's daily time, "HH:MM" (c66: "when creating duty it should kind of default to daily at some random morning time"): a random
 * minute of the morning window that no daily duty of any board uses (`taken`), else the first free minute after it up to 10:59, else a
 * random minute of the window, shared.
 */
export function morningTime(taken: ReadonlySet<string>, random: () => number = Math.random): string {
  const [first, last] = MORNING;
  const free: number[] = [];
  for (let minute = first; minute <= last; minute++) if (!taken.has(clock(minute))) free.push(minute);
  if (free.length) return clock(free[Math.min(free.length - 1, Math.floor(random() * free.length))]!);
  for (let minute = last + 1; minute <= MORNING_END; minute++) if (!taken.has(clock(minute))) return clock(minute);
  return clock(first + Math.min(last - first, Math.floor(random() * (last - first + 1))));
}

/** A schedule from a request or a file: `{ kind: "daily", at: "HH:MM" }` or `{ kind: "every", minutes }` with a whole number of minutes, 1 or more. */
export function parseSchedule(schedule: unknown): DutySchedule {
  if (isRecord(schedule) && schedule.kind === "daily" && typeof schedule.at === "string" && HHMM.test(schedule.at)) return { kind: "daily", at: schedule.at };
  if (isRecord(schedule) && schedule.kind === "every" && typeof schedule.minutes === "number" && Number.isInteger(schedule.minutes) && schedule.minutes >= 1) {
    return { kind: "every", minutes: schedule.minutes };
  }
  throw new Error('schedule: { kind: "daily", at: "HH:MM" } or { kind: "every", minutes } with a whole number of minutes.');
}

/** The fields a person writes of a duty; `id` names the duty a `set` changes, so its name can change too. */
export interface DutyInput { id?: string; name: string; text: string; schedule?: DutySchedule; helper?: string; firingCall?: string }
const WRITTEN = ["id", "name", "text", "schedule", "helper", "firingCall"];
/** The run state a stored duty carries beside what a person writes, which a `set` of a duty read from the API hands back and this parse drops. */
const RUN_STATE = ["status", "createdAt", "updatedAt", "runCount", "lastRunAt", "faultCall"];

/** The duty of a `set` body. Throws with the first bad field, and on a field a duty does not have. */
export function parseDutyInput(value: unknown): DutyInput {
  if (!isRecord(value)) throw new Error("A duty is an object: { name, text, schedule?, helper? }.");
  const unknown = Object.keys(value).filter(key => !WRITTEN.includes(key) && !RUN_STATE.includes(key));
  if (unknown.length) throw new Error(`A duty is { name, text, schedule?, helper? }; it has no ${unknown.join(", ")}.`);
  const { id, name, text, schedule, helper, firingCall } = value;
  if (id !== undefined && !(typeof id === "string" && /^d\d+$/.test(id))) throw new Error("id: the id of the duty to change, like d3.");
  if (!filled(name)) throw new Error("name: what the duty keeps working, in plain words.");
  if (!filled(text)) throw new Error("text: the owner's words first, then what to keep working and how he would check it.");
  if (helper !== undefined && typeof helper !== "string") throw new Error("helper: one shell command line, run in the agent's home folder.");
  if (firingCall !== undefined && !(typeof firingCall === "string" && firingCall.includes("<key>"))) {
    throw new Error("firingCall: the command line that writes one alert firing's fault call, with <key> where the firing key goes.");
  }
  return {
    ...(id ? { id } : {}), name: name.trim(), text: text.trim(), ...(schedule !== undefined ? { schedule: parseSchedule(schedule) } : {}),
    ...(helper?.trim() ? { helper: helper.trim() } : {}), ...(typeof firingCall === "string" ? { firingCall: firingCall.trim() } : {}),
  };
}

/** The next duty id of a board: d1, d2, ... above every id in `duties` and above `last`, the highest id the board ever gave. */
export const nextDutyId = (duties: readonly Pick<Duty, "id">[], last = 0): string =>
  `d${duties.reduce((max, duty) => Math.max(max, Number(duty.id.slice(1)) || 0), last) + 1}`;

/**
 * Adds a duty to `duties`, or updates the duty `id` names, else the duty with the same name, and keeps its id, status and run state, so
 * the same `set` twice changes nothing. With no schedule a new duty runs daily at `morning` and an old one keeps its schedule; with no
 * helper or firingCall an old duty loses its own. Returns "added d3", "updated d1" or "unchanged d1".
 */
export function upsertDuty(duties: Duty[], definition: unknown, now: number, morning: string, lastId = 0): string {
  const input = parseDutyInput(definition);
  if (input.id && !duties.some(duty => duty.id === input.id)) throw new Error(`No duty ${input.id} on this board.`);
  const existing = duties.find(duty => (input.id ? duty.id === input.id : duty.name === input.name));
  const named = duties.find(duty => duty.name === input.name);
  if (named && existing && named !== existing) throw new Error(`The duty ${named.id} already has the name "${input.name}".`);
  if (!existing) {
    const duty: Duty = {
      id: nextDutyId(duties, lastId), name: input.name, text: input.text, schedule: input.schedule ?? { kind: "daily", at: morning },
      ...(input.helper ? { helper: input.helper } : {}), ...(input.firingCall ? { firingCall: input.firingCall } : {}),
      status: "active", createdAt: now, updatedAt: now, runCount: 0,
    };
    duties.push(duty);
    return `added ${duty.id}`;
  }
  const next: Duty = { ...existing, name: input.name, text: input.text, schedule: input.schedule ?? existing.schedule };
  if (input.helper) next.helper = input.helper;
  else delete next.helper;
  if (input.firingCall) next.firingCall = input.firingCall;
  else delete next.firingCall;
  if (JSON.stringify(next) === JSON.stringify(existing)) return `unchanged ${existing.id}`;
  for (const key of ["helper", "firingCall"] as const) delete existing[key];
  Object.assign(existing, next, { updatedAt: now });
  return `updated ${existing.id}`;
}

const isLight = (value: unknown): value is Light =>
  isRecord(value) && typeof value.label === "string" && (typeof value.value === "number" || typeof value.value === "string") && COLORS.includes(value.color as LightColor);
const isSchedule = (value: unknown): value is DutySchedule => {
  try { parseSchedule(value); return true; } catch { return false; }
};
/** Whether a stored value is a duty of this model, which a duties file from before it is not. */
export const isDuty = (value: unknown): value is Duty =>
  isRecord(value) && typeof value.id === "string" && typeof value.name === "string" && typeof value.text === "string" && isSchedule(value.schedule) &&
  (value.helper === undefined || typeof value.helper === "string") && (value.status === "active" || value.status === "paused") &&
  typeof value.createdAt === "number" && typeof value.runCount === "number";
/** Whether a stored value is a run of this model. */
export const isDutyRun = (value: unknown): value is DutyRun =>
  isRecord(value) && typeof value.at === "number" && (value.trigger === "schedule" || value.trigger === "hand") && Array.isArray(value.lights) && value.lights.every(isLight);

/** The duties and runs of a stored duties file. Throws on a duty or a run of another shape, with its board's file left as it is. */
export function parseDutyRecords(value: unknown): DutyRecords {
  if (!isRecord(value) || !Array.isArray(value.duties)) throw new Error("A duties file has a duties list.");
  const bad = value.duties.find(duty => !isDuty(duty));
  if (bad !== undefined) throw new Error(`The duty ${isRecord(bad) && typeof bad.id === "string" ? bad.id : JSON.stringify(bad).slice(0, 80)} is no duty of this model: { id, name, text, schedule, helper?, status, createdAt, runCount }.`);
  const runs: Record<string, DutyRun[]> = {};
  for (const [id, list] of Object.entries(isRecord(value.runs) ? value.runs : {})) {
    if (!Array.isArray(list) || !list.every(isDutyRun)) throw new Error(`The runs of ${id} are no runs of this model: { at, trigger, ms, lights }.`);
    runs[id] = list;
  }
  return { duties: value.duties as Duty[], runs };
}
