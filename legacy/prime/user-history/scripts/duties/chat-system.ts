import { execFile } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { appendFile, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseAgentQueue, poolExecutable } from "../../src/chat-pool.ts";
import { dutyHold, ownerHold, withLinkedBoards } from "../../src/shared/todo-hold.ts";
import { cancelHolds, JOB_CANCELS_FILE, parseJobCancels } from "../../src/job-cancels.ts";
import { planRiskSteps } from "../../src/checkin-findings.ts";
import { LIVE_GAP_MS, OPEN, planHasOpenStep, todoForStep, walk } from "../../src/checkin-steps.ts";
import { listedSessions } from "../../src/daemon-faults.ts";
import { type ChatDown, downLine, failingTurns, manualSelection, type Push, pushedFile, pushesSince, pushReached, pushSettled, type PushCheck } from "./chat-system-pushes.ts";
export { type ChatDown, downLine, failingTurns, manualSelection, type Push, type PushCheck, pushedFile, pushesSince, pushReached, pushSettled } from "./chat-system-pushes.ts";
import { fileSlotPark } from "../../src/slot-park.ts";
import { ownerChats } from "../../src/owner-chats.ts";
import { chatDataDir } from "../../src/owner-ok.ts";
import { CHECK_IN_DUTY_ID, type DutyPrecheck, type DutyRunRecord, type FlaggedSlice, type PrecheckOutput, type RedOwners, runOwner, shownValue } from "../../src/shared/chat-duties.ts";
import { DutyStore } from "../../src/chat-duty-store.ts";
import { D9_PUSH_PREFIX, serverNote } from "../../src/shared/chat-feed.ts";
import type { ChatBoard, PlanItem } from "../../src/shared/types.ts";
import { CHANGE_APPROACH_MISSES, fixStepStreak, newestReading, type MetricStreak } from "../../src/shared/duty-streak.ts";
import { agingSince, agingUntil, chronicWindow, countWindowMs } from "../../src/duty-push.ts";
import { pendingWakes, type Wake } from "../../src/wakes.ts";
import { hasDoneLine, upkeepWords } from "../../src/shared/upkeep-title.ts";
import { stalledSince } from "../../src/shared/stalled-calls.ts";
import { transientTurnError, turnErrorCause } from "../../src/turn-error.ts";
import { daemonSessions, dutyFleet, type FleetDuty, PRIME_GREEN } from "./duty-fleet.ts";
export { agingSince, agingUntil };
import { catalogCopyFiles, copyHosts, type HostHeldStep, mirroredSessions, planCounts, planInputs, POOL_TAIL_BYTES } from "./whole-system.ts";
import { stepSessions, withDescendantActivity } from "../../src/unmoved-steps.ts";
import { mirroredParkOwners, relayTail } from "./mirror-parks.ts";
import { loadHosts, selfHost } from "../../src/hosts.ts";
import { checkInStandingLine, checkInStandings, LATE_INTERVALS } from "../../src/checkin-schedule.ts";
import { checkInSettings } from "../../src/checkin-settings.ts";
import { CLEAN_ROOM_CHATS_FILE } from "../../src/chat-corrections.ts";
import { peerReach, readTailscaleStatus } from "../../src/host-reach.ts";
import { type AwayHost, hostHolds } from "../../src/shared/host-hold.ts";
import { stepIds } from "../../src/shared/step-ids.ts";
import { appsFleetDuties, greenPct, linkedAppsBoards, movedPrimeChats, readAppsChats } from "./chat-system-apps.ts";
import { FAILING_TAIL_BYTES, failingLine, failingRun, type FailingSession, RECENT_MS } from "./failing-turns.ts";
import { trainRepo } from "../../src/checkin-load.ts";
import { dueWaits, dueWords, landCarry, waitOnCommits } from "./due-waits.ts";

/**
 * The precheck of the AI harness chat's Chat system duty (d9). The owner on 10-19 (msg mvfb7zt0): "plan should be tasks all eventually clear -
 * duties are things that need constant montiroing thus set a heartbeat ... ALL PLANS SHOULD BE EPHEMERAL ... keeping this compliant on it's own
 * your duty. 당분간은 몰래 실사 감시도 하고". Across the owner's chats on both boxes (one chat service holds every board) it counts the open steps
 * nobody moves (headline), the open plan items that are upkeep or have no done line, the share of green duties, and the red duties with no live
 * fix job, and the red duties whose live fix job does not move the number. Each metric flags at most 3 examples, spread over chats, and the detail file next to OUTPUT_FILE lists them all. Each run also
 * picks one chat not yet audited this cycle (`spotPick`) for the duty job's quiet spot audit and writes that chat's files and the owner's last messages in it there.
 * The duties of the :5184 chat app's chats count in duties_green_pct (chat-system-apps.ts) and on no list that asks the run to act, and the paused Prime copy of a chat that moved there counts no more.
 * The verdict judges `PRIME_GREEN`, the share over the Prime chats d9 pushes, and duties_green_pct stays a reading of the duty.
 */

/** Examples per metric in the flagged slices; the detail file lists every item. The owner's c75 shape for a duty run's summary. */
const EXAMPLES = 3;
/** The owner messages of the spot audit chat the detail quotes, newest last. */
const OWNER_MESSAGES = 8;
/** How much of a transcript's end the spot audit reads for those messages: the AI harness chat's last 3 MB held 42 user lines on 10-19. */
const TRANSCRIPT_TAIL_BYTES = 4_000_000;
const MIRROR_DIR = join(homedir(), ".cache/sieun-pi/hosts");
const run = promisify(execFile);

/** An open plan item that breaks the plan rule (board skill, references/plan-and-duties.md): its chat, id, title and the reason. */
export interface PlanFlag { chat: string; id: string; text: string; why: string }


/** The open items of a chat's plan that are upkeep, a standing risk, or a step with no done line, each once. */
export function planUpkeep(chat: string, board: ChatBoard | null): PlanFlag[] {
  const risks = new Set(planRiskSteps(board).map(item => item.id));
  const found: PlanFlag[] = [];
  walk(board?.plan ?? [], item => {
    if (!OPEN.has(item.status)) return;
    const words = upkeepWords(item.text);
    const why = words ? `reads like upkeep ("${words.trim()}")` : risks.has(item.id) ? "holds a standing risk or a resolved alert" : hasDoneLine(item) ? null : "has no Done when line";
    if (why) found.push({ chat, id: item.id, text: item.text, why });
  });
  return found;
}

/** Up to `count` items, one chat at a time in turn, so the examples show as many chats as they can. */
export function spread<T extends { chat: string }>(items: readonly T[], count: number): T[] {
  const byChat = new Map<string, T[]>();
  for (const item of items) byChat.set(item.chat, [...byChat.get(item.chat) ?? [], item]);
  const queues = [...byChat.values()];
  const out: T[] = [];
  for (let round = 0; out.length < count && queues.some(queue => queue.length > round); round++) {
    for (const queue of queues) if (queue[round] && out.length < count) out.push(queue[round]!);
  }
  return out;
}

const quote = (text: string): string => `"${text.length > 80 ? `${text.slice(0, 79)}…` : text}"`;
const show = (value: number): string => String(Math.round(value * 10) / 10);

/**
 * The owner's own messages in a transcript's last lines: user lines that no job, check-in or tool wrote ("[job] ...") and that the feed does not
 * read as a server or Prime note (`serverNote`), and his board picks. On 10-21 the 06:11Z spot audit of CI and RepoOps quoted 8 "owner's last
 * messages", and all 8 were Prime's <provider_quota_resumed> and restart notes.
 */
export function ownerMessages(lines: readonly string[], count: number): { at: string; text: string }[] {
  const out: { at: string; text: string }[] = [];
  for (const line of lines) {
    let entry: { timestamp?: string; message?: { role?: string; content?: unknown } };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const text = (typeof content === "string" ? content : Array.isArray(content) ? content.map(part => (part as { text?: unknown }).text).filter(t => typeof t === "string").join(" ") : "").trim();
    if (!text || (text.startsWith("[") && !text.startsWith("[board] Owner")) || serverNote(text)) continue;
    out.push({ at: entry.timestamp ?? "", text: text.length > 600 ? `${text.slice(0, 599)}…` : text });
  }
  return out.slice(-count);
}

async function tail(file: string, bytes: number): Promise<string[]> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return [];
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    return start > 0 ? lines.slice(1) : lines;
  } finally { await handle.close(); }
}

/** A session file on this box, or this box's copy of another box's (src/host-catalogs.ts `mirrorPath`), with the box it runs on. */
function localCopy(file: string | undefined): { file: string; host: string } | undefined {
  if (!file) return undefined;
  if (existsSync(file)) return { file, host: "this box" };
  for (const host of (() => { try { return readdirSync(MIRROR_DIR); } catch { return []; } })()) {
    const copy = join(MIRROR_DIR, host, file);
    if (existsSync(copy)) return { file: copy, host };
  }
  return undefined;
}

/**
 * A red duty of the fleet, with the newest event time when every metric it misses is a windowed count that only ages out (`agingSince`), and
 * the lead metric's misses under its fix step with whether they moved (`underFix`, `fixStepStreak`), and when its fix can show in a windowed
 * count while the fix's job waits inside the window (`windowWait`, `fixWindowWait`).
 */
export type RedDuty = FleetDuty & { agingSince?: number; agingUntil?: number; underFix?: ReturnType<typeof fixStepStreak>; windowWait?: number;
  /** The fix step reads `blocked`: its fix is not in place yet (a build not installed, a land not made), so its runs judge no fix. */
  fixBlocked?: true;
  /** When the fix step's job last worked, after the duty's newest reading and with no verify run d9 asked for since (`fixWorkUnread`). */
  unreadWork?: number;
  /** The open For you todo that holds the lead metric's own fix step (`leadHold`), while another missed metric's fix keeps `held` unset. */
  leadHeld?: string };

/**
 * The hold of the lead metric's fix step alone (`dutyHold` on its one key), as the precheck's "wait on the owner" section reads each metric
 * (`planCounts` `ownerHeld`). At 09:36Z on 11-08 d9 listed ops guy's d6 lines_over_pace as waiting on the owner (p752 on t67) and in the same
 * run asked to replace p752, because d6 also missed billing_problems, whose fix p776 no todo held, so the duty-level `held` was unset.
 */
export const leadHold = (duty: Pick<FleetDuty, "duty" | "metric">, board: ChatBoard | null | undefined): string | undefined =>
  duty.metric ? dutyHold(duty.duty, [duty.metric.key], board) : undefined;

/**
 * When the fix job worked after the duty's newest reading (`newestReading`), the time of that work, so no reading on record judges it yet;
 * undefined once a reading is as new as the work, or as new as the verify run the last d9 run asked for (`askedAt`), so a job that works on
 * without a break is judged on that verify run. At 03:33Z on 11-04 d9 asked Prospect feature bro to replace p291 on d2's owner_green_pct
 * from three 99.5% runs between 01:47Z and 02:24Z, while p291's fix 02bce70f4 had served on prod since 03:25Z and d2 read 100 at 04:11Z.
 */
export function fixWorkUnread(own: readonly DutyRunRecord[], workedAt: number | undefined, askedAt: number | undefined): number | undefined {
  const reading = newestReading(own);
  if (!reading || workedAt === undefined) return undefined;
  const readAt = reading.after?.at ?? reading.at;
  return readAt >= workedAt || (askedAt !== undefined && readAt >= askedAt) ? undefined : workedAt;
}

/** The red duties `fixNotMoving` would flag but for fix work no reading has judged (`unreadWork`): each gets a verify run, and the next d9 run judges it. */
export const unreadFixes = (red: readonly RedDuty[]): RedDuty[] =>
  red.filter(({ unreadWork, ...duty }) => unreadWork !== undefined && fixNotMoving([duty], () => "").length > 0);

/** The ids of the plan items above `id` on a board, nearest first: what a fix step's own number can be read from (`fixStepStreak`). */
export function itemsAbove(board: ChatBoard | null, id: string): string[] {
  const find = (items: readonly PlanItem[], path: readonly string[]): string[] | undefined => {
    for (const item of items) {
      if (item.id === id) return [...path].reverse();
      const found = find(item.children, [...path, item.id]);
      if (found) return found;
    }
    return undefined;
  };
  return find(board?.plan ?? [], []) ?? [];
}

/**
 * The windows a duty's precheck declares on its checked-in metrics (`DutyMetric.windowMs`), from the `.duty.json` beside the precheck script;
 * empty when it has none. d9 reads it for every red metric whose runs carry no windowMs, dated or not: at 02:27Z on 10-31 it asked Prospect feature
 * bro to replace p269 on d1's prod_capacity_pages_day, a two-day window, while the runs on record came before 1f0a8ce0 declared that window.
 */
export async function precheckWindows(precheck: DutyPrecheck): Promise<Record<string, number>> {
  const script = precheck.command.find(part => /\.(ts|mjs)$/.test(part));
  if (!script) return {};
  try {
    const file = JSON.parse(await readFile(join(precheck.cwd, script.replace(/\.(ts|mjs)$/, ".duty.json")), "utf8")) as { metrics?: unknown };
    const metrics = Array.isArray(file.metrics) ? file.metrics as { key?: unknown; windowMs?: unknown }[] : [];
    return Object.fromEntries(metrics.flatMap(metric => typeof metric.key === "string" && typeof metric.windowMs === "number" && metric.windowMs > 0 ? [[metric.key, metric.windowMs]] : []));
  } catch { return {}; }
}

/** The other plan items whose target names the same metric as the step's (`FixJudging.own`): the goal row a root-cause step replaced, like p895 for p1022. */
export function sameTargetItems(board: ChatBoard | null, id: string | undefined): string[] {
  let metric: string | undefined;
  walk(board?.plan ?? [], item => { if (item.id === id) metric = item.target?.metric; });
  const same: string[] = [];
  if (metric !== undefined) walk(board?.plan ?? [], item => { if (item.id !== id && item.target?.metric === metric) same.push(item.id); });
  return same;
}

/** A time for a line, "2026-10-27T13:28Z". */
const minute = (at: number): string => `${new Date(at).toISOString().slice(0, 16)}Z`;

/**
 * When a red duty's lead metric counts a trailing window (`countWindowMs`, the precheck's `windowMs` first) and the job of its fix step waits
 * inside one window, the time the number can show that fix; otherwise undefined. The job waits on a pending board.wake of the step's session, or
 * on the step's waitUntil: a time wake or waitUntil within one window gives its own time, and a run wake, a deploy or CI run still going, gives
 * one window from now, since the number shows the fix only one window after it runs. Such a duty is no fix that fails to move (`fixNotMoving`):
 * at 02:25Z on 10-27 d9 asked Crawler VP to replace p1022 on census writer lag, the worst five-minute slot of 24 h, while p1022's job had found
 * the cause, committed 86f9c09f2c at 02:12Z and slept on the ship run 40444358343.
 */
export function fixWindowWait(metric: { key: string; windowMs?: number } | undefined, step: Pick<PlanItem, "sessionId" | "waitUntil"> | undefined,
  wakes: readonly Wake[], now: number): number | undefined {
  const window = metric && countWindowMs(metric.key, metric);
  if (window === undefined || !step) return undefined;
  const until = step.waitUntil === undefined ? [] : [Date.parse(step.waitUntil)];
  const woken = step.sessionId === undefined ? [] : wakes.filter(wake => wake.session === step.sessionId || wake.root === step.sessionId)
    .map(wake => wake.on.kind === "time" ? wake.on.at : now + window);
  const times = [...until, ...woken].filter(at => Number.isFinite(at) && at > now && at <= now + window);
  return times.length ? Math.max(...times) : undefined;
}

/** A red duty whose live fix job does not move its number, with the push line that asks its chat to replace that fix. */
export interface NotMoving { chat: string; duty: string; line: string;
  /** Set on a serial ask (`SERIAL_MS`): the `serialKey` the push records, so the duty's streak gets the ask once (`serialAsked`). */
  serial?: string;
  /**
   * The `serialKey` the push records for either ask, a replace ask about one fix step or a serial ask, since each asks for a root-cause job: on
   * 11-18 at 00:27Z d9 asked CI and RepoOps to replace p737 on d1, the chat made p743 at 00:28Z, and with only "d1" recorded the next run would
   * have asked for a root-cause job again, as a serial ask about p743's 0-run streak.
   */
  asks?: string }
/**
 * How long a duty's metric has missed with no move, across all of its fix steps, before d9 asks once per step for one shared root cause. Each
 * new step starts its own count (`fixNotMoving`), so a duty whose fixes were replaced step after step never read as not moving: CI and RepoOps'
 * d4 alerts_firing missed 36 runs over 93 h, from 11-05 23:30Z to 11-09 20:39Z, under about 10 steps (p645 to p725) while fix_not_moving read 0.
 * The rule judges elapsed time, not runs, since duties run at different cadences: ops d2 runs every 15.5 min, and a first rule of 12 runs flagged
 * its risks_firing after 13 runs, 3.4 h on one disk fault whose fix p802 was moving (/ci 402 GB free at 20:39Z, 423.6 GB at 21:05Z on 11-09).
 * measured: over the 3,115 miss streaks in the duty run logs on 11-09, 69% of those 3 h or older reached their target within the next 24 h,
 * against 47% of those 24 h or older, so a streak past a day is as likely to stay red as to clear.
 */
export const SERIAL_MS = 24 * 3_600_000;
/** The pushes.jsonl item of a serial ask about a duty's fix step. */
export const serialKey = (duty: string, step: string): string => `serial:${duty}@${step}`;
/** The `serialAskKey` of a duty in a chat: duty ids repeat across chats, so the chat is part of it. */
export const serialAskKey = (chat: string, duty: string): string => `${chat}|${duty}`;
/**
 * When d9 last made a serial ask about each duty (`serialAskKey`), from the serial items PUSHES_FILE records. A later run asks no more while
 * the duty's miss streak began before that ask: the ask covers the whole streak, and a step made after it is the root-cause step that answers it,
 * which the per-step rule judges on its own runs. On 11-09 d9 asked metal-management at 21:18Z to fold d3's fixes into one root-cause step,
 * it made p269, and at 21:23Z d9 asked again because p269 "began 0 runs ago", since the record named only p267.
 */
export const serialAsked = (log: string): Map<string, number> => {
  const asked = new Map<string, number>();
  for (const line of log.split("\n")) {
    let record: { at?: unknown; chat?: unknown; items?: unknown };
    try { record = JSON.parse(line) as typeof record; } catch { continue; }
    if (typeof record.at !== "number" || typeof record.chat !== "string" || !Array.isArray(record.items)) continue;
    for (const item of record.items) {
      const duty = typeof item === "string" ? /^serial:([^@]+)@/.exec(item)?.[1] : undefined;
      if (!duty) continue;
      const key = serialAskKey(record.chat, duty);
      asked.set(key, Math.max(asked.get(key) ?? 0, record.at));
    }
  }
  return asked;
};

/** The metric without `quietSince` when its miss streak is chronic (`chronicWindow`), so d9 judges its fix like any red's; else the metric as it is. */
export function unquietChronic(metric: MetricStreak, newestAt: number): MetricStreak {
  if (metric.quietSince === undefined || !chronicWindow(metric, newestAt)) return metric;
  const { quietSince: _quiet, ...rest } = metric;
  return rest;
}

/**
 * The red duties whose lead metric's fix step has a live job while the runs that named that step (`underFix`, `fixStepStreak`) missed it
 * CHANGE_APPROACH_MISSES or more times with no move toward the target since the first of them. A fix is judged on its own runs: a new step
 * starts its count, a new job on the same step does not. The whole-streak count read 8 at 01:00Z, 03:01Z and 05:01Z on 10-23, and after the 04:07Z
 * push SEO guy's p90, the root-cause step that replaced p83, read as not moving on the first run that named it, so each run asked to replace
 * the replacement. `MetricStreak.stuck` needs the same step and job, so a new job on an old step starts it again: on 10-22 api portal vp's d1
 * missed 42 runs while p52's job was too new for `stuck`, and p52 had been its fix since 10-21 06:11Z.
 * measured: over the 7,011 runs in the 118 runs files on 10-22, a missed metric with no move reached its target within 10 more runs 86% of the
 * time after 1 miss, 76% after 2, 67% after 3 and 32% after 12 or more.
 * A windowed count with no new event (`quietSince`) only waits, as does one whose fix's job waits inside the window (`windowWait`), and a duty whose missed metrics' fix steps all wait on an open For you todo
 * (`FleetDuty.held`) waits on the owner and owes no new job, as does one whose lead metric's own fix step does (`leadHeld`). A blocked fix step (`fixBlocked`) is a fix not yet in place: at 14:40Z on 10-27 d9
 * asked to replace AI harness p1127, whose Prime build with ctx.waitForCredential was never installed on us-metal02, so pi-pool's park could not
 * fire and quiet_agent_gb could not move.
 * When the runs read a number for the item the step works (`fixStepStreak` with `itemsAbove`), the move is judged on that number and the
 * line names it, since a count of goals or risks moves only when one clears. A fix whose job worked after the newest reading (`unreadWork`)
 * waits for the verify run d9 asks for (`unreadFixes`).
 */
export function fixNotMoving(red: readonly RedDuty[], name: (chat: string) => string, asked: ReadonlyMap<string, number> = new Map(), now?: number): NotMoving[] {
  return red.flatMap(duty => {
    const metric = duty.metric;
    const under = duty.underFix;
    if (duty.held || duty.leadHeld || duty.fixBlocked || duty.unreadWork !== undefined || !duty.fix || metric?.fix?.step !== duty.fix || duty.agingSince !== undefined || metric.quietSince !== undefined || duty.windowWait !== undefined || !under ||
      under.moved) return [];
    if (under.misses < CHANGE_APPROACH_MISSES) {
      const key = serialKey(duty.duty, duty.fix);
      const lastAsk = asked.get(serialAskKey(duty.chat, duty.duty));
      if (now === undefined || metric.moved || metric.misses < CHANGE_APPROACH_MISSES || now - metric.since < SERIAL_MS || (lastAsk !== undefined && lastAsk >= metric.since)) return [];
      const hours = Math.floor((now - metric.since) / 3_600_000);
      return [{ chat: duty.chat, duty: duty.duty, serial: key, asks: key, line: `${name(duty.chat)}: ${duty.name} (${duty.duty}) missed ${metric.key} ${metric.misses} runs in a row over ${hours} h with no move ` +
        `across all its fix steps, ${shownValue(metric.value, metric.target)} against ${metric.op} ${show(metric.target)}, and its newest step ${duty.fix} began ${under.misses} ` +
        `${under.misses === 1 ? "run" : "runs"} ago. Each new step restarts the count, so replacing steps has not moved it. Start one root-cause job (rlm.spawn, not a new thread) ` +
        `that finds the cause its fix steps share and fixes that cause, on one step with duty "${duty.duty}/${metric.key}", and fold ${duty.fix} into it` }];
    }
    if (under.misses < CHANGE_APPROACH_MISSES) return [];
    const worked = under.worked;
    const stall = worked ? `${worked.item}, the item ${duty.fix} works, read ${show(worked.to)} against ${show(worked.target)}, no closer than its ${show(worked.from)} when the first of those runs measured it`
      : `${shownValue(metric.value, metric.target)} against ${metric.op} ${show(metric.target)} and no closer than when ${duty.fix} began`;
    return [{ chat: duty.chat, duty: duty.duty, asks: serialKey(duty.duty, duty.fix), line: `${name(duty.chat)}: ${duty.name} (${duty.duty}) missed ${metric.key} ${metric.misses} runs in a row, ` +
      `${under.misses} of them under its fix step ${duty.fix}, ${stall}, ` +
      `while ${duty.fix} has a live job. Replace that fix: start a root-cause job (rlm.spawn, not a new thread) that finds why ${duty.fix} does not move the number and fixes that cause, ` +
      `give it its own step with duty "${duty.duty}/${metric.key}", and close or drop ${duty.fix} with a note naming the new step` }];
  });
}

/** A catalog row as the boxes' copies keep it (session-copy.json and src/host-catalogs.ts `copyPath`), with the fields the push reads. */
export interface CatalogRow { sessionId: string; sessionName?: string; sessionFile?: string; activity?: string; lastActivityAt?: string; created?: string;
  lifecycle?: string; activeSessionId?: string; isRunningTools?: boolean; modified?: string; parentSessionId?: string }
/**
 * Whether a catalog row works now: its activity says so and it does not sit in one tool call past STALL_MS (`stalledSince`). On 10-23 d9 read
 * p919 as owned by the job "codex fhnyq29tw5 sign-in" while one glob of it over all of home ran 2 h 53 min.
 */
const rowWorks = (row: CatalogRow, now: number): boolean => row.activity === "working" && stalledSince(row, now) === undefined;
const ROOT_OF = /\/session-artifacts\/([0-9a-f-]{36})\//;
const ms = (iso: string | undefined): number => { const at = Date.parse(iso ?? ""); return Number.isFinite(at) ? at : 0; };

/**
 * Each chat's jobs in the catalog copies of both boxes: by the chat id their file sits under, or, for a job started with `rlm.create_session`
 * (file under `sessions/`), by the board whose plan item names its session. At 13:57Z on 10-20 d9 counted the AI harness chat's d7 and Crawler
 * VP's d9 as stuck while their fix jobs on p814 and p865, both create_session jobs, showed "working" in the catalog.
 */
export function jobsByChat(rows: readonly CatalogRow[], boards: ReadonlyMap<string, ChatBoard | null> = new Map()): Map<string, CatalogRow[]> {
  const stepChat = new Map<string, string>();
  for (const [chat, board] of boards) walk(board?.plan ?? [], item => { if (item.sessionId) stepChat.set(item.sessionId, chat); });
  const out = new Map<string, CatalogRow[]>();
  for (const row of rows) {
    const chat = ROOT_OF.exec(row.sessionFile ?? "")?.[1] ?? stepChat.get(row.sessionId);
    if (chat) out.set(chat, [...out.get(chat) ?? [], row]);
  }
  return out;
}

/** What tells `goalsWithNoJob` that a step's owner is live: the precheck's own owner reads and both boxes' catalog rows. */
export interface OwnerReads {
  now: number; named: ReadonlyMap<string, readonly string[]>; jobs: readonly CatalogRow[];
  activity: ReadonlyMap<string, number>; waking: ReadonlySet<string>; poolWaiting: ReadonlySet<string>;
  /** The chat's steps its check-in held on an offline box (`HostHeldStep`); absent: none. */
  onHost?: ReadonlySet<string>;
}

/**
 * The open goals with no live owner and not held on the owner's answer. A goal has a live owner when an open item under it has a job working
 * now or within LIVE_GAP_MS, asleep on a board.wake or waiting for its pi-pool slot. A Mac chat's jobs write their transcripts on the Mac, so
 * their catalog rows (by session id or by the step's job name) count too. A goal is held when an open For you todo links it by its step field
 * or `ownerHold` holds it (a todo its wait names, the owner's own sign-in prompt its wait names (c178) or a correction that parks it), the one
 * rule `unmovedSteps` and d5 read, or when every open item under it is held that way: owner rule c64 counts a step blocked only by an open For
 * you todo as an end state, and frontend bro's p62 waits only on c40-parked p52 and p31. On 10-20 the 06:16Z run pushed frontend bro on p208
 * and p272 and slack green guy on p179, whose open steps each wait on an open todo (t39, t40, t28), and on 10-21 the 08:11Z and 08:23Z runs
 * pushed metal-management on p91, whose goal and only step p115 wait for "the owner's answer on For you t6". At 21:55Z on 11-23 the run pushed
 * the AI harness chat on p700, whose only open step p1664 waited for the owner's own Naver password, which the stuck-step notice read as held.
 * A goal with one held step and one step nobody moves still counts, as the check-in's `ownerHeld` reads it, and so does a blocked wait on the
 * owner's go or answer with no todo, which the check-in counts as stuck (`owner_no_todo`).
 */
export function goalsWithNoJob(board: ChatBoard | null, reads: OwnerReads): PlanItem[] {
  const fresh = (at: number | undefined) => at !== undefined && reads.now - at <= LIVE_GAP_MS;
  const todos = board?.todos ?? [];
  const asked = new Set(todos.filter(todo => !todo.done && todo.step).map(todo => todo.step));
  const live = (item: PlanItem): boolean => {
    const sessions = stepSessions(item, reads.named);
    if (sessions.some(id => reads.waking.has(id) || reads.poolWaiting.has(id) || fresh(reads.activity.get(id)))) return true;
    return reads.jobs.some(row => (sessions.includes(row.sessionId) || (!!item.job && row.sessionName === item.job)) &&
      (rowWorks(row, reads.now) || fresh(ms(row.lastActivityAt))));
  };
  const held = (item: PlanItem): boolean => {
    if (asked.has(item.id) || ownerHold(item, todos) !== undefined || reads.onHost?.has(item.id)) return true;
    const open = item.children.filter(child => OPEN.has(child.status));
    return open.length > 0 && open.every(held);
  };
  return (board?.plan ?? []).filter(goal => {
    if (!OPEN.has(goal.status) || held(goal)) return false;
    let owned = false;
    walk([goal], item => { if (OPEN.has(item.status) && live(item)) owned = true; });
    return !owned;
  });
}

/**
 * The red duties with no live fix, less each check-in whose only owed miss is goal_gaps while its chat's live board has no goal without a live
 * owner (`goalsWithNoJob`, read at this run). A check-in runs every 6 h in vent, and its after-job measure is the reading the duty is judged on
 * until the next run: at 17:57Z on 10-27 d9 counted vent's check-in from its 16:49Z after-job goal_gaps 2, while live jobs worked on each of its
 * goals p85, p89 and p94 and d9's own idle-goal read for vent was empty. A check-in that also owes another miss, such as a stuck step, stays.
 */
export function withLiveGoalGaps<T extends { chat: string; duty: string; keys: readonly string[] }>(red: readonly T[], idle: ReadonlyMap<string, number>): T[] {
  return red.filter(entry => entry.duty !== CHECK_IN_DUTY_ID || !entry.keys.length || entry.keys.some(key => key !== "goal_gaps") || (idle.get(entry.chat) ?? 1) > 0);
}

/**
 * `planCounts`' owner reads with both boxes' catalog rows of each chat's jobs added: a row's session wrote at its `lastActivityAt`, now when it
 * works, and it is a session of the job its name or its active session id names. `ownerActivity` reads only this box's transcripts, so at 00:29Z on 10-20 the Mac chats
 * frontend bro (p201, p296) and mcp for chris (p3) read as red duties with no live fix while the Mac's rows showed those fix jobs working.
 * A session also moves its step while a session below it (`parentSessionId`, at any depth, in `all`) works or wrote (`withDescendantActivity`).
 */
export function withCatalogOwners(plan: { ownerActivity?: ReadonlyMap<string, number>; named?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>> },
  jobs: ReadonlyMap<string, readonly CatalogRow[]>, now: number, all: readonly CatalogRow[] = [...jobs.values()].flat()): { ownerActivity: Map<string, number>; named: Map<string, Map<string, string[]>> } {
  const ownerActivity = new Map(plan.ownerActivity ?? []);
  for (const row of all) {
    const at = rowWorks(row, now) ? now : ms(row.lastActivityAt);
    if (at > (ownerActivity.get(row.sessionId) ?? 0)) ownerActivity.set(row.sessionId, at);
  }
  const named = new Map([...plan.named ?? []].map(([chat, names]) => [chat, new Map([...names].map(([name, ids]) => [name, [...ids]]))]));
  for (const [chat, rows] of jobs) {
    const names = named.get(chat) ?? named.set(chat, new Map()).get(chat)!;
    for (const row of rows) {
      for (const name of [row.sessionName, row.activeSessionId]) if (name && !names.get(name)?.includes(row.sessionId)) names.set(name, [...names.get(name) ?? [], row.sessionId]);
    }
  }
  const parents = new Map(all.flatMap(row => row.parentSessionId ? [[row.sessionId, row.parentSessionId] as const] : []));
  return { ownerActivity: withDescendantActivity(ownerActivity, parents), named };
}

/**
 * The stuck duties whose newest run with a job still owns the miss. That job works: it has no after-job measure, its session works or wrote
 * within LIVE_GAP_MS by either box's catalog row, after its cut when it has one, and its brief has it fix the miss or start the fix job. At
 * 01:2xZ on 10-20 the AI harness chat's check-in counted as stuck while its 01:19Z check-in job worked on the step its run flagged. A later run
 * that found that job still at work measured with no job of its own (STILL_WORKING), and a cut job goes on once pi-pool gives it a slot: at
 * 07:20Z on 10-22 d9 counted 5 stuck duties, and the jobs of all 5 (AI harness d5, d9 and d11, CI and RepoOps d2, Vent d1) were at work. Or that job was cut on a failed
 * model call and the run waits for its rerun (`rerunCut`), as the duty runner's push reads it: a cut run that no rerun names, which is no
 * rerun or whose cut is transient (`transientTurnError`). From 03:52Z to 06:16Z on 10-20 d9 counted its own d9, CI and RepoOps' d4 and frontend bro's check-in while their jobs waited for
 * pi-pool slots up to 07:23Z. A job whose transcript ends on a pool wait the runner has not recorded as a cut yet (`poolCut`) waits the same
 * way: at 07:01Z d9 counted CI and RepoOps' d4, whose 06:56Z verify job got a slot wait as its first reply and was parked to 08:16Z.
 * So does a job whose tree has a turn working or queued in pi-pool (`poolTrees`), as the duty runner's `treeWait` reads a subagent's wait: at
 * 16:03Z on 10-22 d9 counted Prospect feature bro's d2 while its 21:00 job waited on a subagent queued in pi-pool from 15:17Z to 16:05Z.
 * So does a run the duty runner is measuring now (`measuringRuns`), whose record will judge the duty again. A run that handed its items to a
 * live job owns the miss through that job (`runOwner`): at 08:29:37Z on 11-29 d9 counted the AI harness chat's d4, whose 08:20Z run had
 * handed its 15 pages to the idle 06:31Z dream job, from that job's after-job measure, while the job fixed them by 08:24Z.
 */
export function withoutWorkingRuns<T extends { chat: string; duty: string }>(stuck: readonly T[], runs: ReadonlyMap<string, readonly DutyRunRecord[]>,
  rows: readonly CatalogRow[], now: number, poolCut: ReadonlySet<string> = new Set(), poolTrees: ReadonlySet<string> = new Set(),
  measuring: ReadonlySet<string> = new Set()): T[] {
  const at = new Map(rows.map(row => [row.sessionId, rowWorks(row, now) ? now : ms(row.lastActivityAt)] as const));
  return stuck.filter(entry => {
    if (measuring.has(`${entry.chat}/${entry.duty}`)) return false;
    const own = (runs.get(entry.chat) ?? []).filter(run => run.duty === entry.duty);
    const last = own.find(run => runOwner(run) !== undefined);
    const owner = last && runOwner(last);
    const wrote = owner ? at.get(owner.id) ?? 0 : 0;
    if (last && !last.after && now - wrote <= LIVE_GAP_MS && wrote > (last.cut?.at ?? 0)) return false;
    if (owner && !last?.after && poolTrees.has(owner.id)) return false;
    const cut = last?.cut ?? (owner && !last?.after && poolCut.has(owner.id) ? true : undefined);
    return !(cut && (last!.trigger !== "rerun" || cut === true || transientTurnError(cut.error)) && !own.some(run => run.rerunOf === last!.at));
  });
}

/**
 * How long a duty run's `<dutyId>.measuring.json` marker reads as a run still measuring. The longest finished run in the runs files of every
 * chat on 11-24 took 6,316,531 ms (105 min, CI and RepoOps' d2 rerun on 10-20) over 14,082 measured runs of standing duties, and the next took 936,424 ms.
 * A marker older than this belongs to a run the server lost, and the duty counts as stuck again.
 */
export const MEASURING_FRESH_MS = 106 * 60_000;

/**
 * The `<chat>/<duty>` keys of the duties whose own run measures now: the duty runner writes `<dutyId>.measuring.json` at the start of the
 * measure and removes it at the record. At 15:12:22Z on 11-24 d9 read api portal vp's d2 as stuck on its 11:06Z miss while its verify run,
 * measuring since 15:08:15Z, recorded met at 15:13:00Z, so d9 pushed the chat and asked for a root-cause job on duties_green_pct for nothing.
 */
export async function measuringRuns(dataDir: string, duties: readonly { chat: string; duty: string }[], now: number): Promise<Set<string>> {
  const store = new DutyStore(dataDir);
  const out = new Set<string>();
  for (const { chat, duty } of duties) {
    const text = await readFile(join(store.chatDir(chat), `${duty}.measuring.json`), "utf8").catch(() => null);
    const at = text === null ? undefined : (() => { try { return (JSON.parse(text) as { at?: unknown }).at; } catch { return undefined; } })();
    if (typeof at === "number" && now - at <= MEASURING_FRESH_MS) out.add(`${chat}/${duty}`);
  }
  return out;
}

/** The jobs of the stuck duties' newest runs, with no after-job measure and no recorded cut, whose transcript on either box ends on a pool wait. */
async function poolCutJobs(stuck: readonly { chat: string; duty: string }[], runs: ReadonlyMap<string, readonly DutyRunRecord[]>,
  file: (id: string) => string | undefined): Promise<Set<string>> {
  const out = new Set<string>();
  for (const entry of stuck) {
    const last = (runs.get(entry.chat) ?? []).find(run => run.duty === entry.duty && runOwner(run) !== undefined);
    const owner = last && runOwner(last);
    if (!owner || last.after || last.cut) continue;
    const copy = localCopy(file(owner.id) ?? join(homedir(), ".prime/agent/sessions", `${owner.id}.jsonl`));
    if (copy && fileSlotPark(await tail(copy.file, POOL_TAIL_BYTES)).park) out.add(owner.id);
  }
  return out;
}

/** The sessions and trees with a turn working or queued in this box's pi-pool, which the Mac's jobs use too; empty when the pool does not answer. */
async function poolTrees(): Promise<Set<string>> {
  try {
    const queue = parseAgentQueue(JSON.parse((await run(poolExecutable(), ["queue", "--json"])).stdout));
    return new Set([...queue.working, ...queue.queued].flatMap(turn => [turn.session, turn.tree]));
  } catch { return new Set(); }
}


/**
 * An open step nobody moves: its id and title, or only a count when the chat's check-in named no ids. `waitsOn` is the open step of the same
 * chat that its blocked wait names (`waitsOnStep`), whose live job it can name as its own. `due` says why its wait on a land or promote is
 * over (`dueWaits`), which makes it stuck whoever owns it.
 */
export interface StuckStep { chat: string; id?: string; text?: string; count?: number; waitsOn?: string; due?: string }

/**
 * The stuck steps with each due wait (`dueWaits`) added once, as a step whose wait is over: its wait no longer holds it, so it needs its next
 * state. A step its check-in already counts gets the reason, one held on an offline box (`held`) waits for that box, and one whose job sleeps
 * on a board.wake (`asleep`) is moved by that wake, as every other step is (`goalsWithNoJob`). On 11-09 the 20:16Z run read sep launch!!'s
 * p144 stuck 4 minutes after land 3076864715 carried the walk 57 fixes, while its job's check wake, set at 20:04Z, waited for staging to serve
 * that land and woke the job at 20:25Z; the 15:54Z and 17:54Z runs read it stuck while the walk 56 wake also waited for the supply hold (t112).
 */
export function withDueWaits(stuck: readonly StuckStep[], due: readonly { chat: string; id: string; text: string; why: string }[],
  held: readonly { chat: string; id: string }[] = [], asleep: (step: { chat: string; id: string }) => boolean = () => false): StuckStep[] {
  const out = stuck.map(step => {
    const found = due.find(entry => entry.chat === step.chat && entry.id === step.id);
    return found ? { ...step, due: found.why } : step;
  });
  for (const entry of due) {
    if (out.some(step => step.chat === entry.chat && step.id === entry.id) || held.some(step => step.chat === entry.chat && step.id === entry.id) || asleep(entry)) continue;
    out.push({ chat: entry.chat, id: entry.id, text: entry.text, due: entry.why });
  }
  return out;
}

/** The other open step of the board that a blocked step's waitFor names, such as CI and RepoOps' p361 waiting for p368 on 10-24. */
export function waitsOnStep(board: ChatBoard | null, id: string): string | undefined {
  const items = new Map<string, PlanItem>();
  walk(board?.plan ?? [], item => { items.set(item.id, item); });
  const step = items.get(id);
  if (step?.status !== "blocked") return undefined;
  return stepIds(step.waitFor ?? "").find(named => named !== id && OPEN.has(items.get(named)?.status ?? "done"));
}

/** The push d9 sends a down chat's root job straight: the chat, the job's session and name, and the stuck steps it owns. */
export interface JobPush { chat: string; session: string; job: string; steps: StuckStep[] }

/**
 * A down chat's stuck step that no push can reach: its job is a subagent of the chat, its root job runs on a box Tailscale reads offline, or it
 * names no job session at all. `call` is the one rlm.create_session call that moves it to a new root job on this box, whose brief has the job
 * claim the step on the board first.
 */
export interface StepMove { chat: string; id: string; text: string; why: string; job: string; call: string }

/** What `downRoutes` reads: the boards, the job names' sessions, both boxes' catalog rows with the box each runs on, the offline boxes and the data dir. */
export interface RouteReads { boards: ReadonlyMap<string, ChatBoard | null>; named: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>; rows: readonly CatalogRow[];
  chats: ReadonlySet<string>; cancelled: ReadonlySet<string>; hostOf?: ReadonlyMap<string, string | null>; away?: ReadonlySet<string>; dataDir?: string }

/** The board-apply command a job runs on a chat's board. */
const boardApply = (chat: string, dataDir: string): string =>
  `cd /home/sieun/.local/share/sieun-pi-chat/current/legacy/prime/user-history && node --import tsx scripts/board-apply.ts ${chat} '<ops>' --data-dir ${dataDir}`;

/** The brief of the root job that takes over a down chat's step: the owner's rule, the step, how to claim it and how to work it with no chat to report to. */
export function moveBrief(input: { chat: string; chatName: string; item: PlanItem; job: string; dataDir: string }): string {
  const { chat, chatName, item, job } = input;
  return [`Owner's words (10-19): "the Chat (and Chat-check-in) MUST BE DESIGNED SO THAT IT ACTIVELY PERSUES AND CLEARS ALL THE TASKS."`, "",
    `You are the job "${job}" of the chat "${chatName}" (${chat}), started by the chat system duty (d9) because that chat fails every turn and nothing moves its step ${item.id}.`,
    `Step ${item.id}: "${item.text}".`, ...item.note ? [`Its note: ${item.note}`] : [], ...item.waitFor ? [`It waits for: ${item.waitFor}`] : [], "",
    `1. First claim the step: run \`${boardApply(chat, input.dataDir)}\` with the ops [{"op":"plan_update","id":"${item.id}","job":${JSON.stringify(job)},"sessionId":"<your own session id>"}].`,
    `2. Work the step to its Done when line, and keep its note current with the same command after each milestone.`,
    `3. Put any ask of the owner on For you, close the step only on the evidence its Done when line names, and send the chat nothing, since nobody reads it until it takes a turn.`,
    `4. Follow the repo's AGENTS.md, write in English and follow the unslop skill.`].join("\n");
}

const boardItem = (reads: Pick<RouteReads, "boards">, chat: string, id: string): PlanItem | undefined => {
  let item: PlanItem | undefined;
  walk(reads.boards.get(chat)?.plan ?? [], candidate => { if (candidate.id === id) item = candidate; });
  return item;
};

/** The catalog rows of a step's job sessions (`stepSessions`), newest first. */
const stepOwners = (item: PlanItem, chat: string, reads: RouteReads): CatalogRow[] => {
  const ids = stepSessions(item, reads.named.get(chat) ?? new Map());
  return reads.rows.filter(row => ids.includes(row.sessionId)).sort((a, b) => ms(b.lastActivityAt) - ms(a.lastActivityAt));
};

/**
 * Why d9 cannot tell whether a stuck step's job still runs, or undefined when it can: every job session the step names runs on a box Tailscale
 * reads offline, or the step names a job that no catalog copy lists while its chat runs on another box, whose copy here lists a new session or
 * subagent late. Such an owner is unknown, not gone, and d9 starts no job in its place. On 10-27 the 07:03Z run's job read sep launch!!'s
 * p106 to p108 job "live search prod reads" (01a17c2c-a7f7) as gone from us-metal02 and started "sep live search prod reads 10-27", while that
 * job was the chat's own Mac subagent, made at 07:04Z for d9's push and active until 08:19Z, so the copy gave the steps back and ended itself.
 */
export function ownerUnknown(item: PlanItem, chat: string, reads: RouteReads): string | undefined {
  const owners = stepOwners(item, chat, reads).filter(row => !reads.cancelled.has(row.sessionId));
  const host = (session: string): string | null => reads.hostOf?.get(session) ?? null;
  const offline = (box: string | null): box is string => box !== null && reads.away?.has(box) === true;
  if (owners.length) {
    const boxes = owners.map(row => host(row.sessionId));
    return boxes.every(offline) ? `its job ${owners[0]!.sessionName ?? owners[0]!.sessionId} runs on ${boxes[0]}, which Tailscale reads offline` : undefined;
  }
  const named = item.sessionId ?? item.job;
  const box = host(chat);
  if (named === undefined || box === null) return undefined;
  return offline(box) ? `its job ${named} belongs to a chat on ${box}, which Tailscale reads offline`
    : `its job ${named} is not in this box's copy of ${box}'s catalog, which lists a new session or subagent of a chat there late`;
}

/** A stuck step whose job d9 cannot see (`ownerUnknown`): its chat's push is its route, and nobody starts a job in its place. */
export interface UnknownOwner { chat: string; id: string; text: string; why: string }
export function unknownOwners(stuck: readonly StuckStep[], reads: RouteReads): UnknownOwner[] {
  return stuck.flatMap(step => {
    const item = step.id ? boardItem(reads, step.chat, step.id) : undefined;
    const why = item && ownerUnknown(item, step.chat, reads);
    return item && why ? [{ chat: step.chat, id: item.id, text: item.text, why }] : [];
  });
}

/** The line of an owner_unknown item, in the flagged slice and the detail file. */
export const unknownLine = (entry: UnknownOwner, chat: string): string => `${chat}: ${entry.id} ${quote(entry.text)} is stuck, and ${entry.why}, ` +
  "so d9 reads its owner as unknown, not gone. Start no job in its place and move no step off it; the chat's push is its route";

/**
 * Where d9's push goes for each stuck step of a chat that cannot take a turn (`down`). A step whose job is a root session (a file under
 * sessions/, no owner chat, no Stop or Archive that still holds) on a box that answers gets the push straight, per job (`pushes`). A step whose
 * job d9 cannot see (`ownerUnknown`) gets neither. Every other step with an id gets a `StepMove` (`moves`). A step's job is its sessionId or the sessions its job name names (`stepSessions`), the newest
 * by its catalog row. d9 pushes a down chat nothing, so until 10-26 such a step had no one to wake its job: frontend bro's job "5180 creators
 * cold load" ended idle at 10:13Z with p330 open while the chat failed every turn on a 429, and the 12:24Z run's job steered it by hand. At
 * 14:19Z its p334, p339 and p340 belonged to subagents of the chat on the Mac, which Tailscale read offline, and the run's job moved them by hand;
 * since 10-27 such steps wait for the Mac (`ownerUnknown`).
 */
export function downRoutes(stuck: readonly StuckStep[], down: ReadonlySet<string>, reads: RouteReads, name: (chat: string) => string = chat => chat.slice(0, 8)):
  { pushes: JobPush[]; moves: StepMove[] } {
  const out = new Map<string, JobPush>();
  const moves: StepMove[] = [];
  for (const step of stuck) {
    if (!step.id || !down.has(step.chat)) continue;
    const item = boardItem(reads, step.chat, step.id);
    if (!item || ownerUnknown(item, step.chat, reads)) continue;
    const owners = stepOwners(item, step.chat, reads);
    const roots = owners.filter(row => !!row.sessionFile && !ROOT_OF.test(row.sessionFile) && !reads.chats.has(row.sessionId) && !reads.cancelled.has(row.sessionId));
    const root = roots.find(row => { const box = reads.hostOf?.get(row.sessionId) ?? null; return box === null || !reads.away?.has(box); });
    if (root) {
      const push = out.get(root.sessionId) ?? out.set(root.sessionId, { chat: step.chat, session: root.sessionId, job: item.job ?? root.sessionName ?? root.sessionId, steps: [] }).get(root.sessionId)!;
      push.steps.push(step);
      continue;
    }
    const why = owners.some(row => ROOT_OF.test(row.sessionFile ?? "")) ? "its job is a subagent of the chat, which only the chat can wake" : "it names no job session that can be woken";
    const job = `${name(step.chat)} ${item.id} job`;
    const brief = moveBrief({ chat: step.chat, chatName: name(step.chat), item, job, dataDir: reads.dataDir ?? "/home/sieun/.prime/agent/browser-chat" });
    moves.push({ chat: step.chat, id: item.id, text: item.text, why, job, call: `await rlm.create_session(${JSON.stringify(brief)}, name=${JSON.stringify(job)})` });
  }
  return { pushes: [...out.values()], moves };
}

/** The line of a move_step item, in the flagged slice and the detail file: the step, why no push reaches it, and the one call that moves it. */
const moveLine = (move: StepMove, chat: string): string => `${chat}: ${move.id} ${quote(move.text)} is stuck in a chat that cannot take a turn, and ${move.why}, ` +
  `so no push reaches it. Move it to a new root job with this one call, whose brief has the job claim ${move.id} on the board: ${move.call}`;

/** The line that names a job push, in the flagged slice and the detail file. */
const jobPushLine = (push: JobPush, chat: string): string => `${chat}'s chat cannot take a turn, so d9 sent its job "${push.job}" (${push.session}) ` +
  `the push about ${push.steps.map(step => step.id).join(", ")} straight`;

/** The text of each job push, tagged like the chat pushes, as a tell to the job's session. */
export function jobPushTells(pushes: readonly JobPush[], tag: string, name: (chat: string) => string): { chat: string; session: string; text: string }[] {
  return pushes.map(push => ({ chat: push.chat, session: push.session, text: `${tag} The chat system duty (d9) found ${push.steps.length === 1 ? "this open step of your chat " + name(push.chat) + ", which names you as its job, and nobody moves it"
    : "these open steps of your chat " + name(push.chat) + ", which name you as their job, and nobody moves them"}: ${push.steps.map(stuckItem).join(", ")}. ` +
    "Your chat fails every turn, so d9 sends this to you and not to it, and nobody reads what you send it. Work each step to its Done when line now, " +
    "keep its note on the board current with board-apply, put any ask of the owner on For you, and do not wait for your chat's answer." }));
}

/** The pushes.jsonl line of each job push: its chat, the job's session and the steps it names. */
export const jobPushRecords = (pushes: readonly JobPush[], tag: string, at: number): Push[] =>
  pushes.map(push => ({ at, chat: push.chat, session: push.session, tag, items: push.steps.flatMap(step => step.id ? [step.id] : []) }));

export interface ChatSystemFacts {
  names: ReadonlyMap<string, string>;
  /** The serial asks earlier runs recorded in PUSHES_FILE (`serialAsked`); absent: none. */
  serialAsked?: ReadonlyMap<string, number>;
  /** When the run measured, for the serial ask's elapsed time (`SERIAL_MS`); absent: no serial ask, as in a check of one duty's fix. */
  now?: number;
  stuck: readonly StuckStep[];
  upkeep: readonly PlanFlag[];
  /**
   * `pct` is the green share of every judged duty, the :5184 chats' too, which d9 reports; `primePct` is the share over the Prime chats alone
   * (`noPush` left out), the one d9's pushes can move and its verdict judges.
   */
  fleet: { pct: number; primePct: number; red: readonly RedDuty[] };
  stuckDuties: readonly { chat: string; duty?: string; line: string }[];
  /** The open steps and red duties held on a box Tailscale reads offline (`HostHeldStep`), by chat id; absent: none. */
  hostHeld?: readonly { chat: string; id: string; host: string; duty?: string }[];
  /** Per chat, the open goals with no live job (`goalsWithNoJob`) the run's job pushes it on, beside its stuck duties. */
  idleGoals: readonly { chat: string; goals: readonly PlanItem[] }[];
  /** The pushes the last run's job sent, as they went. */
  followUps: readonly PushCheck[];
  /** The chats on the push list or the follow-ups that cannot take a turn; d9 sends them no push. */
  down?: readonly ChatDown[];
  /** Every Prime chat and recent job whose turns all failed on one error for FAILING_MS or longer (`failingRun`), counted in turns_failing_30m. */
  failing?: readonly FailingSession[];
  /** The pushes d9 sends straight to the root jobs of down chats' stuck steps (`downRoutes`). */
  jobPushes?: readonly JobPush[];
  /** The down chats' stuck steps no push reaches, each with the call that moves it to a new root job (`downRoutes`). */
  stepMoves?: readonly StepMove[];
  /** The stuck steps whose job d9 cannot see (`unknownOwners`), which nobody replaces. */
  unknownOwners?: readonly UnknownOwner[];
  /** The :5184 chats sw factory runs (`readAppsChats`), counted in duties_green_pct alone and left off every list that asks the run to act (`actingFacts`). */
  noPush?: ReadonlySet<string>;
  detail: string;
}

/** The green share over every judged duty (`pct`) and over the Prime chats alone, the `noPush` chats left out (`primePct`). */
export const fleetShares = (duties: readonly Pick<FleetDuty, "chat" | "green" | "pending">[], noPush: ReadonlySet<string>): { pct: number; primePct: number } =>
  ({ pct: greenPct(duties), primePct: greenPct(duties.filter(duty => !noPush.has(duty.chat))) });

/**
 * The red duties of a chat that a push follow-up still waits on: none red only on counts that age out, and none held on an offline box
 * (`hostHeld`), which takes no push. The 11-30 21:50Z check run asked to steer metal-management again about d1, the duty it held on the Mac.
 */
export const followedReds = (red: readonly Pick<RedDuty, "chat" | "duty" | "agingSince">[], hostHeld: readonly { chat: string; id: string; duty?: string }[], chat: string): Set<string> =>
  new Set(red.filter(duty => duty.chat === chat && duty.agingSince === undefined &&
    !hostHeld.some(held => held.chat === chat && held.duty !== undefined && held.id === duty.duty)).map(duty => duty.duty));

/** How many runs in a row a red duty missed, in words; a duty red on skipped runs' measures alone says so (`FleetDuty.skipped`). */
export const missRuns = (duty: Pick<RedDuty, "misses" | "skipped">): string =>
  `${duty.misses} ${duty.skipped ? "skipped " : ""}${duty.misses === 1 ? "run" : "runs in a row"}`;
/**
 * The facts with every chat in `noPush` left out of each list that asks the run to act, and the green percent kept as read. On 11-09 the 10:13 KST
 * run read fix_not_moving 1 from seo d1 dropped_pages, and its job dropped p117 on seo's board and started a session for a new step there.
 */
export function actingFacts(facts: ChatSystemFacts): ChatSystemFacts {
  const keep = (chat: string): boolean => !facts.noPush?.has(chat);
  const acts = <T extends { chat: string }>(items: readonly T[]): T[] => items.filter(item => keep(item.chat));
  return { ...facts, stuck: acts(facts.stuck), upkeep: acts(facts.upkeep), fleet: { ...facts.fleet, red: acts(facts.fleet.red) },
    stuckDuties: acts(facts.stuckDuties), idleGoals: acts(facts.idleGoals), followUps: facts.followUps.filter(check => keep(check.push.chat)),
    ...facts.hostHeld ? { hostHeld: acts(facts.hostHeld) } : {}, ...facts.down ? { down: acts(facts.down) } : {},
    ...facts.failing ? { failing: acts(facts.failing) } : {},
    ...facts.jobPushes ? { jobPushes: acts(facts.jobPushes) } : {}, ...facts.stepMoves ? { stepMoves: acts(facts.stepMoves) } : {},
    ...facts.unknownOwners ? { unknownOwners: acts(facts.unknownOwners) } : {} };
}

/**
 * The owner of each red duties_green_pct counts (`RedOwners`), first class that fits: a sw factory chat, a count that ages out, a fix the owner's
 * todo holds, a live fix or the duty's own job at work, a stuck duty (`none`, matched by chat alone when the entry names no duty), else its own
 * duty's runs, which push it until d9 counts it as stuck. On 11-20 each d9 run was told to start a job for duties_green_pct at 66.6% though
 * none of its 23 reds was stuck: 5 had a live fix job, 8 waited on t112 or t81, 4 aged out, 4 sat in sw factory chats and 2 were their own duties' to push.
 */
export function redOwners(all: Pick<ChatSystemFacts, "fleet" | "stuckDuties" | "noPush">): RedOwners {
  const owners: RedOwners = { live: 0, owner: 0, aging: 0, swFactory: 0, ownRuns: 0, none: 0 };
  const stuck = (duty: RedDuty): boolean => all.stuckDuties.some(entry => entry.chat === duty.chat && (entry.duty === undefined || entry.duty === duty.duty));
  for (const duty of all.fleet.red) {
    owners[all.noPush?.has(duty.chat) ? "swFactory" : duty.agingSince !== undefined ? "aging" : duty.held ?? duty.leadHeld ? "owner"
      : duty.fix ?? duty.working ? "live" : stuck(duty) ? "none" : "ownRuns"]++;
  }
  return owners;
}

/**
 * The precheck output from the facts: the five metrics, and per metric a count line with the detail path and up to 3 examples. The red duties
 * of the `noPush` chats count in duties_green_pct alone (`actingFacts`), and one line names them as the chats the run leaves alone.
 */
export function chatSystemOutput(all: ChatSystemFacts): PrecheckOutput {
  const facts = actingFacts(all);
  const name = (chat: string): string => facts.names.get(chat) ?? chat.slice(0, 8);
  const stuckCount = facts.stuck.reduce((sum, entry) => sum + (entry.count ?? 1), 0);
  const down = new Set((facts.down ?? []).map(entry => entry.chat));
  const flagged: FlaggedSlice[] = (facts.down ?? []).map(entry => ({ kind: "chat_down", chat: entry.chat, excerpt: `${downLine(entry, name(entry.chat))}.` }));
  const failing = facts.failing ?? [];
  for (const entry of failing) flagged.push({ kind: "turns_failing", chat: entry.chat, excerpt: `${failingLine(entry, name(entry.chat))}; find why it fails and fix it.` });
  for (const push of facts.jobPushes ?? []) flagged.push({ kind: "job_push", chat: push.chat, excerpt: `${jobPushLine(push, name(push.chat))}; send it nothing again.` });
  for (const move of facts.stepMoves ?? []) flagged.push({ kind: "move_step", chat: move.chat, item: move.id, excerpt: moveLine(move, name(move.chat)) });
  for (const entry of facts.unknownOwners ?? []) flagged.push({ kind: "owner_unknown", chat: entry.chat, item: entry.id, excerpt: `${unknownLine(entry, name(entry.chat))}.` });
  const head = (kind: string, count: number, what: string, chats: number) => {
    if (count) flagged.push({ kind, excerpt: `${count} ${what} in ${chats} ${chats === 1 ? "chat" : "chats"}; every one is in ${facts.detail}.` });
  };
  const chats = (items: readonly { chat: string }[]) => new Set(items.map(item => item.chat)).size;
  head("stuck_steps", stuckCount, "open steps nobody moves", chats(facts.stuck));
  for (const entry of spread(facts.stuck, EXAMPLES)) {
    flagged.push({ kind: "stuck_steps", chat: entry.chat, ...entry.id ? { item: entry.id } : {},
      excerpt: !entry.id ? `${name(entry.chat)}: ${entry.count} open steps nobody moves.` : entry.due
        ? `${name(entry.chat)}: ${entry.id} ${quote(entry.text ?? "")} still waits, though its wait is over: ${entry.due}.`
        : `${name(entry.chat)}: ${entry.id} ${quote(entry.text ?? "")} is open and nobody moves it.` });
  }
  for (const group of hostGroups(facts.hostHeld ?? [])) {
    const one = group.steps.length === 1;
    const duties = group.steps.filter(step => step.duty !== undefined).length;
    const runs = !duties ? (one ? "its job runs" : "their jobs run") : duties === group.steps.length ? (one ? "its chat runs" : "their chats run")
      : `the ${duties === group.steps.length - 1 ? "step's job" : "steps' jobs"} and the ${duties === 1 ? "duty's chat" : "duties' chats"} run`;
    flagged.push({ kind: "host_held", excerpt: `${group.title}: ${runs} on ${group.host}, which Tailscale reads ` +
      `offline, so ${one ? "it waits" : "they wait"} for the box; push nothing and add no For you todo for ${one ? "it" : "them"}; ` +
      `${one ? "it counts" : "they count"} as stuck again once the box answers and nothing moves ${one ? "it" : "them"}. ` +
      `Every one is in ${facts.detail}.` });
  }
  head("plan_upkeep", facts.upkeep.length, "open plan items that are upkeep or have no done line", chats(facts.upkeep));
  for (const item of spread(facts.upkeep, EXAMPLES)) flagged.push({ kind: "plan_upkeep", chat: item.chat, item: item.id, excerpt: `${name(item.chat)}: ${item.id} ${quote(item.text)} ${item.why}.` });
  head("red_duty", facts.fleet.red.length, "red duties", chats(facts.fleet.red));
  for (const duty of spread(facts.fleet.red.filter(duty => duty.agingSince === undefined), EXAMPLES)) {
    flagged.push({ kind: "red_duty", chat: duty.chat, item: duty.duty, excerpt: `${name(duty.chat)}: ${duty.name} (${duty.duty}) is red` +
      (duty.metric ? `, ${duty.metric.key} ${shownValue(duty.metric.value, duty.metric.target)} against ${duty.metric.op} ${show(duty.metric.target)}` : "") + `, ${missRuns(duty)}.` });
  }
  const aging = facts.fleet.red.filter(duty => duty.agingSince !== undefined);
  if (aging.length) flagged.push({ kind: "aging_duty", excerpt: `${aging.map(duty => `${name(duty.chat)} ${duty.duty}`).join(", ")} ${aging.length === 1 ? "is" : "are"} red only on ` +
    "counts over a trailing window with no new event since the run before, which fall as old events leave the window; they owe no fix job, so push nothing for them." });
  const waiting = facts.fleet.red.filter(duty => duty.windowWait !== undefined && duty.fix !== undefined && duty.agingSince === undefined && !duty.held);
  for (const duty of waiting) {
    flagged.push({ kind: "fix_window_wait", chat: duty.chat, item: duty.duty, excerpt: `${name(duty.chat)}: ${duty.name} (${duty.duty}) misses ${duty.metric?.key ?? "a windowed count"}, ` +
      `a count over a trailing window that can show ${duty.fix}'s fix at ${minute(duty.windowWait!)} at the earliest, since ${duty.fix}'s job waits inside that window ` +
      `or the window still holds what came before ${duty.fix}'s first run; push no replacement for ${duty.fix}.` });
  }
  head("stuck_duty", facts.stuckDuties.length, "red duties with no live fix job", chats(facts.stuckDuties));
  for (const duty of spread(facts.stuckDuties, EXAMPLES)) flagged.push({ kind: "stuck_duty", chat: duty.chat, excerpt: `${duty.line}.` });
  const notMoving = fixNotMoving(facts.fleet.red, name, facts.serialAsked, facts.now);
  head("fix_not_moving", notMoving.length, "red duties whose live fix job does not move the number", chats(notMoving));
  for (const duty of spread(notMoving, EXAMPLES)) flagged.push({ kind: "fix_not_moving", chat: duty.chat, item: duty.duty, excerpt: `${duty.line}.` });
  for (const duty of unreadFixes(facts.fleet.red)) {
    flagged.push({ kind: "fix_unread", chat: duty.chat, item: duty.duty, excerpt: `${name(duty.chat)}: ${duty.name} (${duty.duty}) misses ${duty.metric!.key} under ${duty.fix}, ` +
      `whose job worked at ${minute(duty.unreadWork!)}, after the duty's newest reading, so this run starts a verify run of ${duty.duty} and the next d9 run judges ${duty.fix} on it; push no replacement for ${duty.fix}.` });
  }
  const pushes = pushList({ ...facts, notMoving }).filter(entry => !down.has(entry.chat));
  if (pushes.length) flagged.push({ kind: "push", excerpt: `${pushes.length} ${pushes.length === 1 ? "chat has" : "chats have"} a goal with no live job, an open step nobody moves, a red duty with no fix job ` +
    `or with a fix that does not move it, or a plan item that is upkeep or has no done line; ` +
    `message each one, as the push list in ${facts.detail} says.` });
  for (const check of facts.followUps.filter(check => check.away && !check.delivered)) {
    flagged.push({ kind: "push_queued", chat: check.push.chat, excerpt: `${name(check.push.chat)}: the last run's push ${check.push.tag} about ${check.push.items.join(", ")} ` +
      `waits in the queue, since the chat runs on ${check.away}, which Tailscale reads offline; it lands when the box answers, so send it nothing again.` });
  }
  for (const check of facts.followUps.filter(check => (!check.read || !check.jobStarted) && !(check.away && !check.delivered) && !check.settled && !down.has(check.push.chat))) {
    flagged.push({ kind: "push_followup", chat: check.push.chat, excerpt: `${name(check.push.chat)}${check.push.session ? ` job ${check.push.session}` : ""}: the last run's push ${check.push.tag} about ${check.push.items.join(", ")} ` +
      `${!check.delivered ? "never reached its transcript" : !check.read ? "reached it, but the chat has not answered" : "was read, but no job started since"}; steer it again.` });
  }
  const swFactory = all.fleet.red.filter(duty => all.noPush?.has(duty.chat));
  if (swFactory.length) flagged.push({ kind: "sw_factory_red", excerpt: `${swFactory.map(duty => `${name(duty.chat)} ${duty.duty}`).join(", ")} ` +
    `${swFactory.length === 1 ? "is" : "are"} red in :5184 chats sw factory runs and count in duties_green_pct alone; message, steer or change the board of none of them.` });
  return {
    metrics: { stuck_steps_all: stuckCount, plan_upkeep_all: facts.upkeep.length, duties_green_pct: facts.fleet.pct, stuck_duties: facts.stuckDuties.length,
      fix_not_moving: notMoving.length, [PRIME_GREEN]: facts.fleet.primePct, turns_failing_30m: failing.length },
    flagged,
    redOwners: { duties_green_pct: redOwners(all), [PRIME_GREEN]: redOwners(facts) },
  };
}

/**
 * Per chat, what the run's job pushes it on: its open goals with no live job, its open steps nobody moves that are not those goals, its red
 * duties with no fix job or with a fix that does not move them (`fixNotMoving`), its red windowed counts with no lastEventAt (`unreadWindows`),
 * and its plan items that are upkeep or have no done line. Until 10-19 a chat with only plan items was on no push list, so no run messaged it:
 * at 20:22Z the 26 items sat in 6 chats, and 4 of those chats were on no list. Until 10-24 a chat with only stuck steps got no push either: at
 * 00:49Z CI and RepoOps' p361 (blocked, waitFor p368, no job) was the only stuck step, and the duty job linked it to p368's job by hand.
 */
export function pushList(facts: Pick<ChatSystemFacts, "idleGoals" | "stuckDuties" | "upkeep"> & { stuck?: readonly StuckStep[];
  lagging?: readonly { chat: string; line: string }[]; notMoving?: readonly NotMoving[] }):
  { chat: string; goals: readonly PlanItem[]; steps: StuckStep[]; duties: string[]; upkeep: PlanFlag[]; serials?: string[] }[] {
  const chats = new Map<string, { goals: readonly PlanItem[]; steps: StuckStep[]; duties: string[]; upkeep: PlanFlag[]; serials?: string[] }>();
  const at = (chat: string) => chats.get(chat) ?? chats.set(chat, { goals: [], steps: [], duties: [], upkeep: [] }).get(chat)!;
  for (const entry of facts.idleGoals) if (entry.goals.length) at(entry.chat).goals = entry.goals;
  for (const step of facts.stuck ?? []) if (!chats.get(step.chat)?.goals.some(goal => goal.id === step.id)) at(step.chat).steps.push(step);
  for (const duty of [...facts.stuckDuties, ...facts.lagging ?? [], ...facts.notMoving ?? []]) at(duty.chat).duties.push(duty.line);
  for (const duty of facts.notMoving ?? []) if (duty.asks) (at(duty.chat).serials ??= []).push(duty.asks);
  for (const item of facts.upkeep) at(item.chat).upkeep.push(item);
  return [...chats].map(([chat, entry]) => ({ chat, ...entry }));
}

/** Where each push d9 sends is recorded, one JSON line per message, for the next run to check. */
const PUSHES_FILE = join(homedir(), "work/plan-audit/pushes.jsonl");
/** Which chat each scheduled run spot-audited, one JSON line `{ at, chat }` per run, so `spotPick` can prefer the chats audited longest ago. */
const SPOT_PICKS_FILE = join(homedir(), "work/plan-audit/spot-picks.jsonl");

/**
 * The chat this run spot-audits: one at random among the chats in `ids` not yet picked in the current cycle, where a cycle closes once every
 * chat in `ids` has been picked. So each chat gets one audit per `ids.length` runs, in a new random order each cycle, and a chat new to `ids`
 * joins the open cycle. Until 10-26 it picked from all of `ids` each run, and the 10-25 21:40Z, 10-26 04:2xZ and 06:24Z runs all audited
 * "spec and monitoring system", whose plan was done and whose one duty was green, about 10 of 58 audits since 10-20.
 */
/**
 * The chats the spot audit picks from: `ids` without the moved Prime copies and without a dormant chat, one whose check-in the owner paused
 * or that holds no duty, and whose plan holds no open step. ops guy (+observability) handed all its work to :5184 devops guy on 11-25, kept no
 * duty and an unpaused daily check-in, and drew the 05:27Z and 06:27Z audits on 11-27, both finding nothing. SEO guy (goals handed to :5184
 * seo on 10-30, both duties and the check-in paused) drew 5 of the audits from 10-30 to 11-21 and each found nothing; designer bro, metal-management and spec and monitoring system read the same way on 11-21.
 * Falls back to every unmoved chat when all are dormant.
 */
/**
 * Whether the plan has an open step with no open child that no open owner todo covers (`todoForStep`). A paused chat whose open steps all
 * wait on the owner's For you todos has nothing to audit: designer bro (check-in paused 10-22, p462 and p483 blocked on t72 and t71 since
 * 11-13) drew 7 of the 30 audits from 12-02 to 12-05, and each found nothing.
 */
export function planHasUnheldStep(board: ChatBoard | null): boolean {
  if (!planHasOpenStep(board)) return false;
  const asks = (board?.todos ?? []).filter(todo => todo.from === "agent" && !todo.done);
  let unheld = false;
  walk(board?.plan ?? [], item => {
    if (OPEN.has(item.status) && !(item.children ?? []).some(child => OPEN.has(child.status)) && !todoForStep(item, asks)) unheld = true;
  });
  return unheld;
}

/**
 * The chats that hold a duty of their own. The check-in's runs sit in the same runs file under CHECK_IN_DUTY_ID, so `dutyFleet` lists a
 * check-in as a duty; counting it kept ops guy (+observability), whose work moved to :5184 devops guy with no duty left, out of the dormant set,
 * and it drew the 19:28Z audit on 11-28 with nothing to find.
 */
export function dutyChats(duties: readonly Pick<FleetDuty, "chat" | "duty">[]): Set<string> {
  return new Set(duties.filter(duty => duty.duty !== CHECK_IN_DUTY_ID).map(duty => duty.chat));
}

export function spotCandidates(ids: readonly string[], moved: ReadonlySet<string>, paused: ReadonlySet<string>, boards: ReadonlyMap<string, ChatBoard | null>): string[] {
  const live = ids.filter(id => !moved.has(id));
  const awake = live.filter(id => !paused.has(id) || planHasUnheldStep(boards.get(id) ?? null));
  return awake.length ? awake : live;
}

export function spotPick(ids: readonly string[], picks: readonly { at: number; chat: string }[], random: () => number = Math.random): string {
  const open = new Set<string>();
  for (const pick of [...picks].sort((a, b) => a.at - b.at)) {
    if (!ids.includes(pick.chat)) continue;
    open.add(pick.chat);
    if (open.size === new Set(ids).size) open.clear();
  }
  // A new cycle skips the chat the last run audited: ops guy drew both the 05:27Z and 06:27Z audits on 11-27, the first closing a cycle.
  const newest = [...picks].sort((a, b) => b.at - a.at).find(pick => ids.includes(pick.chat))?.chat;
  const due = ids.filter(id => !open.has(id));
  const fresh = due.length > 1 ? due.filter(id => id !== newest) : due;
  return fresh[Math.floor(random() * fresh.length)]!;
}

/** The held steps and duties grouped by box, with the detail section's title: "41 steps and 1 red duty wait on mac". */
export function hostGroups<T extends { host: string; duty?: string }>(steps: readonly T[]): { host: string; title: string; steps: T[] }[] {
  const groups = new Map<string, { host: string; steps: T[] }>();
  for (const step of steps) (groups.get(step.host) ?? groups.set(step.host, { host: step.host, steps: [] }).get(step.host)!).steps.push(step);
  const count = (n: number, one: string, many: string) => n ? [`${n} ${n === 1 ? one : many}`] : [];
  return [...groups.values()].map(group => {
    const duties = group.steps.filter(step => step.duty !== undefined).length;
    const words = [...count(group.steps.length - duties, "step", "steps"), ...count(duties, "red duty", "red duties")].join(" and ");
    return { ...group, title: `${words} ${group.steps.length === 1 ? "waits" : "wait"} on ${group.host}` };
  });
}

/**
 * This box's hosts.json name (the machine's hostname when hosts.json does not read) and the other boxes Tailscale reads offline now
 * (`peerReach`); none when hosts.json or Tailscale does not read.
 */
async function awayHosts(): Promise<{ self: string; away: AwayHost[] }> {
  try {
    const registry = await loadHosts();
    const status = await readTailscaleStatus();
    const self = selfHost(registry)?.name ?? hostname();
    return { self, away: status ? registry.hosts.flatMap(host => {
      const reach = host.name === self ? { online: true as const } : peerReach(status, host.address);
      return reach.online ? [] : [{ name: host.name, ...reach.lastSeen ? { lastSeen: reach.lastSeen } : {} }];
    }) : [] };
  } catch { return { self: hostname(), away: [] }; }
}

/** What a push asks of a chat, after the list of its items. */
const PUSH_ASK = "Give each goal a live job this turn, each open step nobody moves a live job, a For you todo or a close (a blocked step that waits for another " +
  "step of your chat can name that step's live job as its job), each red duty a fix job on a step linked to it, each red duty whose live fix does not move its number a " +
  "root-cause job that replaces that fix, each duty that reads as a lagging window lastEventAt in its precheck, and each listed plan item a \"Done when\" " +
  "note, a duty metric or a close. Reply in your own chat, not to d9.";

/** One stuck step in a push: its id and title with the step its wait names, or the count of a chat whose check-in named no ids. */
const stuckItem = (step: StuckStep): string => step.id
  ? `${step.id} ${quote(step.text ?? "")}${step.due ? ` (its wait is over: ${step.due}, so clear the wait and do its next step or close it)`
    : step.waitsOn ? ` (blocked on ${step.waitsOn}, so it can name ${step.waitsOn}'s live job)` : ""}`
  : `${step.count ?? 1} with no ids in its check-in`;

/** One chat's line of the push list: its idle goals, its stuck steps, its red duty lines and its upkeep items. */
export function pushItems(entry: ReturnType<typeof pushList>[number]): string {
  return [
    entry.goals.length ? `goals with no live job ${entry.goals.map(goal => `${goal.id} ${quote(goal.text)}`).join(", ")}` : "",
    entry.steps.length ? `open steps nobody moves ${entry.steps.map(stuckItem).join(", ")}` : "",
    ...entry.duties,
    entry.upkeep.length ? `plan items to give a "Done when" note, move into a duty metric or close: ${entry.upkeep.map(item => `${item.id} ${quote(item.text)} ${item.why}`).join(", ")}` : "",
  ].filter(Boolean).join("; ");
}

/**
 * The pushes the server sends itself (`PrecheckOutput.tells`), so they go out on every run whatever the pool does. From 17:03Z on 10-22 to
 * 01:00Z on 10-23 no d9 push went out: the 20:09Z, 22:09Z and 00:10Z jobs each failed their first turn on "API key for provider anthropic is
 * temporarily unavailable", sat until the runner replaced them, and the runs between were skipped, so 8 chats whose fix did not move never
 * got the root-cause ask.
 */
/** The tag a run's pushes open with, `[d9 push <ISO minute>Z]`, which the feed reads as a server note by its prefix (`D9_PUSH_PREFIX`). */
export const pushTag = (now: number): string => `${D9_PUSH_PREFIX}${new Date(now).toISOString().slice(0, 16)}Z]`;

export function pushTells(pushes: ReturnType<typeof pushList>, tag: string): { chat: string; text: string }[] {
  return pushes.map(entry => ({ chat: entry.chat, text: `${tag} The chat system duty (d9) found these in your chat: ${pushItems(entry)}. ${PUSH_ASK}` }));
}

/**
 * Whether this precheck records its pushes in PUSHES_FILE: only a scheduled or verify run (PRECHECK_MODE "run"), the one whose tells the server
 * sends. An after-job measure or a hand run recorded pushes that never went out, so the next run flagged them as never delivered: on 10-23 the
 * 14:24Z after-job measure and a 14:31Z precheck the server never logged left 4 such lines for Crawler VP and the Railway chat, and the 00:35 KST job was asked to steer
 * both again about messages neither was ever sent.
 */
export const recordsPushes = (mode: string | undefined): boolean => mode === "run";

/**
 * The pushes.jsonl line of each push: the plan and duty ids it names. A red duty with no live fix reads "(duty field d4/commits_not_live)"
 * rather than "(d4)": until 10-26 its push recorded no item, so the 04:32 KST run asked to steer Slack green again "about " nothing.
 */
export function pushRecords(pushes: ReturnType<typeof pushList>, tag: string, at: number): { at: number; chat: string; tag: string; items: string[] }[] {
  return pushes.map(entry => {
    const items = [...entry.goals.map(goal => goal.id), ...entry.steps.flatMap(step => step.id ? [step.id] : []),
      ...entry.duties.flatMap(line => [...line.matchAll(/\((d\d+|checkin)\)|\(duty field (d\d+|checkin)\//g)].map(match => (match[1] ?? match[2])!)),
      ...entry.upkeep.map(item => item.id), ...entry.serials ?? []];
    return { at, chat: entry.chat, tag, items: [...new Set(items)] };
  });
}

/** What the spot audit reads: the chat's board, its duties, the chat service's job list and agent_observe, never its transcript or session file (global rule). */
export function spotAuditLines(input: { spot: string; title: string; host?: string | undefined; dataDir: string; jobs: readonly CatalogRow[];
  log: string; asks: readonly { at: string; text: string }[] }): string[] {
  const { spot, dataDir } = input;
  const working = input.jobs.filter(row => row.activity === "working");
  return [
    `## Spot audit: ${input.title}`, "",
    `1. The chat is ${spot}, and it runs on ${input.host ?? "a box this box has no catalog copy for"}.`,
    `2. Its board is ${join(dataDir, "boards", `${spot}.json`)}: read its open plan, each step's note and requirements, and its todos.`,
    `3. Its duties are ${join(dataDir, "duties", `${spot}.json`)}, and their runs are ${join(dataDir, "duties", `${spot}.runs.jsonl`)}.`,
    `4. The chat service's job list holds ${input.jobs.length} jobs of it, ${working.length} working now` +
      `${working.length ? `: ${working.map(row => `${row.sessionName ?? row.sessionId.slice(0, 8)} (${row.sessionId})`).join(", ")}` : ""}.`,
    "5. Read each job's status with agent_observe where it can see the chat, and compare the board, the duties and the jobs with the owner's asks below.",
    "6. Fix what is off: a step that is upkeep, a step with no done line or no live owner, a duty that checks something the owner did not ask for or misses what he did, a red duty with no fix job (one this file marks as red only on counts that age out owes none), and an ask of his that nothing on the board carries.",
    `7. Append what you found and what you fixed to ${input.log}, under a heading with the time and the chat's name, and send the owner nothing.`, "",
    "The owner's last messages in it, newest last:", "",
    ...input.asks.length ? input.asks.map(ask => `- ${ask.at}: ${JSON.stringify(ask.text)}`) : ["- None found in its last 4 MB of messages."], "",
  ];
}

const today = (now: number): string => new Date(now).toISOString().slice(0, 10);
const section = (title: string, lines: readonly string[]): string => [`## ${title}`, "", ...lines.length ? lines.map((line, index) => `${index + 1}. ${line}`) : ["None."], ""].join("\n");

const idsIn = async (dataDir: string, file: string): Promise<Set<string>> => {
  const value = JSON.parse(await readFile(join(dataDir, file), "utf8").catch(() => "{}")) as { ids?: unknown };
  return new Set((Array.isArray(value.ids) ? value.ids : []).filter((id): id is string => typeof id === "string"));
};

/**
 * Every check-in's standing (`checkInStandings`): each owner chat's, and each thread's that has a check-in in its duties file while it is no
 * longer a chat. A chat's newest check-in is the later of its duties file's lastRunAt and its newest check-in record (`runs`, newest first).
 */
async function checkInSchedule(dataDir: string, now: number, chats: readonly { id: string; runs: readonly DutyRunRecord[] }[], boards: ReadonlyMap<string, ChatBoard | null>) {
  const store = new DutyStore(dataDir);
  const [index, archived, cleanRoom] = await Promise.all([idsIn(dataDir, "chats.json"), idsIn(dataDir, "archived-chats.json"), idsIn(dataDir, CLEAN_ROOM_CHATS_FILE)]);
  const owner = new Set(chats.map(chat => chat.id));
  const recorded = new Map<string, number | null>();
  for (const id of await store.chats()) {
    if (archived.has(id) || (index.has(id) && !owner.has(id))) continue;
    const file = await store.read(id).catch(() => null);
    const newest = chats.find(chat => chat.id === id)?.runs.find(run => run.duty === CHECK_IN_DUTY_ID)?.at;
    const at = Math.max(file?.checkIn?.lastRunAt ?? -Infinity, newest ?? -Infinity);
    if (file?.checkIn || owner.has(id)) recorded.set(id, Number.isFinite(at) ? at : null);
  }
  const settings = await checkInSettings(join(dataDir, "check-in-settings.json")).all().catch(() => ({}));
  const planOpen = new Map([...boards].map(([id, board]) => [id, board ? planHasOpenStep(board) : true] as const));
  return checkInStandings({ now, chats: owner, archived, cleanRoom, recorded, settings, planOpen });
}

/**
 * Every Prime chat, and every job of one that worked in the last RECENT_MS, whose transcript ends in a run of failed turns (`failingRun`).
 * A job here is any catalog row whose file sits under the chat's session artifacts or whose session a board step names (`jobsByChat`).
 */
async function failingSessions(chats: readonly string[], jobs: ReadonlyMap<string, readonly CatalogRow[]>, listed: ReadonlyMap<string, { file?: string }>,
  copies: readonly string[], names: ReadonlyMap<string, string>, now: number): Promise<FailingSession[]> {
  const out: FailingSession[] = [];
  const read = async (chat: string, session: string, name: string, job: boolean, file: string | undefined) => {
    const copy = localCopy(file);
    const run = copy ? failingRun(await tail(copy.file, FAILING_TAIL_BYTES), now) : undefined;
    if (run) out.push({ chat, session, name, job, ...run });
  };
  for (const chat of chats) {
    await read(chat, chat, names.get(chat) ?? chat.slice(0, 8), false, pushedFile(listed, copies, chat));
    for (const row of jobs.get(chat) ?? []) {
      if (row.sessionId === chat || now - ms(row.lastActivityAt ?? row.modified) > RECENT_MS) continue;
      await read(chat, row.sessionId, row.sessionName ?? row.sessionId.slice(0, 8), true, row.sessionFile);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("chat-system: OUTPUT_FILE is not set\n"); process.exit(2); }
  const now = Date.now();
  const dataDir = chatDataDir();
  const detail = `${output.replace(/\.json$/, "")}.md`;
  const files = await catalogCopyFiles(dataDir);
  const copies = files.map(copy => copy.text);
  const ids = await ownerChats(dataDir);
  const listed = listedSessions(copies, ids);
  const names = new Map(ids.map(id => [id, listed.get(id)?.name ?? id.slice(0, 8)] as const));
  // The :5184 chats count beside the Prime chats, and the paused Prime copy of a chat that moved there counts no more (`movedPrimeChats`).
  const apps = await readAppsChats();
  const moved = movedPrimeChats(apps.chats, names);
  const counted = (entry: { chat: string }): boolean => !moved.has(entry.chat);
  for (const chat of apps.chats) names.set(chat.id, `${chat.name} (:5184)`);
  const appsIds = new Set(apps.chats.map(chat => chat.id));
  const plan = await planInputs(dataDir, now, names);
  const parsed = files.map(copy => { try { return { host: copy.host, rows: (JSON.parse(copy.text) as { rows?: CatalogRow[] }).rows ?? [] }; } catch { return { host: copy.host, rows: [] }; } });
  const rows = parsed.flatMap(copy => copy.rows);
  const jobs = jobsByChat(rows, plan.boards);
  const { self, away } = await awayHosts();
  const owners = withCatalogOwners(plan, jobs, now, rows);
  plan.poolWaiting = new Set([...plan.poolWaiting, ...await mirroredParkOwners(plan.boards, owners.named, parsed, now, relayTail(new Set(away.map(host => host.name))))]);
  const linkChats = [...plan.chats.filter(chat => !moved.has(chat.id)), ...apps.chats.map(chat => ({ id: chat.id, name: chat.name }))];
  const appsLinks = { chats: linkChats, boards: await linkedAppsBoards(plan.boards, appsIds, linkChats) };
  const owned = planCounts({ ...plan, ...owners, away: new Set(away.map(host => host.name)), hosts: copyHosts([...parsed, ...await mirroredSessions()], self), holds: hostHolds(away), linked: appsLinks });
  const runsByChat = new Map(plan.chats.map(chat => [chat.id, chat.runs]));
  const poolCut = await poolCutJobs(owned.redDuties, runsByChat, id => listedSessions(copies, [id]).get(id)?.file);
  const measuring = await measuringRuns(dataDir, owned.redDuties, now);
  const counts = { ...owned, redDuties: withoutWorkingRuns(owned.redDuties, runsByChat, rows, now, poolCut, await poolTrees(), measuring) };
  const text = (chat: string, id: string): string | undefined => {
    let found: string | undefined;
    walk(plan.boards.get(chat)?.plan ?? [], item => { if (item.id === id) found = item.text; });
    return found;
  };
  const hostHeld = owned.hostHeld.map((step: HostHeldStep) => ({ chat: step.chat.id, id: step.id, host: step.host,
    text: step.duty ?? text(step.chat.id, step.id) ?? "", ...step.waitsOn ? { waitsOn: step.waitsOn } : {}, ...step.duty ? { duty: step.duty } : {} }));
  const primeStuck = counts.stuck.filter(entry => !moved.has(entry.chat.id)).flatMap((entry): ChatSystemFacts["stuck"] => entry.items.length
    ? entry.items.map(id => { const waitsOn = waitsOnStep(plan.boards.get(entry.chat.id) ?? null, id);
      return { chat: entry.chat.id, id, text: text(entry.chat.id, id) ?? "", ...waitsOn ? { waitsOn } : {} }; })
    : [{ chat: entry.chat.id, count: entry.value }]);
  const upkeep = plan.chats.filter(chat => !plan.pausedChats.has(chat.id) && !moved.has(chat.id)).flatMap(chat => planUpkeep(chat.id, plan.boards.get(chat.id) ?? null));
  const fleet = await dutyFleet({ dataDir, now, sessions: daemonSessions, chats: plan.chats });
  const appsDuties = apps.chats.flatMap(chat => appsFleetDuties(chat));
  const fleetDuties = [...fleet.duties.filter(counted), ...appsDuties];
  const boardOf = (chat: string): ChatBoard | null => plan.boards.get(chat) ?? null;
  const runsOf = (chat: string, duty: string) => (runsByChat.get(chat) ?? []).filter(run => run.duty === duty);
  const wakes = await pendingWakes(join(dataDir, "wakes"), now);
  const store = new DutyStore(dataDir);
  // The verify runs the last d9 run asked for (`unreadFixes`), read from its output file: a reading since then judges the fix.
  const lastRuns = JSON.parse(await readFile(process.env.LAST_RUNS_FILE ?? "", "utf8").catch(() => "[]")) as DutyRunRecord[];
  const lastRun = lastRuns.find(run => run.verdict !== "skipped");
  const lastOutput = lastRun?.detail ? JSON.parse(await readFile(lastRun.detail, "utf8").catch(() => "{}")) as Partial<PrecheckOutput> : {};
  const asked = new Set((lastOutput.verify ?? []).map(ask => `${ask.chat}/${ask.duty}`));
  // A wait that names another chat's open todo holds its step, wherever that chat runs (`withLinkedBoards`).
  const linkBoards = new Map([...plan.boards, ...appsLinks.boards]);
  const linked = (chat: string): ChatBoard | null => { const board = plan.boards.get(chat); return board ? withLinkedBoards(board, chat, linkBoards, linkChats) : null; };
  // A wait on a land or promote whose commits the branch already carries holds nothing (`dueWaits`), read by content in the train's checkout.
  const waitBoards = new Map(plan.chats.filter(chat => !moved.has(chat.id)).map(chat => [chat.id, linked(chat.id)] as const));
  let waitsOnLands = false;
  for (const board of waitBoards.values()) walk(board?.plan ?? [], item => { if (OPEN.has(item.status) && waitOnCommits(item.waitFor)) waitsOnLands = true; });
  if (waitsOnLands) await run("git", ["-C", trainRepo(), "fetch", "-q", "origin", "main", "staging"]).catch(() => undefined);
  const due = waitsOnLands ? await dueWaits(waitBoards, landCarry(trainRepo())) : [];
  const asleep = (step: { chat: string; id: string }): boolean => {
    let item: PlanItem | undefined;
    walk(plan.boards.get(step.chat)?.plan ?? [], candidate => { if (candidate.id === step.id) item = candidate; });
    return !!item && stepSessions(item, owners.named.get(step.chat) ?? new Map()).some(session => plan.waking.has(session));
  };
  const stuck = withDueWaits(primeStuck, due.map(entry => ({ chat: entry.chat, id: entry.id, text: entry.text, why: `${quote(entry.waitFor)} is over, as ${dueWords(entry)}` })), hostHeld, asleep);
  const primeRed = await Promise.all(fleet.duties.filter(duty => counted(duty) && !duty.green && !duty.pending).map(async (duty): Promise<RedDuty> => {
    const own = runsOf(duty.chat, duty.duty);
    const since = agingSince(own);
    const board = boardOf(duty.chat);
    const until = agingUntil(own);
    let step: PlanItem | undefined;
    if (duty.fix) walk(board?.plan ?? [], item => { if (item.id === duty.fix) step = item; });
    const precheck = duty.metric && duty.metric.windowMs === undefined
      ? (await store.read(duty.chat).catch(() => null))?.duties.find(entry => entry.id === duty.duty)?.precheck : undefined;
    const declared = duty.metric && precheck ? (await precheckWindows(precheck))[duty.metric.key] : undefined;
    const read = duty.metric && declared !== undefined ? { ...duty.metric, windowMs: declared } : duty.metric;
    const metric = read && own[0] ? unquietChronic(read, own[0].at) : read;
    const judging = { own: sameTargetItems(board, duty.fix), ...metric?.windowMs === undefined ? {} : { windowMs: metric.windowMs } };
    const under = duty.fix && metric ? { underFix: fixStepStreak(own, metric.key, duty.fix, itemsAbove(board, duty.fix), judging) } : {};
    const judgedFrom = under.underFix?.judgedFrom;
    const waits = [fixWindowWait(metric, step, wakes, now), judgedFrom !== undefined && judgedFrom > now ? judgedFrom : undefined].filter((at): at is number => at !== undefined);
    const sessions = step ? stepSessions(step, owners.named.get(duty.chat) ?? new Map()) : [];
    const worked = rows.filter(row => sessions.includes(row.sessionId)).map(row => ms(row.lastActivityAt)).filter(at => at > 0);
    const unread = fixWorkUnread(own, worked.length ? Math.max(...worked) : undefined, asked.has(`${duty.chat}/${duty.duty}`) ? lastRun?.at : undefined);
    const entry: RedDuty = { ...duty, ...metric ? { metric } : {}, ...under, ...since === undefined ? {} : { agingSince: since }, ...until === undefined ? {} : { agingUntil: until },
      ...step?.status === "blocked" ? { fixBlocked: true as const } : {}, ...unread === undefined ? {} : { unreadWork: unread } };
    const held = leadHold(duty, linked(duty.chat) ?? board);
    if (held) entry.leadHeld = held;
    // The wait is named only where it keeps d9 from asking to replace the fix, judged as before windows and the item's own reading.
    const plain = duty.fix && metric ? fixStepStreak(own, metric.key, duty.fix, itemsAbove(board, duty.fix)) : undefined;
    const hides = plain !== undefined && fixNotMoving([{ ...entry, underFix: plain }], () => "").length > 0;
    return { ...entry, ...waits.length && hides ? { windowWait: Math.max(...waits) } : {} };
  }));
  const red: RedDuty[] = [...primeRed, ...appsDuties.filter(duty => !duty.green && !duty.pending)];
  const goalGaps = plan.chats.map(chat => ({ chat: chat.id, goals: goalsWithNoJob(linked(chat.id),
    { now, named: plan.named.get(chat.id) ?? new Map(), jobs: jobs.get(chat.id) ?? [], activity: plan.ownerActivity, waking: plan.waking, poolWaiting: plan.poolWaiting,
      onHost: new Set(hostHeld.filter(step => step.chat === chat.id).map(step => step.id)) }) }));
  const idleGoals = goalGaps.filter(entry => !plan.pausedChats.has(entry.chat) && counted(entry));
  const stuckDuties = withLiveGoalGaps(counts.redDuties, new Map(goalGaps.map(entry => [entry.chat, entry.goals.length]))).filter(counted);
  // The pushes the last run's job sent: those recorded after the last run of this duty began (LAST_RUNS_FILE, newest first).
  const since = lastRun?.at;
  const sent = since === undefined ? [] : pushesSince(await readFile(PUSHES_FILE, "utf8").catch(() => ""), since);
  const followUps: PushCheck[] = [];
  for (const push of sent) {
    const file = localCopy(pushedFile(listed, copies, push.session ?? push.chat));
    const reached = file ? pushReached(await tail(file.file, TRANSCRIPT_TAIL_BYTES), push.tag) : { delivered: false, read: false };
    const offline = file && away.some(host => host.name === file.host) ? { away: file.host } : {};
    followUps.push({ push, ...reached, jobStarted: (jobs.get(push.chat) ?? []).some(row => ms(row.created) > push.at), ...offline,
      ...pushSettled(linked(push.chat), push.items, followedReds(red, hostHeld, push.chat)) ? { settled: true } : {} });
  }
  const tag = pushTag(now);
  const name = (chat: string): string => names.get(chat) ?? chat.slice(0, 8);
  const serialDone = serialAsked(await readFile(PUSHES_FILE, "utf8").catch(() => ""));
  const notMoving = fixNotMoving(primeRed, name, serialDone, now);
  const listedPushes = pushList({ idleGoals, stuck, stuckDuties, lagging: owned.lagging.filter(counted), notMoving, upkeep });
  const down: ChatDown[] = [];
  for (const chat of new Set([...listedPushes.map(entry => entry.chat), ...followUps.map(check => check.push.chat)])) {
    const file = localCopy(pushedFile(listed, copies, chat));
    const failed = file ? failingTurns(await tail(file.file, TRANSCRIPT_TAIL_BYTES), now) : undefined;
    if (!failed) continue;
    const who = await run(poolExecutable(), ["who", "--json", "--session", chat]).then(out => JSON.parse(out.stdout) as unknown, () => undefined);
    const manual = manualSelection(who, failed.provider ?? "anthropic");
    down.push({ chat, since: failed.since, turns: failed.turns, cause: [turnErrorCause(failed.error), manual].filter(Boolean).join(", ") });
  }
  const pushes = listedPushes.filter(entry => !down.some(item => item.chat === entry.chat));
  const failing = await failingSessions(ids.filter(id => !moved.has(id)), jobs, listed, copies, names, now);
  const cancels = parseJobCancels(JSON.parse(await readFile(join(dataDir, JOB_CANCELS_FILE), "utf8").catch(() => "{}")));
  const hostOf = new Map<string, string | null>();
  for (const copy of parsed) for (const row of copy.rows) if (!hostOf.has(row.sessionId) || copy.host === null) hostOf.set(row.sessionId, copy.host);
  const routeReads: RouteReads = { boards: plan.boards, named: owners.named, rows, chats: new Set(ids), hostOf, away: new Set(away.map(host => host.name)), dataDir,
    cancelled: new Set(Object.entries(cancels).flatMap(([session, cancel]) => cancelHolds(cancel) ? [session] : [])) };
  const routes = downRoutes(stuck, new Set(down.map(entry => entry.chat)), routeReads, name);
  const unknown = unknownOwners(stuck, routeReads);
  const direct = routes.pushes;
  const result = chatSystemOutput({ names, serialAsked: serialDone, now, stuck, upkeep, fleet: { ...fleetShares(fleetDuties, appsIds), red }, stuckDuties, idleGoals, followUps, down, failing,
    jobPushes: direct, stepMoves: routes.moves, unknownOwners: unknown, detail, hostHeld: hostHeld.filter(counted), noPush: appsIds });
  if (apps.error) result.flagged!.push({ kind: "apps_chat_unread", excerpt: `The :5184 chat app did not answer (${apps.error.slice(0, 300)}), so its chats' duties are not in these numbers.` });
  const fleetMissing = fleet.flagged.filter(slice => slice.kind === "fleet_data_missing");
  result.flagged!.push(...fleetMissing);
  const standings = await checkInSchedule(dataDir, now, plan.chats, plan.boards);
  const lateCheckIns = standings.filter(standing => standing.state === "late" && !moved.has(standing.chat));
  const stopped = standings.filter(standing => (standing.state === "paused" || standing.state === "stopped") && !moved.has(standing.chat));
  result.flagged!.push(...lateCheckIns.map((standing): FlaggedSlice => ({ kind: "checkin_late", chat: standing.chat,
    excerpt: `${checkInStandingLine(standing, name(standing.chat), now)}: find why in the chat service log ("chat ${standing.chat.slice(0, 8)}: check-in") and fix the scheduler` })));

  // The spot audit: one owner chat each run, the open cycle's next at random (`spotPick`), read by the duty job against what the owner asked in it.
  const picks = (await readFile(SPOT_PICKS_FILE, "utf8").catch(() => "")).split("\n").flatMap(line => {
    try { const pick = JSON.parse(line) as { at: number; chat: string }; return typeof pick.at === "number" && typeof pick.chat === "string" ? [pick] : []; } catch { return []; }
  });
  const withDuty = dutyChats(fleet.duties);
  const dormant = new Set([...standings.filter(standing => standing.state === "paused").map(standing => standing.chat), ...ids.filter(id => !withDuty.has(id))]);
  const spot = spotPick(spotCandidates(ids, moved, dormant, plan.boards), picks);
  const session = localCopy(listed.get(spot)?.file);
  const asks = session ? ownerMessages(await tail(session.file, TRANSCRIPT_TAIL_BYTES), OWNER_MESSAGES) : [];
  const log = join(homedir(), "work/plan-audit/spot", `${today(now)}.md`);
  await mkdir(join(homedir(), "work/plan-audit/spot"), { recursive: true });
  if (recordsPushes(process.env.PRECHECK_MODE)) await appendFile(SPOT_PICKS_FILE, JSON.stringify({ at: now, chat: spot }) + "\n");
  result.flagged!.push({ kind: "spot_audit", chat: spot, excerpt: `Spot audit this run: ${names.get(spot)} (${spot}). Its files and the owner's last messages in it are in ${detail}; ` +
    `log what you found to ${log}, and send the owner nothing.` });

  const verify = unreadFixes(primeRed).map(duty => ({ chat: duty.chat, duty: duty.duty }));
  const md = [
    `# Chat system run of ${new Date(now).toISOString()}`, "",
    `stuck_steps_all ${result.metrics.stuck_steps_all}, plan_upkeep_all ${result.metrics.plan_upkeep_all}, duties_green_pct ${result.metrics.duties_green_pct}, ` +
      `${PRIME_GREEN} ${result.metrics[PRIME_GREEN]}, stuck_duties ${result.metrics.stuck_duties}, fix_not_moving ${result.metrics.fix_not_moving}, turns_failing_30m ${failing.length}, over ${ids.length - moved.size} Prime chats and ${apps.chats.length} :5184 chats.`, "",
    ...fleetMissing.map(slice => `${slice.excerpt}\n`),
    section(`Prime chats and jobs whose turns all failed on one error for 30 min or more (${failing.length})`, failing.map(entry => `${failingLine(entry, name(entry.chat))}.`)),
    ...spotAuditLines({ spot, title: name(spot), host: session?.host, dataDir, jobs: jobs.get(spot) ?? [], log, asks }),
    `## Push list (${pushes.length} chats)`, "",
    ...down.map(entry => `${downLine(entry, name(entry.chat))}. Its push would have named: ${pushItems(listedPushes.find(item => item.chat === entry.chat) ?? { chat: entry.chat, goals: [], steps: [], duties: [], upkeep: [] }) || "only the last run's push"}.\n`),
    ...direct.map(push => `${jobPushLine(push, name(push.chat))}, tagged ${tag}, and ${PUSHES_FILE} records it. Send it nothing again.\n`),
    ...routes.moves.length ? [section(`Steps of a down chat to move to a new root job (${routes.moves.length})`, routes.moves.map(move => moveLine(move, name(move.chat))))] : [],
    ...unknown.length ? [section(`Stuck steps whose job d9 cannot see, to replace with no job (${unknown.length})`, unknown.map(entry => unknownLine(entry, name(entry.chat))))] : [],
    `The server sent each chat below its push, tagged ${tag}, when this run's precheck ended, and ${PUSHES_FILE} records each one. Send none of them again. ` +
      "Follow up only where a chat's answer shows it did not act.", "",
    ...pushes.map((entry, index) => `${index + 1}. ${name(entry.chat)} (${entry.chat}): ${pushItems(entry)}.`), "",
    section(`Pushes the last run sent (${followUps.length})`, followUps.map(check => `${name(check.push.chat)}${check.push.session ? ` job ${check.push.session}` : ""}: ${check.push.tag} about ${check.push.items.join(", ")}, ` +
      `${check.delivered ? "delivered" : check.away ? `queued while ${check.away} is offline` : "not delivered"}, ${check.read ? "read" : "not read"}, ${check.settled ? "and every step it named has closed since" : check.jobStarted ? "a job started since" : "no job started since"}.`)),
    section(`Open steps nobody moves (${result.metrics.stuck_steps_all})`, stuck.map(entry => entry.id
      ? `${name(entry.chat)}: ${entry.id} ${quote(entry.text ?? "")}${entry.due ? `, whose wait ${entry.due}` : ""}.` : `${name(entry.chat)}: ${entry.count} open steps nobody moves, with no ids in its check-in.`)),
    ...hostGroups(hostHeld).map(group => section(group.title, group.steps.map(step => `${name(step.chat)}: ${step.id} ${quote(step.text)}` +
      `${step.waitsOn ? `, which waits on ${step.waitsOn}` : ""}.`))),
    ...hostHeld.length ? [] : [section("Steps and red duties that wait on an offline box (0)", [])],
    section(`Open plan items that are upkeep or have no done line (${upkeep.length})`, upkeep.map(item => `${name(item.chat)}: ${item.id} ${quote(item.text)} ${item.why}.`)),
    section(`Chats on :5184, which sw factory runs, counted in duties_green_pct alone with nothing to act on, and the moved Prime copies left out (${apps.chats.length + moved.size})`, [
      ...apps.chats.map(chat => `${chat.name} (${chat.id}): ${appsDuties.filter(duty => duty.chat === chat.id && !duty.pending).map(duty => `${duty.duty} ${duty.green ? "green" : "red"}`).join(", ") || "no judged duty"}.`),
      ...[...moved].map(id => `${names.get(id)} (${id}) moved to :5184, so its paused Prime copy is not counted.`)]),
    section(`Red duties (${red.length}, ${result.metrics.duties_green_pct}% green in all chats, ${result.metrics[PRIME_GREEN]}% in the Prime chats)`, red.map(duty => `${name(duty.chat)}: ${duty.name} (${duty.duty}), ` +
      `${duty.metric ? `${duty.metric.key} ${shownValue(duty.metric.value, duty.metric.target)} against ${duty.metric.op} ${show(duty.metric.target)}, ` : ""}${missRuns(duty)}` +
      `${duty.fix ? `, fix step ${duty.fix}` : duty.working ? `, its job ${duty.working} works on it` : ""}` +
      `${duty.agingSince !== undefined ? `, red only on counts that age out (newest event ${new Date(duty.agingSince).toISOString().slice(0, 16)}Z` +
        `${duty.agingUntil !== undefined ? `, clears at ${new Date(duty.agingUntil).toISOString().slice(0, 16)}Z` : ""}), so it owes no fix job` : ""}` +
      `${duty.windowWait !== undefined ? `, the count's window can show its fix at ${minute(duty.windowWait)} at the earliest` : ""}.`)),
    section(`Red duties with no live fix job (${stuckDuties.length})`, stuckDuties.map(duty => `${duty.line}.`)),
    section(`Red duty metrics that wait on the owner's open For you todo or a correction that parks their fix (${owned.ownerHeld.length})`, owned.ownerHeld.map(duty => `${duty.line}.`)),
    section(`Red duties whose live fix job does not move the number (${notMoving.length})`, notMoving.map(duty => `${duty.line}.`)),
    section(`Red duties whose fix job worked after their newest reading, measured again by a verify run (${verify.length})`,
      verify.map(ask => `${name(ask.chat)}: ${ask.duty}.`)),
    section(`Red windowed counts with no lastEventAt, read as lagging windows (${owned.lagging.length})`, owned.lagging.map(duty => `${duty.line}.`)),
    section(`Check-ins late by more than ${LATE_INTERVALS} intervals (${lateCheckIns.length})`, lateCheckIns.map(standing => `${checkInStandingLine(standing, name(standing.chat), now)}.`)),
    section(`Check-ins that do not run, with why (${stopped.length})`,
      stopped.map(standing => `${checkInStandingLine(standing, name(standing.chat), now)}.`)),
  ].join("\n");
  await writeFile(detail, md);
  if ((pushes.length || direct.length) && recordsPushes(process.env.PRECHECK_MODE)) {
    await mkdir(dirname(PUSHES_FILE), { recursive: true });
    await appendFile(PUSHES_FILE, [...pushRecords(pushes, tag, now), ...jobPushRecords(direct, tag, now)].map(line => JSON.stringify(line) + "\n").join(""));
  }
  await writeFile(output, JSON.stringify({ ...result, tells: [...pushTells(pushes, tag), ...jobPushTells(direct, tag, name)], ...verify.length ? { verify } : {} }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
