import { dutyStrayBranches, STRAY_BRANCH_FIX } from "./machine-branches.ts";
import type { PoolPriority } from "./types.ts";
import type { StalledCall } from "./stalled-calls.ts";

/**
 * Duties: standing work a chat owns. A duty is a goal in the owner's words with numeric targets, a schedule, and a code precheck that measures
 * the targets for 0 tokens. On every scheduled run the server runs the precheck, then starts one duty job linked to the chat with the precheck
 * as context (src/chat-duty-job.ts). The targets are information for that job, never a gate: a run that meets them still starts the job, and
 * the job decides what needs work. Every chat also has one built-in duty, the check-in (`CHECK_IN_DUTY`): its schedule is the chat's check-in
 * setting and its precheck the step classes (src/chat-checkin.ts, run by src/chats.ts).
 * Pure types and rules here; the store is src/chat-duty-store.ts and the runner src/chat-duty-run.ts.
 */

export type DutySchedule = { kind: "daily"; at: string } | { kind: "every"; minutes: number };
/**
 * One target of a duty. `headline` marks the one number a run is judged on moving (owner 10-14 on the Chat system duty: "this is your KPI ... the
 * fundamentals are much more important than the quantitative number of checks"): the brief leads with it, the card and the summary show it first.
 */
export interface DutyMetric { key: string; label: string; op: "<=" | ">="; target: number; unit?: string; headline?: true;
  /**
   * For a count over a trailing window whose key names none, the window in ms, which the precheck also reports each run it reads the miss as
   * one (`PrecheckOutput.windowMs`). d9 reads it from the checked-in duty file beside the precheck when a run dated the miss (`lastEventAt`) but
   * predates windowMs, and judges a fix of such a miss one window after its first run (`FixJudging.windowMs`).
   */
  windowMs?: number }
/**
 * A number the precheck prints that a plan goal holds the target of, so the duty measures it every run and never judges it (c110: a finishable
 * growth goal lives on the plan, and a duty watches only what breaks). Each run writes it into the open item whose own duty link names it
 * (`goalReadingOps`). On 10-22 slack green guy's d1 read red every day on three growth targets its goal text set, while p145, p151 and p166
 * held the same numbers as plan goals.
 */
export interface DutyReading { key: string; label: string; unit?: string }
/** The duty's headline metric, or undefined when none is marked. */
export const headlineMetric = <M extends Pick<DutyMetric, "headline">>(metrics: readonly M[]): M | undefined => metrics.find(metric => metric.headline);
/**
 * A duty's shape, a soft target: one headline metric plus at most 3 supporting ones. The owner (10-15): "the Duties list should be reasonably
 * set meaningful things that are semantically meaningful (user can understand, manage)". On 10-15 26 of 30 duties missed their latest run while
 * carrying 2 to 38 metrics each, and one missed metric of 38 made a duty off target. A duty over the shape keeps every metric in its verdict,
 * and its run summary and card say to rework it (`shapeNote`); any other number belongs in the precheck output (the run detail).
 */
export const MAX_DUTY_METRICS = 4;
const SHAPE_FIX = 'keep the one number the owner would ask about as the headline ("headline": true), keep up to 3 supporting numbers he can read, ' +
  "and leave the rest in the precheck output, where the run detail shows them";
/** Why a duty's metrics break the shape (more than MAX_DUTY_METRICS, or not exactly one headline), with what to do; null for a good shape. */
export function dutyShapeProblem(metrics: readonly Pick<DutyMetric, "key" | "headline">[]): string | null {
  const headlines = metrics.filter(metric => metric.headline).map(metric => metric.key);
  const problem = metrics.length > MAX_DUTY_METRICS ? `${metrics.length} metrics, over the limit of ${MAX_DUTY_METRICS}`
    : !headlines.length ? "no headline metric"
    : headlines.length > 1 ? `${headlines.length} headlines, ${headlines.join(" and ")}`
    : null;
  return problem && `metrics: a duty targets one headline metric and at most 3 supporting ones; this one has ${problem}. Fix it: ${SHAPE_FIX}.`;
}
/** The metrics a run's verdict counts, every one, its headline first (the first metric when none is marked). */
export function verdictMetrics<M extends Pick<DutyMetric, "headline">>(metrics: readonly M[]): M[] {
  const lead = headlineMetric(metrics) ?? metrics[0];
  return lead ? [lead, ...metrics.filter(metric => metric !== lead)] : [];
}
/**
 * The precheck: `command` is an argv run in `cwd` with no shell (a first word `node` is this server's node). It gets the env STATE_FILE (its JSON
 * state, kept between runs, only when it exits 0), LAST_RUNS_FILE (the duty's last 10 run records) and OUTPUT_FILE, and writes a `PrecheckOutput`
 * to OUTPUT_FILE. A nonzero exit, the hard stop or bad JSON is an error run. `timeoutMs` is its soft target (PRECHECK_TARGET_MS by default): a
 * precheck past it keeps running and its run records the overrun.
 */
export interface DutyPrecheck { command: string[]; cwd: string; timeoutMs: number }
/** How long a precheck that ran past its soft target took, and the target. */
export interface PrecheckOverrun { ms: number; targetMs: number }
/** The overrun in words for the card and the run's detail file. */
export const overrunWords = (overrun: PrecheckOverrun): string =>
  `the precheck took ${Math.round(overrun.ms / 1000)} s, over its ${Math.round(overrun.targetMs / 1000)} s target`;
/**
 * `lastEventAt` names, per metric that counts events in a trailing window, the time of the newest event it counts. With it a miss streak tells a
 * count that no new event raised from one whose old events have not left the window yet (`MetricStreak.quietSince`).
 */
export interface PrecheckOutput { metrics: Record<string, number>; flagged?: FlaggedSlice[]; lastEventAt?: Record<string, number>;
  /**
   * The count of things the run measured, or one count per metric key. A counted metric whose own count is 0 is not measured (`unsampled`),
   * and sw factory's lights.mjs turns its light amber (apps/chat/scripts/duties/light.ts `light`).
   */
  n?: number | Record<string, number>;
  /**
   * The trailing window of each windowed count whose key names none (`countWindowMs`), in ms. Crawler VP's d9 throughput_goals_missed counts
   * the census writer's worst slot of 24 h, so without it d9 printed no clear time for the aging miss and no push read it when the slot left.
   */
  windowMs?: Record<string, number>;
  /**
   * When the closed window each metric reads rolls over, in ms: until then a run reads the same window and the same number. The Customer API
   * failures precheck reads the last full UTC day, so its rollsAt is the next UTC midnight (`windowRolled` and `pushMisses` in src/duty-push.ts).
   */
  rollsAt?: Record<string, number>;
  /**
   * The number of each board item a counted metric counts, by plan item id, read against that item's own target (`judge` keeps the valid
   * ones as `DutyRunRecord.items`). A fix of one item is judged on it (`fixStepStreak`): on 10-24 Crawler VP's d9 throughput_goals_missed went
   * 3 to 4 under p942 because p826 began to miss, while p850, the goal p942 works, went from 135 to 159 walks a minute against 252.
   */
  items?: Record<string, { value: number; target: number; op: DutyMetric["op"] }>;
  /**
   * Server notices the runner sends to other chats when the precheck ends, before the duty's job starts (`DutyHost.tell`): d9's pushes. With
   * `session` the notice goes to that root job session of the chat instead of the chat: d9's push to the job of a chat that cannot take a turn.
   */
  tells?: { chat: string; text: string; session?: string }[];
  /**
   * Duties the runner starts a verify run of when the precheck ends, as it does for a closed fix step: d9's red duties whose fix job worked
   * after their newest reading (`unreadFixes` in scripts/duties/chat-system.ts), so the next d9 run judges that fix on a fresh reading.
   */
  verify?: { chat: string; duty: string }[];
  /**
   * For an aggregate metric over other chats' duties, the owner of each red it counts (`RedOwners`): d9's duties_green_pct. With no red left
   * unowned, the brief starts no job for its miss (`missLine`): on 11-20 every d9 run was told to start a fix job and add a step for
   * duties_green_pct at 66.6%, while each of its 23 reds had a live fix job, waited on the owner, aged out of a window or sat in a sw factory chat.
   */
  redOwners?: Record<string, RedOwners> }
/**
 * Who owns each red duty an aggregate metric counts, one class per red: a live fix job or the duty's own job at work (`live`), an open For you
 * todo that holds its fix (`owner`), a windowed count that ages out (`aging`), a :5184 chat sw factory runs (`swFactory`), its own duty's runs,
 * which push it while d9 does not count it as stuck (`ownRuns`), or nobody (`none`, the stuck duties d9 counts).
 */
export interface RedOwners { live: number; owner: number; aging: number; swFactory: number; ownRuns: number; none: number }
/** A precheck's `redOwners` entry when every class is a whole count of 0 or more, else undefined. */
const parseRedOwners = (value: unknown): RedOwners | undefined => {
  if (!isRecord(value)) return undefined;
  const count = (entry: unknown): entry is number => typeof entry === "number" && Number.isInteger(entry) && entry >= 0;
  const { live, owner, aging, swFactory, ownRuns, none } = value;
  return count(live) && count(owner) && count(aging) && count(swFactory) && count(ownRuns) && count(none) ? { live, owner, aging, swFactory, ownRuns, none } : undefined;
};
/**
 * One thing the precheck found that the duty job should read: the chat (session id), when, what kind, a short excerpt, and the plan item it is
 * about. `handOff` marks work a run hands to the duty's job while that job still works (`Duties.handOff`), so a later run's finding reaches it.
 */
export interface FlaggedSlice { chat?: string; at?: number; kind: string; excerpt: string; item?: string; handOff?: true;
  /** A `host_held` step's offline box (src/shared/host-hold.ts). */
  host?: string;
  /**
   * The session whose commit made this finding, and the root of its tree (`tree`), which a run steers while the duty's own job is held
   * (`Duties.handToMakers`): the Wiki dream's page behind its code names the commit and its Session-Id (scripts/duties/wiki-dream.ts `pageMakers`).
   */
  maker?: { commit: string; session: string; tree: string };
  /**
   * A `handOff` item with time left before it counts: a run hands it to the duty's job at work, and starts no job and asks no maker or chat
   * for it. The Wiki dream sets it on each followed page with more than FOLLOW_LEAD_MS left (scripts/duties/wiki-dream.ts `waits`).
   */
  waits?: true;
  /** What makes this finding a new situation (`unsentFindings`): a finding with one goes out once, and again only when its sig changes. */
  sig?: string }

export interface Duty {
  id: string;
  name: string;
  /** The owner's message that asked for it, verbatim. */
  ownerWords: string;
  /** What good means, in plain words. The metrics are its measurable part. */
  goal: string;
  metrics: DutyMetric[];
  /** Numbers the precheck prints for plan goals, with no target (`DutyReading`). */
  readings?: DutyReading[];
  schedule: DutySchedule;
  precheck: DutyPrecheck;
  /** What the duty job does about a miss. */
  onMiss: string;
  /** The plan item the fixes go under. */
  boardGoal?: string;
  /**
   * The command that writes this duty's fault call for one alert firing of the chat, with `<key>` where the firing key goes, run in the
   * precheck's cwd. The alert bridge names it and each firing key in the chat's triage brief and in each later fire it sends that job. CI and
   * RepoOps' d4 counts a firing with no call as a false alert, and its triage jobs found every cause but wrote no call, since no brief named the
   * key or the command: its 03:06 KST run on 11-04 read 14 such firings and wrote all 14 calls by hand.
   */
  firingCall?: string;
  status: "active" | "paused";
  createdAt: number;
  updatedAt: number;
  /** Run state, in prime-agent's schedule words. `lastSlotAt` is the daily slot the last run or skip covered. */
  runCount: number;
  lastRunAt?: number;
  lastSlotAt?: number;
  lastSkippedAt?: number;
}
/** The built-in check-in duty's run state in a chat's duties file; its definition is `CHECK_IN_DUTY` and its schedule the check-in setting. */
export interface CheckInDutyState { createdAt: number; runCount: number; lastRunAt?: number }
/**
 * `noDuties` names the owner correction that keeps a chat free of duties, such as c156 (10-22, msg mvj2es2m) for sep launch!!, an implementor
 * chat whose duties live in duty threads like Crawler VP. Its check-in never asks it for a duty (`goalsWithoutDuty`).
 */
export interface DutyFile { version: 1; duties: Duty[]; checkIn?: CheckInDutyState; noDuties?: string }

/**
 * Why a run started no job because the duty's last job still works. A standing duty's run still measures and records its verdict, with this
 * after its summary (ops guy 10-10 to 10-12: 220 of 293 Local dev servers runs skipped the precheck too); a check-in run is recorded as skipped.
 */
export const STILL_WORKING = "skipped: previous run still working";
/** What started a run: its schedule, a catch-up, or the owner's Run now. */
/** `verify`: a re-measure after a fix step linked to one of the duty's metrics closed (src/shared/duty-streak.ts). */
/** `push`: a red standing duty with no job at work on it, run again at the chat's check-in interval (`pushMisses` in src/duty-push.ts). */
/** `rerun`: the one rerun of a cut run (`DutyRunRecord.cut`), at the first tick pi-pool admits the cut job's tree (`Duties.rerunCut`). */
/** `host-back`: the rerun of a run that waited on a box Tailscale read offline (`DutyRunRecord.hostAway`), at the first tick it reads online. */
/** `measure`: a fresh reading a job or the owner asked for (`Duties.measureNow`), saved with its `source` and no job. */
export type DutyTrigger = "schedule" | "catch-up" | "owner" | "verify" | "push" | "rerun" | "host-back" | "measure";
export type DutyVerdict = "met" | "missed" | "error" | "skipped";
/**
 * `lastEventAt` is the precheck's time of the newest event a windowed count counts (`PrecheckOutput.lastEventAt`), `windowMs` its window, and
 * `rollsAt` when the closed window the metric reads rolls over (`PrecheckOutput.rollsAt`).
 */
export interface MetricResult { value: number; target: number; op: DutyMetric["op"]; met: boolean; lastEventAt?: number; windowMs?: number; rollsAt?: number;
  /** The owners of the reds an aggregate metric counts (`PrecheckOutput.redOwners`). */
  redOwners?: RedOwners }
/** A duty job the server started: its session id and name. */
export interface DutyJobRef { id: string; name: string }
/**
 * One line of `<dataDir>/duties/<chatId>.runs.jsonl`. `slot` is the scheduled time the run covers (one duty job per duty per slot); `detail` the
 * saved precheck output; `job` the duty job the run started. The verdict is the measure against the targets, kept as information; `skipped`
 * is a run that started no job (a missed daily slot, or the last duty job still at work). A check-in run keeps its step counts per class and its
 * flagged items inline (`classes`, `flagged`).
 */
export interface DutyRunRecord {
  duty: string; at: number; slot?: number; trigger: DutyTrigger; ms: number; verdict: DutyVerdict;
  metrics: Record<string, MetricResult>; summary: string; detail?: string; error?: string;
  /** Per-part readings of counted metrics, which the verdict does not count (`metricParts`). */
  parts?: Record<string, MetricResult>;
  /** The duty's readings the precheck measured (`outputReadings`). */
  readings?: Record<string, number>;
  /** Per board item a counted metric counts, its number against its own target (`PrecheckOutput.items`). */
  items?: Record<string, MetricResult>;
  classes?: Record<string, number>; flagged?: FlaggedSlice[]; job?: DutyJobRef;
  /** Set when the precheck ran past its soft target. */
  overrun?: PrecheckOverrun;
  /** Per missed metric, the fix step the run found on the chat's board for it (a plan step whose `duty` is `<dutyId>/<metricKey>`). */
  fixes?: Record<string, FixLink>;
  /** The measure taken after this run's own job ended: the run's verdict once its fixes are in (`effectiveRun`). */
  after?: AfterMeasure;
  /** Set when the run's job ended cut, so the run did not do its work and reruns (`cutReruns` in src/chat-duty-run.ts). */
  cut?: DutyCut;
  /** On a `measure` run, who asked for the reading: the caller's session id, or `owner` from the card. */
  source?: string;
  /** On a rerun (trigger `rerun` or `host-back`), the `at` of the run it reruns: the record that that run was rerun. */
  rerunOf?: number;
  /** The hosts.json name of a box the precheck found offline on Tailscale (`hostAwayOf`), so the run reruns once it is back (`Duties.rerunHostBack`). */
  hostAway?: string;
  /** What the precheck said its unmeasured metric waits on outside its code (`outsideWaitOf`): such a run counts toward no error streak. */
  waitsOn?: string;
  /**
   * When a later run last found this run's job kept (`DutyJobHost.kept`, a Prime update): the stuck limit counts from it, so a job that waited
   * for pi-pool or a quota resume gets a whole limit of work once it runs.
   */
  keptAt?: number;
  /**
   * The live job this run handed its items to instead of starting one (`IDLE_TAKES`, or a job still at work): that job owns the run's misses
   * (`runOwner`). At 08:29:37Z on 11-29 d9 read the AI harness chat's d4 as stuck on the 08:20Z run's wiki_problems 4, which that run had
   * handed to its 06:31Z job, and the job fixed all 15 pages by 08:24Z.
   */
  handed?: DutyJobRef;
}
/** The job that owns a run's misses: the one it started, else the one it handed its items to. */
export const runOwner = (run: Pick<DutyRunRecord, "job" | "handed">): DutyJobRef | undefined => run.job ?? run.handed;
/**
 * How a duty job was cut: its last turn failed on the model call, on a pi-pool wait or a provider error, and nothing came after it
 * (`readJobCut` in src/chat-duty-job.ts). `at` is when that turn failed, `provider` the provider whose pool the rerun waits for, and `slotAt`
 * the slot pi-pool gave the job when the error names one. On 10-19 check-in 01a1521d of "Twitch gaps" got "this session waits for its slot at
 * 2026-10-19T03:42:00.000Z" as its first reply at 03:04:04Z, the idle unload stopped it at 03:06:30Z, and its run read "after its job, missed".
 */
export interface DutyCut { error: string; at: number; provider?: string; slotAt?: number }
/**
 * A fix step on the board for one missed metric: its plan step id, the job that owns it, whether that job was live when the run looked, and
 * the open For you todo that holds the step (`hold`, by `todoName`, from src/shared/todo-hold.ts) when only the owner's answer moves it.
 */
export interface FixLink { step: string; job?: string; live: boolean; hold?: string;
  /** The step's own target with its last measurement when the run looked (`GoalTarget.current`), so the runs keep its history (`fixStepStreak`). */
  target?: { current: number; target: number; direction?: "up" | "down"; measuredAt?: string };
  /** The job's session sat in one tool call past STALL_MS when the run looked (src/shared/stalled-calls.ts): not live, and the brief names its process. */
  stalled?: StalledCall }
/** A run's re-measure after its own job ended. */
export interface AfterMeasure { at: number; verdict: "met" | "missed" | "error"; metrics: Record<string, MetricResult>; summary: string; parts?: Record<string, MetricResult>;
  readings?: Record<string, number>; items?: Record<string, MetricResult>; hostAway?: string }
/** The part of a duty the card shows; the check-in duty has the same fields. */
export type DutyCard = Pick<Duty, "id" | "name" | "ownerWords" | "goal" | "metrics" | "status"> & { boardGoal?: string };
/**
 * What the Duties card shows per duty: the duty, `builtin` for the check-in, its schedule (the check-in's is the chat's check-in setting) and
 * whether it is paused, when it runs next, whether a run is going now, and its last runs, newest first.
 */
export interface DutyView {
  duty: DutyCard; builtin?: "checkin"; schedule: DutySchedule; paused: boolean; nextAt: number | null; running: boolean; runs: DutyRunRecord[];
  /** The chat's pool class from its sidebar label (`chatPoolPriority`): it picks the duty's morning band. Its duty job runs low, and a check-in or Wiki dream job normal. */
  priority: PoolPriority;
}

/**
 * The morning window a new duty's daily time comes from, as [first, last] minute of the local day, one 100-minute band per pool class so a
 * high-priority chat's duties run first: high 06:00-07:39, normal 07:40-09:19, low 09:20-10:59. The owner (c66, 10-14): "when creating duty it
 * should kind of default to daily at some random morning time", then "also remember the priority system?".
 */
export const MORNING_BANDS: Readonly<Record<PoolPriority, readonly [number, number]>> = { high: [360, 459], normal: [460, 559], low: [560, 659] };

/** A missed daily slot still runs once after the Mac wakes if it is at most this late; later it is recorded as skipped. */
export const CATCH_UP_MS = 6 * 60 * 60_000;
/** A slot run this late counts as a catch-up rather than on schedule. */
export const LATE_MS = 5 * 60_000;
/**
 * A soft target for error runs in a row (c98): a duty past it keeps running, and its run's findings and the card say how many runs in a row
 * failed against this target. Until 10-19 the third error paused the duty until someone resumed it, a block that cited no measurement.
 */
export const ERROR_RUNS_TARGET = 3;
/**
 * The soft target for one precheck when the duty sets no `timeoutMs` (c98). A precheck past its target keeps running and finishes; the run
 * records the overrun (`PrecheckOverrun`), its detail file and the card say it, and only the hard stop (`precheckHardStopMs` in
 * src/chat-duty-run.ts) ends it. Measured on 10-19 over the 899 measured and error runs of every chat's duties on us-metal02 (10-11 to 10-19,
 * `ms` in each chat's runs.jsonl): p50 3.1 s, p95 38.4 s, p99 101.4 s, longest finished run 157.1 s; ops guy's Grafana precheck took 188 s
 * serially and was made parallel to fit the old hard cap of 120 s.
 */
export const PRECHECK_TARGET_MS = 120_000;
/**
 * The env var the duty runner (src/chat-duty-run.ts) sets on every precheck to the id of the chat that owns the duty, so no precheck types
 * its own chat's id (rule c281). scripts/duties/duty-chat.ts reads it.
 */
export const DUTY_CHAT_ENV = "DUTY_CHAT";

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** The latest daily slot at or before `now`, in this machine's local time. */
export function dailySlot(at: string, now: number): number {
  const [, hours, minutes] = HHMM.exec(at)!;
  const slot = new Date(now);
  slot.setHours(Number(hours), Number(minutes), 0, 0);
  if (slot.getTime() > now) slot.setDate(slot.getDate() - 1);
  return slot.getTime();
}

const clock = (minute: number): string => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

/**
 * A new duty's daily time, "HH:MM": a uniformly random minute of the priority's MORNING_BANDS band that no daily duty in any chat uses (`taken`).
 * When the band is full, the first free minute after it inside the window; when that is full too, a random minute of the band, shared.
 */
export function morningTime(taken: ReadonlySet<string>, priority: PoolPriority, random: () => number): string {
  const [first, last] = MORNING_BANDS[priority];
  const minutes = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);
  const free = minutes(first, last).filter(minute => !taken.has(clock(minute)));
  if (free.length) return clock(free[Math.min(free.length - 1, Math.floor(random() * free.length))]!);
  const after = minutes(last + 1, MORNING_BANDS.low[1]).find(minute => !taken.has(clock(minute)));
  return clock(after ?? first + Math.min(last - first, Math.floor(random() * (last - first + 1))));
}

/** Whether the duty runs now, and why; or a slot that is too late to run and is recorded as skipped. A paused duty is never due. */
export function dutyDue(duty: Duty, now: number): { kind: "no" } | { kind: "run"; trigger: DutyTrigger; slot: number } | { kind: "skip"; slot: number } {
  if (duty.status !== "active") return { kind: "no" };
  if (duty.schedule.kind === "every") {
    return now - (duty.lastRunAt ?? duty.createdAt) >= duty.schedule.minutes * 60_000 ? { kind: "run", trigger: "schedule", slot: now } : { kind: "no" };
  }
  const slot = dailySlot(duty.schedule.at, now);
  if (slot <= Math.max(duty.lastSlotAt ?? 0, duty.createdAt)) return { kind: "no" };
  if (now - slot > CATCH_UP_MS) return { kind: "skip", slot };
  return { kind: "run", trigger: now - slot > LATE_MS ? "catch-up" : "schedule", slot };
}

/** When the duty runs next, for the card; null while paused. */
export function nextRunAt(duty: Duty, now: number): number | null {
  if (duty.status !== "active") return null;
  if (duty.schedule.kind === "every") return Math.max(now, (duty.lastRunAt ?? duty.createdAt) + duty.schedule.minutes * 60_000);
  const due = dutyDue(duty, now);
  if (due.kind === "run") return now;
  const next = new Date(dailySlot(duty.schedule.at, now));
  next.setDate(next.getDate() + 1);
  return next.getTime();
}

const met = (metric: DutyMetric, value: number): boolean => metric.op === "<=" ? value <= metric.target : value >= metric.target;
/**
 * A value to one decimal, with more places when one decimal would print it equal to `target` though it differs: d9 printed metal-management
 * d3's profiles_p95_s 0.44 as "0.4 against <= 0.4" at 22:57Z on 10-27, a red that read as met.
 */
export function shownValue(value: number, target?: number): string {
  for (let places = 1; places <= 4; places++) {
    const scale = 10 ** places;
    const shown = Math.round(value * scale) / scale;
    if (target === undefined || value === target || shown !== Math.round(target * scale) / scale) return String(shown);
  }
  return String(value);
}
const show = (metric: DutyMetric, value: number): string => `${shownValue(value, value === metric.target ? undefined : metric.target)}${metric.unit ?? ""}`;

/**
 * The line a run of a duty over the shape rule ends its summary with, so the duty job (which reads the summary as its measure) tells the
 * chat to rework the duty; null for a duty of good shape.
 */
export function shapeNote(metrics: readonly Pick<DutyMetric, "key" | "headline">[]): string | null {
  if (!dutyShapeProblem(metrics)) return null;
  const headlines = metrics.filter(metric => metric.headline).length;
  return `this duty is over the shape target of one headline and 3 more (${metrics.length} metrics, ${headlines === 1 ? "1 headline" : `${headlines} headlines`}), ` +
    `and the verdict counts all of them; tell the chat to rework it with scripts/duties/add.ts: ${SHAPE_FIX}`;
}

/**
 * The value a precheck writes for a metric whose source failed, or its negative for an at-least target: the convention of auto-sns-agent
 * scripts/duties/ci/duty-sources.mjs and of estate-reads, seo-new-articles and wiki-dream here. It is no measure. From 10-15 to 10-17 GeoNode
 * proxy use read working_exits_dropped 999999 in every run because prod had no crawler.sticky_walks table, and each run counted it as a miss.
 */
export const PLACEHOLDER = 999_999;
const isPlaceholder = (value: number): boolean => value === PLACEHOLDER || value === -PLACEHOLDER;

/**
 * A box the precheck could not read because Tailscale lists it offline: a `host_away` item whose `host` is the box's hosts.json name. Its
 * metrics stay unmeasured, and the runner reruns the duty once the box is back (`Duties.rerunHostBack`).
 */
export const HOST_AWAY = "host_away";
/** The box a precheck output waits on (`HOST_AWAY`), or undefined. */
export const hostAwayOf = (output: PrecheckOutput): string | undefined =>
  (output.flagged ?? []).find(slice => slice.kind === HOST_AWAY && typeof slice.host === "string" && slice.host.length > 0)?.host;

/**
 * A wait outside the precheck's code that left a metric unmeasured, such as a paid proxy only the owner picks: an `outside_wait` item whose
 * excerpt names it. A precheck flags it only when that wait is the run's one cause. From 11-21 to 11-23 chrome extension's d1 read error on
 * e2e_pass in 3 runs in a row while both test accounts waited on a paid proxy (c230), and each run's job was told to fix the precheck first.
 */
export const OUTSIDE_WAIT = "outside_wait";
/** What a precheck output's unmeasured metric waits on outside its code (`OUTSIDE_WAIT`), or undefined. */
export const outsideWaitOf = (output: PrecheckOutput): string | undefined =>
  (output.flagged ?? []).find(slice => slice.kind === OUTSIDE_WAIT && slice.excerpt.trim().length > 0)?.excerpt.trim();

/** Why the precheck could not read its inputs, from its `source_error`, `gap` and `host_away` items, for the summary of a run with unmeasured metrics. */
function sourceReasons(output: PrecheckOutput): string {
  const reasons = [...new Set((output.flagged ?? []).filter(slice => slice.kind === "source_error" || slice.kind === "gap" || slice.kind === HOST_AWAY).map(slice => slice.excerpt.trim()))];
  const text = reasons.slice(0, 4).join("; ");
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/**
 * The counted metrics the precheck read on target from no sample: its `n` gives one count per metric key and this key's is 0. 0 failed of
 * 0 tried is no pass, so `judge` reads such a metric as not measured; a value off target stays a miss. On 11-28 mcp's d1 read
 * failed_sign_ins_24h 0 and met on n = 0 in 6 of 6 runs, and its headline 100% from 0 customer calls on 11-26, API portal's d3 read
 * failed_sends_24h met in 3 runs whose own `no_sends` item said it measured nothing, and CRM developer VP's d2 read stuck_sends met in 6
 * (fable auditor, ~/work/fable-waste-look-261129/alerts.md row 6). A single number for `n` names no metric, so it changes no verdict here.
 * The same rule as apps/chat's copy of this file (apps/chat/web/src/lib/api/shared/chat-duties.ts).
 */
export function unsampled(metrics: readonly DutyMetric[], output: PrecheckOutput): string[] {
  const n = output.n;
  if (typeof n !== "object" || n === null) return [];
  return verdictMetrics(metrics).filter(metric => {
    const value = output.metrics[metric.key];
    return n[metric.key] === 0 && typeof value === "number" && Number.isFinite(value) && !isPlaceholder(value) && met(metric, value);
  }).map(metric => metric.key);
}

/**
 * The verdict of one precheck output against the duty's targets: met when every counted metric (`verdictMetrics`) is measured and on target,
 * missed when one is off, error when it gives none, or when it measured no miss and left one out. A counted metric it leaves out, writes as
 * the `PLACEHOLDER` or reads on target from no sample (`unsampled`) is not measured: it gets no result, and the summary names it with the precheck's source errors as the reason. Other numbers in the
 * output never change it. The summary leads with the headline, names each miss with its target or says the measured ones are on target, and
 * ends with the `shapeNote` of a duty over the shape rule. On 10-18 a GitHub 403 left Apps reach staging without demo_ci_ok, and the run must
 * still judge apps_picked and open_review_max_h; a run with no counted metric measured is an error, which counts toward ERROR_RUNS_TARGET.
 */
/**
 * The parts of a duty's counted metrics in a precheck's output: each number under `<metricKey>_<part>` that is no metric of its own, read against
 * that metric's target. The verdict leaves them out, and a goal can name one as its number (`goalReadingOps`, `metricFacts`). d7's quiet_agent_gb
 * reads the worst host, so on 10-20 at 02:05Z it read 5.61 GB from the Mac's frontend bro worker while us-metal02 read 0.55 GB, and p717, a
 * us-metal02 goal, took the Mac's number; it now names quiet_agent_gb_us_metal02. A part is no fifth metric, so the duty keeps its shape (c75).
 */
export function metricParts(metrics: readonly DutyMetric[], output: PrecheckOutput): Record<string, MetricResult> | undefined {
  const own = new Set(metrics.map(metric => metric.key));
  const parts: Record<string, MetricResult> = {};
  for (const [key, value] of Object.entries(output.metrics)) {
    const metric = metrics.find(entry => key.startsWith(`${entry.key}_`));
    if (!metric || own.has(key) || typeof value !== "number" || !Number.isFinite(value) || isPlaceholder(value)) continue;
    parts[key] = { value, target: metric.target, op: metric.op, met: met(metric, value) };
  }
  return Object.keys(parts).length ? parts : undefined;
}
/** The values of a duty's readings in a precheck's output; a reading left out or written as the `PLACEHOLDER` is not measured. */
export function outputReadings(readings: readonly DutyReading[] | undefined, output: PrecheckOutput): Record<string, number> | undefined {
  const found: Record<string, number> = {};
  for (const { key } of readings ?? []) {
    const value = output.metrics[key];
    if (typeof value === "number" && Number.isFinite(value) && !isPlaceholder(value)) found[key] = value;
  }
  return Object.keys(found).length ? found : undefined;
}
/** The valid items of a precheck output (`PrecheckOutput.items`): a finite value and target and a known op, each judged against its own target. */
export function outputItems(output: PrecheckOutput): Record<string, MetricResult> | undefined {
  const found: Record<string, MetricResult> = {};
  for (const [id, item] of Object.entries(output.items ?? {})) {
    if (!item || !Number.isFinite(item.value) || !Number.isFinite(item.target) || (item.op !== "<=" && item.op !== ">=") || isPlaceholder(item.value)) continue;
    found[id] = { value: item.value, target: item.target, op: item.op, met: item.op === "<=" ? item.value <= item.target : item.value >= item.target };
  }
  return Object.keys(found).length ? found : undefined;
}
/**
 * How long a headline may go unmeasured before its duty's runs read error, whatever the other metrics read. From 10-23 21:55Z to 10-26 the
 * metal-management chat's d1 read met on resource_limits_set alone while tool_rows_off had no value since 10-22 21:55Z, and d2 read met on
 * release_breaks_24h while its three Mac numbers had none since 10-23 08:21Z, because the owner's MacBook Pro slept through each daily slot.
 * 24 h is one daily slot, so a daily duty reads red from the first slot after the one that last measured its headline.
 */
export const UNMEASURED_HEADLINE_MS = 24 * 60 * 60_000;

/** The newest time a run or its after-job measure gave `key` a value, or undefined when none of `runs` did. */
export function measuredAt(runs: readonly Pick<DutyRunRecord, "at" | "metrics" | "after">[], key: string): number | undefined {
  let newest: number | undefined;
  for (const run of runs) {
    if (run.metrics?.[key] && (newest === undefined || run.at > newest)) newest = run.at;
    if (run.after?.metrics?.[key] && (newest === undefined || run.after.at > newest)) newest = run.after.at;
  }
  return newest;
}

/**
 * Why the headline counts as unmeasured past UNMEASURED_HEADLINE_MS, or null: this output gives it no value, and no earlier run (`runs`, any
 * order) measured it in that time. With no run that measured it, the oldest run is the bound, so a new duty gets its first day.
 */
function staleHeadline(metrics: readonly DutyMetric[], output: PrecheckOutput, history: { now: number; runs: readonly DutyRunRecord[] }): string | null {
  const lead = verdictMetrics(metrics)[0];
  const value = lead && output.metrics[lead.key];
  if (!lead || (typeof value === "number" && Number.isFinite(value) && !isPlaceholder(value))) return null;
  const last = measuredAt(history.runs, lead.key);
  const since = last ?? Math.min(...history.runs.map(run => run.at));
  if (!Number.isFinite(since) || history.now - since <= UNMEASURED_HEADLINE_MS) return null;
  const hours = Math.round((history.now - since) / 3_600_000);
  return `unmeasured: ${lead.key}, the headline, has no value ${last === undefined ? "in any run since" : "since its last measure at"} ` +
    `${new Date(since).toISOString().slice(0, 16)}Z, ${hours} h ago, over the ${UNMEASURED_HEADLINE_MS / 3_600_000} h limit`;
}

/**
 * `history` is the duty's earlier runs and the time now. With it, a run whose headline has no value reads error once the headline has gone
 * unmeasured past UNMEASURED_HEADLINE_MS (`staleHeadline`), and its summary leads with that, so a duty whose headline nobody can read stays red
 * instead of reading met on its other metrics. The metrics it did measure keep their results.
 */
export function judge(metrics: readonly DutyMetric[], output: PrecheckOutput, history?: { now: number; runs: readonly DutyRunRecord[] }):
  { verdict: "met" | "missed" | "error"; metrics: Record<string, MetricResult>; summary: string; parts?: Record<string, MetricResult>; items?: Record<string, MetricResult> } {
  const parts = metricParts(metrics, output);
  const items = outputItems(output);
  const judged = judgeCounted(metrics, output);
  if (judged.verdict === "error" && !Object.keys(judged.metrics).length) return judged;
  const stale = history ? staleHeadline(metrics, output, history) : null;
  if (stale) return { verdict: "error", metrics: judged.metrics, summary: `${stale}; ${judged.summary}` };
  return { ...judged, ...parts ? { parts } : {}, ...items ? { items } : {} };
}
function judgeCounted(metrics: readonly DutyMetric[], output: PrecheckOutput): { verdict: "met" | "missed" | "error"; metrics: Record<string, MetricResult>; summary: string } {
  const note = shapeNote(metrics);
  const counted = verdictMetrics(metrics);
  const results: Record<string, MetricResult> = {};
  const valueOf = (metric: DutyMetric): unknown => output.metrics[metric.key];
  const missing = counted.filter(metric => typeof valueOf(metric) !== "number" || !Number.isFinite(valueOf(metric)));
  const placeholders = counted.filter(metric => !missing.includes(metric) && isPlaceholder(valueOf(metric) as number));
  const noSample = unsampled(metrics, output);
  const empty = counted.filter(metric => noSample.includes(metric.key));
  const absent = [...missing, ...placeholders, ...empty];
  const reasons = absent.length ? sourceReasons(output) : "";
  const unmeasured = [
    ...missing.length ? [`the precheck gave no value for ${missing.map(metric => metric.key).join(", ")}`] : [],
    ...placeholders.length ? [`the precheck wrote the placeholder ${PLACEHOLDER} for ${placeholders.map(metric => metric.key).join(", ")}`] : [],
    ...empty.length ? [`the precheck read ${empty.map(metric => metric.key).join(", ")} on n = 0, so no sample measured ${empty.length === 1 ? "it" : "them"}`] : [],
  ].join(" and ") + (reasons ? ` (${reasons})` : "");
  const withNote = (parts: string[]): string => [...parts, ...note ? [note] : []].join("; ");
  if (absent.length && absent.length === counted.length) return { verdict: "error", metrics: results, summary: withNote([unmeasured]) };
  const end = (summary: string): string => withNote([summary, ...absent.length ? [`not measured: ${unmeasured}`] : []]);
  const measured = counted.filter(metric => !absent.includes(metric));
  const misses: string[] = [];
  const headline = headlineMetric(measured);
  for (const metric of measured) {
    const value = output.metrics[metric.key]!;
    const lastEventAt = output.lastEventAt?.[metric.key];
    const windowMs = output.windowMs?.[metric.key];
    const rollsAt = output.rollsAt?.[metric.key];
    const redOwners = parseRedOwners(output.redOwners?.[metric.key]);
    results[metric.key] = { value, target: metric.target, op: metric.op, met: met(metric, value), ...typeof lastEventAt === "number" && Number.isFinite(lastEventAt) ? { lastEventAt } : {},
      ...typeof windowMs === "number" && windowMs > 0 && Number.isFinite(windowMs) ? { windowMs } : {},
      ...typeof rollsAt === "number" && Number.isFinite(rollsAt) ? { rollsAt } : {}, ...redOwners ? { redOwners } : {} };
    if (!results[metric.key]!.met) misses.push(`${metric.key} ${show(metric, value)} (target ${metric.op === "<=" ? "at most" : "at least"} ${show(metric, metric.target)})`);
  }
  const lead = headline && results[headline.key]!.met ? `${headline.key} ${show(headline, results[headline.key]!.value)} (on target)` : undefined;
  const all = `all ${measured.length}${absent.length ? " measured" : ""} on target`;
  // A run that measured no miss but left a counted metric unmeasured is no met: on 11-02 at 09:55Z d2 read met on staging_green_pct alone while
  // a prod read timed out and owner_green_pct, prod_read_error_pct and watchlist_risks had no value.
  if (!misses.length && absent.length) return { verdict: "error", metrics: results, summary: end(lead ? `${lead}; ${all}` : all) };
  if (!misses.length) return { verdict: "met", metrics: results, summary: end(lead ? `${lead}; ${all}` : all) };
  return { verdict: "missed", metrics: results, summary: end((lead ? [lead, ...misses] : misses).join(", ")) };
}

/**
 * How many runs in a row, newest first, ended in a precheck error. A run whose host was away (`hostAway`) or that waited on something outside
 * its code (`waitsOn`) measured nothing and failed nothing, so it neither counts nor ends the streak: on 10-30 frontend bro's d6 read "failed
 * 16 runs in a row" at 11:13Z, and 15 of those runs were host_away records of a sleeping Mac.
 */
export function errorStreak(runs: readonly DutyRunRecord[]): number {
  let count = 0;
  for (const run of runs) { if (run.verdict === "skipped" || run.hostAway || run.waitsOn) continue; if (run.verdict !== "error") break; count++; }
  return count;
}

/** A duty schedule from a file or a request: `{ kind: daily, at: HH:MM }` or `{ kind: every, minutes }` with a whole number of minutes, 1 or more. Throws otherwise. */
export function parseSchedule(schedule: unknown): DutySchedule {
  if (isRecord(schedule) && schedule.kind === "daily" && typeof schedule.at === "string" && HHMM.test(schedule.at)) return { kind: "daily", at: schedule.at };
  if (isRecord(schedule) && schedule.kind === "every" && typeof schedule.minutes === "number" && Number.isInteger(schedule.minutes) && schedule.minutes >= 1) {
    return { kind: "every", minutes: schedule.minutes };
  }
  throw new Error("schedule: { kind: daily, at: HH:MM } or { kind: every, minutes } with a whole number of minutes.");
}

/**
 * Parses a duty definition from a file or a request: the fields a person writes. Run state starts empty. A definition with no `schedule` takes
 * `schedule` from the caller (upsertDuty). Throws with the first bad field.
 */
export function parseDutyInput(value: unknown, id: string, now: number, schedule?: DutySchedule): Duty {
  if (!isRecord(value)) throw new Error("A duty is an object.");
  const { name, ownerWords, goal, metrics, readings, precheck, onMiss, boardGoal, firingCall } = value;
  if (!str(name)) throw new Error("name: the system the duty looks after, in plain words.");
  if (!str(ownerWords)) throw new Error("ownerWords: the owner's words, verbatim.");
  if (!str(goal)) throw new Error("goal: what good means, in plain words.");
  if (!str(onMiss)) throw new Error("onMiss: what the duty job does about a miss.");
  if (boardGoal !== undefined && !(typeof boardGoal === "string" && /^p\d+$/.test(boardGoal))) throw new Error("boardGoal: a plan item id like p87.");
  if (firingCall !== undefined && !(typeof firingCall === "string" && firingCall.includes("<key>"))) throw new Error("firingCall: the command that writes one firing's fault call, with <key> where the firing key goes.");
  if (!Array.isArray(metrics) || !metrics.length) throw new Error("metrics: at least one, with the headline marked.");
  const parsedMetrics = metrics.map((metric: unknown, index): DutyMetric => {
    if (!isRecord(metric) || typeof metric.key !== "string" || !KEY.test(metric.key) || !str(metric.label) || (metric.op !== "<=" && metric.op !== ">=") ||
      typeof metric.target !== "number" || !Number.isFinite(metric.target) || (metric.unit !== undefined && typeof metric.unit !== "string")) throw new Error(`metrics[${index}]: key, label, op (<= or >=) and target.`);
    const parsed: DutyMetric = { key: metric.key, label: metric.label, op: metric.op, target: metric.target, ...(typeof metric.unit === "string" ? { unit: metric.unit } : {}),
      ...(metric.headline === true ? { headline: true as const } : {}),
      ...(typeof metric.windowMs === "number" && Number.isFinite(metric.windowMs) && metric.windowMs > 0 ? { windowMs: metric.windowMs } : {}) };
    return parsed;
  });
  // A duty of one metric has nothing else to lead, so that metric is its headline.
  if (parsedMetrics.length === 1) parsedMetrics[0]!.headline = true;
  if (readings !== undefined && !Array.isArray(readings)) throw new Error("readings: a list of { key, label, unit? }.");
  const parsedReadings = (readings ?? []).map((reading: unknown, index): DutyReading => {
    if (!isRecord(reading) || typeof reading.key !== "string" || !KEY.test(reading.key) || !str(reading.label) || (reading.unit !== undefined && typeof reading.unit !== "string") ||
      parsedMetrics.some(metric => metric.key === reading.key)) throw new Error(`readings[${index}]: key, label and unit?, with a key that is no metric's.`);
    return { key: reading.key, label: reading.label, ...(typeof reading.unit === "string" ? { unit: reading.unit } : {}) };
  });
  const parsedSchedule = value.schedule === undefined && schedule ? schedule : parseSchedule(value.schedule);
  if (!isRecord(precheck) || !Array.isArray(precheck.command) || !precheck.command.length || !precheck.command.every(word => typeof word === "string" && word.length > 0) ||
    !str(precheck.cwd)) throw new Error("precheck: { command: [argv], cwd, timeoutMs? }.");
  const timeoutMs = typeof precheck.timeoutMs === "number" && precheck.timeoutMs > 0 ? precheck.timeoutMs : PRECHECK_TARGET_MS;
  return { id, name: name.trim(), ownerWords, goal: goal.trim(), metrics: parsedMetrics, ...(parsedReadings.length ? { readings: parsedReadings } : {}), schedule: parsedSchedule,
    precheck: { command: precheck.command as string[], cwd: precheck.cwd, timeoutMs }, onMiss: onMiss.trim(), ...(boardGoal ? { boardGoal } : {}),
    ...(typeof firingCall === "string" ? { firingCall: firingCall.trim() } : {}), status: "active", createdAt: now, updatedAt: now, runCount: 0 };
}

/**
 * Adds a duty definition to a chat's duties, or updates the definition of the duty with the same name and keeps its run state, so applying it
 * twice changes nothing. A definition with no `schedule` keeps the existing duty's schedule, and a new one runs daily at `morning`
 * (`morningTime`). Returns what it did: "added d3", "updated d1" or "unchanged d1".
 */
export function upsertDuty(duties: Duty[], definition: unknown, now: number, morning?: string): string {
  const name = isRecord(definition) && typeof definition.name === "string" ? definition.name.trim() : undefined;
  const before = duties.find(duty => duty.name === name);
  if (isRecord(definition)) {
    const stray = dutyStrayBranches(definition);
    if (stray.length) throw new Error(`names ${stray.map(branch => `"${branch}"`).join(", ")}. ${STRAY_BRANCH_FIX}`);
  }
  const parsed = parseDutyInput(definition, nextDutyId(duties), now, before?.schedule ?? (morning ? { kind: "daily", at: morning } : undefined));
  const existing = duties.find(duty => duty.name === parsed.name);
  if (!existing) { duties.push(parsed); return `added ${parsed.id}`; }
  const { id: _id, status: _status, createdAt: _createdAt, updatedAt: _updatedAt, runCount: _runCount, ...fields } = parsed;
  // A definition with no readings or firingCall drops the duty's old ones.
  if (JSON.stringify({ ...existing, ...fields, readings: fields.readings, firingCall: fields.firingCall, updatedAt: existing.updatedAt }) === JSON.stringify(existing)) return `unchanged ${existing.id}`;
  Object.assign(existing, fields, { updatedAt: now });
  if (!fields.readings) delete existing.readings;
  if (!fields.firingCall) delete existing.firingCall;
  return `updated ${existing.id}`;
}

/** The next duty id in a chat: d1, d2, ... never reused. */
export function nextDutyId(duties: readonly Duty[]): string {
  return `d${duties.reduce((max, duty) => Math.max(max, Number(duty.id.slice(1)) || 0), 0) + 1}`;
}

/** A duties file as stored; unreadable duties are dropped rather than failing the chat's whole list. */
export function parseDutyFile(value: unknown): DutyFile {
  const duties = isRecord(value) && Array.isArray(value.duties) ? value.duties : [];
  const checkIn = isRecord(value) && isRecord(value.checkIn) && typeof value.checkIn.createdAt === "number" && typeof value.checkIn.runCount === "number"
    ? { createdAt: value.checkIn.createdAt, runCount: value.checkIn.runCount, ...(typeof value.checkIn.lastRunAt === "number" ? { lastRunAt: value.checkIn.lastRunAt } : {}) } : undefined;
  return { version: 1, duties: duties.filter((duty): duty is Duty => isRecord(duty) && typeof duty.id === "string" && isRecord(duty.schedule) && isRecord(duty.precheck) &&
    Array.isArray(duty.metrics) && (duty.status === "active" || duty.status === "paused") && typeof duty.runCount === "number"), ...(checkIn ? { checkIn } : {}),
    ...(isRecord(value) && typeof value.noDuties === "string" && value.noDuties ? { noDuties: value.noDuties } : {}) };
}

export const CHECK_IN_DUTY_ID = "checkin";
/**
 * The built-in duty every chat has: the check-in. It runs on the chat's check-in setting (the header's control and this card edit the same
 * setting); its precheck reads each open goal's number, trend, pace and owner job (src/checkin-goals.ts) and sorts every open step into a
 * class (src/chat-checkin.ts), and its run starts one check-in job with that as context. Its headline is goal_gaps, the open goals that no
 * live job works on (owner 10-15: "Check in 이 일을 쭉쭉 밀어줘야되는데 it's deeply flawed"); a goal a live job works on whose number is off pace
 * is steered every run and counted in goals_off_pace, which is not judged, because a goal is plan work and its pace is its own number on the
 * board (10-20: 11 of 12 check-ins read red on such goals, Crawler VP's for 71 runs in a row). Then stuck_steps, the
 * end state of the steps, then no_done_line and plan_risks for a plan of finishable work (c110). Every other count of the measure
 * (`ConvergenceMisses`), finished_open and stalled_steps included, stays in its output and its flagged items, which the check-in job reads in
 * its findings. c75 caps a duty at one headline and 3 more: 18e1484e added the two c110 counts on 10-18 at 12:03Z and took the check-in to 6,
 * so every check-in run's summary said "this duty is over the shape target" and asked the chat to rework a duty no chat owns. A stalled step
 * is a stuck step's earlier warning, and a done-but-open item closes in the same run's plan sync.
 */
export const CHECK_IN_DUTY: Omit<DutyCard, "status"> = {
  id: CHECK_IN_DUTY_ID,
  name: "Check-in",
  ownerWords: "YES. it - checks and synchronizes the agent swarm with user intent ( todo ). it's like driving the agent swarm - set the interface layer " +
    "for user: report message when needed, syncs plan and for you. - fixes quirks like agents giving up, .. so this is a core component in this AI " +
    "harness for steering agent swarm\n\n" +
    "look, eventually on it's own all threads should resolve to\nsome items in FOR YOU\nTODO all cleared, only ones blocked by FOR YOU remaining.\n" +
    "manage stale shit, properly nudge push through, ... is you (chat agent's responsiblitity).\n" +
    "그럴거면 check in은 왜있어? checkin이 그렇게 되도록 해야지. check in을 duty로 모델링을 하는건 좋은거 같아\n\n" +
    "Check in 이 일을 쭉쭉 밀어줘야되는데 it's deeply flawed. fix this",
  goal: "The check-in pushes every open goal to its outcome, so the owner never has to ask whether it is working. Each run it reads each goal's " +
    "number against its target, its trend since the last check-in and the pace to the target, and makes sure one live job owns that number: it " +
    "steers that job with the owner's words and the measured gap when the number is off pace, and starts one when no job owns it. Second, every " +
    "open step is moved by a live owner, held by an open For you todo, or closed, and the plan matches reality.",
  metrics: [
    { key: "goal_gaps", label: "Open goals no live job works on", op: "<=", target: 0, headline: true },
    { key: "stuck_steps", label: "Open steps nobody is moving (no live job, For you todo or owner ruling holds them)", op: "<=", target: 0 },
    { key: "no_done_line", label: "Open goals with no done line (no target and no \"Done when\" note)", op: "<=", target: 0 },
    { key: "plan_risks", label: "Open plan items that hold a standing risk or upkeep, not a task that finishes", op: "<=", target: 0 },
  ],
};
