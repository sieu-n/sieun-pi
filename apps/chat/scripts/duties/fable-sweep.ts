/**
 * Duty helper: everything at a glance, the fable auditor's 3-hourly sweep (owner's words, dm_agent-factory, 11-22: msg mwqwpszf "Fable
 * auditor agent를 하나 만들고 싶어", then msg mwqwsgx9 "3-hourly로 모든 문제들을 전반적으로 훑어보고 문제가 될만한 부분/보고사항 제안사항
 * 특이사항을 나한테 넘기는 식으로"). It reads :5184 across every agent that is not a test or archived and lists what a reviewer should look at.
 * The Fable job that judges it reads the lights and the items file, so its turn opens no board, duty or thread file itself.
 *
 * Kinds of items:
 *   owner_unanswered: an owner post of the last 3 h in a channel, Solo room or DM, 10 min old or more, that no agent answered: no agent post
 *     after it in its scope (its DM or thread, or for a channel root post its own thread and the channel root), no post that `answers` it, no
 *     delivery read as answered or no_reply, no agent reaction other than 👀, no done flag and, in a thread, no edit made after it of an
 *     earlier reply by one of the thread's agents. A thread reply is owed by the agents its root names or that replied in it, not by every
 *     member the room delivered it to. The 10 min are ten times the about one minute a comm thread takes to ack (c224).
 *   delivery_error: an owner post of the last 3 h whose delivery to an agent failed, still queued after 10 min, or that reached no agent.
 *   job_stuck: a job that reads working whose newest entry, its own or of a job under it (`lastMoved`), is 45 min old or more (STALL_MS
 *     in legacy/prime/user-history/src/shared/stalled-calls.ts reads that as stalled), listed once per quiet branch at its deepest
 *     working job (`jobFindings`), unless
 *     it waits for a model account (`waitsForAccount`, the one rule every kind reads): its turn, or the turn of a working job under it,
 *     sleeps on pi-pool's account slot, or is in flight while pi-pool holds its thread's tree `pi-durable:<thread>` in an account wait
 *     (`parkedTrees`). Such a job is alive, and `read.poolWaits` counts it. On 11-27 the 07:27, 10:28 and 12:07 KST sweeps listed two such
 *     jobs as stuck while `pi-pool who` showed each waiting for account 7bec9951 with a reserved slot.
 *   job_retrying: a job whose run pi-host flags "retrying since HH:MM: <error kind>", a transient error it has retried past 5 minutes and
 *     keeps retrying, which is no stall (packages/pi-host/src/durable/retrying.ts).
 *   job_failed: a job whose last turn failed, with an entry in the last 24 h, and an agent's work or comm thread that failed.
 *   duty_off: a duty, not paused, whose newest run shows a red light or whose helper failed (`dutyFinding`). That run gave the lights to a
 *     job of the duty's agent, so the item is passed on while that job works, sleeps or sits on a box that is away, and worth a look once
 *     the job has ended and the card still reads red.
 *   step_stalled: an open board step with no live job on it, no wait still running, no board.wake the app owes its job or that names it, and
 *     no open owner todo that holds it. A step whose job wrote in the last 45 min still moves, since its parent often closes the step right
 *     after the job reports (the 45 min of STALL_MS). A step's jobs are the job it names and every subagent under it, since a job that hands
 *     its work to subagents ends its own turn and reads idle. A step that waits for a model account is no item and `read.stepPoolWaits` counts
 *     it: one of its jobs waits, or none of them moves it and the agent's work thread waits in its own turn, since that thread is the one
 *     that would give the step a job or close it. The 22:31 KST sweep on 11-28 listed five such steps while 1 of 42 Claude accounts took
 *     new work: four whose jobs read idle with every subagent parked since 20:53 to 22:22 KST, and the first step of an agent made at
 *     22:07 KST whose first turn pi-pool had parked since 22:07:51 KST. At 00:50 KST on 11-29 vent's p220 read stalled 5 min after its wake
 *     went out, while the turn that wake started slept on the account slot. A step nobody owned before the wait is left out too and shows
 *     at the first sweep after the work thread gets an account. A step that waits on a box is no item either and `read.stepBoxWaits` counts
 *     it: one of its jobs sits on a box that is away (`onAwayBox`, the one rule GET /steps and d9 read too) and resumes when the box
 *     answers. The 10:33 KST sweep on 11-29 listed 5180 designer's p20 and started a Fable turn for it while its job "5180 home after
 *     brand added" sat on the owner's Mac, asleep since 06:13 KST.
 *   model_off: an agent other than this one whose work thread runs on Fable, which the owner keeps for this advisor (msg mwqwsgx9: "main
 *     worker들은 opus가 되면 좋겠거든? 워낙 비용이 비싸니까"), except an agent whose model he set himself from his page (`modelFindings`).
 *
 * Each item carries the context a reviewer would look up to judge it, in the items file under its line: a duty's last three runs and what
 * its job reported, a step's note, a stuck job's pi-host task state. The first Fable sweep on 11-22 spent 40 turns and $3.07 reading
 * boards, duty runs, jobs and thread files for exactly this, so the judging job reads one file and posts.
 *
 * An item is fresh when it is new since the last sweep or was last raised 24 h ago or more, so a problem that stays shows once a day (the
 * daily cadence c66 gives a duty) and not on every 3-hourly run. A sweep that finds things is the duty working, so the headline reads
 * whether a report for his DM went unposted, never the findings themselves (c67).
 *
 * Lights:
 *   "last sweep's report for his DM with no post", the headline, target at most 0 reports. Each sweep checks the sweep before it
 *     (`reportState`): red, 1 report, when that sweep's job sent a report, which is the post for his DM, and the agent's DM holds no
 *     post of the agent's after it. Green when the job sent none or its first text says nothing went to his DM (`NOTHING_FOR_HIM`, such as
 *     "nothing to report"), since nothing met his bar (c241), and when
 *     the post is there. Amber while that job has sent nothing and still works, and "not measured" when what it sent could not be read.
 *     The fresh items of a sweep that reads red or amber are fresh again in this one, so they are in the items file the job reads now.
 *   "minutes since the sweep before", target at most 195, the 180 min schedule plus 15 min.
 * This sweep's fresh count is no light: it is what the sweep found, which the agent does not control, and it has no target (c67). It is
 * the first number of the output's `summary` and `counts.items_fresh`, which the job reads.
 *
 * Job entry times come from the job's pi-host thread file, read only (`<threads dir>/<thread>.sqlite`), because every conversation of a
 * thread shares one `updatedAt` in the :5184 lists. A step's age is the start of the job on it, else the first run that saw it open.
 *
 * Its output's `read` counts what it read, one count per kind: agents, owner posts of the window, live jobs, duties and board steps, and
 * the quiet working jobs and the open steps that wait for a model account (`poolWaits`, `stepPoolWaits`) and the open steps that wait on
 * a box that is away (`stepBoxWaits`). `counts` holds the fresh and open items and a count per kind.
 *
 * Usage: OUTPUT_FILE=<file> [STATE_FILE=<file>] [LAST_RUNS_FILE=<file>] node --import tsx scripts/duties/fable-sweep.ts
 *   --agent <agent id> [--peek] [--server http://127.0.0.1:5184] [--threads-dir <dir>] [--data-dir <dir>]
 * `--peek` reads like a run and writes no state: the judging job runs it when it starts late, so it judges fresh data.
 * Defaults: APPS_CHAT_URL else http://127.0.0.1:5184, ~/.prime/agent/pi-host/durable/threads, APPS_CHAT_DATA_DIR else ~/.pi/agent/chat, whose
 * wakes, in its folder or its chat.sqlite as the server's APPS_CHAT_DB_KINDS says, are read only. The items file is OUTPUT_FILE with
 * `.items.md` in place of `.json`, else ~/work/fable-sweep/<stamp>.items.md, and the output goes to OUTPUT_FILE, else stdout.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import { realAgents } from "./real-agents.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { appsOwnerReads, onAwayBox, wokenStep, type AppsChat } from "../../../../legacy/prime/user-history/src/apps-step-owners.ts";
import { readPoolStatus, reservedWaits } from "../../../../legacy/prime/user-history/src/chat-pool.ts";
import type { Wake } from "../../../../legacy/prime/user-history/src/wakes.ts";
import { boardHold } from "../../../../legacy/prime/user-history/src/unmoved-steps.ts";
import type { HoldingTodo } from "../../../../legacy/prime/user-history/src/shared/todo-hold.ts";
import type { PlanItem as BoardItem } from "../../../../legacy/prime/user-history/src/shared/types.ts";
import { owedWakesOf } from "../../server/wakes-db.ts";
import { worst, type DutyRow, type DutyRun, type Light } from "../../web/src/lib/api/shared/duty.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const POST_WINDOW_MS = 3 * HOUR;
const ANSWER_GRACE_MS = 10 * MIN;
const STUCK_MS = 45 * MIN;
const FAILED_WINDOW_MS = 24 * HOUR;
const RERAISE_MS = 24 * HOUR;

export const KINDS = ["owner_unanswered", "delivery_error", "job_stuck", "job_retrying", "job_failed", "duty_off", "step_stalled", "model_off"] as const;
export type Kind = (typeof KINDS)[number];
const KIND_WORDS: Record<Kind, [string, string]> = {
  owner_unanswered: ["owner post with no answer", "owner posts with no answer"], delivery_error: ["delivery error", "delivery errors"],
  job_stuck: ["stuck job", "stuck jobs"], job_retrying: ["job retrying an error", "jobs retrying an error"], job_failed: ["failed job or thread", "failed jobs and threads"],
  duty_off: ["duty off target", "duties off target"], step_stalled: ["step nobody moves", "steps nobody moves"],
  model_off: ["main worker on Fable", "main workers on Fable"],
};
const counted = (kind: Kind, n: number): string => `${n} ${KIND_WORDS[kind][n === 1 ? 0 : 1]}`;

export interface Item {
  kind: Kind; sig: string; agent: string; text: string; link: string; at?: number; context?: string[];
  /** Why its owner already has it (`dutyFinding`): such an item is listed but is never fresh. */
  passedOn?: string;
}
/** What a sweep keeps for the next one: when each item was last raised, since when each stalled step is seen, and the last sweep's fresh items. */
export interface SweepState { raised?: Record<string, number>; seen?: Record<string, number>; lastRun?: { at: number; fresh: number; sigs?: string[] } }

interface Author { id: string; kind: string; name?: string }
interface Delivery { target: string; name: string; state: string; at: number }
export interface Post {
  id: string; at: number; author: Author; text?: string; answers?: string; deliveries?: Delivery[]; editedAt?: number; mentions?: string[];
  reactions?: { emoji: string; by: Author[] }[]; done?: { at: number }; thread?: { authors?: Author[]; lastAt?: number } | null;
}
export interface Job { id: string; name: string; status: string; thread: string; conversation: number; createdAt: number; agent?: { id: string; name: string }; parent?: { id: string } | null; retrying?: string }
export interface Agent {
  id: string; name: string; status: string; thread: string; room?: string; archived?: boolean; test?: boolean; model?: { id: string; label?: string } | null;
  /** Set while the agent runs the model the owner chose for it from his own page (the server's `AgentSummary.modelSet`). */
  modelSet?: { by: string; at: number };
  comm?: { room: string; thread: string; status: string }[];
}
export interface PlanItem { id: string; text: string; status: string; note?: string; job?: string; waitUntil?: string | number; waitFor?: unknown; children?: PlanItem[] }
type Todo = HoldingTodo;

/** What holds a step for the owner, read by the board's own rule (`boardHold`, which d9's stuck steps read): an open For you todo that links it. */
const ownerHeld = (step: PlanItem, todos: readonly Todo[]): string | undefined => boardHold({ id: step.id, text: step.text, status: step.status as BoardItem["status"],
  ...(step.note !== undefined ? { note: step.note } : {}), ...(typeof step.waitFor === "string" ? { waitFor: step.waitFor } : {}) }, todos);

const isAgent = (author: Author): boolean => author.kind !== "owner";
const ago = (ms: number): string => {
  const minutes = Math.round(ms / MIN);
  return minutes >= 48 * 60 ? `${Math.round(minutes / 1440)} d` : minutes >= 120 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
};
const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}\u2026` : flat;
};

/**
 * The owner posts of one room's scope (its DM root, a thread, or a channel's root) that no agent answered, and their delivery errors.
 * `scope` holds the scope's posts oldest first; `ownThread` gives a channel root post's own thread replies. `involved` are a thread's agents,
 * the ones its root names or that replied in it: a reply in the thread is theirs to answer, and an edit one of them makes of its earlier
 * reply after his post answers it, as a comm thread fills in its first reply (#komodo p2 answered p3 and p4 by edit on 11-24).
 */
export function postFindings(input: {
  room: string; roomName: string; kind: "dm" | "channel"; scope: readonly Post[]; ownThread?: (root: string) => readonly Post[]; link: (post: Post) => string; now: number;
  involved?: readonly { id: string; name: string }[];
}): Item[] {
  const { room, roomName, kind, scope, now } = input;
  const involved = input.involved?.length ? input.involved : undefined;
  const theirs = (author: Author): boolean => isAgent(author) && (!involved || involved.some(agent => agent.id === author.id));
  const items: Item[] = [];
  const answeredIds = new Set(scope.filter(p => isAgent(p.author) && p.answers).map(p => p.answers!));
  const direct = (post: Post): boolean => answeredIds.has(post.id) || !!post.done
    || (post.deliveries ?? []).some(d => d.state === "answered" || d.state === "no_reply")
    || (post.reactions ?? []).some(r => r.emoji !== "👀" && r.by.some(isAgent))
    || (input.ownThread?.(post.id) ?? []).some(reply => isAgent(reply.author) && reply.at > post.at);
  scope.forEach((post, at) => {
    if (isAgent(post.author) || post.at < now - POST_WINDOW_MS) return;
    const later = scope.slice(at + 1);
    const where = `${roomName} ${post.id}`;
    const deliveries = post.deliveries ?? [];
    for (const d of deliveries) {
      if (d.state === "failed" || (d.state === "queued" && now - post.at >= ANSWER_GRACE_MS)) {
        items.push({ kind: "delivery_error", sig: `delivery:${room}/${post.id}/${d.target}`, agent: d.name, text: `${where} to ${d.name} is ${d.state} after ${ago(now - post.at)}`, link: input.link(post), at: post.at });
      }
    }
    if (now - post.at < ANSWER_GRACE_MS) return;
    const edited = scope.slice(0, at).some(prev => theirs(prev.author) && (prev.editedAt ?? 0) > post.at);
    const covered = direct(post) || edited || later.some(next => isAgent(next.author) || direct(next));
    if (covered) return;
    if (!deliveries.length && kind === "channel") {
      items.push({ kind: "delivery_error", sig: `delivery:${room}/${post.id}/none`, agent: "", text: `${where} reached no agent: "${oneLine(post.text ?? "", 60)}"`, link: input.link(post), at: post.at });
      return;
    }
    const to = involved?.map(agent => agent.name).join(", ") || deliveries.map(d => d.name).join(", ") || roomName;
    items.push({ kind: "owner_unanswered", sig: `post:${room}/${post.id}`, agent: to, text: `${where}, ${ago(now - post.at)} with no answer from ${to}: "${oneLine(post.text ?? "", 70)}"`, link: input.link(post), at: post.at });
  });
  return items;
}

/** What of an agent waits for a model account (`waitsForAccount`): `job` says whether a job does, and `thread` whether the work thread's own turn does. */
export interface AgentWait { job: (job: Job) => boolean; thread: boolean }

/**
 * A step's jobs and the jobs under them, their subagents at any depth, by the `parent` each job names. A job that hands its work to
 * subagents ends its own turn and reads idle while they work or wait, so a step is read by all of them.
 */
export function withSubagents(named: readonly Job[], all: readonly Job[]): Job[] {
  const ids = new Set(named.map(job => job.id));
  for (let grew = ids.size > 0; grew;) {
    grew = false;
    for (const job of all) if (job.parent && ids.has(job.parent.id) && !ids.has(job.id)) { ids.add(job.id); grew = true; }
  }
  return all.filter(job => ids.has(job.id));
}

/**
 * When a job last moved: the newest entry of the job and of every job under it at any depth and in any status (`withSubagents`), or
 * undefined when none of them has an entry on this box. A job that hands its work to subagents ends its own turn and still reads working,
 * so its own newest entry says only when it handed the work over. A subagent that ended counts too, as a step's jobs do in `stalledSteps`:
 * its last entry is the report its parent's next turn starts from. At 04:32 KST on 11-29 the sweep listed agent factory's duty job "sw
 * factory stays snappy duty 261128-220423" as stuck with no entry for 71 min, while its subagent "small agent config answer" had written
 * 18 min before.
 */
export function lastMoved(job: Job, all: readonly Job[], last: (job: Job) => number | undefined): number | undefined {
  const times = [job, ...withSubagents([job], all).filter(each => each.id !== job.id)].flatMap(each => last(each) ?? []);
  return times.length ? Math.max(...times) : undefined;
}

/**
 * The open steps of a plan with no live job, no running wait, no board.wake the app still owes for it and no open owner todo (`stalled`),
 * and how many more are left out because they wait for a model account (`waiting`): one of the step's jobs or their subagents waits
 * (`wait.job`), or none of them moves it and the work thread does (`wait.thread`), or because one of the step's jobs or their subagents
 * sits on a box that is away (`away`, by `onAwayBox`). A step moves while one of its jobs or their subagents
 * works, sleeps or wrote in the last 45 min; `last` gives a job's newest entry time when known. A step's wakes are read as the board tells
 * a chat its unowned steps (`wokenStep` in legacy/prime/user-history/src/apps-step-owners.ts), from the wakes in `wakes`.
 */
export function stalledSteps(input: {
  agent: Agent; plan: readonly PlanItem[]; todos: readonly Todo[]; jobs: readonly Job[]; now: number; seen: Record<string, number>; last?: (job: Job) => number | undefined;
  wakes?: readonly Wake[]; wait?: AgentWait;
}): { stalled: Item[]; waiting: number; away: number } {
  const { agent, todos, jobs, now, seen } = input;
  let waiting = 0;
  let away = 0;
  const mine = jobs.filter(job => job.agent?.id === agent.id);
  const chat: AppsChat = { id: agent.id, name: agent.name, board: null, thread: agent.thread, jobs: mine.map(job => ({ name: job.name, state: job.status, sessionId: job.id })) };
  const reads = appsOwnerReads(chat, [], input.wakes ?? [], now);
  const items: Item[] = [];
  const visit = (list: readonly PlanItem[]): void => {
    for (const step of list) {
      visit(step.children ?? []);
      if (step.status === "done" || step.status === "dropped") continue;
      if ((step.children ?? []).some(child => child.status !== "done" && child.status !== "dropped")) continue;
      const until = typeof step.waitUntil === "string" ? Date.parse(step.waitUntil) : step.waitUntil;
      if ((until && until > now) || step.waitFor || ownerHeld(step, todos)) continue;
      const named = step.job ? mine.filter(job => job.name === step.job) : [];
      const family = withSubagents(named, mine);
      if (family.some(job => onAwayBox(job.status))) { away += 1; continue; }
      if (wokenStep({ id: step.id, job: step.job, waitUntil: typeof step.waitUntil === "string" ? step.waitUntil : undefined }, reads)) continue;
      if (family.some(job => input.wait?.job(job))) { waiting += 1; continue; }
      if (family.some(job => job.status === "working" || job.status === "sleeping" || now - (input.last?.(job) ?? 0) < STUCK_MS)) continue;
      if (input.wait?.thread) { waiting += 1; continue; }
      const key = `${agent.id}/${step.id}`;
      const since = Math.min(seen[key] ?? now, ...named.map(job => job.createdAt));
      const job = named.find(j => j.status === "failed") ?? named[0];
      const why = step.job ? (job ? `its job ${step.job} is ${job.status}` : `its job ${step.job} is gone`) : "no job";
      items.push({
        kind: "step_stalled", sig: `step:${key}`, agent: agent.name, text: `${agent.name} ${step.id} ${step.status}, ${why}, open ${since < now ? `${ago(now - since)}+` : "since this run"}: ${oneLine(step.text, 70)}`,
        link: `#/agents/${agent.id}`, at: since, ...(step.note?.trim() ? { context: [`note: ${oneLine(step.note, 240)}`] } : {}),
      });
    }
  };
  visit(input.plan);
  return { stalled: items, waiting, away };
}

/** The newest entry time of each conversation asked for in one thread file, read only; empty when the file is not on this box. */
export function lastEntries(file: string, conversations: readonly number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (!existsSync(file) || !conversations.length) return out;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 5");
    for (const conversation of conversations) {
      for (const row of rows.all(conversation) as { record: string }[]) {
        const record = JSON.parse(row.record) as { model?: { timestamp?: number }[] };
        const at = Math.max(0, ...(record.model ?? []).map(m => m.timestamp ?? 0));
        if (at > (out.get(conversation) ?? 0)) out.set(conversation, at);
      }
    }
  } finally {
    db.close();
  }
  return out;
}

/**
 * What pi-host's newest task of a conversation is doing, read only from its thread file, such as "sleeping: waiting for an account slot";
 * undefined when the file or the task is not there.
 */
export function taskState(file: string, conversation: number): string | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT status, record FROM tasks WHERE conversation_id = ? ORDER BY id DESC LIMIT 1").get(conversation) as { status: string; record: string } | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record) as { state?: { checkpoint?: { handle?: { data?: { message?: unknown } } } } };
    const said = record.state?.checkpoint?.handle?.data?.message;
    return `pi-host task ${row.status}${typeof said === "string" ? `: ${said}` : ""}`;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * The `threads` whose pool tree `pi-durable:<thread>` pi-pool holds in an account wait past `now` (chat-pool.ts `reservedWaits`). A work
 * thread, its jobs and their subagents all ask pi-pool under that one tree, so this says the tree waits and not which conversation of it
 * does (`turnOf`). A slot `who` only dry-runs (reserved false) is no wait: on 11-28 every tree read a slot on openai-codex on 12-02, a
 * provider it never asked. It is empty when the pool cannot be read, so a failed read lists a waiting job as stuck and hides none.
 */
export async function parkedTrees(threads: readonly string[], now: number, read: typeof readPoolStatus = readPoolStatus): Promise<Set<string>> {
  const waits = await reservedWaits(threads.map(thread => `pi-durable:${thread}`), now, { read }).catch(() => new Map<string, unknown>());
  return new Set([...waits.keys()].map(session => session.slice("pi-durable:".length)));
}

/** The deferred handle id of a task that sleeps until pi-pool has an account slot (`SLOT_HANDLE_ID`, packages/pi-pool/src/durable/pool-provider.ts). */
const SLOT_HANDLE_ID = "pi-pool-slot";

/**
 * A conversation's turn in flight, read only from its thread file: "slot" while a foreground task of it that is not terminal sleeps on
 * pi-pool's account slot, "live" while it has another such task, and undefined when it has none or the file is not on this box. It reads
 * every open foreground task, not the newest task alone: a message that reaches a parked conversation adds a newer background task.
 */
export function turnOf(file: string, conversation: number): "slot" | "live" | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // The status list and the unary pluses keep the read on the status index, a thread's few open tasks: by the conversation index it read
    // all 7,295 tasks of Search product, misc.'s work thread in 544 ms on 11-28, against 1 ms by status.
    const rows = db.prepare("SELECT json_extract(record, '$.state.checkpoint.handle.id') AS handle FROM tasks " +
      "WHERE status IN ('pending', 'running', 'waiting', 'sleeping', 'completing') AND +conversation_id = ? AND +background = 0").all(conversation) as { handle: string | null }[];
    return rows.some(row => row.handle === SLOT_HANDLE_ID) ? "slot" : rows.length ? "live" : undefined;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * The one rule for "waits for a model account", which stuck jobs, stalled steps and an agent's own work thread all read: a
 * conversation waits when its turn sleeps on pi-pool's account slot, or is in flight while pi-pool holds its thread's tree in an account
 * wait (`parked`, from `parkedTrees`). A conversation with no turn in flight, such as a job that finished, never waits, however long its
 * agent's tree is parked.
 */
export const waitsForAccount = (turn: ReturnType<typeof turnOf>, parked: boolean): boolean => turn === "slot" || (turn === "live" && parked);

/** A conversation of a thread, as `accountWaits` names it. */
export const turnKey = (thread: string, conversation: number): string => `${thread}:${conversation}`;

/**
 * The conversations of `turns` that wait for a model account now, by the one rule (`waitsForAccount`), as `turnKey`s. Each turn is read from
 * its thread file (`fileOf`), and pi-pool is asked, through `trees`, only about the trees of turns in flight that do not sleep on the slot
 * themselves. The sweep reads its quiet jobs and each agent's work thread with it.
 */
export async function accountWaits(turns: readonly { thread: string; conversation: number }[], fileOf: (thread: string) => string, now: number, trees: typeof parkedTrees = parkedTrees): Promise<Set<string>> {
  const judged = new Map(turns.map(({ thread, conversation }) => [turnKey(thread, conversation), { thread, turn: turnOf(fileOf(thread), conversation) }] as const));
  const parked = await trees([...judged.values()].filter(each => each.turn === "live").map(each => each.thread), now);
  return new Set([...judged].filter(([, each]) => waitsForAccount(each.turn, parked.has(each.thread))).map(([key]) => key));
}

/**
 * The agents other than `self`, the advisor, whose work thread runs on Fable. An agent whose model the owner set himself is his choice and
 * no item: on 11-28 the sweep flagged agent factory for the Fable 5.2 he had set from his page at 19:19 KST. A Fable model an agent, a job
 * or a script set is still listed.
 */
export function modelFindings(agents: readonly Agent[], self: string | undefined): Item[] {
  return agents.filter(agent => agent.id !== self && /fable/i.test(agent.model?.id ?? "") && agent.modelSet?.by !== "owner").map(agent => ({
    kind: "model_off", sig: `model:${agent.id}/${agent.model!.id}`, agent: agent.name,
    text: `${agent.name}'s work thread runs ${agent.model!.label ?? agent.model!.id}, so its comm threads and duty jobs do too`, link: `#/agents/${agent.id}`,
  }));
}

/**
 * The jobs pi-host flags as retrying, the working jobs that did not move for 45 min and the jobs that failed in the last 24 h; `task` gives
 * a stuck job's pi-host task state. A retrying job reads as retrying, never as stuck, since its run still tries. A quiet job that waits for
 * a model account, one of `waits` (`waitsForAccount`), is alive and is no item.
 *
 * A working job is quiet by `lastMoved`, the newest entry of it and of the jobs under it, which are read from `all`. A quiet job with a
 * working job under it that is listed itself, as stuck or as retrying, is no item: its turn ended or waits on that job, so the one cause
 * gets one line, at the deepest job, which names the job it works for. Two lines would count the cause twice among the fresh items. A
 * parent that hangs in its own turn as well shows at the first sweep after the job under it ends or moves.
 */
export function jobFindings(jobs: readonly Job[], last: (job: Job) => number | undefined, now: number, task?: (job: Job) => string | undefined,
  waits: ReadonlySet<string> = new Set(), all: readonly Job[] = jobs): Item[] {
  const items: Item[] = [];
  const retries = (job: Job): boolean => !!job.retrying && (job.status === "working" || job.status === "sleeping");
  const quiet = (job: Job): boolean => job.status === "working" && !retries(job) && !waits.has(job.id) && now - (lastMoved(job, all, last) ?? now) >= STUCK_MS;
  for (const job of jobs) {
    const at = last(job);
    const agent = job.agent?.name ?? "";
    if (retries(job)) {
      items.push({
        kind: "job_retrying", sig: `retrying:${job.id}`, agent, text: `${agent} job "${job.name}" is ${job.retrying}`, link: `#/c/${job.id}`,
        ...(at === undefined ? {} : { at }), context: [`started ${ago(now - job.createdAt)} ago, ${job.retrying}`],
      });
    } else if (quiet(job)) {
      const under = withSubagents([job], all).filter(each => each.id !== job.id);
      if (under.some(each => retries(each) || quiet(each))) continue;
      const moved = lastMoved(job, all, last)!;
      const state = task?.(job);
      const parent = all.find(each => each.id === job.parent?.id);
      const context = [...(state ? [`started ${ago(now - job.createdAt)} ago, ${state}`] : []), ...(parent ? [`a subagent of job "${parent.name}"`] : [])];
      items.push({
        kind: "job_stuck", sig: `stuck:${job.id}`, agent,
        text: `${agent} job "${job.name}" reads working with no new entry ${under.length ? `from it or its ${under.length === 1 ? "subagent" : `${under.length} subagents`} ` : ""}for ${ago(now - moved)}`,
        link: `#/c/${job.id}`, at: moved, ...(context.length ? { context } : {}),
      });
    } else if (job.status === "failed" && at !== undefined && now - at < FAILED_WINDOW_MS) {
      items.push({ kind: "job_failed", sig: `failed:${job.id}`, agent, text: `${agent} job "${job.name}" failed ${ago(now - at)} ago`, link: `#/c/${job.id}`, at });
    }
  }
  return items;
}

const kstTime = (at: number): string => new Date(at + 9 * HOUR).toISOString().slice(5, 16).replace("T", " ");
const lightWords = (each: Light): string => `${each.label} ${each.value}${each.target ? ` (target ${each.target})` : ""}`;

/** A duty's last three runs, one line each, for the reviewer to judge it without opening it: the helper's error, or each light with its colour. */
export function dutyContext(runs: readonly DutyRun[]): string[] {
  return runs.slice(0, 3).map(run => `${kstTime(run.at)} KST ${run.error !== undefined ? `helper failed: ${oneLine(run.error, 120)}` : run.lights.map(each => `${each.color} ${lightWords(each)}`).join(", ") || "no lights"}`);
}

/**
 * The item of a duty that reads off, or undefined: the duty is not paused, and its newest run shows a red light or its helper failed. That
 * run gave the lights to a job of the agent, which decides what they need, so the item is passed on while that job works, sleeps or sits on
 * a box that is away (`jobStatus`, its status in GET /api/jobs, absent once the list no longer holds it). Once the job has ended and the
 * card still reads red the item is worth a look, and its context names what the job sent as its report (`sent`).
 */
export function dutyFinding(input: { agent: Agent; row: DutyRow; jobStatus?: string; sent?: readonly string[] }): Item | undefined {
  const { agent, row, jobStatus } = input;
  const newest = row.runs[0];
  if (row.duty.status === "paused" || !newest) return undefined;
  const red = newest.lights.filter(each => each.color === "red");
  if (newest.error === undefined && !red.length) return undefined;
  const off = (run: DutyRun): boolean => run.error !== undefined || worst(run.lights) === "red";
  const other = row.runs.findIndex(run => !off(run));
  const streak = other < 0 ? row.runs.length : other;
  const job = newest.job;
  const passedOn = job && (jobStatus === "working" || jobStatus === "sleeping" || onAwayBox(jobStatus)) ? `its job ${job.name} ${onAwayBox(jobStatus) ? "sits on a box that is away" : `is ${jobStatus}`}` : undefined;
  const said = (input.sent ?? []).map(text => text.trim()).filter(Boolean);
  const jobLine = passedOn ? `passed on: ${passedOn}` : job ? `its job ${job.name} ended and ${said.length ? `reported: ${oneLine(said.join(" "), 240)}` : "sent no report"}` : "the run started no job";
  return {
    kind: "duty_off", sig: `duty:${agent.id}/${row.duty.id}`, agent: agent.name,
    text: `${agent.name} ${row.duty.id} "${row.duty.name}" ${newest.error !== undefined ? `helper failed: ${oneLine(newest.error, 110)}` : `red: ${oneLine(red.map(lightWords).join(", "), 110)}`}${streak > 1 ? `, ${streak} runs in a row` : ""}`,
    link: `#/agents/${agent.id}`, at: newest.at, context: [...dutyContext(row.runs), jobLine], ...(passedOn ? { passedOn } : {}),
  };
}

/** Splits items into the ones worth a look now (new, or last raised 24 h ago or more) and the state the next run reads, with the fresh items raised. */
export function worthALook(items: readonly Item[], state: SweepState, now: number): { fresh: Item[]; next: SweepState } {
  const raised = state.raised ?? {};
  const fresh = items.filter(item => !item.passedOn && (raised[item.sig] === undefined || now - raised[item.sig]! >= RERAISE_MS));
  const keep = new Set(items.map(item => item.sig));
  const nextRaised = Object.fromEntries(Object.entries(raised).filter(([sig]) => keep.has(sig)));
  for (const item of fresh) nextRaised[item.sig] = now;
  return { fresh, next: { raised: nextRaised } };
}

/** The state with the last sweep's fresh items no longer raised, so a sweep after one that was not passed on lists them as fresh again. */
export function unraised(state: SweepState): SweepState {
  const sigs = new Set(state.lastRun?.sigs ?? []);
  return { ...state, raised: Object.fromEntries(Object.entries(state.raised ?? {}).filter(([sig]) => !sigs.has(sig))) };
}

/**
 * A sweep job's answer that nothing met the owner's bar: the words its how-to gives ("nothing to report") and the ways its jobs wrote it from
 * 11-22 to 12-02, such as "Nothing for his DM from the sweeps of ...", "I sent no post to the owner's DM, because nothing in the sweep meets
 * the bar" and "Nothing needed work in this run, so I sent nothing to the owner". Each of the 30 sweep jobs of those days that sent text
 * opens with one of these, or with the report itself ("4 things from this sweep, none urgent.").
 */
export const NOTHING_FOR_HIM = /^nothing to report\b|^nothing (?:needed work|for (?:his|the owner's) DM)\b|\bsent (?:no post|nothing) to (?:the owner|his DM)|\bsent (?:him|the owner) nothing\b|\bnothing (?:here |in the sweep |in this sweep )?meets (?:the|his) bar\b/i;

/**
 * Whether the sweep before this one passed its findings on. The sweep job's report is the post for the owner's DM, and it sends none, or
 * "nothing to report", when no item meets his bar (c241), so `said`, what the job sent after `since`, says whether an item was at his bar.
 * "nothing": the job sent no report or "nothing to report", so no post is owed, whatever the DM holds. "posted": the job sent a report
 * and the agent's DM holds a post of the agent's after `since`. "unposted": the job sent a report and no DM post followed, the job
 * failed, or the sweep has no job. "waiting": the job has sent nothing yet and still works, sleeps or sits on a box that is away.
 * "unread": what the job sent could not be read (`said` is absent).
 * On 11-30 the 04:34 KST sweep read red, 2 findings not passed on, while the 01:34 KST job had answered "nothing to report": the server
 * marks a job `reported` once its first turn settles, whatever it said, and this function read that mark as a report with no post. The
 * 07:34 KST sweep then read the 04:34 KST sweep as posted from the agent's 04:51 KST reply to the owner in the DM, while that sweep's
 * job had waited for a model account with no turn.
 * On 12-02 the 00:41 KST sweep read red, 1 report, for the 21:41 KST sweep, whose job had sent "I sent no post to the owner's DM, because
 * nothing in the sweep meets the bar": only the exact words "nothing to report" counted as nothing, and any follow-up text after them
 * counted as a report too. Now the first text decides, read with `NOTHING_FOR_HIM`.
 */
export function reportState(input: { dm: readonly Post[]; agent: string; since: number; job?: { status?: string; said?: readonly string[] } }): "posted" | "nothing" | "waiting" | "unposted" | "unread" {
  const { job } = input;
  if (!job || job.status === "failed") return "unposted";
  if (!job.said) return "unread";
  // The job's first text is its report; later ones are its follow-ups, such as "Saved a memory note" after "nothing to report".
  const report = job.said.map(text => text.trim()).find(Boolean);
  if (report && !NOTHING_FOR_HIM.test(report)) {
    return input.dm.some(post => post.author.id === input.agent && post.at > input.since) ? "posted" : "unposted";
  }
  const live = job.status === "working" || job.status === "sleeping" || onAwayBox(job.status);
  return live && !job.said.length ? "waiting" : "nothing";
}

/**
 * What a job said in its finished turns, oldest first: each send_message text, and the answer text of a turn from before the job's first
 * send_message call, which is what its reader got (`sent` is absent on such a turn, and empty on a quiet one).
 */
export const sentBy = (items: readonly { kind: string; live?: boolean; text?: string; sent?: string[] }[]): string[] =>
  items.flatMap(item => item.kind === "turn" && !item.live ? item.sent ?? (item.text?.trim() ? [item.text] : []) : []);

async function get<T>(server: string, path: string): Promise<T> {
  const res = await fetch(`${server}${path}`);
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
  return await res.json() as T;
}

interface Hit { conversation: { id: string; kind: string; name: string }; messageId: string; threadRoot?: string; kind: string; role: string; at: number; link: string }

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { agent: { type: "string" }, peek: { type: "boolean" }, server: { type: "string" }, "threads-dir": { type: "string" }, "data-dir": { type: "string" } } });
  const lastRuns: DutyRun[] = process.env.LAST_RUNS_FILE && existsSync(process.env.LAST_RUNS_FILE) ? JSON.parse(readFileSync(process.env.LAST_RUNS_FILE, "utf8") || "[]") : [];
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const threadsDir = values["threads-dir"] ?? join(homedir(), ".prime/agent/pi-host/durable/threads");
  const started = Date.now();
  const now = started;
  const state: SweepState = process.env.STATE_FILE && existsSync(process.env.STATE_FILE) ? JSON.parse(readFileSync(process.env.STATE_FILE, "utf8") || "{}") : {};

  const [agents, jobs, recent, wakes] = await Promise.all([
    get<Agent[]>(server, "/api/agents").then(realAgents), get<Job[]>(server, "/api/jobs"), get<{ hits: Hit[] }>(server, `/api/search/recent?after=${now - POST_WINDOW_MS}`),
    owedWakesOf(values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"), now),
  ]);
  const agentIds = new Set(agents.map(agent => agent.id));
  const liveJobs = jobs.filter(job => job.agent && agentIds.has(job.agent.id));
  const items: Item[] = [];

  // Owner posts of the last 3 h, read with their rooms' posts so every answer, delivery and reaction is in view.
  const ownerHits = recent.hits.filter(hit => hit.kind === "post" && hit.role === "owner");
  const byRoom = new Map<string, Hit[]>();
  for (const hit of ownerHits) byRoom.set(hit.conversation.id, [...byRoom.get(hit.conversation.id) ?? [], hit]);
  await Promise.all([...byRoom].map(async ([room, hits]) => {
    const first = hits[0]!.conversation;
    const kind = first.kind === "dm" ? "dm" : "channel";
    const name = kind === "dm" ? `DM ${first.name}` : `#${first.name}`;
    const roots = (await get<{ items: (Post & { kind: string })[] }>(server, `/api/c/${room}/items?limit=200`)).items.filter(p => p.kind === "message");
    const threadIds = new Set([...hits.flatMap(hit => hit.threadRoot ? [hit.threadRoot] : []),
      ...roots.filter(p => p.author.kind === "owner" && p.at >= now - POST_WINDOW_MS && p.thread).map(p => p.id)]);
    const threads = new Map(await Promise.all([...threadIds].map(async root =>
      [root, (await get<{ items: Post[] }>(server, `/api/c/${room}/replies/${root}`)).items.filter(p => p.id !== root)] as const)));
    const link = (root?: string) => (post: Post) => `#/c/${room}${root ? `?thread=${root}&m=${post.id}` : `?m=${post.id}`}`;
    items.push(...postFindings({ room, roomName: name, kind, scope: roots, ownThread: kind === "channel" ? root => threads.get(root) ?? [] : undefined, link: link(), now }));
    const names = new Map(agents.map(agent => [agent.id, agent.name]));
    for (const [root, replies] of threads) {
      const head = roots.find(p => p.id === root);
      const ids = new Set([...head?.author && isAgent(head.author) ? [head.author.id] : [], ...head?.mentions ?? [], ...replies.filter(p => isAgent(p.author)).map(p => p.author.id)]);
      const involved = [...ids].flatMap(id => names.has(id) ? [{ id, name: names.get(id)! }] : []);
      items.push(...postFindings({ room, roomName: name, kind, scope: replies, link: link(root), now, involved }));
    }
  }));

  // Jobs: entry times from each thread file, read once per job.
  const times = new Map<string, number | undefined>();
  const lastOf = (job: Job): number | undefined => {
    if (!times.has(job.id)) times.set(job.id, lastEntries(join(threadsDir, `${job.thread}.sqlite`), [job.conversation]).get(job.conversation));
    return times.get(job.id);
  };
  const fileOf = (thread: string): string => join(threadsDir, `${thread}.sqlite`);
  const taskOf = (job: Job): string | undefined => taskState(fileOf(job.thread), job.conversation);
  const quiet = liveJobs.filter(job => job.status === "working" && !job.retrying && now - (lastMoved(job, liveJobs, lastOf) ?? now) >= STUCK_MS);
  // Who waits for a model account, by the one rule (`accountWaits`): each agent's work thread in its own turn, and each quiet working job
  // when it or a working job under it does, since a duty job whose own turn ended reads working while a subagent waits (11-27).
  const families = new Map(quiet.map(job => [job.id, withSubagents([job], liveJobs).filter(each => each.status === "working")] as const));
  const waitingTurns = await accountWaits([...[...families.values()].flat(), ...agents.map(agent => ({ thread: agent.thread, conversation: 1 }))], fileOf, now);
  const waitingJobs = new Set(quiet.filter(job => families.get(job.id)!.some(each => waitingTurns.has(turnKey(each.thread, each.conversation)))).map(job => job.id));
  const agentWait = (agent: Agent): AgentWait => ({ job: job => waitingJobs.has(job.id), thread: waitingTurns.has(turnKey(agent.thread, 1)) });
  items.push(...jobFindings(liveJobs.filter(job => job.status === "working" || job.status === "failed"), lastOf, now, taskOf, waitingJobs, liveJobs));
  items.push(...modelFindings(agents, values.agent));
  for (const agent of agents) {
    if (agent.status === "failed") items.push({ kind: "job_failed", sig: `failed:${agent.thread}`, agent: agent.name, text: `${agent.name}'s work thread failed`, link: `#/c/${agent.thread}` });
    for (const comm of agent.comm ?? []) {
      if (comm.status === "failed") items.push({ kind: "job_failed", sig: `failed:${comm.thread}`, agent: agent.name, text: `${agent.name}'s comm thread for ${comm.room} failed`, link: `#/c/${comm.thread}` });
    }
  }

  // Boards and duties, per agent.
  const seen: Record<string, number> = {};
  const read = { agents: agents.length, posts: ownerHits.length, jobs: liveJobs.length, duties: 0, steps: 0, poolWaits: waitingJobs.size, stepPoolWaits: 0, stepBoxWaits: 0 };
  await Promise.all(agents.map(async agent => {
    const [board, duties] = await Promise.all([
      get<{ board: { plan: PlanItem[]; todos: Todo[] } | null }>(server, `/api/agents/${agent.id}/board`).catch(() => ({ board: null })),
      get<{ duties: DutyRow[] }>(server, `/api/agents/${agent.id}/duties`).catch(() => ({ duties: [] })),
    ]);
    read.duties += duties.duties.length;
    read.steps += board.board?.plan.length ?? 0;
    if (board.board) {
      const steps = stalledSteps({ agent, plan: board.board.plan, todos: board.board.todos ?? [], jobs: liveJobs, now, seen: state.seen ?? {}, last: lastOf, wakes, wait: agentWait(agent) });
      for (const step of steps.stalled) seen[step.sig.slice("step:".length)] = Math.min(state.seen?.[step.sig.slice("step:".length)] ?? now, step.at ?? now);
      items.push(...steps.stalled);
      read.stepPoolWaits += steps.waiting;
      read.stepBoxWaits += steps.away;
    }
    // This agent's own duties are the ones judging, so they are never a finding of its sweep.
    for (const row of agent.id === values.agent ? [] : duties.duties) {
      const job = row.runs[0]?.job;
      const jobStatus = job && jobs.find(each => each.id === job.id)?.status;
      const item = dutyFinding({ agent, row, ...(jobStatus ? { jobStatus } : {}) });
      // A red duty whose job ended gets what that job sent as its report under it.
      if (item && job && !item.passedOn) {
        const sent = sentBy((await get<{ items: { kind: string; live?: boolean; text?: string; sent?: string[] }[] }>(server, `/api/c/${job.id}/items?limit=50`).catch(() => ({ items: [] }))).items);
        items.push(dutyFinding({ agent, row, ...(jobStatus ? { jobStatus } : {}), sent })!);
      } else if (item) items.push(item);
    }
  }));

  // The sweep before this one: whether its fresh items reached the owner's DM, read from the job that got its lights.
  const last = state.lastRun;
  const previous = last && lastRuns.find(run => run.at <= last.at);
  const self = agents.find(agent => agent.id === values.agent);
  let report: ReturnType<typeof reportState> | undefined;
  if (!values.peek && last?.fresh && self?.room) {
    const dm = await get<{ items: Post[] }>(server, `/api/c/${self.room}/items?limit=20`);
    const job = previous?.job;
    const status = job && jobs.find(each => each.id === job.id)?.status;
    // What the job sent for that sweep: its finished turns from after the sweep. A read that fails leaves `said` out.
    const turns = job && await get<{ items: { kind: string; at?: number; live?: boolean; text?: string; sent?: string[] }[] }>(server, `/api/c/${job.id}/items?limit=50`).catch(() => undefined);
    const said = turns && sentBy(turns.items.filter(item => (item.at ?? 0) > last.at));
    report = reportState({ dm: dm.items, agent: self.id, since: last.at, ...(job ? { job: { ...(status ? { status } : {}), ...(said ? { said } : {}) } } : {}) });
  }
  // A peek judges the last sweep's own items, and a sweep after one that was not passed on lists that sweep's items again.
  const { fresh, next } = worthALook(items, values.peek || report === "unposted" || report === "waiting" || report === "unread" ? unraised(state) : state, now);
  const freshSigs = new Set(fresh.map(item => item.sig));
  const stamp = new Date(now).toISOString().slice(0, 19).replace(/[-T:]/g, "");
  const itemsFile = process.env.OUTPUT_FILE ? process.env.OUTPUT_FILE.replace(/\.json$/, "") + ".items.md" : join(homedir(), "work/fable-sweep", `${stamp}.items.md`);
  mkdirSync(dirname(itemsFile), { recursive: true });
  const sections = KINDS.map(kind => {
    const list = items.filter(item => item.kind === kind).sort((a, b) => (a.at ?? now) - (b.at ?? now));
    return list.length ? [`## ${KIND_WORDS[kind][1]} (${list.length})`, ...list.map(item => [`- ${freshSigs.has(item.sig) ? "" : item.passedOn ? "(passed on) " : "(raised before) "}${item.text} [open](${item.link})`, ...(item.context ?? []).map(line => `  - ${line}`)].join("\n"))].join("\n") : "";
  }).filter(Boolean);
  writeFileSync(itemsFile, [`# Everything at a glance, ${new Date(now).toISOString().slice(0, 16)}Z`,
    `${fresh.length} items worth a look of ${items.length} open. Items marked "raised before" were in a sweep less than 24 h ago, and items marked "passed on" ` +
    "are red duties whose job still works on them. Links open on :5184.", ...sections].join("\n\n") + "\n");

  const counts = (list: readonly Item[]) => KINDS.map(kind => [kind, list.filter(item => item.kind === kind).length] as const).filter(([, n]) => n);
  const unpostedLabel = "last sweep's report for his DM with no post";
  const newest = lastRuns[0];
  const lights: Light[] = [
    report === "waiting" ? { label: unpostedLabel, value: "its job has sent nothing yet", target: "at most 0 reports", color: "amber" }
      : report === "unread" ? light(unpostedLabel, undefined, "<=", 0, " reports")
      : { ...light(unpostedLabel, report === "unposted" ? 1 : 0, "<=", 0, " reports"), value: report === "unposted" ? "1 report" : "0 reports" },
    ...newest ? [light("minutes since the sweep before", Math.round((now - newest.at) / MIN), "<=", 195, " min")] : [],
  ];
  const output = {
    lights, itemsFile,
    summary: `${fresh.length} worth a look of ${items.length} open: ${counts(fresh).map(([kind, n]) => counted(kind, n)).join(", ") || "nothing new"}. Every item with its link is in ${itemsFile}.`,
    ...(report && last ? { lastSweep: { at: new Date(last.at).toISOString(), fresh: last.fresh, report } } : {}),
    counts: { items_fresh: fresh.length, items_open: items.length, ...Object.fromEntries(counts(items)) },
    read, ms: Date.now() - started,
    items: items.map(item => ({ ...item, fresh: freshSigs.has(item.sig) })),
  };
  if (process.env.STATE_FILE && !values.peek) writeFileSync(process.env.STATE_FILE, JSON.stringify({ ...next, seen, lastRun: { at: now, fresh: fresh.length, sigs: fresh.map(item => item.sig) } }));
  const json = JSON.stringify(output, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
