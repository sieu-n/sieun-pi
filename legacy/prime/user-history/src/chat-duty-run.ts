import { copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostExecFile } from "./spawn-host.ts";
import { HANDED_OVER_REASON } from "./daemon-worker-start.ts";
import { basename, join } from "node:path";
import { type DutyJobHost, dutyJobBrief, type DutyJobInput, dutyJobName, heldForPool, inTurnQueue, liveFolder } from "./chat-duty-job.ts";
import { type CheckInActor, CHECK_IN_MS } from "./checkin-settings.ts";
import type { DutyStore } from "./chat-duty-store.ts";
import { POOL_LEAD_MS, type PoolHold, pooledProviders } from "./chat-pool.ts";
import { WAIT_READ_TREES } from "./idle-unload.ts";
import { GOAL_PUSH_LINK } from "./checkin-goals.ts";
import { goalReadingOps } from "./goal-readings.ts";
import { isWikiDreamJob } from "./chat-pool-priority.ts";
import { type AfterMeasure, CHECK_IN_DUTY, CHECK_IN_DUTY_ID, dailySlot, DUTY_CHAT_ENV, dutyDue, ERROR_RUNS_TARGET, errorStreak, headlineMetric, hostAwayOf, judge, outsideWaitOf, nextRunAt, outputReadings, overrunWords, parseSchedule, type Duty, type DutyJobRef,
  type DutyCut, type DutyMetric, type DutyRunRecord, type DutySchedule, type DutyTrigger, type DutyView, type FixLink, type FlaggedSlice, type PrecheckOutput, type PrecheckOverrun, STILL_WORKING, verdictMetrics } from "./shared/chat-duties.ts";
import { briefFindings, headlineWords } from "./shared/brief-cap.ts";
import { CHECK_IN_PREFIX } from "./shared/chat-feed.ts";
import { agedOut, closedUntil, pushMisses, readsParts } from "./duty-push.ts";
import { intervalMs, STUCK_MAX_MS, STUCK_MIN_MS, stuckAfterMs } from "./duty-stuck.ts";
import { transientTurnError } from "./turn-error.ts";
import { everyOutsideTakeover } from "./takeover-quiet.ts";
import type { TellSource } from "./clean-room-subjects.ts";
import type { PrimeUpdate } from "./prime-update.ts";
import { closedFixes, dutyFixes, type FixLiveness, missedKeys, verifyNoteOps } from "./shared/duty-fixes.ts";
import { type NamedChat, ownerHold, withBoardLinks } from "./shared/todo-hold.ts";
import { effectiveRun, metricStreaks, type MetricStreak } from "./shared/duty-streak.ts";
import { type BoardOp, CHECK_IN_MIN_MINUTES, type ChatBoard, type CheckInPause, type CheckInView, type PlanItem, type PoolPriority } from "./shared/types.ts";

/** The check-in duty's side on the chat server (src/chats.ts): its setting (the header's control writes the same one) and a run now. */
export interface CheckInDutyHost {
  view(chatId: string): Promise<CheckInView | null>;
  set(chatId: string, change: { everyMs?: number; pause?: CheckInPause | null }, actor: CheckInActor): Promise<CheckInView | null>;
  /** A check-in run now; `trigger` "verify" when a fix step linked to a check-in metric closed, "rerun" with `rerunOf` for a cut run's rerun. */
  run(chatId: string, trigger?: DutyTrigger, rerunOf?: number): Promise<void>;
  /**
   * The check-in measure as a run would take it now, with no side effects, for a run's after-job measure; null when it cannot be read yet.
   * Absent (test fakes): a check-in run gets its after-job measure only from the next run.
   */
  measure?(chatId: string): Promise<CheckInRun["output"] | null>;
}
/**
 * One run of the check-in duty as the chat server measured it: the slot time, its trigger, the chat's check-in interval, the misses, the step
 * classes, and the findings for the job's brief.
 */
export interface CheckInRun {
  at: number; trigger: DutyTrigger; everyMs: number; output: PrecheckOutput & { flagged: FlaggedSlice[] }; classes: Record<string, number>; findings: string;
  /** The check-in prompt's body (`checkInPrompt`): the goals and the actions due. Set, the job's brief is `checkInJobBrief` and the findings go to the detail file only. */
  prompt?: string;
  /** On a rerun, the `at` of the cut run it reruns (`DutyRunRecord.rerunOf`). */
  rerunOf?: number;
  /** Nothing is due this run (`checkInIdle`): a run that reads met records its measure and starts no job. */
  idle?: true;
}

/** The summary note of a met check-in run that started no job, since nothing was due. */
export const NOTHING_DUE = "nothing due, so no job";

/** What the runner needs from the server: which threads are chats, and the duty jobs. Tests pass fakes. */
export interface DutyHost {
  isChat(id: string): Promise<boolean>;
  jobs: DutyJobHost;
  /** The built-in check-in duty. Absent (tests of standing duties): the card lists no check-in. */
  checkIn?: CheckInDutyHost;
  log?: (line: string) => void;
  now?: () => number;
  /** How often the runner looks for due duties; 0 starts no timer (tests call `tick`). Default DUTY_TICK_MS. */
  tickMs?: number;
  /** The node binary a precheck whose first word is `node` runs with; default this process's. */
  node?: string;
  /** The command a precheck runs in place of its own; a replay serve's writes an empty metrics object, since a duty's precheck reads prod. */
  precheckCommand?: (duty: Duty) => readonly string[];
  /** The chat's pool class from its sidebar label (`chatPoolPriority`), for the card; absent: high, as for an unlabelled chat. */
  priority?: (chatId: string) => Promise<PoolPriority>;
  /** The chat's board, where each missed metric's fix step lives (`dutyFixes`); absent: runs record no fixes. */
  board?: (chatId: string) => Promise<ChatBoard | null>;
  /** The catalog's chats, which resolve a wait that names another chat by its name (`withBoardLinks`); absent: only a session id links one. */
  chats?: () => Promise<readonly NamedChat[]>;
  /** Whether a fix step's job is at work now, or the stall of its session when it sits in one tool call (`fixJobState`); absent: no fix counts as live. */
  fixLive?: (chatId: string, item: PlanItem) => Promise<FixLiveness>;
  /** Applies board ops to the chat's board, for each measured run's goal readings (`goalReadingOps`); absent: runs write no reading. */
  applyBoard?: (chatId: string, ops: (board: ChatBoard) => readonly BoardOp[]) => Promise<void>;
  /**
   * Sends a server notice to a chat (`Chats.notice`), for each of a precheck's `tells`, from the chat whose duty it is, or to the chat's root
   * job `session` when the tell names one; false when it sent nothing, since a running clean-room trial takes no notice from another chat's
   * duty (`routedTell`). Absent: the runner sends none.
   */
  tell?: (chatId: string, text: string, from: TellSource, session?: string) => Promise<boolean | void>;
  /** Sends an agent message to `session`, a root or a subagent of the tree rooted at `tree` (`AgentOutbox.deliver`); absent: no maker is asked. */
  message?: (session: string, tree: string, text: string) => Promise<void>;
  /** Whether pi-pool gives the tree rooted at `tree` a `provider` account now or a cell within POOL_LEAD_MS (`poolAdmits`), for a cut run's rerun; absent: it admits. */
  poolAdmits?: (tree: string, provider: string) => Promise<boolean>;
  /**
   * Where pi-pool holds the tree rooted at `tree` (`poolHoldsTree`): "line" while its wait holds a cell, "admits" when it gets an account now, or
   * null. A run keeps the duty's last job in the line (`IN_POOL_LINE`); absent: no job is kept for its tree.
   */
  poolHolds?: (tree: string) => Promise<PoolHold | null>;
  /**
   * When pi-pool next gives the tree rooted at `tree` an account on the provider new sessions start on (`treeFreeAt`), in epoch ms, or null
   * when the pool cannot be read or says nothing. A run beside a held duty job asks it for the chat (`writersWait`) and for a line-held job's
   * own tree (`lineWait`); absent: every hand-off goes out.
   */
  writerFreeAt?: (tree: string) => Promise<number | null>;
  /**
   * The Prime update restoring the daemon's sessions now (`primeUpdateRunning`), or null; absent: none. While one runs no duty job is stopped,
   * archived or retired: a restored root reads idle until the coordinator restores its subagents, and from 03:08:28Z to 03:09:07Z on 10-20
   * the runner archived 10 restored roots of update ctl-847650, so 8 of their subagents failed their restore at 03:11:38Z to 03:12:11Z.
   */
  updating?: () => Promise<PrimeUpdate | null>;
  /**
   * Whether Tailscale reads the hosts.json box `host` online now, for the rerun of a run that waited on it (`rerunHostBack`); absent: no such
   * rerun, and the duty measures that box at its next slot.
   */
  hostOnline?: (host: string) => Promise<boolean>;
}

export const DUTY_TICK_MS = 30_000;
/** The card shows this many runs per duty. */
export const VIEW_RUNS = 14;
/**
 * What the check-in job looks at besides the generic duty rules (owner 10-09: "fixes quirks like agents giving up"; Crawler VP 10-09: "split
 * tasks to subagent & Jobs actively").
 */
export const CHECK_IN_FOCUS: readonly string[] = [
  "Your number is goal_gaps, the open goals that no live job works on (owner 10-15: \"Check in 이 일을 쭉쭉 밀어줘야되는데 " +
    "it's deeply flawed. fix this\"), and every goal that says steer or start is yours to push this run. Spend the run on the goals first. The detail file's Goals section has, for each goal, its number, trend, pace " +
    "and owner job, and under each goal to push the message to send: the goal's title, the owner's words for it quoted only from his messages " +
    "with their message ids, the measured gap and the ask to name and attack the biggest blocker on that number now. Never label a board title, " +
    "a requirement line or a metric as his words, and read the goal with board.get right before you send, since its title and metric can change after the precheck.",
  `For a goal that says steer, send its owner job that message in this run with the job-steer call this brief names, since agent_message.send cannot reach a job of the chat. For a goal that says start, add one push ` +
    `step under the goal with duty "${GOAL_PUSH_LINK}" and its job set to one job that names and attacks the biggest blocker: a live job of ` +
    "that goal that already works on that blocker, or a new job you start with rlm.create_session whose brief opens with that message. One " +
    "owner job per goal: when its push step's job is alive, steer it and never start a second, and when its push step has no live job, set one " +
    "on that step instead of adding another. A goal with no number gets a target from the " +
    "owner's words in this run.",
  "Then the steps: every step the detail file lists under Stuck steps ends this run with a live owner (steer its job, or start one with " +
    "rlm.create_session and set the step's job), a For you todo that links it when only the owner can unblock it, or a close on evidence. A " +
    "step under Held on an offline box needs nothing: never add a For you todo asking the owner to wake a box or bring it back on Tailscale, " +
    "since the check-in reruns once the box is back (c178). Fix " +
    "the plan shape the detail file lists with board ops: close or fold what shipped, move a loose step under its goal with plan_update parent, " +
    "and fix stale notes, so the owner never has to ask a chat to tidy its plan (c44).",
  "A goal held only by other threads or a step whose wait is over is finished work behind a wait: check the wait against the real state. When " +
    "it is met, close the step and the goal on that evidence. When it is not, send the holding thread the leftover in one message, close the " +
    "step here with a note naming that thread, and close the goal (c45).",
];
/**
 * How the check-in job reports to the chat (c80): at most 3 plain lines on the goals, never a list of step ids or finding kinds. It replaces
 * the duty job's generic report rule (`dutyJobBrief`).
 */
export const CHECK_IN_REPORT = "Send the chat one report of at most 3 plain lines when your work is done: the number and gap of the goal furthest " +
  "from its target (like \"Instagram Tier A indexed 14.9 of 100%, +4.7 points since 10-15 06:42Z, about 10 days to target at this rate\"), what " +
  "you steered or started for the goals, and the detail file path the findings name. A stuck step or plan fix goes in only when it blocks a goal. " +
  "Never a list of step ids, a finding kind or the flagged list.";
/**
 * How a check-in run ended for the scheduler: `failed` when its job could not start (a daemon create or brief error), so the chat retries in
 * CHECK_IN_RETRY_MS instead of a whole interval (slack green guy 10-12: "daemon client closed" at 04:54Z, and its next try was 05:54Z).
 * `started` when a new check-in job got the run's findings, so the chat marks them sent (`sentAfter`); `done` for any other end.
 */
export type CheckInStart = "started" | "done" | "failed";
/**
 * Why a slot of a standing duty ran nothing: its last run was still measuring (ops guy 10-12: the 14:35Z run took 19 min under load, and the
 * 14:45Z slot left no record). A slot that comes while the last run starts its job gets no record (`skipBusy`).
 */
export const STILL_GOING = "skipped: previous run still";
/** The stuck limits of a duty job, which sw factory's duty runner reads too (src/duty-stuck.ts). */
export { intervalMs, STUCK_MAX_MS, STUCK_MIN_MS, stuckAfterMs };
/**
 * A duty job whose tree wrote no model reply for this long is stalled (`DutyJobHost.repliedSince`), whatever keeps it up but a pi-pool line or
 * slot hold (`previous`), and the next run replaces it. On 10-29 the Wiki dream's 14:33 KST job wrote its last reply at 07:54Z, then sat on
 * pi-pool waits and quota parks with only empty failed turns, and 13 d4 runs to 10:38Z skipped beside it while wiki_problems rose to 22. Before it wedged, its longest gap between replies
 * was a 52 min pi-pool park, and its longest gap with no failed call was 6 min. The value is STUCK_MIN_MS.
 */
export const STALLED_MS = 90 * 60_000;

/**
 * How long an ended Wiki dream job (`isWikiDreamJob`) stays up after its last model reply to take a later run's pages, in place of a new job.
 * The job's report ends its turn, and until 11-29 the next scan archived it, so a page that fell behind a few minutes later started a job of
 * its own. Of the 95 job starts a replay of 11-21 to 11-28 gave after 1f4669c14, 81 came less than 60 min after the last job ended, 26 of them
 * for a page that fell behind while that job still worked. Keeping each job up until it is idle this long gave 24 starts in place of 95 and
 * 1,603 minutes with a page past its window in place of 2,877 (~/work/d4-job-starts-261129/keep-idle.py). An idle job holds no worker: the idle
 * unload stops it and the hand-off's message loads it again. A job whose run started over STUCK_MAX_MS ago gets no more pages.
 */
export const DREAM_KEEP_IDLE_MS = 60 * 60_000;
/** What a run says when the duty's ended last job takes its items (`DREAM_KEEP_IDLE_MS`) and it starts no job. */
export const IDLE_TAKES = `skipped: the last job is idle under ${DREAM_KEEP_IDLE_MS / 60_000} min and takes the run's items`;

/**
 * Why a run keeps the duty's last job whose report is not in, up to STUCK_MAX_MS after its run started, and hands it the run's items: pi-pool
 * holds its tree in line for an account (`DutyHost.poolHolds`). pi-pool ranks waiting trees
 * by class and then by wait start (rule R5, packages/pi-pool/pool/sched.py), so a new job of the same class queues behind the old one. On 11-01
 * the d4 push run of 03:30:15Z retired "wiki dream AI harness developer environment 10:36", cut by a 429 at 01:43Z and in line since then,
 * whose 03:30:07Z wait held a 03:36:00Z cell on claude-virev18. Its new job asked at 03:35:19Z behind the 15 trees waiting on that account and
 * got its first account at 04:16:33Z. On 10-31 the 18:01Z run replaced a stalled
 * job whose cell was 18:08:00Z, and the new one got in at 18:10:00Z. measured: from 10-25 to 11-01 (KST) every one of the 10 duty jobs of
 * any chat replaced while its tree held a cell got its first account later than that cell, 165 min in all, p50 11.3 and p90 27.0 min
 * (~/work/d4-slot-wait-1101). The words hold " is kept," so the push rule counts the run as the duty's read (src/duty-push.ts KEPT).
 */
export const IN_POOL_LINE = "is kept, since pi-pool holds its tree in line for an account and a new job would queue behind it";

/**
 * Why a run keeps a duty job whose tree wrote no model reply for STALLED_MS while pi-pool parked it on a slot (`DutyHost.jobs.poolParked`): its
 * newest turn, or a subagent's, ended on a pi-pool slot wait after its run started, for a slot no more than STALLED_MS ago. Such a tree has no
 * account to reply with, and a new job asks the same pool. On 11-09 "wiki dream AI harness developer environment 19:48" made its last model call
 * at 11:05:27Z, its tree sat on pi-pool slot waits to 13:17:30Z while the anthropic accounts had no quota, and the 13:08:58Z push run replaced
 * it as stalled. Its tree got its account at 13:17:30Z and its writers fixed the 13 counted pages, and the new job got its first account at
 * 13:25:30Z and found them all fixed. measured: in the 7 days to 11-09 13:30Z the runner replaced 33 duty jobs of 9 chats as stalled, and
 * pi-pool had parked 31 of their trees through those 90 min with no model call served. Only 3 of the 31 new jobs got an account at all, 14.5,
 * 16.5 and 390 min after the replace, and both old trees that came back got theirs first (~/work/d4-pool-wait-skip-1109). It holds up to
 * STUCK_MAX_MS since its run started, as IN_POOL_LINE does.
 */
export const POOL_PARKED = "is kept, since pi-pool parked its tree on a slot and a new job would ask the same pool";

/**
 * The one hard stop of a precheck: its duty's schedule gap, and never less than its own soft target. A precheck still going holds every later
 * slot of its duty (each gets a skipped record), so a hung one would hold the duty for good; stopped at the gap, it costs one slot. Every
 * shorter stop is a soft target (`DutyPrecheck.timeoutMs`). On 10-19 the shortest gap of any duty was 30 min (AI harness d7), 11.5 times the
 * longest finished precheck (157.1 s) and 47 times the p95 (38.4 s) over 899 runs of every chat's duties (PRECHECK_TARGET_MS).
 */
export const precheckHardStopMs = (duty: Pick<Duty, "schedule" | "precheck">): number => Math.max(intervalMs(duty.schedule), duty.precheck.timeoutMs);

/** Why a run has no job when its start failed or a restart cut it off; a run with it is never started again. */
export const NOT_STARTED = "the duty job did not start";
/** Why a check-in run started no job and read met: the chat had no job at work, no open plan step and no board error (`Duties.checkInClean`). */
export const NOTHING_TO_CHECK = "nothing to check: no job at work and no open plan step";
/** A run's job start in progress, kept in `<dutyId>.pending.json` until the start ends, so a restart can finish it (`Duties.resume`). */
interface PendingStart {
  at: number; schedule: DutySchedule; measured: AfterMeasure | null;
  brief: Pick<DutyJobInput, "measure" | "findings" | "focus" | "misses" | "parts" | "report" | "prompt">;
  handOff?: HandOff;
  /** The run reads met with nothing due: it ends the last job as any run does and starts none (`NOTHING_DUE`). */
  idle?: true;
}
/** A run's flagged items marked `handOff` and its findings file, which a run hands to the duty's job while that job still works (`Duties.handOff`). */
interface HandOff { items: FlaggedSlice[]; detail: string }
/** What `<dutyId>.handed.json` keeps: the duty's job and the keys (`handOffKey`) of the items its brief and the runs since handed it. */
interface Handed { job: string; keys: string[] }
/** An item is handed again once its `sig` changes: a wiki page a writer checked and that a later commit put behind again is new work. */
const handOffKey = (slice: FlaggedSlice): string => `${slice.kind}|${slice.item ?? slice.excerpt}${slice.sig === undefined ? "" : `|${slice.sig}`}`;
/**
 * The `keys` no item of `items` replaces: one with the same kind and item and another `sig`. A wiki page's sig is its check time, so a key
 * whose page a writer checked since and a later commit put behind again is finished, and the new staleness is the duty job's work.
 */
const stillTaken = (keys: readonly string[], items: readonly FlaggedSlice[]): string[] => keys.filter(key => !items.some(slice => {
  const base = `${slice.kind}|${slice.item ?? slice.excerpt}`;
  return key !== handOffKey(slice) && (key === base || key.startsWith(`${base}|`));
}));
const itemLine = (slice: FlaggedSlice): string => `- ${slice.kind}${slice.item ? ` ${slice.item}` : ""}: ${slice.excerpt}`;

/** What a run beside a held job says when pi-pool gives the chat no account until `until` (`writersWait`), so it handed `count` items to nobody. */
export function noWriterWords(count: number, until: number): string {
  return `pi-pool gives this chat no account until ${new Date(until).toISOString().slice(11, 16)}Z, so no session can write the ${count} flagged ` +
    `item${count === 1 ? "" : "s"} now; the first run after that hands them to the sessions that made them and to the chat`;
}
/**
 * What a run says when it hands the chat the items of a job pi-pool holds in its line (`IN_POOL_LINE`) until `until`, since the chat has an
 * account now. On 12-01 pi-pool gave chat 01a1164b an account again at 11:38:00Z, while "wiki dream AI harness developer environment 18:23"
 * waited in the line to 12:00:00Z. The 11:42Z run handed only that job its 2 new pages and the chat none of the 40 counted pages, though
 * noWriterWords had told it the first run after the wait would (pi-pool.log, d4-261201-2042.json).
 */
export function lineWords(until: number): string {
  return `pi-pool gives the job no account until ${new Date(until).toISOString().slice(11, 16)}Z while the chat has one, so the chat takes its items`;
}
async function readPending(file: string): Promise<PendingStart | null> {
  try { const value = JSON.parse(await readFile(file, "utf8")) as PendingStart; return typeof value?.at === "number" && value.schedule && value.brief ? value : null; }
  catch { return null; }
}

const pad = (value: number): string => String(value).padStart(2, "0");
/** `261008-2307`, local time: names a run's saved output. */
export function runStamp(at: number): string {
  const date = new Date(at);
  return `${pad(date.getFullYear() % 100)}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/** What a run's start of its duty job did: started one (`replaced` notes a stuck job it retired), skipped with why, or nothing (the slot already has its job). */
type Launched = { job: DutyJobRef; replaced?: string } | { skipped: string; handed?: DutyJobRef } | null;
/** The duty's last job as a new run finds it: the slot already has its job (null), it still works (skip), or it is the job to retire, if any. */
type Previous = { last?: DutyJobRef; lastRun?: DutyRunRecord; replaced?: string } | { skipped: string; working?: DutyJobRef; held?: Held } | null;
/**
 * A job a run keeps that takes no message now (`why`). `atWork`: its tree wrote a model reply since the duty's last run, so a subagent of it
 * works its brief while the root waits, as at 01:31Z on 11-10, when the 09:14 dream job's root had a quota-resume job and its subagent
 * split-retrieval-backfill was splitting the page the run handed the chat at 01:33Z.
 */
type Held = { job: DutyJobRef; why: string; atWork?: boolean };

/** What a tick reads once per chat for its push runs: the chat's runs, newest first, and its check-in interval. */
type PushContext = { runs: DutyRunRecord[]; everyMs: number };

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Whether the duty's newest measured run flagged an item to hand off, read from its precheck output; a missing or unreadable file flags none. */
async function flaggedHandOff(runs: readonly DutyRunRecord[]): Promise<boolean> {
  const detail = runs.find(run => (run.verdict === "met" || run.verdict === "missed") && run.detail)?.detail;
  if (!detail) return false;
  const output = await readFile(detail, "utf8").then(text => JSON.parse(text) as PrecheckOutput, () => null);
  return Array.isArray(output?.flagged) && output.flagged.some(slice => slice?.handOff === true);
}

/** Whether a run moves its duty's lastRunAt and lastSlotAt: a push run or a rerun leaves them, since they set when the duty is due next. */
const movesSchedule = (trigger: DutyTrigger): boolean => trigger !== "push" && trigger !== "rerun" && trigger !== "host-back";
/**
 * Whether a run whose job ended cut gets a rerun: a run that is no rerun on any cut, and a rerun again while its cut is a transient model call
 * failure (`transientTurnError`). On 10-25 us-metal02 lost egress from about 21:43Z to 21:58Z, Prospect feature bro's check-in rerun was cut
 * on "the token hook gave no token" at 21:56:19Z, and with one rerun per cut nothing ran the check-in until its 22:55Z slot.
 */
const cutReruns = (run: DutyRunRecord, cut: DutyCut): boolean => run.trigger !== "rerun" || transientTurnError(cut.error);

/** The keys of the metrics a duty's verdict counts (`verdictMetrics`); old run records still carry every metric the duty once had. */
const verdictKeys = (metrics: readonly DutyMetric[]): Set<string> => new Set(verdictMetrics(metrics).map(metric => metric.key));

/**
 * The findings line for the stuck metrics (`MetricStreak.stuck`): each one names its streak and the fix that did not move it. Empty when none is stuck.
 * A metric whose every counted red has an owner (`redOwners.none` 0) or whose fix waits on the owner gets no line, since its missed-metrics line
 * says to start no job: on 11-25 d9's brief told its job both "starts a new root-cause job" and "Start no job" for duties_green_pct.
 */
export function stuckFindings(misses: readonly MetricStreak[]): string {
  const stuck = misses.filter(miss => miss.stuck && miss.redOwners?.none !== 0 && !(miss.fix?.hold !== undefined && !miss.fix.live));
  if (!stuck.length) return "";
  return `### Change approach\n${stuck.map(miss => `- ${miss.key} missed ${miss.misses} runs in a row and did not move toward its target` +
    `${miss.fix ? `; the fix ${miss.fix.step}${miss.fix.job ? ` by ${miss.fix.job}` : ""} did not move it` : ""}. This run starts a new root-cause job for it, not the same fix again.`).join("\n")}`;
}

/** The headline metric's number in a run's record as the brief's first line (`headlineWords`); null when the duty has none or the run has no value. */
function headlineOf(metrics: readonly DutyMetric[], record: Pick<DutyRunRecord, "metrics">): { key: string; words: string } | null {
  const lead = headlineMetric(verdictMetrics(metrics));
  const value = lead && record.metrics[lead.key]?.value;
  return lead && typeof value === "number" ? { key: lead.key, words: headlineWords(lead, value) } : null;
}

/** Every flagged item of a run, one raw line each, for its detail file. */
const flaggedSection = (flagged: readonly FlaggedSlice[]): string =>
  flagged.length ? `### Flagged (${flagged.length})\n${flagged.map(slice => `- ${slice.kind}${slice.item ? ` ${slice.item}` : ""}: ${slice.excerpt}`).join("\n")}` : "";

/** The check-in duty's cadence in minutes: `{ kind: every, minutes }` with a whole number the check-in setting takes. */
function checkInMinutes(value: unknown): number {
  const minutes = typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "every" ? (value as { minutes?: unknown }).minutes : undefined;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < CHECK_IN_MIN_MINUTES) {
    throw new Error(`The check-in runs every N whole minutes, ${CHECK_IN_MIN_MINUTES} or more.`);
  }
  return minutes;
}

/**
 * Runs each chat's due duties on the server: a skip policy on overlap (a duty with a run going starts no other, and each slot it holds up while measuring gets a skipped record), one catch-up for a daily slot
 * missed by at most CATCH_UP_MS, the precheck with the file contract and its timeout, the measure against the targets, and then one duty job
 * per run with the precheck as context (src/chat-duty-job.ts), met or missed. One job per duty per slot: a run whose slot already has a job
 * starts none, and while the duty's last job or an older one woken again (`olderLive`) still works a run measures but starts no job and says so in its summary, unless that job is stuck past
 * `stuckAfterMs` of its duty's schedule, which the run replaces. The run that starts a job retires the
 * last one: it leaves the registry at once and its archive is queued, so a slow daemon never holds up the start. A precheck that errors ERROR_RUNS_TARGET times in a row or more keeps running on schedule, and each such run's job is told the streak and to fix it. The check-in duty's
 * schedule and precheck live on the chat server, which hands each run here (`checkIn`); its card reads and edits the chat's check-in setting.
 */
export class Duties {
  /** The run going per `<chatId>/<dutyId>`; a second start shares it. */
  private readonly running = new Map<string, Promise<CheckInStart | void>>();
  /** What each standing duty run going now does, with its start time, for the record of a slot it holds up. */
  private readonly steps = new Map<string, { at: number; step: "reading the catalog" | "measuring" | "waiting for a working slot" | "starting its job" }>();
  /** Duty jobs whose archive `stopEnded` queued, so each is queued once. */
  private readonly stopped = new Set<string>();
  /** The last board each chat's watch showed, to find the fix steps a change closed (`boardChanged`). */
  private readonly boards = new Map<string, ChatBoard>();
  /** Each ended last job's after-job measure and then its archive (`stopEnded`), kept off the tick so a slow precheck holds up no due duty. */
  private readonly ending = new Set<Promise<void>>();
  /** The push check going per `<chatId>/<dutyId>`, kept off the scan so a slow daemon read holds up no due duty. */
  private readonly pushes = new Map<string, Promise<void>>();
  /** The job starts going (`startJob`), which a hand-over waits for before its fence (`quiesce`). */
  private readonly starting = new Set<Promise<unknown>>();
  /**
   * The after-job measure and archive going per `<chatId>/<dutyId>` (`endJob`). A push of the duty waits for it and judges on its result, so
   * a duty has one check in flight: on 10-18 at 15:55:56Z a push run of chat-057a's Chat reopen read its last run's stale miss, measured
   * beside that run's after-job measure and started a job that ran the reopen check a second time (20261018-1556).
   */
  private readonly afters = new Map<string, Promise<void>>();
  /** The fresh reading going per `<chatId>/<dutyId>` (`measureNow`), which a second ask shares, since both would write its precheck files. */
  private readonly measures = new Map<string, Promise<DutyRunRecord | null>>();
  /** Each job's cut as read from its transcript (`cutOf`), once per job. */
  private readonly cuts = new Map<string, Promise<DutyCut | null>>();
  /** The cut runs this process started a rerun of, by `<chatId>/<dutyId>@<at>`, for a rerun that ends with no record (`rerunCut`). */
  private readonly reran = new Set<string>();
  /**
   * The host-back rerun going per box (`rerunHostBack`), so a box that wakes gets its waiting reruns one at a time. At 02:55Z on 11-09 the
   * owner's MacBook Pro woke with swap at 22.5 of 23.5 GB, five duty reruns measured it within 4 min beside three board wakes, its 1 min load
   * read 680 on 12 cores and 5180 answered in about 72 s.
   */
  private readonly hostBack = new Map<string, Promise<void>>();
  private readonly timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;
  private ticking: Promise<void> | undefined;
  /** The update whose hold `updateRunning` logged last. */
  private heldFor: string | undefined;

  constructor(readonly store: DutyStore, private readonly host: DutyHost) {
    this.now = host.now ?? Date.now;
    const tickMs = host.tickMs ?? DUTY_TICK_MS;
    if (tickMs > 0) {
      this.timer = everyOutsideTakeover(() => { void this.tick(); }, tickMs);
      this.timer.unref();
    }
  }

  private log(line: string): void { this.host.log?.(line); }

  /** The update that holds every job stop now (`DutyHost.updating`), logged once per update; null when none runs or it cannot be read. */
  private async updateRunning(): Promise<PrimeUpdate | null> {
    const update = await this.host.updating?.().catch(() => null) ?? null;
    if (update && this.heldFor !== update.requestId) this.log(`duty jobs: Prime update ${update.requestId} is ${update.phase}; no duty job stops until it ends`);
    this.heldFor = update?.requestId;
    return update;
  }

  /**
   * One wake: every duty of every chat that is due starts, and a daily slot too late to run is recorded as skipped. Due duties start first for
   * every chat, and the push checks run beside the scan (`pushes`), since a push check waits on the daemon: from the 3c50a84 release at 05:27Z
   * on 10-18 the scan pushed Crawler VP's red duties one at a time first, jobs.working took 37 s and fixLive 18 s and more under load, the
   * chat server restarted every 3 to 9 min for releases, and no scan reached Whole system's 05:49Z slot.
   */
  tick(): Promise<void> {
    const scan = this.ticking ??= this.scan().catch(error => this.log(`duties: tick: ${message(error)}`)).finally(() => { this.ticking = undefined; });
    return scan.then(async () => { await Promise.all([...this.ending, ...this.pushes.values()]); });
  }

  private async scan(): Promise<void> {
    const chats: string[] = [];
    const gone: string[] = [];
    const idle: { chatId: string; duty: Duty }[] = [];
    for (const chatId of await this.store.chats()) {
      if (!(await this.host.isChat(chatId))) { gone.push(chatId); continue; }
      chats.push(chatId);
      await this.resume(chatId);
      for (const duty of await this.store.list(chatId)) {
        const due = dutyDue(duty, this.now());
        // An after-job measure runs the duty's precheck, so a due run waits for it instead of calling the same routes beside it.
        if (due.kind === "run" && this.afters.has(`${chatId}/${duty.id}`)) continue;
        if (due.kind === "skip") await this.skip(chatId, duty, due.slot);
        else if (due.kind === "run" && !this.start(chatId, duty.id, due.trigger, due.slot)) await this.skipBusy(chatId, duty, due.slot);
        else if (due.kind === "no" && duty.status === "active") idle.push({ chatId, duty });
      }
    }
    for (const chatId of chats) {
      if (this.boards.has(chatId)) continue;
      const board = await this.host.board?.(chatId).catch(() => null);
      if (board && !this.boards.has(chatId)) this.boards.set(chatId, board);
    }
    const contexts = new Map<string, Promise<PushContext>>();
    for (const { chatId, duty } of idle) {
      const key = `${chatId}/${duty.id}`;
      if (this.pushes.has(key)) continue;
      const pushContext = () => {
        let context = contexts.get(chatId);
        if (!context) {
          context = Promise.all([this.store.runs(chatId), this.host.checkIn?.view(chatId).catch(() => null)])
            .then(([runs, checkIn]) => ({ runs, everyMs: checkIn?.everyMs ?? CHECK_IN_MS }));
          contexts.set(chatId, context);
        }
        return context;
      };
      const task = this.push(chatId, duty, pushContext).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${duty.id}: push check: ${message(error)}`))
        .finally(() => { this.pushes.delete(key); });
      this.pushes.set(key, task);
    }
    const runs = new Map<string, DutyRunRecord[]>();
    for (const chatId of chats) runs.set(chatId, await this.store.runs(chatId));
    const update = await this.updateRunning();
    if (!update) await this.stopEnded(runs);
    await this.rerunCut(runs);
    await this.rerunHostBack(runs);
    if (!update) await this.retireGone(gone);
  }

  /**
   * Starts a push run of a red standing duty that is not due (`pushMisses`) when no job is at work on it: its last duty job has ended or sent
   * its report (`reportedFree`), no older job of the duty works again (`olderLive`), and no open fix step linked to a missed metric has a live job (`dutyFixes`). A job that cannot be read counts
   * as ended, so the push run's own start records why it failed. The push run is an ordinary run that leaves the schedule where it was. An ended job whose run has no after-job
   * measure yet gets that measure first (`endJob`, shared with the scan), and the push judges on it, so no push measures beside it.
   */
  private async push(chatId: string, duty: Duty, context: () => Promise<PushContext>): Promise<void> {
    const key = `${chatId}/${duty.id}`;
    if (this.running.has(key)) return;
    const { runs, everyMs } = await context();
    const counted = verdictKeys(duty.metrics);
    let own = runs.filter(run => run.duty === duty.id);
    if (!pushMisses(own, counted, everyMs, this.now()) && agedOut(own, counted, this.now()) === undefined) return;
    const lastRun = own.find((run): run is DutyRunRecord & { job: DutyJobRef } => run.job !== undefined);
    const newestWorks = !!lastRun && await this.host.jobs.working(lastRun.job).catch(() => false) && !(await this.reportedFree(chatId, lastRun.job));
    const live = newestWorks && lastRun ? lastRun.job : lastRun ? await this.olderLive(chatId, own, lastRun.job, duty.schedule) : null;
    const working = live !== null;
    // A working job takes the push run's findings (`handOff`), so it gets one when its duty's last measure flagged items to hand off; a held one
    // gets the push run as a read (`pushesBeside`).
    if (live && !(await this.pushesBeside(own, live))) return;
    // A cut job still reads the duty: the push run records its read beside the job while pi-pool holds the job's tree in its line
    // (`IN_POOL_LINE` in `previous`), and replaces it once no line holds it. Until 11-07 a cut run waiting for its rerun (`rerunCut`) got no push
    // run at all: d4's verify job of 17:55Z on 11-05 was cut at 17:55:51Z, pi-pool did not admit its tree again, and no run read d4 until the
    // 16:30Z schedule run of 11-06; that run's job was cut at 16:35Z, and none read it again until its rerun at 03:38Z on 11-07.
    // The last job has ended, so its after-job measure is the duty's check now: the push judges on its result instead of measuring beside it.
    if (!working && (lastRun && !lastRun.after || this.afters.has(key))) {
      await (this.afters.get(key) ?? (lastRun && !this.stopped.has(lastRun.job.id) ? this.endJob(chatId, lastRun) : undefined));
      own = (await this.store.runs(chatId)).filter(run => run.duty === duty.id);
    }
    // A duty red only on windowed counts whose events have all left their windows gets its push run whatever fix or hold it has (`agedOut`).
    const aged = agedOut(own, counted, this.now());
    if (aged !== undefined) {
      if (this.afters.has(key)) return;
      if (this.start(chatId, duty.id, "push", this.now())) this.log(`duty ${chatId.slice(0, 8)}/${duty.id}: red only on windowed counts whose newest event ` +
        `left its window at ${new Date(aged).toISOString()}; a push run reads it again`);
      return;
    }
    const misses = pushMisses(own, counted, everyMs, this.now());
    if (!misses) return;
    const board = await this.host.board?.(chatId).catch(() => null) ?? null;
    const fixes = await this.fixesOn(board, chatId, duty.id, misses, [], duty.boardGoal);
    const parts = readsParts(own, counted);
    if (!parts && Object.values(fixes).some(fix => fix.live)) return;
    // A miss whose fix step waits on the owner's open For you todo (`hold`) owes no fix job, as d9 reads it, so a push run for it starts a job
    // with nothing to do. From 10-24 19:30Z to 02:08Z on 10-25 vent's d1 got 14 push runs, each with a job, while p79 waited on t15, and SEO
    // guy's d2 got one every 2 h while p101 waited on t30. The duty's own schedule still measures it, and a push comes back once the todo closes.
    // A fix step an owner correction parks (`ownerHold`) holds the same way: on 11-20 api portal vp's d2 got a push run with a job every 15 min
    // from 10:35Z, each calling about 250 portal routes, while c230 parked p217, p218 and p219 until the owner picks a proxy.
    if (!parts && misses.length && misses.every(miss => fixes[miss]?.hold !== undefined)) return;
    if (this.afters.has(key)) return;
    if (this.start(chatId, duty.id, "push", this.now())) this.log(`duty ${chatId.slice(0, 8)}/${duty.id}: ${misses.length ? `red on ${misses.join(", ")} with no job at work on it`
      : "met with parts that can fall behind, unread for the check-in interval"}; a push run starts`);
  }

  /**
   * Retires the duty jobs that still work for a chat that left the chat list, such as one the owner archived. Its duties stop with the chat,
   * so its check-in job must stop too: on 10-17 the check-in job of "TikTok listing drops" (01a143d5) started at 19:57:49Z, the chat was archived
   * a minute later, and the job kept working on it, got 404 "This thread is not a chat" from job-steer and started a new job for the archived chat.
   * Only a run from the last STUCK_MAX_MS can have a job at work, so an old archived chat costs one file read per tick and no daemon call.
   */
  private async retireGone(gone: readonly string[]): Promise<void> {
    const since = this.now() - STUCK_MAX_MS;
    for (const chatId of gone) {
      const seen = new Set<string>();
      for (const run of await this.store.runs(chatId)) {
        if (run.at < since) break;
        if (!run.job || seen.has(run.duty)) continue;
        seen.add(run.duty);
        if (this.stopped.has(run.job.id)) continue;
        const job = run.job;
        const working = await this.host.jobs.working(job).catch(() => false);
        if (!working) continue;
        this.stopped.add(job.id);
        await this.host.jobs.retire(job).then(() => this.log(`duty job ${job.name}: its chat left the chat list; retired it`))
          .catch(error => this.log(`duty job ${job.name}: retire after its chat left the chat list: ${message(error)}`));
      }
    }
  }

  /**
   * Measures each duty's last job's run again once that job's turn has ended (`measureAfter`), then archives the job instead of at the next
   * run; and archives any older duty job still up. A run's verdict is read after its own fixes this way (chat 01a1164b 10-15: a check-in counted
   * loose_goals as a miss after its job gave p447 a step). The measure and archive run off the tick, since a precheck may take up to its
   * timeout (120 s by default; SEO new-articles took 74 s on 10-15). The archive matters because an ended job kept its
   * worker and Python kernel until then (10-13 00:10 KST: 6 ended duty jobs held 1.9 GB on a 32 GB Mac with 30.4 of 30.7 GB swap used, and a
   * daemon gate pause kept the 22:15 to 22:33 check-in jobs 88 to 102 min). An older job is one a later run retired whose archive did not stop it:
   * "local dev servers ops guy (+observability) 22:24" of 10-10 was still loaded on 10-13 after its file said archived. A duty with a run going
   * keeps its last job for that run. Each job is queued once; an agent message resumes it.
   */
  private async stopEnded(runsByChat: ReadonlyMap<string, readonly DutyRunRecord[]>): Promise<void> {
    const jobs = this.host.jobs;
    if (!jobs.ended || !jobs.stop) return;
    const stop = jobs.stop.bind(jobs);
    const last = new Map<string, { chatId: string; run: DutyRunRecord & { job: DutyJobRef } }>();
    const older = new Map<string, DutyJobRef>();
    for (const [chatId, runs] of runsByChat) {
      const seen = new Set<string>();
      for (const run of runs) {
        if (!run.job) continue;
        const newest = !seen.has(run.duty);
        seen.add(run.duty);
        if (this.stopped.has(run.job.id)) continue;
        if (!newest) older.set(run.job.id, run.job);
        else if (!this.running.has(`${chatId}/${run.duty}`)) last.set(run.job.id, { chatId, run: run as DutyRunRecord & { job: DutyJobRef } });
      }
    }
    for (const id of last.keys()) older.delete(id);
    for (const job of await jobs.ended([...last.values()].map(entry => entry.run.job), [...older.values()])) {
      if (this.stopped.has(job.id)) continue;
      const ended = last.get(job.id);
      if (ended) { void this.endJob(ended.chatId, ended.run); continue; }
      this.stopped.add(job.id);
      await stop(job);
      this.log(`duty job ${job.name}: an older job still up; queued its archive`);
    }
  }

  /**
   * Measures an ended last job's run again and then queues the job's archive, once per duty at a time: the scan (`stopEnded`) and a push of
   * the same duty share one measure. A run of the duty going now is this job's measure (`launch` writes it as the after-job measure), so the
   * measure waits for it and runs only when the run left none. A job that ended cut did no work, so its run records the cut (`cutOf`) in place
   * of the measure and reruns (`rerunCut`). A job cut on a pi-pool slot wait (`DutyCut.slotAt`) is kept instead, and `rerunCut` continues it
   * once pi-pool admits its tree: on 11-09 the d4 job "wiki dream AI harness developer environment 19:06" got a 10:14:30Z slot at 10:07:33Z,
   * the idle unload stopped it at 10:11:14Z, this archive followed at 10:11:20Z, and the rerun's new job started at 10:18:39Z, while its 11
   * pages counted from 10:12Z. In the 7 days to 11-09 10:30Z this archive ended 372 duty jobs cut on a slot wait, 109 with no reply past
   * their brief, and the 190 reruns among them started a median 52 min after the slot (~/work/d4-slot-wait-archive-1109).
   */
  private endJob(chatId: string, run: DutyRunRecord & { job: DutyJobRef }): Promise<void> {
    const key = `${chatId}/${run.duty}`;
    const going = this.afters.get(key);
    if (going) return going;
    this.stopped.add(run.job.id);
    const jobs = this.host.jobs;
    const task = (async () => {
      const runGoing = this.running.get(key);
      if (runGoing) await runGoing;
      const measured = run.after !== undefined || runGoing && (await this.store.runs(chatId)).find(entry => entry.duty === run.duty && entry.at === run.at)?.after;
      const cut = measured ? null : await this.cutOf(chatId, run);
      if (!measured && !cut) await this.measureAfter(chatId, run);
      if (!jobs.stop) return;
      if (cut?.slotAt !== undefined && jobs.resume) {
        this.log(`duty job ${run.job.name}: kept for its pi-pool slot at ${new Date(cut.slotAt).toISOString()}; it continues once pi-pool admits its tree`);
        return;
      }
      // A Wiki dream job stays up to take later pages until it is idle DREAM_KEEP_IDLE_MS; a later scan archives it then.
      if (!cut && await this.keepsIdle(run.job, run.at)) { this.stopped.delete(run.job.id); return; }
      // The measure can take minutes, and the job's tree can wake meanwhile, so it is read again right before the stop; a held stop is tried at a later scan.
      const still = !jobs.ended || (await jobs.ended([], [run.job])).some(job => job.id === run.job.id);
      if (!still || await this.updateRunning()) { this.stopped.delete(run.job.id); return; }
      await jobs.stop(run.job);
      this.log(`duty job ${run.job.name}: its turn ended; queued its archive`);
    })()
      .catch(error => this.log(`duty job ${run.job.name}: after its turn ended: ${message(error)}`))
      .finally(() => { this.afters.delete(key); this.ending.delete(task); });
    this.afters.set(key, task);
    this.ending.add(task);
    return task;
  }

  /**
   * The cut of a run's job: the record's, else its transcript's (`DutyJobHost.cut`), read once per job, written into the record and logged as
   * cut, the line a measure of the run would have logged as "after its job". A run the old code measured after its cut job counts too.
   */
  private async cutOf(chatId: string, run: DutyRunRecord & { job: DutyJobRef }): Promise<DutyCut | null> {
    if (run.cut) return run.cut;
    let read = this.cuts.get(run.job.id);
    if (!read) {
      const jobs = this.host.jobs;
      read = (async () => {
        const cut = await jobs.cut?.(run.job).catch(error => { this.log(`duty job ${run.job.name}: read its transcript: ${message(error)}`); return null; }) ?? null;
        if (!cut) return null;
        await this.store.updateRun(chatId, run.duty, run.at, record => { record.cut ??= cut; });
        const slot = cut.slotAt === undefined ? "" : `, pi-pool slot ${new Date(cut.slotAt).toISOString()}`;
        this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: cut, its job ${run.job.name} ended on a failed model call at ${new Date(cut.at).toISOString()}${slot}` +
          ` (${cut.error}); ${cutReruns(run, cut) ? "it reruns once pi-pool admits its tree" : "a rerun cut by no transient failure is not run again"}`);
        return cut;
      })();
      this.cuts.set(run.job.id, read);
    }
    return read;
  }

  /**
   * Reruns each cut run once. A duty's run to look at is its newest run that started a job, after that job ended (the run has an after-job
   * measure or a cut). It reruns when its job ended cut (`cutOf`), the run is no rerun or its cut is transient (`cutReruns`), so a rerun cut
   * on a lost connection or a token hook with no token reruns again until a model call gets through, no rerun names it (`rerunOf`), no run of the
   * duty goes now, the duty is active, the slot pi-pool gave the cut job comes within POOL_LEAD_MS (`DutyCut.slotAt`), and pi-pool admits the cut job's tree
   * or its next cell comes within that lead (`poolAdmits`; a duty job is the root of its tree), asked WAIT_READ_TREES trees at a time. `who` reserves nothing, so without the slot
   * every cut tree read as admitted the moment one account freed: at 14:40:07Z on 10-19 claude-virev4 came back, 40 cut runs reran in that
   * tick, and each rerun's job met a new slot wait by 14:48Z. The slots pi-pool hands out spread the reruns the way it spreads the jobs. A newer run that started a job becomes the run to look at, so a cut run whose duty ran again first, like
   * a wiki dream push run 15 min later, gets no rerun. The rerun is a run with the trigger "rerun" and `rerunOf`, and the check-in's goes
   * through the chat server's check-in lane. On 10-19 every check-in of "Twitch gaps" (01a151ca) from 02:33Z to 05:34Z got "this session waits
   * for its slot" as its job's first reply and read as missed after its job, and its next check-in with a working job ran at 06:04Z.
   */
  private async rerunCut(runsByChat: ReadonlyMap<string, readonly DutyRunRecord[]>): Promise<void> {
    const found: { chatId: string; run: DutyRunRecord & { job: DutyJobRef }; cut: DutyCut }[] = [];
    for (const [chatId, runs] of runsByChat) {
      const seen = new Set<string>();
      for (const run of runs) {
        if (!run.job || seen.has(run.duty)) continue;
        seen.add(run.duty);
        const key = `${chatId}/${run.duty}`;
        if ((!run.cut && !run.after) || this.running.has(key) || this.afters.has(key) || this.reran.has(`${key}@${run.at}`) ||
          runs.some(other => other.duty === run.duty && other.rerunOf === run.at)) continue;
        const ended = run as DutyRunRecord & { job: DutyJobRef };
        const cut = await this.cutOf(chatId, ended);
        if (cut && cutReruns(run, cut) && !(cut.slotAt !== undefined && cut.slotAt > this.now() + POOL_LEAD_MS) && await this.dutyActive(chatId, run.duty)) found.push({ chatId, run: ended, cut });
      }
    }
    const admits = this.host.poolAdmits;
    const admitted = ({ run, cut: { provider } }: (typeof found)[number]): Promise<boolean> =>
      provider !== undefined && admits && (pooledProviders as readonly string[]).includes(provider) ? admits(run.job.id, provider).catch(() => false) : Promise.resolve(true);
    for (let from = 0; from < found.length; from += WAIT_READ_TREES) {
      const part = found.slice(from, from + WAIT_READ_TREES);
      const open = await Promise.all(part.map(admitted));
      for (const [index, { chatId, run, cut }] of part.entries()) {
        if (!open[index]) continue;
        if (cut.slotAt !== undefined && this.host.jobs.resume) this.continueKept(chatId, run);
        else this.rerun(chatId, run);
      }
    }
  }

  private rerun(chatId: string, run: DutyRunRecord & { job: DutyJobRef }): void {
    this.reran.add(`${chatId}/${run.duty}@${run.at}`);
    this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: pi-pool admits the tree of ${run.job.name}, so its cut run of ${new Date(run.at).toISOString()} reruns`);
    if (run.duty !== CHECK_IN_DUTY_ID) this.start(chatId, run.duty, "rerun", null, run.at);
    else void this.host.checkIn?.run(chatId, "rerun", run.at).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: rerun: ${message(error)}`));
  }

  /**
   * Continues the job `endJob` kept for its pi-pool slot, once pi-pool admits its tree, so the job takes the slot pi-pool gave it and the run
   * reads as working again (its cut cleared). Its brief's precheck is as old as the wait, so a standing duty's precheck runs again first, as an
   * after-mode measure that keeps no state, and the continue names its findings (`continueWords`). On 11-15 d4's job "fixes reach prod
   * Prospect feature bro 11-15 07:25" got its brief at 22:25Z on 11-14, was kept for its slot, and continued at 09:26Z on 11-15 on that
   * brief, so it told the release owner staging 15059c1de2 was promotable and fix 7a1377ef7b had waited 33.8 h, though promote 31 had moved
   * main past both at 05:13Z. It goes beside the scan like an after-job measure (`afters`), so a run of the duty waits for it. A job that is
   * gone or archived, such as one an older release archived, gets no continue, and its run reruns with a new job.
   */
  private continueKept(chatId: string, run: DutyRunRecord & { job: DutyJobRef }): void {
    const key = `${chatId}/${run.duty}`;
    const resume = this.host.jobs.resume!;
    const task = (async () => {
      const words = await this.continueWords(chatId, run);
      const resumed = await resume.call(this.host.jobs, run.job, words).catch(error => { this.log(`duty job ${run.job.name}: continue: ${message(error)}`); return false; });
      this.afters.delete(key);
      if (!resumed) { this.rerun(chatId, run); return; }
      await this.store.updateRun(chatId, run.duty, run.at, record => { delete record.cut; });
      this.cuts.delete(run.job.id);
      this.stopped.delete(run.job.id);
      this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: pi-pool admits the tree of ${run.job.name}, so the job continues at its slot`);
    })()
      .catch(error => this.log(`duty job ${run.job.name}: continue at its slot: ${message(error)}`))
      .finally(() => { this.afters.delete(key); this.ending.delete(task); });
    this.afters.set(key, task);
    this.ending.add(task);
  }

  /** The continue of a kept job: how old its brief's findings are, and a standing duty's findings from a precheck run again now. */
  private async continueWords(chatId: string, run: DutyRunRecord & { job: DutyJobRef }): Promise<string> {
    const at = this.now();
    const old = `continue\n\nYour brief's findings are from ${new Date(run.at).toISOString().slice(0, 16)}Z, ${((at - run.at) / 3_600_000).toFixed(1)} h ago, so they may be out of date.`;
    const duty = run.duty === CHECK_IN_DUTY_ID ? undefined : (await this.store.list(chatId)).find(entry => entry.id === run.duty);
    if (!duty) return `${old} Read the live state behind each item before you act on it or message anyone about it.`;
    try {
      const dir = this.store.chatDir(chatId);
      const name = `${run.duty}-${runStamp(at)}-continue`;
      const lastRuns = (await this.store.runs(chatId)).filter(entry => entry.duty === run.duty && entry.verdict !== "skipped").slice(0, 10);
      const output = await this.precheck(chatId, duty, dir, join(dir, `${name}.json`), lastRuns, "after");
      const judged = judge(duty.metrics, output, { now: at, runs: lastRuns });
      const file = await this.writeDetail(chatId, name, [`# ${duty.name} precheck of ${new Date(at).toISOString()}, run again for the continue of ${run.job.name}`,
        `Measured against the targets: ${judged.summary}.`, `The full precheck output is ${join(dir, `${name}.json`)}.`, flaggedSection(output.flagged ?? [])]);
      return `${old} The server ran the precheck again now: ${judged.summary}. Its findings are in ${file}. Work only from those findings: drop each item of ` +
        "your brief they no longer flag, and message nobody about it.";
    } catch (error) {
      return `${old} Running the precheck again failed (${message(error).slice(0, 300)}), so read the live state behind each item before you act on it or ` +
        "message anyone about it.";
    }
  }

  /**
   * Reruns a standing duty whose newest run waited on a box Tailscale read offline (`DutyRunRecord.hostAway`, or its after-job measure's) at
   * the first tick that box reads online (`DutyHost.hostOnline`), once per such run. The rerun is a run with the trigger "host-back" and
   * `rerunOf`, and it leaves the schedule where it was. The owner's MacBook Pro sleeps through most morning slots: d1 and d2 of the
   * metal-management chat went from 10-23 to 10-26 with no Mac reading, though Tailscale saw the Mac online on some of those days. A rerun
   * that finds the box offline again waits again, and the precheck flags a box only when Tailscale reads it offline, so a box that is online
   * but fails its read gets one rerun and a source error, never a rerun each tick. A check-in whose newest run held steps on an offline box
   * (`host_held`) reruns the same way, so the jobs that box stopped are read, steered or restarted at once: on 10-29 sep launch!!'s p133 and
   * p137 sat on failed jobs on the sleeping Mac. A box's reruns go one at a time (`hostBack`): the next starts at the first tick after the
   * one before has measured and started its job.
   */
  private async rerunHostBack(runsByChat: ReadonlyMap<string, readonly DutyRunRecord[]>): Promise<void> {
    const online = this.host.hostOnline;
    if (!online) return;
    const reads = new Map<string, Promise<boolean>>();
    for (const [chatId, runs] of runsByChat) {
      const seen = new Set<string>();
      for (const run of runs) {
        if (run.verdict === "skipped" || seen.has(run.duty)) continue;
        seen.add(run.duty);
        const checkIn = run.duty === CHECK_IN_DUTY_ID;
        const host = checkIn ? run.flagged?.find(slice => slice.kind === "host_held" && slice.host)?.host : run.after ? run.after.hostAway : run.hostAway;
        const key = `${chatId}/${run.duty}`;
        if (!host || this.hostBack.has(host) || this.running.has(key) || this.afters.has(key) || this.reran.has(`${key}@${run.at}`)) continue;
        let read = reads.get(host);
        if (!read) { read = online(host).catch(() => false); reads.set(host, read); }
        if (!(await read) || !(await this.dutyActive(chatId, run.duty))) continue;
        this.reran.add(`${key}@${run.at}`);
        this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: ${host} is back online, so its run of ${new Date(run.at).toISOString()} that waited on it reruns`);
        const going = checkIn
          ? this.host.checkIn?.run(chatId, "host-back", run.at).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: host-back rerun: ${message(error)}`))
          : this.start(chatId, run.duty, "host-back", null, run.at) ? this.running.get(key) : undefined;
        if (!going) continue;
        const turn = going.then(() => {}, () => {}).finally(() => { if (this.hostBack.get(host) === turn) this.hostBack.delete(host); });
        this.hostBack.set(host, turn);
      }
    }
  }

  /** Whether the duty runs on its own now: a standing duty that is active, or the check-in of a chat whose check-in is not paused. */
  private async dutyActive(chatId: string, dutyId: string): Promise<boolean> {
    if (dutyId === CHECK_IN_DUTY_ID) {
      const view = await this.host.checkIn?.view(chatId).catch(() => null) ?? null;
      return view !== null && !view.paused;
    }
    return (await this.store.list(chatId)).some(duty => duty.id === dutyId && duty.status === "active");
  }

  private async fixesOn(board: ChatBoard | null, chatId: string, dutyId: string, metrics: readonly string[], flagged: readonly FlaggedSlice[] = [], goal?: string): Promise<Record<string, FixLink>> {
    const live = this.host.fixLive;
    const read = this.host.board;
    const todos = board && read ? (await withBoardLinks(board, chatId, read, await this.host.chats?.().catch(() => []) ?? [])).todos : board?.todos ?? [];
    const held = (item: PlanItem) => ownerHold(item, todos);
    return dutyFixes(board, dutyId, metrics, item => live ? live(chatId, item).catch(() => false) : Promise.resolve(false), flagged, goal, held);
  }

  /**
   * Fills a missed run's `fixes` from the board, and returns its miss streaks with them (`metricStreaks`, from `previous` newest first). The duty's
   * own goal (`goal`, its `boardGoal`) is no fix, as in the push: on 10-20 the 20:05 KST d4 run's brief named p200 as wiki_problems' fix step, so
   * its job set a hold job on the goal that the push ignores.
   */
  private async missesOf(chatId: string, record: DutyRunRecord, previous: readonly DutyRunRecord[], metrics: readonly DutyMetric[], goal?: string): Promise<MetricStreak[]> {
    if (record.verdict !== "missed") return [];
    const counted = verdictKeys(metrics);
    const board = this.host.board ? await this.host.board(chatId).catch(error => { this.log(`duty ${chatId.slice(0, 8)}/${record.duty}: read the board: ${message(error)}`); return null; }) : null;
    const fixes = await this.fixesOn(board, chatId, record.duty, missedKeys(record).filter(key => counted.has(key)), record.flagged, goal);
    if (Object.keys(fixes).length) record.fixes = fixes;
    const streaks = metricStreaks([record, ...previous]).filter(streak => counted.has(streak.key));
    const noted = record.trigger === "verify" && record.duty !== CHECK_IN_DUTY_ID ? verifyNoteOps(board, streaks, record.at) : [];
    if (noted.length && this.host.applyBoard) {
      const steps = noted.map(op => "id" in op ? op.id : "").join(", ");
      await this.host.applyBoard(chatId, latest => verifyNoteOps(latest, streaks, record.at))
        .then(() => this.log(`duty ${chatId.slice(0, 8)}/${record.duty}: its verify run still misses; ${steps} stay done with the reading in their notes`))
        .catch(error => this.log(`duty ${chatId.slice(0, 8)}/${record.duty}: note ${steps}: ${message(error)}`));
    }
    return streaks;
  }

  /**
   * A change to a chat's board, from its watch: each active duty with a fix step that closed in it (`closedFixes`) starts one verify run, so the
   * land is measured at once instead of at the next slot. A paused duty or a paused check-in starts none: on 11-23 at 22:46:32Z Crawler VP's
   * paused d1, d2, d9 and d10 ran verify runs, and their 4 jobs worked until 05:01Z. The first board seen for a chat only sets the base.
   */
  async boardChanged(chatId: string, board: ChatBoard): Promise<void> {
    const before = this.boards.get(chatId);
    this.boards.set(chatId, board);
    if (!before) return;
    const closed = closedFixes(before, board);
    for (const dutyId of new Set(closed.map(fix => fix.duty))) {
      const steps = closed.filter(fix => fix.duty === dutyId).map(fix => fix.step).join(", ");
      if (!(await this.dutyActive(chatId, dutyId))) {
        this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: fix ${steps} closed; the duty is paused or gone, so no verify run starts`);
        continue;
      }
      if (dutyId === CHECK_IN_DUTY_ID) {
        this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: fix ${steps} closed; a verify run starts`);
        void this.host.checkIn?.run(chatId, "verify").catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: verify: ${message(error)}`));
        continue;
      }
      const own = (await this.store.runs(chatId)).filter(run => run.duty === dutyId);
      const until = closedUntil(own, closed.filter(fix => fix.duty === dutyId).map(fix => fix.metric), this.now());
      if (until !== undefined) {
        this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: fix ${steps} closed on a window that rolls over at ${new Date(until).toISOString()}; the push then measures it`);
        continue;
      }
      const started = this.start(chatId, dutyId, "verify", null);
      this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: fix ${steps} closed; ${started ? "a verify run starts" : "a run is going, so no verify run starts"}`);
    }
  }

  /**
   * Writes a run's after-job measure into its record (`after`), so `effectiveRun` reads the run's verdict once its job's fixes are in. The check-in
   * is measured by the chat server (`CheckInDutyHost.measure`); a standing duty reruns its precheck once with the file contract, keeping no state.
   * A precheck that fails gives an error measure; a check-in the server cannot read yet gives none.
   */
  private async measureAfter(chatId: string, run: DutyRunRecord): Promise<void> {
    const after = await this.afterMeasure(chatId, run.duty)
      .catch((error): AfterMeasure => ({ at: this.now(), verdict: "error", metrics: {}, summary: `the after-job measure failed: ${message(error).slice(0, 300)}` }));
    if (!after) return;
    await this.store.updateRun(chatId, run.duty, run.at, record => { record.after = after; });
    this.log(`duty ${chatId.slice(0, 8)}/${run.duty}: after its job, ${after.verdict}, ${after.summary}`);
    await this.writeReadings(chatId, run.duty, after);
  }

  /** Writes a measured run's values into the goals they measure (`goalReadingOps`), so the board and the next check-in read the newest number. */
  private async writeReadings(chatId: string, dutyId: string, run: Pick<DutyRunRecord, "at" | "verdict" | "metrics" | "parts" | "readings">): Promise<void> {
    if (!this.host.applyBoard || (run.verdict !== "met" && run.verdict !== "missed")) return;
    const duty = dutyId === CHECK_IN_DUTY_ID ? undefined : (await this.store.list(chatId)).find(entry => entry.id === dutyId);
    const units = Object.fromEntries([...duty?.metrics ?? [], ...duty?.readings ?? []].map(metric => [metric.key, metric.unit]));
    await this.host.applyBoard(chatId, board => goalReadingOps(board, dutyId, run.at, { ...run.parts, ...run.metrics }, units, run.readings))
      .catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: write its goal readings: ${message(error)}`));
  }

  private async afterMeasure(chatId: string, dutyId: string): Promise<AfterMeasure | null> {
    const at = this.now();
    if (dutyId === CHECK_IN_DUTY_ID) {
      const output = await this.host.checkIn?.measure?.(chatId);
      return output ? { at, ...judge(CHECK_IN_DUTY.metrics, output) } : null;
    }
    const duty = (await this.store.list(chatId)).find(entry => entry.id === dutyId);
    if (!duty) return null;
    const lastRuns = (await this.store.runs(chatId)).filter(run => run.duty === dutyId && run.verdict !== "skipped").slice(0, 10);
    const dir = this.store.chatDir(chatId);
    const output = await this.precheck(chatId, duty, dir, join(dir, `${dutyId}.after.json`), lastRuns, "after");
    const readings = outputReadings(duty.readings, output);
    const hostAway = hostAwayOf(output);
    return { at, ...judge(duty.metrics, output, { now: at, runs: lastRuns }), ...readings ? { readings } : {}, ...hostAway ? { hostAway } : {} };
  }

  private async skip(chatId: string, duty: Duty, slot: number): Promise<void> {
    const at = this.now();
    await this.store.update(chatId, duties => { const found = duties.find(entry => entry.id === duty.id); if (found) { found.lastSlotAt = slot; found.lastSkippedAt = at; } });
    await this.store.appendRun(chatId, { duty: duty.id, at, slot, trigger: "schedule", ms: 0, verdict: "skipped", metrics: {},
      summary: `the ${new Date(slot).toTimeString().slice(0, 5)} run was missed by more than 6 h (machine asleep)` });
    this.log(`duty ${chatId.slice(0, 8)}/${duty.id}: skipped a slot missed by more than 6 h`);
  }

  /**
   * A slot that came while the duty's last run still goes; the next slot is one interval later. A run still reading the catalog has not taken
   * its slot yet: it takes this one or leaves it due. A run that has measured and is starting its job (or waiting for a working slot) already
   * has its record, so the slot only moves on and gets no skipped record: from 10-15 to 10-18 Whole system got 30 skipped records in 72 runs,
   * each a slot that came while one run's job start waited in the daemon for up to 2 h, and the duty read as failing for the wait. A run still
   * measuring gets a skipped record, so every slot keeps one (ops guy 10-12: a 19-minute measure left the 14:45Z slot with none).
   */
  private async skipBusy(chatId: string, duty: Duty, slot: number): Promise<void> {
    const at = this.now();
    const going = this.steps.get(`${chatId}/${duty.id}`);
    if (going?.step === "reading the catalog") return;
    if (going?.step === "starting its job" || going?.step === "waiting for a working slot") {
      await this.store.update(chatId, duties => {
        const found = duties.find(entry => entry.id === duty.id);
        if (!found) return;
        if (found.schedule.kind === "every") found.lastRunAt = at;
        else found.lastSlotAt = slot;
      });
      this.log(`duty ${chatId.slice(0, 8)}/${duty.id}: the run of ${new Date(going.at).toTimeString().slice(0, 5)} is still ${going.step}, so this slot starts no run`);
      return;
    }
    const summary = `${STILL_GOING} ${going?.step ?? "going"}${going ? ` (run of ${new Date(going.at).toTimeString().slice(0, 5)}, ${Math.round((at - going.at) / 1000)} s ago)` : ""}`;
    await this.store.update(chatId, duties => {
      const found = duties.find(entry => entry.id === duty.id);
      if (!found) return;
      found.lastSkippedAt = at;
      if (found.schedule.kind === "every") found.lastRunAt = at;
      else found.lastSlotAt = slot;
    });
    await this.store.appendRun(chatId, { duty: duty.id, at, slot, trigger: "schedule", ms: 0, verdict: "skipped", metrics: {}, summary });
    this.log(`duty ${chatId.slice(0, 8)}/${duty.id}: ${summary}`);
  }

  /** Starts a run unless one is going; false when it was already running. A rerun names its cut run (`rerunOf`). */
  private start(chatId: string, dutyId: string, trigger: DutyTrigger, slot: number | null, rerunOf?: number): boolean {
    const key = `${chatId}/${dutyId}`;
    if (this.running.has(key)) return false;
    const run = this.run(chatId, dutyId, trigger, slot, rerunOf).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: ${message(error)}`))
      .finally(async () => {
        // A chat that handed over writes no file (src/chat-handoff.ts `fenceHandedOver`), so this rm fails there, and the successor's `resume`
        // runs the duty again. At 21:55:14Z on 11-08 release-2d2bac4 exited on this rm's EACCES 40 ms after its fence, and the hand-over failed.
        await rm(this.measuringFile(chatId, dutyId), { force: true }).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: clear ${dutyId}.measuring.json: ${message(error)}`));
        this.running.delete(key);
        this.steps.delete(key);
      });
    this.running.set(key, run);
    return true;
  }

  /**
   * The owner's "Run now": false when the duty is unknown or already running. Paused duties run too; the pause only stops the schedule. The
   * check-in's run goes through the chat server's queue, which measures and hands it to `checkIn`.
   */
  async runNow(chatId: string, dutyId: string): Promise<boolean> {
    if (dutyId === CHECK_IN_DUTY_ID && this.host.checkIn) {
      if (this.running.has(`${chatId}/${dutyId}`)) return false;
      void this.host.checkIn.run(chatId).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: ${message(error)}`));
      return true;
    }
    if (!(await this.store.list(chatId)).some(duty => duty.id === dutyId)) return false;
    return this.start(chatId, dutyId, "owner", null);
  }

  /**
   * A fresh reading of a standing duty, saved as a run with trigger `measure` and its `source`, and no job, so the newest reading is the one the
   * card and d9 show (`verdictNow`). Null when the duty is unknown; throws, and saves nothing, when the precheck fails or measures nothing. On
   * 12-06 metal-management's d1 read red in d9 from a 10:05Z after-job measure until its next daily run, while d9's jobs ran its precheck by hand
   * at 10:07Z and 12:08Z and read all 4 metrics on target, readings no run kept. A second call while one measures shares it.
   */
  measureNow(chatId: string, dutyId: string, source: string): Promise<DutyRunRecord | null> {
    const key = `${chatId}/${dutyId}`;
    const going = this.measures.get(key);
    if (going) return going;
    const measure = this.measure(chatId, dutyId, source).finally(() => this.measures.delete(key));
    this.measures.set(key, measure);
    return measure;
  }

  private async measure(chatId: string, dutyId: string, source: string): Promise<DutyRunRecord | null> {
    const duty = (await this.store.list(chatId)).find(entry => entry.id === dutyId);
    if (!duty) return null;
    const at = this.now();
    const lastRuns = (await this.store.runs(chatId)).filter(run => run.duty === dutyId && run.verdict !== "skipped");
    const dir = this.store.chatDir(chatId);
    const detail = join(dir, `${dutyId}-${runStamp(at)}-measure.json`);
    const output = await this.precheck(chatId, duty, dir, detail, lastRuns.slice(0, 10), "measure");
    const judged = judge(duty.metrics, output, { now: at, runs: lastRuns });
    if (judged.verdict === "error") throw new Error(judged.summary);
    const readings = outputReadings(duty.readings, output);
    const record: DutyRunRecord = { duty: dutyId, at, slot: at, trigger: "measure", source, ms: this.now() - at, verdict: judged.verdict, metrics: judged.metrics,
      summary: judged.summary, detail, ...(judged.parts ? { parts: judged.parts } : {}), ...(judged.items ? { items: judged.items } : {}), ...(readings ? { readings } : {}) };
    await this.store.appendRun(chatId, record);
    this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: measured for ${source}, ${record.verdict}, ${record.summary}`);
    await this.writeReadings(chatId, dutyId, record);
    return record;
  }

  /**
   * Deletes a standing duty: its definition, its run records and its saved state (`DutyStore.remove`, as scripts/duties/remove.ts does). False
   * when the duty is unknown. The check-in is built into every chat and has no definition to delete, so pausing is its only stop.
   */
  async remove(chatId: string, dutyId: string): Promise<boolean> {
    if (dutyId === CHECK_IN_DUTY_ID) return false;
    return this.store.remove(chatId, dutyId);
  }

  /**
   * Pause or resume; resuming a daily duty does not run the slots it missed while paused. False when the duty is unknown. The check-in duty's
   * pause is the chat's check-in pause until resumed, the same one the header's control sets, recorded as `actor`'s.
   */
  async setStatus(chatId: string, dutyId: string, status: Duty["status"], actor: CheckInActor): Promise<boolean> {
    if (dutyId === CHECK_IN_DUTY_ID && this.host.checkIn) return (await this.host.checkIn.set(chatId, { pause: status === "paused" ? "forever" : null }, actor)) !== null;
    const at = this.now();
    return this.store.update(chatId, duties => {
      const duty = duties.find(entry => entry.id === dutyId);
      if (!duty) return false;
      if (duty.status === "paused" && status === "active" && duty.schedule.kind === "daily") duty.lastSlotAt = at;
      duty.status = status;
      duty.updatedAt = at;
      return true;
    });
  }

  /**
   * A new cadence: every N minutes or a daily time. The check-in duty takes whole minutes from CHECK_IN_MIN_MINUTES up and
   * writes the chat's check-in setting (the header's control shows the change); a daily time is refused for it. A daily duty moved to a time
   * already past today waits for tomorrow's slot. Throws on a bad or refused schedule; false when the duty is unknown.
   */
  async setSchedule(chatId: string, dutyId: string, value: unknown, actor: CheckInActor): Promise<boolean> {
    if (dutyId === CHECK_IN_DUTY_ID && this.host.checkIn) return (await this.host.checkIn.set(chatId, { everyMs: checkInMinutes(value) * 60_000 }, actor)) !== null;
    const schedule = parseSchedule(value);
    const at = this.now();
    return this.store.update(chatId, duties => {
      const duty = duties.find(entry => entry.id === dutyId);
      if (!duty) return false;
      duty.schedule = schedule;
      if (schedule.kind === "daily") duty.lastSlotAt = Math.max(duty.lastSlotAt ?? 0, dailySlot(schedule.at, at));
      duty.updatedAt = at;
      return true;
    });
  }

  async view(chatId: string): Promise<DutyView[]> {
    const [[file, runs], checkIn, priority] = await Promise.all([this.store.read(chatId).then(async file =>
      [file, await this.store.recentRuns(chatId, [CHECK_IN_DUTY_ID, ...file.duties.map(duty => duty.id)], VIEW_RUNS)] as const),
      this.host.checkIn?.view(chatId) ?? null, this.host.priority?.(chatId) ?? "high" as const]);
    const now = this.now();
    const views: DutyView[] = file.duties.map(duty => ({ duty, schedule: duty.schedule, paused: duty.status === "paused", nextAt: nextRunAt(duty, now),
      running: this.running.has(`${chatId}/${duty.id}`), runs: runs.get(duty.id) ?? [], priority }));
    if (!checkIn) return views;
    return [{ duty: { ...CHECK_IN_DUTY, status: checkIn.paused ? "paused" : "active" }, builtin: "checkin", schedule: { kind: "every", minutes: Math.round(checkIn.everyMs / 60_000) },
      paused: checkIn.paused, nextAt: checkIn.nextAt, running: this.running.has(`${chatId}/${CHECK_IN_DUTY_ID}`),
      runs: runs.get(CHECK_IN_DUTY_ID) ?? [], priority }, ...views];
  }

  /**
   * The brief the duty's next run sends its job, for the card's Prompt button while no run of the duty has a job yet. It is `dutyJobBrief`, as
   * `launch` builds it, with the parts the precheck fills at run time (the measure, the findings and the misses) named instead; null when the
   * chat or the duty is unknown.
   */
  async nextBrief(chatId: string, dutyId: string): Promise<{ text: string; at: number } | null> {
    const checkIn = dutyId === CHECK_IN_DUTY_ID;
    const duty = checkIn ? CHECK_IN_DUTY : (await this.store.list(chatId)).find(entry => entry.id === dutyId);
    const chat = duty ? await this.host.jobs.chat(chatId) : null;
    if (!duty || !chat) return null;
    const at = (await this.view(chatId)).find(view => view.duty.id === dutyId)?.nextAt ?? this.now();
    const job = dutyJobName(duty.name, chat.name, at);
    const text = dutyJobBrief({ duty, chat, job, at, measure: "<the precheck's measure against the targets, taken when the run starts>",
      findings: "<the precheck's findings, and a line for each metric stuck on a miss, from that run>",
      ...checkIn ? { focus: CHECK_IN_FOCUS, report: CHECK_IN_REPORT } : { taken: this.chatHandedFile(chatId, dutyId) } });
    return { text, at };
  }

  /**
   * One run of the check-in duty, measured by the chat server: its misses against `CHECK_IN_DUTY`'s targets, its step classes and flagged
   * items go in the record, and one check-in job starts with the findings as context (`launch`). A second call while one is going shares it.
   */
  checkIn(chatId: string, run: CheckInRun): Promise<CheckInStart> {
    const key = `${chatId}/${CHECK_IN_DUTY_ID}`;
    const going = this.running.get(key);
    if (going) {
      this.log(`duty ${chatId.slice(0, 8)}/${CHECK_IN_DUTY_ID}: a check-in run is still starting its job, so this check-in waits for it`);
      return going.then(() => "done" as const);
    }
    const task = this.checkInRun(chatId, run).catch((error): CheckInStart => { this.log(`duty ${chatId.slice(0, 8)}/${CHECK_IN_DUTY_ID}: ${message(error)}`); return "done"; })
      .finally(() => this.running.delete(key));
    this.running.set(key, task);
    return task;
  }

  private async checkInRun(chatId: string, run: CheckInRun): Promise<CheckInStart> {
    const judged = judge(CHECK_IN_DUTY.metrics, run.output);
    const record: DutyRunRecord = { duty: CHECK_IN_DUTY_ID, at: run.at, slot: run.at, trigger: run.trigger, ms: 0, verdict: judged.verdict, metrics: judged.metrics,
      summary: judged.summary, classes: run.classes, ...(run.output.flagged.length ? { flagged: run.output.flagged } : {}), ...(run.rerunOf === undefined ? {} : { rerunOf: run.rerunOf }) };
    const previous = (await this.store.runs(chatId)).filter(entry => entry.duty === CHECK_IN_DUTY_ID);
    if (previous.some(entry => entry.slot === run.at && entry.job !== undefined)) return "done";
    const misses = await this.missesOf(chatId, record, previous, CHECK_IN_DUTY.metrics);
    await this.store.updateFile(chatId, file => {
      const state = file.checkIn ??= { createdAt: run.at, runCount: 0 };
      state.runCount += 1;
      state.lastRunAt = run.at;
    });
    const detail = await this.writeDetail(chatId, `${CHECK_IN_DUTY_ID}-${runStamp(run.at)}`,
      [`# Check-in run of ${new Date(run.at).toISOString()}`, `Measured against the targets: ${judged.summary}.`, run.findings, flaggedSection(run.output.flagged)]);
    if (run.idle && judged.verdict === "met") {
      await this.store.appendRun(chatId, { ...record, summary: `${judged.summary}; ${NOTHING_DUE}` });
      this.log(`duty ${chatId.slice(0, 8)}/${CHECK_IN_DUTY_ID}: met, ${NOTHING_DUE}`);
      return "done";
    }
    const headline = headlineOf(CHECK_IN_DUTY.metrics, record);
    const findings = briefFindings({ headline: headline?.words ?? null, flagged: run.output.flagged, ...headline ? { headlineKey: headline.key } : {}, detail });
    // goal_gaps' ask is per goal, in the findings (steer or start its owner job on a push step); the generic "land a code fix" line would contradict it.
    const stepMisses = misses.filter(miss => miss.key !== "goal_gaps");
    // The steps nobody moves (stuck_steps, what d9 sums as stuck_steps_all) go to the check-in job still at work, or to the chat while pi-pool
    // holds that job (`launch`): every check-in from 03:55Z to 08:12Z on 10-23 found sep launch!!'s job working or held and handed them nobody.
    const stuck = run.output.flagged.filter(slice => slice.kind === "stuck_steps");
    const started = await this.startJob(chatId, record, CHECK_IN_DUTY, {
      ...stuck.length ? { handOff: { items: stuck, detail } } : {},
      schedule: { kind: "every", minutes: run.everyMs / 60_000 }, measured: judged.verdict === "error" ? null : { at: run.at, ...judged },
      brief: { measure: judged.summary, findings: [findings, stuckFindings(stepMisses)].filter(Boolean).join("\n\n"), focus: CHECK_IN_FOCUS, misses: stepMisses, report: CHECK_IN_REPORT,
        ...run.prompt !== undefined ? { prompt: `${run.prompt}\n\nThe full precheck, with every step and finding, is in ${detail}. Read it for the work you take on; never paste it into a message.` } : {} } });
    return started === "failed" ? "failed" : started === "started" ? "started" : "done";
  }

  /**
   * Records a met check-in run for a chat with nothing to check (`checkInDue`: no job at work, no open plan step, no board error) when its
   * newest measured check-in did not read met, so a board that went clean stops reading red. On 10-22 chat 01a140fb closed p25 after its
   * 04:16Z check-in missed goal_gaps, had nothing to check from then on, and the duty fleet still counted that miss at 08:00Z. Every such run
   * moves the check-in's lastRunAt, so its duties file shows the daily check-in of an empty plan ran: on 10-27 a reading of the duties files
   * could not tell such a check-in from one that never runs.
   */
  async checkInClean(chatId: string, at: number, trigger: DutyTrigger): Promise<void> {
    await this.store.updateFile(chatId, file => {
      const state = file.checkIn ??= { createdAt: at, runCount: 0 };
      state.runCount += 1;
      state.lastRunAt = at;
    });
    const newest = (await this.store.runs(chatId)).find(run => run.duty === CHECK_IN_DUTY_ID && ["met", "missed"].includes(effectiveRun(run).verdict));
    if (!newest || effectiveRun(newest).verdict === "met") return;
    const judged = judge(CHECK_IN_DUTY.metrics, { metrics: Object.fromEntries(CHECK_IN_DUTY.metrics.map(metric => [metric.key, 0])), flagged: [] });
    await this.store.appendRun(chatId, { duty: CHECK_IN_DUTY_ID, at, slot: at, trigger, ms: 0, verdict: judged.verdict, metrics: judged.metrics,
      summary: `${judged.summary}; ${NOTHING_TO_CHECK}` });
    this.log(`duty ${chatId.slice(0, 8)}/${CHECK_IN_DUTY_ID}: ${judged.verdict}, ${NOTHING_TO_CHECK}`);
  }

  /** When the chat's newest check-in run was recorded; undefined when it has none. The scheduler reads it at start (`Chats.load`). */
  async lastCheckIn(chatId: string): Promise<number | undefined> {
    return (await this.store.newestRun(chatId, CHECK_IN_DUTY_ID))?.at;
  }

  /**
   * Writes the full findings of a run or a notice to `<chat dir>/<name>.flagged.md` and returns its path, which the brief or the notice names
   * instead of listing every item (`briefFindings`, `cappedLines`). A write that fails is logged and the path is still named.
   */
  async writeDetail(chatId: string, name: string, parts: readonly string[]): Promise<string> {
    const dir = this.store.chatDir(chatId);
    const path = join(dir, `${name}.flagged.md`);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path, parts.filter(Boolean).join("\n\n") + "\n", { mode: 0o600 });
    } catch (error) { this.log(`duty ${chatId.slice(0, 8)}: write ${name}.flagged.md: ${message(error)}`); }
    return path;
  }

  private pendingFile(chatId: string, dutyId: string): string { return join(this.store.chatDir(chatId), `${dutyId}.pending.json`); }

  /**
   * A standing duty's run from its measure to its record, kept in `<dutyId>.measuring.json`, so a restart in between runs it again (`resume`).
   * The run moves lastRunAt at its start, so a release that cut the measure lost the slot with no record: d7's 06:12Z run on 10-18 measured,
   * waited on the daemon's fix reads, and the 06:15Z release ended it, so Whole system ran next at 06:42Z.
   */
  private measuringFile(chatId: string, dutyId: string): string { return join(this.store.chatDir(chatId), `${dutyId}.measuring.json`); }

  /**
   * Appends a measured run's record, then starts its duty job (`launch`) and writes the job, or why none started, into the record. The record
   * comes first because the start waits for a working slot in the Mac-wide turn queue, and a restart during that wait lost it: on 10-15 the
   * cc3dcb8 and 1ba8ab0 releases each dropped a measured Skills and tools Run now, and about 8 restarts from 09:11Z to 09:41Z left no check-in
   * recorded in any chat after 08:41Z. The job's brief is kept in `<dutyId>.pending.json` until the start ends, so `resume` can start the job
   * after a restart. A check-in run that starts no job is recorded as skipped; a standing duty's keeps its verdict and says why in its summary.
   */
  private startJob(chatId: string, record: DutyRunRecord, duty: DutyJobInput["duty"], pending: Omit<PendingStart, "at">, append = true): Promise<"started" | "none" | "failed"> {
    const task = this.startJobNow(chatId, record, duty, pending, append);
    this.starting.add(task);
    void task.catch(() => {}).finally(() => this.starting.delete(task));
    return task;
  }

  private async startJobNow(chatId: string, record: DutyRunRecord, duty: DutyJobInput["duty"], pending: Omit<PendingStart, "at">, append: boolean): Promise<"started" | "none" | "failed"> {
    const file = this.pendingFile(chatId, record.duty);
    const older = await readPending(file);
    await mkdir(this.store.chatDir(chatId), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify({ at: record.at, ...pending } satisfies PendingStart), { mode: 0o600 });
    await rm(this.measuringFile(chatId, record.duty), { force: true });
    if (older && older.at !== record.at) await this.store.updateRun(chatId, record.duty, older.at, stored => { if (!stored.job) stored.summary += `; ${NOT_STARTED}: a later run took its place`; });
    if (append) { await this.store.appendRun(chatId, record); await this.writeReadings(chatId, record.duty, record); }
    let launched: Launched;
    let failed = false;
    try { launched = await this.launch(chatId, record.duty, pending.schedule, record.slot ?? record.at, record.at, { duty, ...pending.brief }, pending.measured, pending.handOff, pending.idle); }
    catch (error) {
      // The chat handed over before the job's create went out: its pending file and record stay as they are, and the successor's `resume`
      // starts the job. At 21:21Z on 11-08 the create of "crawler api and mcp Crawler VP 06:20" met the hand-over and the successor started it.
      if (message(error).includes(HANDED_OVER_REASON)) {
        this.log(`duty ${chatId.slice(0, 8)}/${record.duty}: this chat handed over before the job of the run of ${new Date(record.at).toISOString()} started; its successor starts it`);
        return "none";
      }
      failed = true; launched = { skipped: `${NOT_STARTED}: ${message(error).slice(0, 300)}` };
    }
    const checkIn = record.duty === CHECK_IN_DUTY_ID;
    const ms = Math.max(0, this.now() - record.at);
    const attach = (stored: DutyRunRecord) => {
      if (launched && "job" in launched) { stored.job = launched.job; if (launched.replaced) stored.summary += launched.replaced; }
      else if (launched && checkIn) { stored.verdict = "skipped"; stored.summary = launched.skipped; }
      else if (launched) stored.summary += `; ${launched.skipped}`;
      if (launched && "handed" in launched && launched.handed) stored.handed = launched.handed;
      if (checkIn) stored.ms = ms;
    };
    attach(record);
    if (launched) await this.store.updateRun(chatId, record.duty, record.at, attach);
    if ((await readPending(file))?.at === record.at) await rm(file, { force: true });
    this.log(`duty ${chatId.slice(0, 8)}/${record.duty}: ${record.verdict}, ${record.summary}${record.job ? `, started ${record.job.name}` : ""}`);
    return failed ? "failed" : record.job ? "started" : "none";
  }

  /**
   * Starts the job of each run whose start a restart cut off: a `<dutyId>.pending.json` left with no run of this process going. The job starts
   * through the same turn-queue wait and is written into the run's record; a record that already has its job or is gone only clears the file.
   * A newer run replaces the file and marks this one, so the file always names the duty's newest measure. A slot one interval old started no
   * job until 10-18: 38 measured runs from 10-16 to 10-18 lost their job that way, since a start that waited in the turn queue past one
   * interval was cut by a release, and the slots due meanwhile had been skipped behind it, so no fresh run took its place.
   */
  private async resume(chatId: string): Promise<void> {
    const names = await readdir(this.store.chatDir(chatId)).catch(() => [] as string[]);
    for (const name of names.filter(entry => entry.endsWith(".measuring.json"))) {
      const dutyId = name.slice(0, -".measuring.json".length);
      if (this.running.has(`${chatId}/${dutyId}`)) continue;
      const file = this.measuringFile(chatId, dutyId);
      const measuring = await readFile(file, "utf8").then(text => JSON.parse(text) as { at: number; trigger: DutyTrigger; slot: number | null; rerunOf?: number }).catch(() => null);
      await rm(file, { force: true });
      if (!measuring || !(await this.store.list(chatId)).some(duty => duty.id === dutyId)) continue;
      this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: the server restarted while the run of ${new Date(measuring.at).toISOString()} measured; it runs again`);
      this.start(chatId, dutyId, measuring.trigger, measuring.slot, measuring.rerunOf);
    }
    for (const name of names.filter(entry => entry.endsWith(".pending.json"))) {
      const dutyId = name.slice(0, -".pending.json".length);
      const key = `${chatId}/${dutyId}`;
      if (this.running.has(key)) continue;
      const file = this.pendingFile(chatId, dutyId);
      const pending = await readPending(file);
      const record = pending && (await this.store.runs(chatId)).find(run => run.duty === dutyId && run.at === pending.at);
      const duty = dutyId === CHECK_IN_DUTY_ID ? CHECK_IN_DUTY : (await this.store.list(chatId)).find(entry => entry.id === dutyId);
      if (!pending || !record || !duty || record.job || record.verdict === "skipped" || record.summary.includes(NOT_STARTED)) { await rm(file, { force: true }); continue; }
      this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: the server restarted before the job of the run of ${new Date(record.at).toISOString()} started; starting it`);
      this.steps.set(key, { at: record.at, step: "starting its job" });
      const task = this.startJob(chatId, record, duty, { schedule: pending.schedule, measured: pending.measured, brief: pending.brief, ...pending.idle ? { idle: pending.idle } : {} }, false)
        .then(() => {}, error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: resume its job: ${message(error)}`))
        .finally(() => { this.running.delete(key); this.steps.delete(key); });
      this.running.set(key, task);
    }
  }

  /**
   * Why a run must neither retire nor replace the duty's last job now, or null: a Prime update restores the daemon's sessions, or the job is
   * kept by its host (`DutyJobHost.kept`: pi-pool holds it for its slot, or a quota-resume or other scheduled job waits on it). A failed read
   * keeps it. The 5 duty jobs Prime update 2004241-1792651168001 recorded as stopped before restore on 10-22 were all archived this way.
   */
  private async kept(job: DutyJobRef, reported = false): Promise<string | null> {
    const update = await this.updateRunning();
    if (update) return `is kept while Prime update ${update.requestId} is ${update.phase}`;
    return await this.host.jobs.kept?.(job, reported).catch(error => `is kept, its pool and schedule holds did not read: ${message(error)}`) ?? null;
  }

  /** Whether the job's report is in and nothing keeps it for later (`kept` with `reported`): the job is done though late notices wake it. */
  private async reportedFree(chatId: string, job: DutyJobRef): Promise<boolean> {
    return await this.reported(chatId, job) && !(await this.kept(job, true));
  }

  /** Whether the job's report to the chat is in (`DutyJobHost.reported`); a failed read reads no report. */
  private async reported(chatId: string, job: DutyJobRef): Promise<boolean> {
    return await this.host.jobs.reported?.(job, chatId).catch(error => { this.log(`duty job ${job.name}: read its report: ${message(error)}`); return false; }) ?? false;
  }

  /**
   * The duty's last job as a run for `slot` finds it: null when a run already started a job for the slot, a skip while the last job is kept
   * (`kept`) or still works and has not worked past `stuckAfterMs(schedule)` since its run started or a run last found it kept (`keptAt`), else
   * the job to retire, with a note when it was stuck. A job whose report is in (`reported`) is done though it works on: only its scheduled job
   * or board.wake keeps it, and the run retires it and starts its own job with the run's findings. A job kept only by pi-pool's turn queue
   * (`inTurnQueue`) still takes the run's hand-off as `working`: from 10-23 10:27Z to 10-24 05:18Z, 18 missed runs on 4 chats skipped beside
   * a job in that queue and handed it nothing, among them d4 at 00:26Z and 05:18Z with 5 and 12 wiki problems. A run that would retire the
   * last job skips instead while an older job of the duty works again (`olderLive`), and hands that job its items. A job whose tree wrote no
   * model reply for STALLED_MS is replaced as stalled, however a quota park keeps it (`stalled`), unless pi-pool holds its tree in its line for
   * an account (`IN_POOL_LINE`) or the chat's revive holds the job for its pi-pool slot (`heldForPool`), each up to STUCK_MAX_MS since its run
   * started. On 11-05 d4's 16:30:07Z run replaced "wiki dream AI harness developer environment 23:55", held for a 17:03:30Z slot on claude8 after
   * no account had quota from 14:52Z, and its new job got a 17:13Z slot, was cut at 17:01:46Z and got its first account at 17:34:21Z.
   */
  private async previous(chatId: string, dutyId: string, schedule: DutySchedule, slot: number): Promise<Previous> {
    const runs = (await this.store.runs(chatId)).filter(run => run.duty === dutyId);
    if (runs.some(run => run.slot === slot && run.job !== undefined)) return null;
    const started = runs.find(run => run.job);
    const last = started?.job;
    if (!started || !last) return {};
    const reported = await this.reported(chatId, last);
    // A check-in's items go to the chat, since its job takes no message until its slot (`handToChat`).
    // A cut run's rerun replaces the cut job, since the runner archived that job when it read the cut (`endJob`), or found it archived or gone
    // when pi-pool admitted its tree (`continueKept`).
    if (!reported && this.now() - started.at <= STUCK_MAX_MS && !runs.some(run => run.rerunOf === started.at) &&
      await this.inPoolLine(last, started.cut !== undefined)) {
      return { skipped: `${STILL_WORKING} (job ${last.name} ${IN_POOL_LINE})`, held: { job: last, why: IN_POOL_LINE },
        ...dutyId === CHECK_IN_DUTY_ID ? {} : { working: last } };
    }
    const kept = await this.kept(last, reported);
    const working = kept !== null || await this.host.jobs.working(last);
    const young = this.now() - started.at <= STUCK_MAX_MS;
    // A Prime update or a failed hold read keeps the job whatever its replies ("is kept ..."), and so does the chat's revive holding it for its
    // pi-pool slot (`heldForPool`) up to STUCK_MAX_MS, since a new job queues behind that slot as behind IN_POOL_LINE; a quota park does not.
    // A silent job whose tree pi-pool parked on a slot (`poolParked`) is kept the same way (POOL_PARKED).
    const silent = working && !reported && !kept?.startsWith("is kept") && !(heldForPool(kept) && young) && await this.stalled(started.at, last);
    const parked = silent && young && await this.poolParked(last, started.at);
    const stalled = silent && !parked;
    const why = kept ?? (parked ? POOL_PARKED : null);
    if (why && !stalled) {
      await this.store.updateRun(chatId, dutyId, started.at, record => { record.keptAt = this.now(); }).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: keptAt of ${last.name}: ${message(error)}`));
      const lastRun = runs.find(run => run.slot !== slot);
      const atWork = !parked && !inTurnQueue(why) && lastRun !== undefined && await this.repliedSince(last, lastRun.at);
      return { skipped: `${STILL_WORKING} (job ${last.name} ${why})`, held: { job: last, why, ...atWork ? { atWork } : {} }, ...inTurnQueue(why) ? { working: last } : {} };
    }
    let next: Previous;
    if (!working) next = { last, lastRun: started };
    else if (reported) next = { last, lastRun: started, replaced: ` (replaced job ${last.name}, whose report was in)` };
    else if (stalled) next = { last, lastRun: started, replaced: ` (replaced stalled job ${last.name}${kept ? `, which ${kept},` : ""} with no model reply in ${STALLED_MS / 60_000} min)` };
    else {
      // A run that found the job kept (`keptAt`) gives it a new stuck limit, but never past STUCK_MAX_MS since its run started. Before that cap
      // the AI harness chat's Wiki dream job of 10-26 22:32Z was found in pi-pool's turn queue by 8 runs up to 08:35Z, and kept again at 14:30Z on
      // 10-27, and each reset its 12 h limit: all 15 runs to 16:49Z skipped beside it, 18 h after it started, and handed it 345 items.
      const workingMs = this.now() - Math.max(started.at, started.keptAt ?? 0);
      const ageMs = this.now() - started.at;
      if (workingMs <= stuckAfterMs(schedule) && ageMs <= STUCK_MAX_MS) return { skipped: `${STILL_WORKING} (job ${last.name})`, working: last };
      next = { last, lastRun: started, replaced: workingMs > stuckAfterMs(schedule) ? ` (replaced stuck job ${last.name}, working ${Math.round(workingMs / 60_000)} min)`
        : ` (replaced stuck job ${last.name}, working ${Math.round(ageMs / 3_600_000)} h since its run started)` };
    }
    const live = await this.olderLive(chatId, runs, last, schedule);
    return live ? { skipped: `${STILL_WORKING} (job ${live.name}, an older job of this duty)`, working: live } : next;
  }

  /**
   * Whether pi-pool holds the job's tree in its line (`DutyHost.poolHolds` "line"). A cut job's tree that pi-pool admits is in no line: the
   * runner archived the job when it read the cut (`endJob`), nothing resumes it, and its run reruns (`rerunCut`). Until 11-08 such a tree read
   * as held, so on 11-07 every d11 run of the AI harness chat from 18:55Z skipped beside "owner messages AI harness developer environment
   * 03:50", archived at 18:54:39Z, and its rerun at 23:26:19Z, started because pi-pool admitted that tree, skipped beside it too. A failed read
   * is no. A job that was not cut and no longer works is in no line, whatever wait pi-pool still keeps for its tree: on 11-03 sep launch!!'s check-in job of 09:16Z ended at
   * 11:38Z and was archived, but its tree kept a reserved openai-codex wait for a 11-04 06:46Z cell while its anthropic account served it, and
   * 33 check-in runs to 20:30Z skipped beside it with stuck_steps missed until its 12 h limit.
   */
  private async inPoolLine(job: DutyJobRef, cut: boolean): Promise<boolean> {
    if (!cut && !(await this.host.jobs.working(job).catch(() => false))) return false;
    const hold = await this.host.poolHolds?.(job.id).catch(error => { this.log(`duty job ${job.name}: read its pi-pool line: ${message(error)}`); return null; }) ?? null;
    return hold === "line";
  }

  /** Whether pi-pool parked the job's tree on a slot after its run started at `startedAt` (`DutyJobHost.poolParked`); a failed read is no. */
  private async poolParked(job: DutyJobRef, startedAt: number): Promise<boolean> {
    return await this.host.jobs.poolParked?.(job, startedAt, this.now() - STALLED_MS)
      .catch(error => { this.log(`duty job ${job.name}: read its pi-pool slot waits: ${message(error)}`); return false; }) ?? false;
  }

  /** Whether the job's tree wrote a model reply at or after `since`; a failed read is no. */
  private async repliedSince(job: DutyJobRef, since: number): Promise<boolean> {
    return await this.host.jobs.repliedSince?.(job, since).catch(error => { this.log(`duty job ${job.name}: read its replies: ${message(error)}`); return false; }) ?? false;
  }

  /** Whether the job of a run that started at `startedAt` has written no model reply in its tree for STALLED_MS; a failed read is no stall. */
  private async stalled(startedAt: number, job: DutyJobRef): Promise<boolean> {
    const since = this.now() - STALLED_MS;
    if (startedAt > since || !this.host.jobs.repliedSince) return false;
    return !(await this.host.jobs.repliedSince(job, since).catch(error => { this.log(`duty job ${job.name}: read its replies: ${message(error)}`); return true; }));
  }

  /**
   * The newest job of an older run of the duty that still works with no report in, from a run of the last `stuckAfterMs(schedule)`; null when
   * none does. A later run retired it, but a message woke it again, so it is the duty's live job and a new run hands it its items instead of
   * starting a second job. On 10-26 the Wiki dream's 10:18 KST job was cut at 01:48:47Z, its rerun started the 10:56 job at 01:57:56Z and
   * retired it, and the job sweep's continue to its subagent at 01:58Z, relayed through it, woke it. The 10:56 job ended at 02:04Z, and the
   * 02:56Z push read only that newest job, found it ended and started the 11:58 job, which worked the same 12 pages as the 10:18 job.
   */
  private async olderLive(chatId: string, runs: readonly DutyRunRecord[], newest: DutyJobRef, schedule: DutySchedule): Promise<DutyJobRef | null> {
    const since = this.now() - stuckAfterMs(schedule);
    const seen = new Set([newest.id]);
    for (const run of runs) {
      if (run.at < since) break;
      const job = run.job;
      if (!job || seen.has(job.id)) continue;
      seen.add(job.id);
      if (await this.host.jobs.working(job).catch(() => false) && !(await this.reportedFree(chatId, job))) return job;
    }
    return null;
  }

  /**
   * Starts the duty job of one run: null when the slot already has its job (a re-entrant tick or a restart), skipped while the duty's last job
   * still works, else the last job is retired (its archive queued) and a new one starts with the brief. A chat the daemon's list does not show is
   * skipped too, and a list that fails throws. The chat comes first, so whether the last job works is read from a catalog that lists it. A last
   * job stuck past `stuckAfterMs` of the duty's schedule is retired and replaced like a finished one. The retired job's run gets this run's measure (`measured`) as its after-job measure when it has none yet: a job that ran past the next slot, or whose end
   * `stopEnded` did not see, is still judged after its fixes.
   */
  private async launch(chatId: string, dutyId: string, schedule: DutySchedule, slot: number, at: number,
    brief: Pick<DutyJobInput, "duty" | "measure" | "findings" | "focus" | "misses" | "parts" | "report" | "prompt">, measured: AfterMeasure | null, handOff?: HandOff,
    idle?: true): Promise<Launched> {
    const chat = await this.host.jobs.chat(chatId);
    const previous = await this.previous(chatId, dutyId, schedule, slot);
    if (previous === null) return previous;
    if ("skipped" in previous) {
      if (handOff && dutyId !== CHECK_IN_DUTY_ID) await this.dropFinishedTaken(chatId, dutyId, handOff.items);
      const plural = (count: number) => `${count} new flagged item${count === 1 ? "" : "s"}`;
      // A waiting item has time left before it counts, so only a job at work takes it, in turns it already runs; no maker or chat is asked.
      const dueItems = handOff?.items.filter(slice => !slice.waits) ?? [];
      const due = handOff && dueItems.length ? { ...handOff, items: dueItems } : undefined;
      const waitsUntil = previous.held && due && dutyId !== CHECK_IN_DUTY_ID ? await this.writersWait(chatId, dutyId) : null;
      const asked = previous.held && due && dutyId !== CHECK_IN_DUTY_ID && waitsUntil === null ? await this.handToMakers(chatId, dutyId, previous.held, due, brief.duty.name, at) : 0;
      const lineUntil = previous.held?.why === IN_POOL_LINE && due && dutyId !== CHECK_IN_DUTY_ID && waitsUntil === null ? await this.lineWait(previous.held.job) : null;
      const skipped = (asked ? `${previous.skipped}; asked the sessions that made them to fix ${asked} item${asked === 1 ? "" : "s"}` : previous.skipped) +
        (waitsUntil === null || !due ? "" : `; ${noWriterWords(due.items.length, waitsUntil)}`) +
        (lineUntil === null ? "" : `; ${lineWords(lineUntil)}`);
      const takes = previous.working && lineUntil === null ? previous.working : undefined;
      if (takes && handOff) {
        const handed = await this.handOff(chatId, dutyId, takes, handOff, brief.duty.name, at);
        if (handed) return { skipped: `${skipped}; handed it ${plural(handed)}`, handed: takes };
      }
      // A held job that takes no hand-off (POOL_PARKED, a quota park, a line wait past POOL_LEAD_MS while the chat has an account) leaves the chat
      // the items no maker works: never asked, or parked by pi-pool.
      if (previous.held && due && (dutyId === CHECK_IN_DUTY_ID || !takes) && waitsUntil === null) {
        const left = dutyId === CHECK_IN_DUTY_ID ? due : await this.unmoved(chatId, dutyId, due, previous.held);
        const told = await this.handToChat(chatId, dutyId, previous.held, left, brief.duty.name, at);
        if (told) return { skipped: `${skipped}; handed the chat ${plural(told)}` };
      }
      return { skipped };
    }
    const { last, lastRun, replaced } = previous;
    if (!chat) return { skipped: "skipped: the catalog does not list the chat" };
    // An ended Wiki dream job still inside DREAM_KEEP_IDLE_MS takes the run's items when they are all its work: every miss is the headline,
    // whose items the run hands off.
    const headline = brief.duty.metrics.find(metric => metric.headline)?.key;
    if (last && lastRun && !replaced && !idle && handOff && dutyId !== CHECK_IN_DUTY_ID && (brief.misses ?? []).every(streak => streak.key === headline) &&
      !(await this.cutOf(chatId, { ...lastRun, job: last })) && await this.keepsIdle(last, lastRun.at)) {
      const handed = await this.handOff(chatId, dutyId, last, handOff, brief.duty.name, at, true);
      if (handed) return { skipped: `${IDLE_TAKES} (job ${last.name}); handed it ${handed} new flagged item${handed === 1 ? "" : "s"}`, handed: last };
    }
    // A last job cut on a failed model call that pi-pool keeps in no line is replaced, and its replacement asks for an account too: on 11-08
    // d4's jobs of 03:42Z and 03:58Z were each cut within 6 min on credential_unavailable, so the makers are asked here as beside a held job.
    const askable = handOff?.items.filter(slice => !slice.waits) ?? [];
    if (last && lastRun?.cut && handOff && askable.length && dutyId !== CHECK_IN_DUTY_ID) {
      await this.handToMakers(chatId, dutyId, { job: last, why: `was cut on a failed model call at ${new Date(lastRun.cut.at).toISOString().slice(11, 16)}Z` },
        { ...handOff, items: askable }, brief.duty.name, at);
    }
    if (last) await this.host.jobs.retire(last).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: retire ${last.name}: ${message(error)}`));
    if (lastRun && !lastRun.after && measured) {
      await this.store.updateRun(chatId, dutyId, lastRun.at, record => { record.after ??= measured; })
        .catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: after-job measure of ${lastRun.job?.name ?? "the last run"}: ${message(error)}`));
    }
    if (idle) return { skipped: NOTHING_DUE };
    const name = dutyJobName(brief.duty.name, chat.name, at);
    // A new job owns every item its brief names, so the list of items the chat took beside the last job starts empty.
    const taken = dutyId === CHECK_IN_DUTY_ID ? undefined : this.chatHandedFile(chatId, dutyId);
    if (taken) await rm(taken, { force: true }).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: clear ${dutyId}.chat-handed.json: ${message(error)}`));
    const job = await this.host.jobs.start(chat, name, dutyJobBrief({ ...brief, chat, job: name, at, ...taken ? { taken } : {} }), at);
    if (handOff) await this.writeHanded(chatId, dutyId, { job: job.id, keys: handOff.items.map(handOffKey) });
    return replaced ? { job, replaced } : { job };
  }

  private handedFile(chatId: string, dutyId: string): string { return join(this.store.chatDir(chatId), `${dutyId}.handed.json`); }

  private async writeHanded(chatId: string, dutyId: string, handed: Handed): Promise<void> {
    await writeFile(this.handedFile(chatId, dutyId), JSON.stringify(handed), { mode: 0o600 })
      .catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: write ${dutyId}.handed.json: ${message(error)}`));
  }

  /**
   * Whether a push run may start beside the duty's working job `job`. A job kept by anything but pi-pool's turn queue (`kept`: parked on its
   * quota, held by pi-pool for an account) takes no message, so the run only reads the duty and records its skip beside the job; any other
   * job gets the run when the host can steer it and the duty's newest measured run flagged an item to hand off, read from its precheck output.
   * Until 11-05 a held job got no push run at all: d4's 14:55Z push run of 11-05 started a job that pi-pool held for a 17:03:30Z slot, no run
   * read d4 again until the 16:30Z schedule run, and its newest reading stayed met at wiki_problems 0 while 9 pages crossed their follow window
   * from 15:25Z to 16:03Z.
   */
  private async pushesBeside(runs: readonly DutyRunRecord[], job: DutyJobRef): Promise<boolean> {
    const kept = await this.kept(job);
    if (kept && !inTurnQueue(kept)) return true;
    if (!this.host.jobs.steer) return false;
    return await flaggedHandOff(runs);
  }

  /**
   * Hands a working duty job the run's `handOff` items its brief and the runs since did not name, in one steer, and returns how many. A run
   * that finds the last job working starts no job, so until 10-23 its findings reached nobody: in the 48 h to 10-22 07:51Z, 264 of the
   * 1,221 page-hours the Wiki dream counted were pages that fell behind after its live job's brief was written, and the 14:23 job held d4
   * from 05:25Z on 10-22 to 04:16Z on 10-23 on its first brief while the count went from 14 to 44 (~/work/wiki-problems-follow-fix).
   */
  private async handOff(chatId: string, dutyId: string, job: DutyJobRef, handOff: HandOff, dutyName: string, at: number, woke = false): Promise<number> {
    const steer = this.host.jobs.steer;
    if (!steer) return 0;
    const taken = await this.chatTaken(chatId, dutyId);
    const mine = { ...handOff, items: handOff.items.filter(slice => !taken.includes(handOffKey(slice))) };
    const end = woke ? `Your last turn ended, and this duty keeps you up to take its new items until you are idle ${DREAM_KEEP_IDLE_MS / 60_000} min. ` +
      "Work them like your brief's items, then send the chat a short report the way your brief says." : "Work them like your brief's items before you end.";
    return await this.handNew(chatId, dutyId, job, mine, fresh => steer(job, [`The ${dutyName} run of ${new Date(at).toISOString().slice(0, 16)}Z found ` +
      `${fresh.length} flagged item${fresh.length === 1 ? "" : "s"} that your brief and earlier runs did not name. ${end} ` +
      `The run's findings are in ${handOff.detail}.`, ...fresh.map(itemLine)].join("\n")), job.name);
  }

  /**
   * Whether the duty's ended last job stays up to take a run's items (`DREAM_KEEP_IDLE_MS`): a Wiki dream job whose run started within
   * STUCK_MAX_MS and whose tree wrote a model reply in the last DREAM_KEEP_IDLE_MS. A host that cannot read replies (test fakes) keeps none.
   */
  private async keepsIdle(job: DutyJobRef, startedAt: number): Promise<boolean> {
    if (!isWikiDreamJob(job.name) || !this.host.jobs.repliedSince || this.now() - startedAt > STUCK_MAX_MS) return false;
    return await this.repliedSince(job, this.now() - DREAM_KEEP_IDLE_MS);
  }

  /**
   * Hands the chat itself, as one server notice, the new `handOff` items of a run whose job pi-pool or a quota park holds and takes no message
   * until its slot: every item of a check-in, and of another duty the items no maker was asked to fix (`unasked`). On 10-23 sep launch!!'s
   * check-in job of 03:39Z was cut on a 429 at 05:05Z and held for its 08:09Z slot, so the 17 check-ins from 03:55Z to 08:12Z all skipped, and
   * the stuck steps they counted (up to 23 at 04:27Z and 15 at 06:27Z) reached no check-in (~/work/checkin-skip-orphans). On 11-09 d4's runs
   * from 16:30Z to 18:03Z kept "wiki dream AI harness developer environment 22:59" as POOL_PARKED, and 5 of their 12 pages had no maker, such as
   * the 4 that take-in e3dd9060ea put behind with no Session-Id, so they reached nobody until a subagent of the chat, which rode the chat's
   * slot, fixed them at 18:20Z (~/work/d4-held-pages-1110). It opens with CHECK_IN_PREFIX, so the turn it starts is not the owner's (c117).
   */
  private async handToChat(chatId: string, dutyId: string, held: Held, handOff: HandOff, dutyName: string, at: number): Promise<number> {
    const tell = this.host.tell;
    if (!tell) return 0;
    const run = `${CHECK_IN_PREFIX}The ${dutyName} run of ${new Date(at).toISOString().slice(0, 16)}Z`;
    const text = (fresh: readonly FlaggedSlice[]) => dutyId === CHECK_IN_DUTY_ID
      ? `${run} found ${fresh.length} step${fresh.length === 1 ? "" : "s"} nobody moves, and its job ${held.job.name} ${held.why}, so it takes no ` +
        `message until then. Give each a live owner in this turn: steer its job, start one, link a For you todo, or close it on evidence.`
      : `${run} found ${fresh.length} flagged item${fresh.length === 1 ? "" : "s"} that no session works: its job ${held.job.name} ${held.why}, so ` +
        `it takes no message until then, and no session that made them works them or pi-pool parked it. Fix each through a subagent of this chat, whose turns use this ` +
        `chat's pi-pool slot, since a new job would wait in the same pool, or close it on evidence.`;
    const send = (fresh: readonly FlaggedSlice[]) => tell(chatId, [`${text(fresh)} The run's findings are in ${handOff.detail}.`,
      ...fresh.map(itemLine)].join("\n"), { chat: chatId, duty: dutyId });
    return dutyId === CHECK_IN_DUTY_ID ? this.handNew(chatId, dutyId, held.job, handOff, send, "the chat") : this.handChatOnce(chatId, dutyId, handOff, send);
  }

  /**
   * Sends the chat each item once, kept apart from `handed.json`, which lists the brief of the job that pi-pool now parks: on 11-09 d4's 03:09
   * job (01a1c180) started at 18:09:13Z with all 12 pages in its brief and was parked on credential_unavailable at 18:10:02Z, so a check
   * against its brief would hand the chat none of them.
   */
  private async handChatOnce(chatId: string, dutyId: string, handOff: HandOff, send: (fresh: readonly FlaggedSlice[]) => Promise<unknown>): Promise<number> {
    const known = await this.chatTaken(chatId, dutyId);
    const fresh = handOff.items.filter(slice => !known.includes(handOffKey(slice)));
    if (!fresh.length) return 0;
    try { await send(fresh); }
    catch (error) { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: hand the chat ${fresh.length} items: ${message(error)}`); return 0; }
    await this.writeChatTaken(chatId, dutyId, [...known, ...fresh.map(handOffKey)]);
    this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: handed the chat ${fresh.length} new flagged items`);
    return fresh.length;
  }

  /**
   * `<dutyId>.chat-handed.json`: the keys of the items the runs handed the chat since the duty's job started, which that job skips, also after
   * the chat fixed them (`dutyJobBrief`'s `taken`). On 11-10 the 00:30Z run handed the chat 11 pages while pi-pool held the 09:14 dream job
   * for its slot, the chat's "wiki stale pages 0929" subagent took them, and the job, which worked again from 01:19Z, started writers for the
   * same pages from 01:25Z.
   */
  private chatHandedFile(chatId: string, dutyId: string): string { return join(this.store.chatDir(chatId), `${dutyId}.chat-handed.json`); }

  private async chatTaken(chatId: string, dutyId: string): Promise<string[]> {
    const stored = await readFile(this.chatHandedFile(chatId, dutyId), "utf8").then(text => JSON.parse(text) as unknown, () => null);
    return (Array.isArray(stored) ? stored : []).filter((key): key is string => typeof key === "string");
  }

  /**
   * Drops from `<dutyId>.chat-handed.json` each key a run's item replaces (`stillTaken`), on every run beside the duty's job, whether or not
   * the run hands anything. On 11-17 the key of apps/search/campaigns/settle.html checked at 06:21Z stayed after the chat's writer checked the
   * page at 11:13Z and funnelSettle.ts put it behind again at 11:19Z, and the 16:37 dream job skipped the new staleness as the chat's.
   */
  private async dropFinishedTaken(chatId: string, dutyId: string, items: readonly FlaggedSlice[]): Promise<void> {
    const taken = await this.chatTaken(chatId, dutyId);
    const kept = stillTaken(taken, items);
    if (kept.length < taken.length) await this.writeChatTaken(chatId, dutyId, kept);
  }

  private async writeChatTaken(chatId: string, dutyId: string, keys: readonly string[]): Promise<void> {
    await writeFile(this.chatHandedFile(chatId, dutyId), JSON.stringify(keys), { mode: 0o600 })
      .catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: write ${dutyId}.chat-handed.json: ${message(error)}`));
  }

  /**
   * When pi-pool next gives the held job's own tree an account (`DutyHost.writerFreeAt`), if that is past POOL_LEAD_MS; null when it comes
   * sooner or the pool says nothing. A run that finds the chat able to write beside such a job hands the chat the items (`lineWords`).
   */
  private async lineWait(job: DutyJobRef): Promise<number | null> {
    const read = this.host.writerFreeAt;
    if (!read) return null;
    const freeAt = await read(job.id).catch(error => { this.log(`duty job ${job.name}: read its pi-pool account: ${message(error)}`); return null; });
    return freeAt !== null && freeAt > this.now() + POOL_LEAD_MS ? freeAt : null;
  }

  private makersFile(chatId: string, dutyId: string): string { return join(this.store.chatDir(chatId), `${dutyId}.makers.json`); }

  /**
   * When pi-pool gives the chat itself no account until past POOL_LEAD_MS (`DutyHost.writerFreeAt`), that time: no maker and no subagent of the
   * chat can write a page then, so the run hands nobody the items and records the wait in `<dutyId>.pool-wait.json`. Null when the chat can
   * write now or the pool says nothing. The first run after such a wait forgets every hand-off made before it (`<dutyId>.makers.json`,
   * `<dutyId>.chat-handed.json`), so each page that still counts goes out again to a maker at work and to the chat, whose sessions lost their
   * accounts in the wait. From 13:04Z on 11-18 to 15:27:56Z on 11-19 pi-pool vended no account to any session (pi-pool.log, 0 vend events),
   * and the 22 pages the 12:49Z to 13:20Z runs handed the makers and the chat counted through 99 runs until the chat read the queued notices
   * at 15:34Z. On 11-12 the 4 pages asked of their makers at 18:41Z counted from 19:28Z through the 23:00Z return of accounts to 00:44Z on
   * 11-13, since makers.json kept them asked and no run handed them again until a new job cleared the chat's list at 00:07Z.
   */
  private async writersWait(chatId: string, dutyId: string): Promise<number | null> {
    const read = this.host.writerFreeAt;
    if (!read) return null;
    const freeAt = await read(chatId).catch(error => { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: read the chat's pi-pool account: ${message(error)}`); return null; });
    const marker = join(this.store.chatDir(chatId), `${dutyId}.pool-wait.json`);
    if (freeAt !== null && freeAt > this.now() + POOL_LEAD_MS) {
      await writeFile(marker, JSON.stringify({ since: this.now(), until: freeAt }), { mode: 0o600, flag: "wx" }).catch(() => {});
      return freeAt;
    }
    const waited = await readFile(marker, "utf8").then(() => true, () => false);
    if (!waited) return null;
    for (const file of [this.makersFile(chatId, dutyId), this.chatHandedFile(chatId, dutyId), marker]) {
      await rm(file, { force: true }).catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: clear ${basename(file)}: ${message(error)}`));
    }
    this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: pi-pool gives the chat an account again, so the items handed before its wait go out again`);
    return null;
  }

  /**
   * The `handOff` items no maker works: those no run asked a maker to fix (`<dutyId>.makers.json`), and those whose maker's tree pi-pool parked
   * on a slot in the last STALLED_MS. On 11-09 the 16:30Z run asked trees 01a15c6c and 01a1ba78 to fix 4 pages, pi-pool parked both at
   * 16:31:38Z, and neither fixed its page before a subagent of the chat did at 18:20Z (~/work/d4-held-pages-1110).
   */
  private async unmoved(chatId: string, dutyId: string, handOff: HandOff, held: Held): Promise<HandOff> {
    const stored = await readFile(this.makersFile(chatId, dutyId), "utf8").then(text => JSON.parse(text) as unknown, () => null);
    const asked = new Set(Array.isArray(stored) ? stored : []);
    // A job whose tree works (`atWork`) keeps the items its brief and the runs since named, and the chat gets only the others.
    const brief = held.atWork ? await readFile(this.handedFile(chatId, dutyId), "utf8").then(text => JSON.parse(text) as Handed, () => null) : null;
    const owned = new Set(brief?.job === held.job.id && Array.isArray(brief.keys) ? brief.keys : []);
    const since = this.now() - STALLED_MS;
    const parked = new Map<string, Promise<boolean>>();
    const parkedTree = (tree: string) => parked.get(tree) ?? parked.set(tree, this.host.jobs.poolParked?.({ id: tree, name: tree }, since, since)
      .catch(error => { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: read maker tree ${tree.slice(0, 8)} slot waits: ${message(error)}`); return false; })
      ?? Promise.resolve(false)).get(tree)!;
    const items: FlaggedSlice[] = [];
    for (const slice of handOff.items) {
      const tree = slice.maker?.tree;
      if (owned.has(handOffKey(slice))) continue;
      if (!asked.has(handOffKey(slice)) || (tree && await parkedTree(tree))) items.push(slice);
    }
    return { ...handOff, items };
  }

  /**
   * Messages the root of each session tree that made a `handOff` item (`FlaggedSlice.maker`) while the duty's job is held (`held`: pi-pool
   * keeps its tree in line for an account, or a quota park), once per item (`<dutyId>.makers.json`), and returns how many items went out.
   * Only a tree at work now is asked, so the ask rides a slot that tree already holds, and the held job's own tree is never asked. Until
   * 2026-11-08 08:30Z the message went to the committing session itself, and 9 of the first 19 pages asked for were dropped as obsolete,
   * because the session was a subagent its parent had already deleted, such as sub-0b33ba37 of chat 01a115e2 at 07:17Z. In the 7 days to 2026-11-07 23:11Z the Wiki dream counted 1,358 page-hours behind code, 1,285 of them (95%) while
   * pi-pool held its one job, and the sessions whose commits put the pages behind fixed none of them, though commit.mjs had warned each one
   * and for 132 pages (1,204 page-hours) a session of the same tree committed again while the page counted (~/work/wiki-dream-held-root-cause-1108).
   */
  private async handToMakers(chatId: string, dutyId: string, held: { job: DutyJobRef; why: string }, handOff: HandOff, dutyName: string, at: number): Promise<number> {
    const send = this.host.message;
    if (!send) return 0;
    const file = this.makersFile(chatId, dutyId);
    const current = new Set(handOff.items.map(handOffKey));
    const stored = await readFile(file, "utf8").then(text => JSON.parse(text) as unknown, () => null);
    const known = new Set((Array.isArray(stored) ? stored : []).filter((key): key is string => typeof key === "string" && current.has(key)));
    const byTree = new Map<string, FlaggedSlice[]>();
    for (const slice of handOff.items) {
      const tree = slice.maker?.tree;
      if (!tree || tree === held.job.id || known.has(handOffKey(slice))) continue;
      byTree.set(tree, [...byTree.get(tree) ?? [], slice]);
    }
    let asked = 0;
    for (const [tree, items] of byTree) {
      if (!(await this.host.jobs.working({ id: tree, name: tree }).catch(() => false))) continue;
      const commits = [...new Set(items.map(slice => `${slice.maker!.commit.slice(0, 10)} (session ${slice.maker!.session})`))].join(", ");
      const text = [`The ${dutyName} run of ${new Date(at).toISOString().slice(0, 16)}Z found ${items.length} wiki page${items.length === 1 ? "" : "s"} ` +
        `behind code that your session tree changed in ${commits}, which commit.mjs's follow gate warning named. The ${dutyName} job ` +
        `${held.job.name} ${held.why}, so nobody else rewrites them now. Fix each page now, yourself or through a live job: read it against the ` +
        `commit's diff, fix each fact the diff changed, or set last_verified to the current UTC minute when the diff changes nothing the page ` +
        `states, and write it through the wiki module (sieun-pi skills/wiki/references/wiki-dream.md phase 3, steps 10 to 17). The run's ` +
        `findings are in ${handOff.detail}.`, ...items.map(itemLine)].join("\n");
      try { await send(tree, tree, text); }
      catch (error) { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: ask ${tree.slice(0, 8)} to fix ${items.length} items: ${message(error)}`); continue; }
      for (const slice of items) known.add(handOffKey(slice));
      asked += items.length;
      this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: asked tree ${tree.slice(0, 8)} to fix ${items.length} items its commits put behind`);
    }
    if (asked) await writeFile(file, JSON.stringify([...known]), { mode: 0o600 })
      .catch(error => this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: write ${dutyId}.makers.json: ${message(error)}`));
    return asked;
  }

  /** Sends the `handOff` items that the duty job's brief and the runs since did not name (`<dutyId>.handed.json`) once, and returns how many. */
  private async handNew(chatId: string, dutyId: string, job: DutyJobRef, handOff: HandOff, send: (fresh: readonly FlaggedSlice[]) => Promise<unknown>, to: string): Promise<number> {
    if (!handOff.items.length) return 0;
    const stored = await readFile(this.handedFile(chatId, dutyId), "utf8").then(text => JSON.parse(text) as Handed, () => null);
    const known = new Set(stored?.job === job.id && Array.isArray(stored.keys) ? stored.keys : []);
    const fresh = handOff.items.filter(slice => !known.has(handOffKey(slice)));
    if (!fresh.length) return 0;
    try { await send(fresh); }
    catch (error) { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: hand ${to} ${fresh.length} items: ${message(error)}`); return 0; }
    await this.writeHanded(chatId, dutyId, { job: job.id, keys: [...known, ...fresh.map(handOffKey)] });
    this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: handed ${to} ${fresh.length} new flagged items`);
    return fresh.length;
  }

  /** Resolves once every run going now has ended, for tests. */
  async settled(): Promise<void> { while (this.running.size) await Promise.all([...this.running.values()]); }

  private async run(chatId: string, dutyId: string, trigger: DutyTrigger, slot: number | null, rerunOf?: number): Promise<void> {
    const duty = (await this.store.list(chatId)).find(entry => entry.id === dutyId);
    if (!duty) return;
    const key = `${chatId}/${dutyId}`;
    // A run whose chat the catalog cannot list yet (no rows after a restart while the daemon's full list times out) measures nothing and
    // leaves its slot due for the next tick, instead of measuring and then losing the slot's job.
    this.steps.set(key, { at: this.now(), step: "reading the catalog" });
    try { await this.host.jobs.chat(chatId); }
    catch (error) { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: waits for the catalog: ${message(error)}`); return; }
    const started = this.now();
    const at = slot ?? started;
    this.steps.set(key, { at: started, step: "measuring" });
    await mkdir(this.store.chatDir(chatId), { recursive: true, mode: 0o700 });
    await writeFile(this.measuringFile(chatId, dutyId), JSON.stringify({ at: started, trigger, slot, rerunOf }), { mode: 0o600 });
    if (movesSchedule(trigger)) await this.store.update(chatId, duties => {
      const found = duties.find(entry => entry.id === dutyId);
      if (!found) return;
      found.lastRunAt = started;
      if (slot !== null && found.schedule.kind === "daily") found.lastSlotAt = slot;
    });
    const markRun = () => this.store.update(chatId, duties => {
      const found = duties.find(entry => entry.id === dutyId);
      if (found) found.runCount += 1;
    });
    const before = await this.previous(chatId, dutyId, duty.schedule, at);
    if (before === null) return;
    // A push beside a held job reads the duty only for parts that can fall behind (11-05) or items to hand off. From 11-10 to 11-13 api portal vp's
    // d2 got 322 push runs beside jobs pi-pool held, and each called 238 /v1 routes on api.virev.ai and staging-api.virev.ai and handed nobody
    // anything: 44k Vercel requests a day (otel.otel_logs, 11-12). The job's own after-job measure reads the duty once it ends.
    if (trigger === "push" && "skipped" in before && before.held) {
      const own = (await this.store.runs(chatId)).filter(run => run.duty === dutyId);
      if (!readsParts(own, verdictKeys(duty.metrics)) && !(await flaggedHandOff(own))) {
        const summary = `${before.skipped}; no read beside it, since the duty has no parts and nothing to hand off`;
        await this.store.appendRun(chatId, { duty: dutyId, at: started, slot: at, trigger, ms: this.now() - started, verdict: "skipped", metrics: {}, summary });
        this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: ${summary}`);
        return;
      }
    }
    const previous = (await this.store.runs(chatId)).filter(run => run.duty === dutyId && run.verdict !== "skipped");
    const dir = this.store.chatDir(chatId);
    const detail = join(dir, `${dutyId}-${runStamp(started)}.json`);
    let record: DutyRunRecord;
    let flagged: FlaggedSlice[] = [];
    const link = rerunOf === undefined ? {} : { rerunOf };
    // Wall time, so an overrun is measured even where tests fix `now`.
    const precheckFrom = Date.now();
    const overrunOf = (): { overrun: PrecheckOverrun } | Record<string, never> => {
      const ms = Date.now() - precheckFrom;
      return ms > duty.precheck.timeoutMs ? { overrun: { ms, targetMs: duty.precheck.timeoutMs } } : {};
    };
    try {
      const output = await this.precheck(chatId, duty, dir, detail, previous.slice(0, 10));
      await this.sendTells(chatId, dutyId, output.tells);
      await this.startVerifies(chatId, dutyId, output.verify);
      const judged = judge(duty.metrics, output, { now: started, runs: previous });
      const readings = outputReadings(duty.readings, output);
      const hostAway = hostAwayOf(output);
      const waitsOn = judged.verdict === "error" ? outsideWaitOf(output) : undefined;
      flagged = output.flagged ?? [];
      record = { duty: dutyId, at: started, slot: at, trigger, ms: this.now() - started, verdict: judged.verdict, metrics: judged.metrics, summary: judged.summary, detail,
        ...(judged.parts ? { parts: judged.parts } : {}), ...(judged.items ? { items: judged.items } : {}), ...(readings ? { readings } : {}),
        ...(judged.verdict === "error" ? { error: judged.summary } : {}), ...overrunOf(), ...link, ...hostAway ? { hostAway } : {}, ...waitsOn ? { waitsOn } : {} };
    } catch (error) {
      await rm(detail, { force: true });
      record = { duty: dutyId, at: started, slot: at, trigger, ms: this.now() - started, verdict: "error", metrics: {}, summary: "the precheck failed", error: message(error).slice(0, 500),
        ...overrunOf(), ...link };
    }
    if (record.overrun) this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: ${overrunWords(record.overrun)}`);
    const overrunLine = record.overrun ? `This run went over: ${overrunWords(record.overrun)}. Make the precheck faster or set its timeoutMs to what it needs.` : "";
    const streak = record.verdict === "error" ? errorStreak([record, ...previous]) : 0;
    await markRun();
    const misses = await this.missesOf(chatId, record, previous, duty.metrics, duty.boardGoal);
    let findings: string;
    let findingsFile = "";
    if (record.verdict === "error" && record.hostAway) {
      findings = [`No measure: ${record.summary}. ${record.hostAway} is offline on Tailscale, so this duty reruns by itself at the first tick it is back ` +
        `online; nothing here wakes it.`, overrunLine].filter(Boolean).join("\n\n");
    } else if (record.verdict === "error" && record.waitsOn) {
      findings = [`No measure: ${record.summary}. It waits on something outside the precheck: ${record.waitsOn} The precheck is not broken, so leave it ` +
        `as it is and start no fix job for it; this run counts toward no error streak.`, overrunLine, stuckFindings(misses)].filter(Boolean).join("\n\n");
    } else if (record.verdict === "error") {
      findings = [`The precheck failed: ${record.error ?? record.summary}. ${streak >= ERROR_RUNS_TARGET ? `It failed ${streak} runs in a row, over the target of ` +
        `${ERROR_RUNS_TARGET}: fix the precheck first.` : "Fix the precheck or check the duty by hand."}`, overrunLine, stuckFindings(misses)].filter(Boolean).join("\n\n");
    } else {
      const file = findingsFile = await this.writeDetail(chatId, `${dutyId}-${runStamp(started)}`, [`# ${duty.name} run of ${new Date(started).toISOString()}`,
        `Measured against the targets: ${record.summary}.`, overrunLine, ...record.detail ? [`The full precheck output is ${record.detail}.`] : [], flaggedSection(flagged)]);
      const headline = headlineOf(duty.metrics, record);
      findings = [briefFindings({ headline: headline?.words ?? null, flagged, ...headline ? { headlineKey: headline.key } : {}, detail: file }), overrunLine, stuckFindings(misses)]
        .filter(Boolean).join("\n\n");
    }
    // A met run whose findings name no item and hand nothing off has nothing due: the duties' own onMiss says "All on target: end with no
    // message". From 10-23 08:00Z to 10-24 08:00Z standing duties started 57 jobs on met runs, 27 of them d7's, each one a place in pi-pool's
    // turn line behind the red duties' fix jobs (median wait 40 min at 09:05Z to 09:35Z on 10-24). The run still ends the last job (`launch`).
    // A push run chases misses and parts off target (`pushMisses`), so once it reads met with every part on target it has nothing due either,
    // even when its findings name items: the Wiki dream flags every page retouched in 7 days (76 at 08:27Z on 10-25) on every run.
    // A waiting item (`FlaggedSlice.waits`) goes to a job at work, and starts none: the job a due item starts takes it too.
    const acts = trigger === "push" ? Object.values(record.parts ?? {}).some(part => !part.met) || flagged.some(slice => slice.handOff && !slice.waits)
      : flagged.some(slice => slice.item !== undefined || (slice.handOff && !slice.waits));
    // A run that reads error only because its headline waits on an offline box, with every number it read on target, has nothing a job can do:
    // its host-back rerun measures the box and starts the job then (`rerunHostBack`).
    const waits = record.verdict === "error" && (record.hostAway !== undefined || record.waitsOn !== undefined) && Object.values(record.metrics).every(result => result.met);
    const idle = (record.verdict === "met" || waits) && !misses.length && !record.overrun && !acts;
    this.steps.set(key, { at: started, step: "starting its job" });
    const measured = record.verdict === "met" || record.verdict === "missed" ? { at: started, verdict: record.verdict, metrics: record.metrics, summary: record.summary,
      ...(record.parts ? { parts: record.parts } : {}), ...(record.items ? { items: record.items } : {}) } : null;
    const handOff = findingsFile && flagged.some(slice => slice.handOff) ? { items: flagged.filter(slice => slice.handOff), detail: findingsFile } : undefined;
    await this.startJob(chatId, record, duty, { schedule: duty.schedule, measured, ...idle ? { idle: true as const } : {},
      brief: { measure: record.verdict === "error" ? `no measure (${record.summary})` : record.summary, findings, misses, ...record.parts ? { parts: record.parts } : {} }, ...handOff ? { handOff } : {} });
  }

  /**
   * Starts a verify run of each active duty a precheck's `verify` names (`PrecheckOutput.verify`), the check-in through the chat server's queue.
   * A paused duty or check-in starts none, as in `boardChanged`.
   */
  private async startVerifies(chatId: string, dutyId: string, asks: PrecheckOutput["verify"]): Promise<void> {
    if (!Array.isArray(asks)) return;
    for (const ask of asks) {
      if (typeof ask?.chat !== "string" || typeof ask.duty !== "string") continue;
      if (!(await this.dutyActive(ask.chat, ask.duty).catch(() => false))) continue;
      const by = `duty ${chatId.slice(0, 8)}/${dutyId}`;
      if (ask.duty === CHECK_IN_DUTY_ID) {
        this.log(`${by}: ${ask.chat.slice(0, 8)}/${ask.duty} has fix work no reading has judged; a verify run starts`);
        void this.host.checkIn?.run(ask.chat, "verify").catch(error => this.log(`duty ${ask.chat.slice(0, 8)}/${ask.duty}: verify: ${message(error)}`));
        continue;
      }
      const started = this.start(ask.chat, ask.duty, "verify", null);
      this.log(`${by}: ${ask.chat.slice(0, 8)}/${ask.duty} has fix work no reading has judged; ${started ? "a verify run starts" : "a run is going, so no verify run starts"}`);
    }
  }

  /**
   * Sends each of a precheck's `tells` as a server notice, so it goes out with no model turn: d9's pushes waited on its job, and no push went
   * out from 17:03Z on 10-22 to 01:00Z on 10-23 while three d9 jobs in a row failed their first turn on an unavailable API key.
   */
  private async sendTells(chatId: string, dutyId: string, tells: PrecheckOutput["tells"]): Promise<void> {
    if (!this.host.tell || !Array.isArray(tells)) return;
    let sent = 0;
    for (const tell of tells) {
      if (typeof tell?.chat !== "string" || typeof tell.text !== "string" || !tell.text.trim()) continue;
      const session = typeof tell.session === "string" ? tell.session : undefined;
      try { if (await this.host.tell(tell.chat, tell.text, { chat: chatId, duty: dutyId }, session) !== false) sent++; }
      catch (error) { this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: notice to chat ${tell.chat.slice(0, 8)}${session ? `'s job ${session.slice(0, 8)}` : ""} failed: ${message(error)}`); }
    }
    if (sent) this.log(`duty ${chatId.slice(0, 8)}/${dutyId}: sent ${sent} notice${sent === 1 ? "" : "s"} from its precheck`);
  }

  /**
   * Runs the precheck with the file contract; its state advances only when a scheduled run's precheck exits 0 with a valid output. An after-job
   * measure (`after`) or a fresh reading (`measure`) reads the state but keeps none, so the next run's precheck counts from the same point, and
   * each has its own files, so it can run beside a run of the same duty. PRECHECK_MODE tells the precheck which one it is, since only a run sends its `tells`. DUTY_CHAT names
   * the chat that owns the duty, so a precheck reads its own chat's board or alerts without typing the id (rule c281). Throws with the
   * reason otherwise.
   */
  private async precheck(chatId: string, duty: Duty, dir: string, outputFile: string, lastRuns: readonly DutyRunRecord[], mode: "run" | "after" | "measure" = "run"): Promise<PrecheckOutput> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stateFile = join(dir, `${duty.id}.state.json`);
    const nextState = join(dir, `${duty.id}.state.${mode === "run" ? "next" : mode}.json`);
    const lastRunsFile = join(dir, `${duty.id}.last-runs${mode === "run" ? "" : `.${mode}`}.json`);
    await copyFile(stateFile, nextState).catch(async () => { await writeFile(nextState, "{}", { mode: 0o600 }); });
    await writeFile(lastRunsFile, JSON.stringify(lastRuns), { mode: 0o600 });
    await rm(outputFile, { force: true });
    const [command, ...args] = this.host.precheckCommand?.(duty) ?? duty.precheck.command;
    const file = command === "node" ? this.host.node ?? process.execPath : command!;
    const stderrFile = `${outputFile.replace(/\.json$/, "")}.stderr.log`;
    try {
      try { await this.spawnPrecheck(duty, dir, file, args, stderrFile, { STATE_FILE: nextState, LAST_RUNS_FILE: lastRunsFile, OUTPUT_FILE: outputFile, PRECHECK_MODE: mode, [DUTY_CHAT_ENV]: chatId }); }
      catch (error) {
        const tail = (await readFile(stderrFile, "utf8").catch(() => "")).trim().split("\n").slice(-3).join(" ").slice(0, 300);
        throw new Error(`${message(error)}${tail ? `: ${tail}` : ""} (all of stderr: ${stderrFile})`);
      }
      await rm(stderrFile, { force: true });
      let output: unknown;
      try { output = JSON.parse(await readFile(outputFile, "utf8")); }
      catch { throw new Error("no valid JSON in OUTPUT_FILE"); }
      if (typeof output !== "object" || output === null || typeof (output as { metrics?: unknown }).metrics !== "object" || (output as { metrics?: unknown }).metrics === null) {
        throw new Error("OUTPUT_FILE has no metrics object");
      }
      if (mode === "run") await rename(nextState, stateFile);
      return output as PrecheckOutput;
    } finally { await rm(nextState, { force: true }); }
  }

  /**
   * Runs the precheck command with its stderr in `stderrFile` and its stdout dropped, so no output size ends it. Past its soft target it keeps
   * running and the log says so; only `precheckHardStopMs` kills it. Resolves on exit 0 and rejects with the exit or the hard stop otherwise.
   * It starts from the spawn host (src/spawn-host.ts): a spawn from the chat's own process held its event loop 0.69 s at 05:52Z on 10-20.
   */
  private async spawnPrecheck(duty: Duty, dir: string, file: string, args: string[], stderrFile: string, env: Record<string, string>): Promise<void> {
    const targetS = Math.round(duty.precheck.timeoutMs / 1000);
    const hardStopMs = precheckHardStopMs(duty);
    const pastTarget = setTimeout(() => this.log(`duty ${basename(dir).slice(0, 8)}/${duty.id}: the precheck is past its ${targetS} s target and keeps ` +
      `running, up to its hard stop of ${Math.round(hardStopMs / 60_000)} min`), duty.precheck.timeoutMs);
    try {
      await new Promise<void>((resolve, reject) => {
        hostExecFile("/bin/sh", ["-c", 'exec "$0" "$@" </dev/null >/dev/null 2>"$PRECHECK_STDERR_FILE"', file, ...args],
          { cwd: liveFolder(duty.precheck.cwd), env: { ...process.env, ...env, PRECHECK_STDERR_FILE: stderrFile }, timeout: hardStopMs, killSignal: "SIGKILL" }, error => {
            if (!error) { resolve(); return; }
            reject(new Error(error.killed ? `stopped at its hard stop after ${Math.round(hardStopMs / 60_000)} min, its schedule gap (target ${targetS} s)`
              : typeof error.code === "number" || error.signal ? `exit ${typeof error.code === "number" ? error.code : error.signal}` : error.message));
          });
      });
    } finally { clearTimeout(pastTarget); }
  }

  close(): void { clearInterval(this.timer); }

  /**
   * Stops the runner for a hand-over and resolves once its job starts ended: one whose create went out finishes its session, brief and
   * record before the fence (src/chat-handoff.ts), and one whose create had not gone out ends at once on `ThreadHub.quiesce` and leaves its
   * pending start to the successor. At 21:21Z on 11-08 the start of "crawler api and mcp Crawler VP 06:20" was cut by the fence of a release
   * hand-over, and the successor's restart of it found the name taken and started the job 45 s late under its dated name.
   */
  async quiesce(): Promise<void> {
    this.close();
    while (this.starting.size) await Promise.allSettled([...this.starting]);
  }
}
