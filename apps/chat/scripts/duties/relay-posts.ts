/**
 * Duty helper: relay and progress posts in the owner's real rooms (owner's words, #sw-factory-build, 11-03, msg mw02d0du: "이딴건 말하면
 * 안되겠지? 계속 usage pattern 감시하고, 실제 slack처럼 동작하도록 해"). It reads apps/chat's room logs and counts the agent posts of the last
 * 24 h that relay the agent's own work instead of giving a result (`packages/pi-host/src/durable/relay-line.ts`), such as vent's "The vent
 * thread is now listing every panel, ...". It counts as pi-host's comm guard refuses (`comm-guard.ts`): a hand-over post always, and a
 * progress post unless the owner's newest post before it in the same reply thread (else the room) asks a question. The target is 0. A walk's
 * test rooms and test agents, and archived rooms, are left out.
 *
 * It also counts the owner posts of the window that got no first reply (owner's words, ch_30b50688/p4, 11-19, c224: "이런 메시지 보면 일단
 * 일차적으로 보고 ~1분 안에 알겠다고 답장해"): `no_first_reply_3min_24h` is the posts whose agent had its first model answer and then posted
 * nothing in his post's thread for 3 min, and the target is 0. From 11-25 to 11-28 the role text told a comm thread to post nothing when its
 * first look found no fact, and 9 of his 88 posts that needed a reply had such a turn: his #sw-factory-build p250 waited 14 min with only 👀
 * (~/work/first-reply/measure.md). The 3 min are three times the about one minute he asks for, and each of those 9 turns had ended 11 to
 * 120 s after his post. The clock starts at the comm thread's first model answer after the post's input, read only from its pi-host
 * thread file, because a wait for a model account is not a writing problem: 11 of the 20 posts that waited over 3 min in those days waited
 * for an account, a median of 64 min. A post an agent reaction other than 👀 answers, such as 👍 on "ok thanks", needs no reply, and
 * neither does a post no agent got.
 *
 * It also counts his posts that waited for a model account: `waited_for_account_1min_24h` is the posts of the window with an agent whose
 * comm thread slept over `ACCOUNT_WAIT_MS` on pi-pool's account slot between his post and its first model answer (`accountWait`), and the
 * target is 0. On 11-30 his #1128-api-portal-v2-dev p151 to p163 waited 33 to 52 min this way, and in the 14 days to 11-30 90 of his 507
 * posts did, which is 97% of all the time his posts waited for a first model answer (~/work/p480-account-wait/wait-numbers.md). No agent's
 * text causes this wait and the pool gives his posts no lane of their own (c250), so its one `account_wait` item names the longest wait
 * and says what the duty job can do: check that the page told him, and tell devops guy the count. It is the one count of such posts: a
 * post that `silentPosts` calls `waited` because only the first model answer was late has no count of its own, since that also holds a
 * turn the model refused and a call that hung.
 *
 * It also counts his posts that no agent heard: `no_agent_heard_14d` is his posts of the last 14 days in a real channel or Solo room that
 * reached no agent and that no later post brought to one (server/unheard.ts `unheard`, the rule behind the page's "No agent heard this"
 * line), and the target is 0. On 11-30 #ops-playground had no agent member, and his p13 and p14 there, a root post that named nobody and
 * his reply under it, sat 14 hours (~/work/p480-account-wait/no-agent-heard.md). Its one `no_agent_heard` item names each room with its
 * posts and the newest post. It needs no model call, and `asks_unanswered_30d` below never sees these posts, since that reads only a post
 * that went to an agent.
 *
 * It also counts his asks that never got their answer (owner's words, #vent-dev p35, 11-03, and p43, 11-30: "hello?"): `asks_unanswered_30d`
 * is his posts of the last 30 days, older than `ASK_AGE_MS`, that asked an agent for work or an answer and have none in their thread or in a
 * later post of those agents in the room, and the target is 0. `open-asks.ts` has one model call read each post with its thread and keeps the verdicts in `ASK_VERDICTS_FILE`, so a run
 * calls the model only for the posts that crossed the age line and the open threads that changed. Each `ask_unanswered` item names the room,
 * the post and the agents it went to. `asks_unsorted` is the posts that got no verdict before `ASK_JUDGE_MS` ran out, which count as neither.
 *
 * `answers_elsewhere_48h` is his asks of the last 48 h whose answer, as that model call named it, sits in another thread of the room than the
 * ask (`answeredElsewhere`), and the target is 0: a post with no reply target lands where the feed's default puts it (server/rooms.ts `readFeedEntry`).
 *
 * Its output's `n` gives the counts it read: the agent posts, the owner posts that needed a reply, his posts whose account wait a thread
 * file on this box gave, his posts in channels and Solo rooms, and the asks that have a verdict, so `asks_unanswered_30d` at 0 with no
 * verdict reads not measured.
 *
 * `lights` is four lights, the most a duty card draws (`CARD_LIGHTS`, c133): the relay posts, his posts that got no first reply, his
 * asks with no answer, and his asks answered in another thread. "His posts that got no first reply" folds three counts into one light
 * (`firstReplyLight`), since each is a post of his that got nothing back: the silent ones, those that waited for a model account, which
 * is the main cause of a late first reply, and those no agent heard. Its value names each part, it is red at any count over 0, and the
 * three numbers stay apart in `metrics` and `n`. Each part keeps its own flagged items, which say which post and what to do.
 *
 * The duty's definition is relay-posts.duty.json beside this file: its name, text and helper line. From apps/chat, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/relay-posts.duty.json)}" http://127.0.0.1:5184/api/agents/ag_agent-factory/duties
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/relay-posts.ts [--data-dir <dir>] [--threads-dir <dir>] [--hours 24]
 *   [--now <ISO time>] [--rooms <room id,...>] [--verdicts <file>] [--server <url>] [--judge-ms <ms>] [--ask-age-hours <h>] [--parallel <n>]
 * The data dir defaults to APPS_CHAT_DATA_DIR, else ~/.pi/agent/chat. Without OUTPUT_FILE the result prints to stdout.
 * A replay of a past day reads the rooms as they stood then into a verdict file of its own, such as #vent-dev at the run time after p35,
 * which flags p35:
 *   node --import tsx scripts/duties/relay-posts.ts --now 2026-11-03T21:53:00Z --rooms ch_181e61a3 --verdicts /tmp/replay.json
 */
// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../utils/http1-fetch/http1-fetch.mjs";
import { existsSync, writeFileSync } from "node:fs";
import { isMain } from "./main-module.ts";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { asks } from "../../../../packages/pi-host/src/durable/comm-guard.ts";
import { relayWords } from "../../../../packages/pi-host/src/durable/relay-line.ts";
import { AgentStore, type RoomPost } from "../../server/agent-store.ts";
import { unheard } from "../../server/unheard.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light, targetWords } from "./light.ts";
import { answeredElsewhere, askLight, asksOf, ELSEWHERE_WINDOW_MS, judgeAsks, type AskJudge } from "./open-asks.ts";

export interface RelayFinding { room: string; post: string; author: string; at: number; kind: string; words: string; text: string }

/** Whether the owner's newest post before `post` in its reply thread, else in the room, asks a question; a job's test send asks nothing. */
function ownerAsked(posts: readonly RoomPost[], post: RoomPost): boolean {
  const thread = post.threadRoot;
  const last = posts.findLast(p => p.author === "owner" && p.at <= post.at && (!thread || p.threadRoot === thread || p.id === thread));
  return !!last && !last.testSend && asks(last.text);
}

/** The relay posts of every real room in the window ending at `now`, and how many agent posts the window held. */
export function relayPosts(dir: string, now: number, windowMs: number): { findings: RelayFinding[]; agentPosts: number } {
  const store = new AgentStore(dir);
  const findings: RelayFinding[] = [];
  let agentPosts = 0;
  for (const room of store.rooms.rooms) {
    if (room.archived || store.isTest(room.id)) continue;
    const posts = store.postsOf(room.id);
    for (const post of posts) {
      if (post.author === "owner" || post.testSend || store.isTest(post.author) || post.at < now - windowMs || post.at > now) continue;
      agentPosts++;
      const relay = relayWords(post.text);
      if (relay && !(relay.kind === "progress" && ownerAsked(posts, post))) findings.push({ room: room.id, post: post.id, author: post.author, at: post.at, kind: relay.kind, words: relay.words, text: post.text });
    }
  }
  return { findings: findings.sort((a, b) => a.at - b.at), agentPosts };
}

const LIVE_DATA_DIR = join(homedir(), ".pi/agent/chat");
/** Where the ask verdicts are kept between runs (`open-asks.ts`); a duty job corrects one there with `hand: true`. */
export const ASK_VERDICTS_FILE = join(homedir(), "work/owner-asks/verdicts.json");
/**
 * How long a run spends on model calls for asks; the rest of the helper took 0.6 s on 11-29. At 20 s the 21:08 KST 12-01 run made 12 calls
 * that all timed out while the account pool was busy, and 99 asks stayed unread for a second run; a hand run 15 min later read 76 in 20 s.
 * 5 min lets a busy pool answer, and the helper's real stop is the duty's gap (duty-run.ts hardStopMs, 12 h for d1).
 */
export const ASK_JUDGE_MS = 300_000;
/** Model calls at a time: on 11-30 12 at a time read 298 asks in 98 s, about 3 a second, and his busiest day of the 30 held 59 posts. */
export const ASK_PARALLEL = 12;

/** How long after the agent's first model answer a first reply may come; see the file comment for the measurement behind it. */
export const FIRST_REPLY_MS = 180_000;

export interface SilentFinding { room: string; post: string; at: number; to: string[]; kind: "silent" | "waited"; replyMs?: number; modelMs?: number; text: string }

/** When a delivery's thread first had a model answer: a time, "none" while it has had none, or undefined when its thread file is not on this box. */
export type ModelAnswer = number | "none" | undefined;

/** A delivery's submission in an open thread file: its conversation, and the first model answer after its input once it has one. */
function firstAnswer(db: DatabaseSync, submission: number): { conversation: number; answer?: { entry: number; at: number } } | undefined {
  const sub = db.prepare("SELECT conversation_id AS conversation, json_extract(record, '$.entry') AS entry FROM submissions WHERE id = ?").get(submission) as { conversation: number; entry: number | null } | undefined;
  if (!sub) return undefined;
  if (sub.entry === null) return { conversation: sub.conversation };
  const row = db.prepare("SELECT id AS entry, json_extract(record, '$.model[0].timestamp') AS at FROM entries WHERE conversation_id = ? AND id > ? AND json_extract(record, '$.kind') = 'pi.assistant' " +
    "AND json_extract(record, '$.model[0].stopReason') IS NOT 'error' ORDER BY id LIMIT 1").get(sub.conversation, sub.entry) as { entry: number; at: number | null } | undefined;
  return { conversation: sub.conversation, ...(row && row.at !== null ? { answer: { entry: row.entry, at: row.at } } : {}) };
}

/**
 * When the comm thread's model first answered after a delivery's input, read only from its pi-host thread file. An answer that failed,
 * such as a refused account, is no answer, and an input still queued has none.
 */
export function firstModelAnswer(file: string, submission: number): ModelAnswer {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const first = firstAnswer(db, submission);
    return first && (first.answer?.at ?? "none");
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** How long a post may wait for a model account before it counts: the about one minute he asks a first reply in (c224). */
export const ACCOUNT_WAIT_MS = 60_000;

/** The deferred handle id of a generation task that sleeps until pi-pool has an account slot (`SLOT_HANDLE_ID`, packages/pi-pool/src/durable/pool-provider.ts). */
export const SLOT_HANDLE_ID = "pi-pool-slot";
/**
 * How the error entry starts that ends a time with no account, both from pool-provider.ts: `SLOT_OPEN_TEXT` when the account slot opened,
 * and the token hook's failure when it gave no token, such as on a busy pool lock. On 11-24 such a failure cut the 18 min API portal slept
 * for #dev-crawler p27 in two after 14 min.
 */
export const NO_ACCOUNT_ERRORS = ["pi-pool: the account slot is open", "pi-pool: the token hook gave no token"];

/** A delivery's wait for a model account: how long, and whether it still sleeps on the account slot. */
export interface AccountWait { ms: number; waiting: boolean }

/**
 * How long a delivery's conversation had no model account between `from`, the time of his post, and its first model answer after the
 * post's input (`now` while it has none), read only from its pi-host thread file. pi-host's pool provider defers a request that gets no
 * account, so the conversation's generation task sleeps and then writes an error entry that says the slot opened, and the retry sends the
 * request. The time from the task's start, or from its error entry before, to such an entry is the wait, and so is the time since then of
 * a task that sleeps on the slot now. A post that queued behind such a task waited with it. On the 836 turns of the 14 days to 11-30 this
 * came within a minute of pi-pool's own log of the agent's tree for 834 (~/work/p480-account-wait/wait-numbers.md). Undefined when the
 * thread file or the submission is not on this box.
 */
export function accountWait(file: string, submission: number, from: number, now: number): AccountWait | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const first = firstAnswer(db, submission);
    if (!first) return undefined;
    const until = first.answer?.at ?? now;
    const last = first.answer?.entry ?? Number.MAX_SAFE_INTEGER;
    const within = (start: number, end: number): number => Math.max(0, Math.min(end, until) - Math.max(start, from));
    // The generation tasks from the one that ran when his post came to the one that answered: ids rise with time across a thread's records.
    const generation = "conversation_id = ? AND json_extract(record, '$.kind') = 'pi.generation'";
    const tasks = db.prepare("SELECT id, json_extract(record, '$.startedAt') AS started, json_extract(record, '$.state.status') AS status, json_extract(record, '$.state.checkpoint.handle.id') AS handle " +
      `FROM tasks WHERE ${generation} AND id >= coalesce((SELECT max(id) FROM tasks WHERE ${generation} AND id < ?), 0) AND id < ? ORDER BY id`)
      .all(first.conversation, first.conversation, submission, last) as { id: number; started: number | null; status: string | null; handle: string | null }[];
    const errors = db.prepare("SELECT json_extract(record, '$.model[0].timestamp') AS at, json_extract(record, '$.model[0].errorMessage') AS message FROM entries " +
      "WHERE conversation_id = ? AND id > ? AND id < ? AND json_extract(record, '$.byTaskId') = ? AND json_extract(record, '$.model[0].stopReason') = 'error' ORDER BY id");
    const wait: AccountWait = { ms: 0, waiting: false };
    tasks.forEach((task, index) => {
      if (task.started === null) return;
      let cursor = task.started;
      for (const error of errors.all(first.conversation, task.id, tasks[index + 1]?.id ?? last, task.id) as { at: number | null; message: string | null }[]) {
        if (error.at === null) continue;
        if (NO_ACCOUNT_ERRORS.some(text => error.message?.startsWith(text))) wait.ms += within(cursor, error.at);
        cursor = Math.max(cursor, error.at);
      }
      if (task.status !== "terminal" && task.handle === SLOT_HANDLE_ID) {
        wait.ms += within(cursor, now);
        wait.waiting = true;
      }
    });
    return wait;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/** His posts from `since` to `until` in every real room, each with the deliveries a real agent's comm thread got. */
function* deliveredPosts(store: AgentStore, since: number, until: number) {
  for (const room of store.rooms.rooms) {
    if (room.archived || store.isTest(room.id)) continue;
    const posts = store.postsOf(room.id);
    for (const post of posts) {
      if (post.author !== "owner" || post.testSend || post.deletedAt !== undefined || post.at < since || post.at > until) continue;
      const deliveries = (post.deliveries ?? (post.delivery ? [post.delivery] : [])).filter(d => d.state === "delivered" && !d.testSend && !store.isTest(d.target));
      if (deliveries.length) yield { room, posts, post, deliveries };
    }
  }
}

export interface AccountWaitFinding { room: string; post: string; at: number; agent: string; waitMs: number; waiting: boolean; text: string }

/**
 * The owner posts of every real room in the window ending at `now` that waited over `ACCOUNT_WAIT_MS` for a model account, each with the
 * agent that waited longest, and how many of his posts had a wait that could be read. `waitOf` gives a delivery's wait since his post; a
 * delivery whose thread file is on another box has none.
 */
export function accountWaits(dir: string, now: number, windowMs: number, waitOf: (thread: string, submission: number, from: number) => AccountWait | undefined): { findings: AccountWaitFinding[]; ownerPosts: number } {
  const store = new AgentStore(dir);
  const findings: AccountWaitFinding[] = [];
  let ownerPosts = 0;
  for (const { room, post, deliveries } of deliveredPosts(store, now - windowMs, now)) {
    const waits = deliveries.flatMap(d => {
      const wait = d.thread !== undefined && d.submission !== undefined ? waitOf(d.thread, d.submission, post.at) : undefined;
      return wait ? [{ agent: d.target, ...wait }] : [];
    });
    if (!waits.length) continue;
    ownerPosts++;
    const longest = waits.reduce((a, b) => (b.ms > a.ms ? b : a));
    if (longest.ms > ACCOUNT_WAIT_MS) findings.push({ room: room.id, post: post.id, at: post.at, agent: longest.agent, waitMs: longest.ms, waiting: longest.waiting, text: post.text });
  }
  return { findings: findings.sort((a, b) => a.at - b.at), ownerPosts };
}

/** How far back his posts that no agent heard count: the 14 days the account wait's numbers were read over (wait-numbers.md). */
export const UNHEARD_WINDOW_MS = 14 * 86_400_000;

export interface UnheardFinding { room: string; post: string; at: number; members: number; text: string }

/**
 * The owner posts of the window ending at `now`, in every real channel and Solo room that takes posts, that no agent heard
 * (server/unheard.ts), oldest first, each with how many agent members its room has, and how many posts of his those rooms held in the
 * window. A room is read as it stood at `now`.
 */
export function unheardPosts(dir: string, now: number, windowMs: number): { findings: UnheardFinding[]; ownerPosts: number } {
  const store = new AgentStore(dir);
  const findings: UnheardFinding[] = [];
  let ownerPosts = 0;
  for (const room of store.rooms.rooms) {
    if (room.kind === "dm" || room.archived || (room.kind === "solo" && room.closedAt !== undefined) || store.isTest(room.id)) continue;
    const posts = store.postsOf(room.id).filter(post => post.at <= now);
    for (const post of posts) {
      if (post.author !== "owner" || post.testSend || post.deletedAt !== undefined || post.at < now - windowMs) continue;
      ownerPosts++;
      if (unheard(posts, post, room.kind)) findings.push({ room: room.id, post: post.id, at: post.at, members: room.members.length, text: post.text });
    }
  }
  return { findings: findings.sort((a, b) => a.at - b.at), ownerPosts };
}

/**
 * The owner posts of every real room in the window ending at `now` that had no first reply `FIRST_REPLY_MS` after his post, and how many
 * owner posts that needed a reply the window held. A reply is an agent post that `answers` his post, or one after it in its thread (in its
 * DM), or an agent's edit after it of a post there, as a comm thread fills in its first reply. A post is `silent` when the agent's model
 * had answered and no reply came within `FIRST_REPLY_MS` of that, and `waited` when the reply was late only because the model's first
 * answer was or has not come. `modelAt` gives that first answer for a delivery; with no thread file on this box the clock starts at his post.
 */
export function silentPosts(dir: string, now: number, windowMs: number, modelAt: (thread: string, submission: number) => ModelAnswer = () => undefined): { findings: SilentFinding[]; ownerPosts: number } {
  const store = new AgentStore(dir);
  const findings: SilentFinding[] = [];
  let ownerPosts = 0;
  for (const { room, posts, post, deliveries } of deliveredPosts(store, now - windowMs, now - FIRST_REPLY_MS)) {
    const starts = deliveries.map(d => (d.thread !== undefined && d.submission !== undefined ? modelAt(d.thread, d.submission) : undefined));
    const known = starts.filter(at => typeof at === "number");
    const modelStart = known.length ? Math.min(...known) : undefined;
    const root = post.threadRoot ?? post.id;
    const theirs = (p: RoomPost): boolean => p.author !== "owner" && !store.isTest(p.author) && p.deletedAt === undefined && (room.kind === "dm" || p.threadRoot === root || p.id === root);
    const replies = posts.flatMap(p => {
      if (p.author === "owner" || p.deletedAt !== undefined) return [];
      if (p.at > post.at && (p.answers === post.id || theirs(p))) return [p.at];
      return theirs(p) && p.editedAt !== undefined && p.editedAt > post.at ? [p.editedAt] : [];
    });
    const replyAt = replies.length ? Math.min(...replies) : undefined;
    if ((post.reactions ?? []).some(r => r.by !== "owner" && r.emoji !== "👀" && r.at - (modelStart ?? post.at) <= FIRST_REPLY_MS)) continue;
    ownerPosts++;
    if (replyAt !== undefined && replyAt - post.at <= FIRST_REPLY_MS) continue;
    const base = { room: room.id, post: post.id, at: post.at, to: deliveries.map(d => d.target), text: post.text, ...(replyAt !== undefined ? { replyMs: replyAt - post.at } : {}), ...(modelStart !== undefined ? { modelMs: modelStart - post.at } : {}) };
    const waited = modelStart !== undefined ? (replyAt ?? now) - modelStart <= FIRST_REPLY_MS : starts.includes("none");
    findings.push({ ...base, kind: waited ? "waited" : "silent" });
  }
  return { findings: findings.sort((a, b) => a.at - b.at), ownerPosts };
}

/** The three counts of his posts that got nothing back, each with how many posts it was read over, 0 when it could not be read. */
export interface FirstReplyParts {
  /** His posts in any of the three, counted once. */
  posts: number;
  silent: number; silentOf: number;
  account: number; accountOf: number; longestMs?: number;
  nobody: number; nobodyOf: number;
}

/**
 * The one light for his posts that got no first reply: "54: 0 silent, 54 waited for an account (longest 162.7 min), 0 no agent heard in
 * 14 days". It is red when any post counts. With none it is green at 0, or amber when a part could not be read, which its value names,
 * since 0 over nothing is no pass.
 */
export function firstReplyLight(parts: FirstReplyParts): Light {
  const label = "his posts that got no first reply";
  const target = targetWords("<=", 0);
  const texts = [
    parts.silentOf ? `${parts.silent} silent` : "silent not measured",
    parts.accountOf ? `${parts.account} waited for an account${parts.account && parts.longestMs !== undefined ? ` (longest ${(parts.longestMs / 60_000).toFixed(1)} min)` : ""}` : "account waits not measured",
    parts.nobodyOf ? `${parts.nobody} no agent heard in ${UNHEARD_WINDOW_MS / 86_400_000} days` : "no agent heard not measured",
  ];
  const missing = [parts.silentOf, parts.accountOf, parts.nobodyOf].filter(of => !of).length;
  if (missing === 3) return { label, value: "not measured", target, color: "amber" };
  if (parts.posts) return { label, value: `${parts.posts}: ${texts.join(", ")}`, target, color: "red" };
  return missing ? { label, value: `0, ${texts.filter(text => text.endsWith("not measured")).join(", ")}`, target, color: "amber" } : { label, value: 0, target, color: "green" };
}

/**
 * The helper's model call: one prompt through the chat server's POST /api/model/complete (Haiku), given up at its time limit. Thinking
 * stays on: with it off the model named another answering post in 147 of 336 asks, and two runs flagged 11 and 12 of 298 asks where the
 * run with it on flagged 3.
 */
export const serverAskJudge = (server: string): AskJudge => async ({ system, prompt }, timeoutMs) => {
  const response = await fetch(`${server}/api/model/complete`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ system, prompt, maxTokens: 1500, thinking: "low", timeoutMs }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`POST /api/model/complete: ${response.status} ${text.slice(0, 200)}`);
  return (JSON.parse(text) as { text: string }).text;
};

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    "data-dir": { type: "string" }, "threads-dir": { type: "string" }, hours: { type: "string" }, now: { type: "string" }, rooms: { type: "string" },
    verdicts: { type: "string" }, server: { type: "string" }, "judge-ms": { type: "string" }, "ask-age-hours": { type: "string" }, parallel: { type: "string" },
  } });
  const dir = resolve(values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? LIVE_DATA_DIR);
  const windowMs = Number(values.hours ?? 24) * 3600_000;
  const threadsDir = resolve(values["threads-dir"] ?? join(homedir(), ".prime/agent/pi-host/durable/threads"));
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (!Number.isFinite(now)) throw new Error(`--now ${values.now} is no time; give one such as 2026-11-03T21:53:00Z.`);
  const started = Date.now();
  const { findings, agentPosts } = relayPosts(dir, now, windowMs);
  const quiet = silentPosts(dir, now, windowMs, (thread, submission) => firstModelAnswer(join(threadsDir, `${thread}.sqlite`), submission));
  const silent = quiet.findings.filter(f => f.kind === "silent");
  const account = accountWaits(dir, now, windowMs, (thread, submission, from) => accountWait(join(threadsDir, `${thread}.sqlite`), submission, from, now));
  const longest = account.findings.toSorted((a, b) => b.waitMs - a.waitMs);
  const minutes = (ms: number): string => `${(ms / 60_000).toFixed(1)} min`;
  const nobody = unheardPosts(dir, now, UNHEARD_WINDOW_MS);
  const byRoom = new Map<string, UnheardFinding[]>();
  for (const f of nobody.findings) byRoom.set(f.room, [...(byRoom.get(f.room) ?? []), f]);
  const nobodyRooms = [...byRoom];
  const store = new AgentStore(dir);
  const nameOf = (author: string): string => (author === "owner" ? "owner" : store.agentOf(author)?.name ?? author);
  const roomName = (id: string): string => {
    const room = store.rooms.rooms.find(one => one.id === id);
    return room?.kind === "dm" ? `DM ${store.agentByRoom(id)?.name ?? id}` : `#${(room as { name?: string } | undefined)?.name ?? id}`;
  };
  const asks = asksOf(store, now, { ...(values["ask-age-hours"] ? { ageMs: Number(values["ask-age-hours"]) * 3600_000 } : {}), ...(values.rooms ? { rooms: values.rooms.split(",") } : {}) });
  // A data dir of its own, such as a test's, has no model server and keeps its verdicts beside its data unless the flags name them.
  const live = dir === LIVE_DATA_DIR;
  const server = values.server ?? (live ? "http://127.0.0.1:5184" : undefined);
  const judge: AskJudge = server ? serverAskJudge(server) : async () => { throw new Error("no model server for this data dir; name one with --server"); };
  const judged = await judgeAsks(asks, resolve(values.verdicts ?? (live ? ASK_VERDICTS_FILE : join(dir, "ask-verdicts.json"))), judge,
    { deadline: started + Number(values["judge-ms"] ?? ASK_JUDGE_MS), parallel: Number(values.parallel ?? ASK_PARALLEL), nameOf });
  const open = asks.filter(ask => judged.rows[ask.key]?.verdict === "open");
  const days = (ms: number): string => `${(ms / 86_400_000).toFixed(1)} days`;
  const hours = (ms: number): string => `${(ms / 3_600_000).toFixed(1)} h`;
  const elsewhere = answeredElsewhere(asks, judged.rows, now);
  const output = {
    n: {
      agent_posts_24h: agentPosts, owner_posts_24h: quiet.ownerPosts, waited_for_account_1min_24h: account.ownerPosts, no_agent_heard_14d: nobody.ownerPosts,
      asks_unanswered_30d: asks.length - judged.unsorted.length, answers_elsewhere_48h: elsewhere.read,
    },
    metrics: {
      relay_posts_24h: findings.length, agent_posts_24h: agentPosts,
      no_first_reply_3min_24h: silent.length, waited_for_account_1min_24h: account.findings.length, owner_posts_24h: quiet.ownerPosts,
      no_agent_heard_14d: nobody.findings.length,
      asks_unanswered_30d: open.length, asks_unsorted: judged.unsorted.length, asks_read_30d: asks.length, ask_model_calls: judged.called,
      answers_elsewhere_48h: elsewhere.found.length,
    },
    // The numbers as lights (`light.ts`), the headline first.
    lights: [
      light("relay posts in his rooms, 24 h", findings.length, "<=", 0, "", agentPosts),
      firstReplyLight({
        posts: new Set([...silent, ...account.findings, ...nobody.findings].map(f => `${f.room}:${f.post}`)).size,
        silent: silent.length, silentOf: quiet.ownerPosts, account: account.findings.length, accountOf: account.ownerPosts,
        ...(longest[0] ? { longestMs: longest[0].waitMs } : {}), nobody: nobody.findings.length, nobodyOf: nobody.ownerPosts,
      }),
      askLight(open.length, asks.length - judged.unsorted.length, judged.unsorted.length),
      light(`his asks answered in another thread, ${ELSEWHERE_WINDOW_MS / 3600_000} h`, elsewhere.found.length, "<=", 0, "", elsewhere.read),
    ],
    flagged: [
      ...longest.slice(0, 1).map(f => ({
        kind: "account_wait", at: f.at, sig: "posts:account-wait", room: f.room, post: f.post, agents: [f.agent],
        excerpt: `${account.findings.length} of his ${account.ownerPosts} posts waited over a minute for a model account. The longest is ${roomName(f.room)} ${f.post} to ${nameOf(f.agent)}, ` +
          `${minutes(f.waitMs)}${f.waiting ? " and still waiting" : ""}: ${f.text.slice(0, 120)}. ` +
          (longest.length > 1 ? `Then ${longest.slice(1, 5).map(one => `${roomName(one.room)} ${one.post} to ${nameOf(one.agent)}, ${minutes(one.waitMs)}`).join("; ")}. ` : "") +
          "No agent's text causes this wait, and the accounts are devops guy's and the owner's to fix (c250). Check that the page showed him under such a post that its agent waits for an account, and tell devops guy this count and the longest wait.",
      })),
      ...nobody.findings.slice(-1).map(f => ({
        kind: "no_agent_heard", at: f.at, sig: "posts:no-agent-heard", room: f.room, post: f.post, agents: [],
        excerpt: `${nobody.findings.length} of his ${nobody.ownerPosts} posts in channels and Solo rooms in ${UNHEARD_WINDOW_MS / 86_400_000} days went to no agent, and no later post brought them to one: ` +
          `${nobodyRooms.map(([room, posts]) => `${roomName(room)} ${posts.map(one => one.post).join(", ")}${posts[0]!.members ? "" : " (the room has no agent member)"}`).join("; ")}. ` +
          `The newest is ${roomName(f.room)} ${f.post}, ${hours(now - f.at)} old: ${f.text.slice(0, 200)}. ` +
          "The page shows \"No agent heard this\" under each. Add the agent whose work the post is about to the room as a member that wakes on every post, which gives it these posts, or answer him there.",
      })),
      ...open.map(ask => ({
        kind: "ask_unanswered", at: ask.post.at, sig: `${ask.key}:ask`, room: ask.room, post: ask.post.id, agents: ask.to,
        excerpt: `${ask.roomName} ${ask.post.id} to ${ask.to.map(nameOf).join(", ")}, ${days(now - ask.post.at)} old${ask.eyes ? ", still 👀" : ""}: ${ask.post.text.slice(0, 200)} (${judged.rows[ask.key]!.why})`,
      })),
      ...elsewhere.found.map(({ ask, by }) => ({
        kind: "answer_elsewhere", at: ask.post.at, sig: `${ask.key}:elsewhere`, room: ask.room, post: ask.post.id, agents: [by.author],
        excerpt: `${ask.roomName} ${ask.post.id}: ${nameOf(by.author)}'s ${by.id} answers it from the thread of ${by.threadRoot ?? by.id}, and its own thread is ${ask.post.threadRoot ?? ask.post.id}: ${ask.post.text.slice(0, 160)}`,
      })),
      ...(judged.unsorted.length ? [{
        kind: "ask_unsorted", at: now, sig: "asks:unsorted",
        excerpt: `${judged.unsorted.length} of his ${asks.length} posts got no verdict in this run and count as neither open nor answered; the next run reads them. ${judged.errors.slice(0, 2).join("; ")}`.trim(),
      }] : []),
      ...findings.map(f => ({
        kind: `relay_${f.kind}`, at: f.at, sig: `${f.room}:${f.post}`,
        excerpt: `${f.room} ${f.post} by ${f.author}, "${f.words}": ${f.text.slice(0, 200)}`,
      })),
      // A post whose reply was late only because the model's first answer was is no finding: nothing in the agent's text causes it (c250).
      ...silent.map(f => ({
        kind: "no_first_reply", at: f.at, sig: `${f.room}:${f.post}:reply`,
        excerpt: `${f.room} ${f.post} to ${f.to.join(", ")}: ${f.replyMs === undefined ? "no agent post yet" : `first agent post ${minutes(f.replyMs)} after his post`}, the agent's first model answer ${f.modelMs === undefined ? "not known on this box" : `${minutes(f.modelMs)} after it`}: ${f.text.slice(0, 160)}`,
      })),
    ],
  };
  const json = JSON.stringify(output, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
