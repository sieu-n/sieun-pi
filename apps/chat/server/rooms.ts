/**
 * DM rooms (apps/chat/docs/agent-model.md, phases 2 and 4). A DM is a room of posts the chat server stores, as Slack does, never a view of a
 * thread:
 *
 * 1. An owner post is written and shown at once, then delivered with retries to the agent's comm thread for the room, which the server
 *    makes once the agent exists (`App.ensureComms`) or else its first delivery does (`Agents.ensureComm`); its delivery state is a `set` line.
 * 2. The feed reads the comm thread's entries after its cursor and turns each speaking call (`tell_owner`, `send_message` with no `to`) whose
 *    result says it went out into an agent post, and the jobs its turn started into the post's job pills. Only these calls and the owner's own
 *    room posts become posts: a plain input a job, a script or another chat submits to the thread is the thread's, not the room's. A turn
 *    an old channel mention started in the work thread spoke to that channel, so it posts nothing here. An agent with no comm thread yet has its feed on
 *    the work thread; when the comm thread comes, the feed reads the work thread to its end once and then reads only the comm thread.
 * 3. A restart resumes each cursor and delivers every post still `sending` again with the same request id, which pi-host keeps once.
 *
 * Every post has one dedup key (`requestId`), so a repeated send or a re-read page lands nothing twice. The feed reader (`readFeedThread`) is
 * shared with the channels and Solo rooms in group-rooms.ts, which give their own `FeedSide`.
 */
import type { ConversationSummary, Delivery, ImageRef, Item, JobRef, LaterMark, RunStatus, SendRequest, SendResult, TimelinePage } from "../web/src/lib/api/types.ts";
import { serverNote, TELL_OWNER_HELD, TELL_OWNER_TOOL } from "../web/src/lib/api/shared/chat-feed.ts";
import type { AgentRecord, AgentStore, FeedCursor, RoomDelivery, RoomId, RoomPost, TestSend } from "./agent-store.ts";
import type { Agents } from "./agents.ts";
import { isHostAway, type ContentBlock, type EntryRecord, type Host, type Message, type Submitted } from "./host/types.ts";
import { refusedForGood, retryWait } from "./outbox.ts";
import { postState } from "./post-edits.ts";
import { namedPost, reactionsOf, repliedPost } from "./reactions.ts";
import { doneOf, reopens } from "./thread-done.ts";
import { pinnedSection, pinOf } from "./pins.ts";
import { forwardPart, withForward } from "./forward.ts";
import type { AgentId, ForwardedPost } from "../web/src/lib/api/types.ts";
import { localImageSizes } from "./image-size.ts";
import { readMark, type Store } from "./store.ts";
import { OWNER, type Threads } from "./threads.ts";
import type { TestSendEntry } from "./search.ts";
import { isInput, sentMessage } from "./timeline.ts";
import { movedPosts, movedNote, readAnswer, readInput, readMoved } from "./moved.ts";

const PAGE = 40;
/** How many posts behind a page that comes back on the socket may be and get only what it missed (`since`). */
const MISSED_POSTS = 200;
/** How many earlier posts of a thread a reply's input carries, and how much of each; group-rooms.ts `envelope` reads them too. */
export const CONTEXT_POSTS = 5;
export const CONTEXT_CLIP = 2048;

/**
 * The thread an agent's answer goes in, in a DM or a Solo room: the answered post's thread, or the thread the turn's post is a reply in when
 * `reply_to` names that thread's root; none for an answer to a root post. group-rooms.ts uses it for Solo rooms.
 */
export const answerThread = (answered: RoomPost | undefined, asked: RoomPost | undefined): string | undefined =>
  answered?.threadRoot ?? (answered && asked?.threadRoot === answered.id ? answered.id : undefined);
/** Entries the feed reads per pi-host call. */
const FEED_PAGE = 200;

export interface RoomEvents {
  /** New or changed posts, for the room's watchers. */
  items(room: RoomId, items: Item[]): void;
  status(room: RoomId, status: RunStatus): void;
  /** A room's summary changed: a post, a read mark or a status. */
  changed(): void;
  /** The room's posts go to `thread` from now on; resolves once the room's watchers watch it, before its first input. */
  thread(record: AgentRecord, thread: string): Promise<void>;
  /** pi-host took an owner post into `thread`; its answer carries the run's place in pi-pool's turn queue. */
  submitted(thread: string, result: Submitted): void;
}

export interface RoomDeps {
  store: AgentStore;
  state: Store;
  host: Host;
  threads: Threads;
  agents: Agents;
  events: RoomEvents;
  /** A send's image ref, checked against the files POST /api/uploads kept. */
  uploaded(ref: ImageRef): ImageRef;
  readUpload(ref: ImageRef): { data: string; mimeType: string } | undefined;
  /** A post's text with a line for each attached file that is not an image, naming its path (server/files.ts). */
  fileNotes(text: string, refs: readonly ImageRef[]): string;
  log(line: string): void;
  /** Whether the server has a live link to a box; absent on a server with one box, whose box is always up. */
  linkOf?(box: string): "up" | "away";
  /** The owner's own Save for later mark on a post (later.ts `mark`). */
  laterMark?(post: RoomPost): LaterMark | undefined;
}

/** The delivery error of a post that waits for an offline box; the page shows it as a neutral "queued" line. */
export const queuedNote = (box: string): string => `queued, ${box} is offline`;

const clock = (at: number, now: number): string => {
  const iso = new Date(at).toISOString();
  return `${iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? "" : `${iso.slice(5, 10)} `}${iso.slice(11, 16)}Z`;
};
const ago = (ms: number): string => (ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${(ms / 3_600_000).toFixed(1)} h`);

/** A post that waited for an offline box opens with its age, as legacy agent-outbox.ts `agedText` heads a held message. */
export function agedPost(text: string, at: number, box: string, now: number): string {
  return `[written ${ago(now - at)} ago at ${clock(at, now)}; the chat server held it while ${box} was offline]\n\n${text}`;
}

/** A post no agent heard when the owner wrote it opens with its age for the member that joined `room` later and got it (group-rooms.ts `hand`). */
export function latePost(text: string, at: number, room: string, now: number): string {
  return `[written ${ago(now - at)} ago at ${clock(at, now)}; no agent in ${room} got it then, and it comes to you because you joined now]\n\n${text}`;
}

/** The posts of one bundle in one input: a line that says how many, then each under its place and age, as agent-outbox.ts `bundleText`. */
export function bundlePosts(posts: readonly Pick<RoomPost, "at" | "text">[], box: string, now: number): string {
  return [`[${posts.length} posts the owner wrote while ${box} was offline go together in this one input, oldest first]`,
    ...posts.map((post, index) => `[${index + 1} of ${posts.length}, written ${ago(now - post.at)} ago at ${clock(post.at, now)}]\n\n${post.text}`)].join("\n\n");
}

const blocks = (message: Message | undefined): ContentBlock[] =>
  !message ? [] : typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
const textOf = (message: Message | undefined): string => blocks(message).flatMap(b => (b.type === "text" ? [b.text] : [])).join("\n");

/**
 * Before phase 5 a channel mention went to the work thread as an agent message whose `via` named the channel (`#<name>`), and its turn spoke
 * to the channel. Only old work-thread history holds such inputs now; a channel post goes to the member's comm thread (group-rooms.ts).
 */
export const isChannelVia = (via: unknown): boolean => typeof via === "string" && (via.startsWith("#") || via.startsWith("ch_"));

const SKILL_BLOCK = /<skill\b[^>]*>[\s\S]*?<\/skill>/g;
const withoutSkills = (text: string): string => text.replace(SKILL_BLOCK, " ").trim();

/**
 * The text the migration (`migrate.ts`) copies into a room for an old owner input, or undefined when the entry is not one. Only a `pi.user` entry
 * counts, and not a notice that a tool, a job or Prime wrote: a bracket tag such as `[job] ...`, or a note `serverNote` knows (check-ins,
 * `<provider_quota_resumed>`, Prime's restart line). Prime's skill expansions (`<skill name=...>...</skill>`) before his words drop out.
 */
export function ownerText(entry: EntryRecord): string | undefined {
  if (entry.kind !== "pi.user") return undefined;
  const message = entry.model?.[0];
  const raw = textOf(message).trim();
  if (/^\[[^\]\n]{1,80}\]/.test(raw) || serverNote(raw) !== undefined) return undefined;
  const text = withoutSkills(raw);
  return text || blocks(message).some(b => b.type === "image") ? text : undefined;
}

/** The child conversations a tool result names: `details.conversationId`, and each id in `details.conversations` (rlm.spawn). */
function jobsIn(thread: string, message: Message): string[] {
  const ids = [message.details?.conversationId, ...(Array.isArray(message.details?.conversations) ? message.details.conversations : [])];
  return [...new Set(ids.filter((id): id is number => typeof id === "number").map(id => `${thread}:${id}`))];
}

const held = (message: Message): boolean => message.toolName === TELL_OWNER_TOOL && textOf(message).startsWith(TELL_OWNER_HELD);

const EYES = ["eyes", ":eyes:", "👀"];

/**
 * The post a call beside a speaking call names: 👀 put on it or taken off it, its For item marked completed, or an edit of the agent's
 * reply to it (`reply:<room>/<post>`); pi-host's turn-end.ts `closes` reads the last three as closing calls. On 11-21 in
 * #dev-app-search-prospect a comm thread answered the owner's p9 in a turn its work thread's report woke after his newer p11, with no
 * reply_to, though the same round took 👀 off p9 and marked p9 completed; tell_owner refused that post for a dead link, its resend went out,
 * and the answer landed in p11's thread. On 11-30 in #dev-sirocco his p2 entered Crawler guy's comm run 14 s after p1 started it, the first
 * reply to p1 went out with no reply_to in the round that put 👀 on p1, and it landed in p2's thread beside the answer to p2. The role text
 * has an agent put 👀 on the post whose work runs past the turn, so a round that puts 👀 on one post speaks about that post.
 */
function markedPost(block: ContentBlock): string | undefined {
  if (block.type !== "toolCall") return undefined;
  const args = block.arguments ?? {};
  // set_emoji and mark_message also take message_ids, a list; a list of one names its post as message_id does.
  const list = Array.isArray(args.message_ids) && args.message_ids.length === 1 ? args.message_ids[0] : undefined;
  const named = typeof args.message_id === "string" ? args.message_id : list;
  const id = typeof named === "string" ? named.trim() : "";
  if (!id) return undefined;
  if (block.name === "mark_message" && args.completed === true) return id;
  if (block.name === "set_emoji" && EYES.includes(String(args.emoji).trim())) return id;
  return block.name === "edit_message" && id.startsWith("reply:") ? id.slice("reply:".length) : undefined;
}

/** A speaking call's `reply_to`, trimmed, or undefined when it sets none. */
function replyToOf(block: ContentBlock): string | undefined {
  const value = block.type === "toolCall" ? block.arguments?.reply_to : undefined;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** What the feed knows of a speaking call that went out: the post's text, time, dedup key, why, the entry that holds it, and the turn's jobs. */
export interface Spoken {
  text: string;
  at: number;
  requestId: string;
  why?: string;
  /** The call's `reply_to`: the post it answers, as a `[message id]`, a post id or `<room>/<post>`, which the side reads and never stores. */
  replyTo?: string;
  /** With no `reply_to`, the posts the round's 👀 and closing calls name (`markedPost`), which the side reads as `namedPost` when they name one post. */
  named?: string[];
  source: { thread: string; conversation: number; entry: number };
  jobs?: string[];
}

/** The text of a thread input. */
function entryText(entry: EntryRecord): string {
  const content = entry.model?.[0]?.content;
  return typeof content === "string" ? content : (content ?? []).flatMap(b => (b.type === "text" ? [b.text] : [])).join("\n");
}

/**
 * One room's side of a feed read, which the DM (this file) and the group rooms (group-rooms.ts) each give: how an input starts a turn,
 * whether the turn's speaking calls post in the room, and how such a call becomes a post.
 */
export interface FeedSide {
  room: RoomId;
  turn(entry: EntryRecord, previous: FeedCursor["turn"]): NonNullable<FeedCursor["turn"]>;
  speaks(turn: FeedCursor["turn"]): boolean;
  /** Whether a send_message `to` names this room; a call with any other `to` speaks elsewhere and posts nothing here. */
  aimedHere(to: string): boolean;
  post(spoken: Spoken, turn: FeedCursor["turn"]): RoomPost;
  /** The root of the thread `post` would put this call's post in, or undefined for a root post; the read-before-send check reads that thread. */
  target(spoken: Spoken, turn: FeedCursor["turn"]): string | undefined;
}

/**
 * Reads the thread after the cursor, page by page, and turns each speaking call whose result says it went out into a post, and the jobs a
 * turn started into its post's job pills. The cursor is saved after each page; `changed` gets the posts each page wrote or changed.
 */
export async function readFeedThread(host: Host, store: AgentStore, side: FeedSide, thread: string, cursor: FeedCursor, changed: (posts: RoomPost[]) => void): Promise<void> {
  for (;;) {
    const page = await host.entries(thread, { conversation: 1, after: cursor.entry, limit: FEED_PAGE });
    const touched = new Map<string, RoomPost>();
    const from = cursor.entry;
    for (const entry of page.entries) {
      if (entry.id <= cursor.entry) continue;
      readFeedEntry(store, side, thread, cursor, entry, touched);
      cursor.entry = entry.id;
    }
    // Only a page that moved the cursor saves rooms.json: each 2 s thread list read reads every feed, and a save of the unchanged 176 KB
    // file after each empty page took 60 to 70 ms of that read on 11-21, and bumped the store's version, which builds every summary again (p156).
    if (cursor.entry !== from) store.saveFeed();
    if (touched.size) changed([...touched.values()]);
    if (!page.more || !page.entries.length) return;
  }
}

function readFeedEntry(store: AgentStore, side: FeedSide, thread: string, cursor: FeedCursor, entry: EntryRecord, touched: Map<string, RoomPost>): void {
  const message = entry.model?.[0];
  if (isInput(entry)) {
    cursor.turn = side.turn(entry, cursor.turn);
    cursor.read = readInput(cursor.read, entry);
    return;
  }
  cursor.read = readAnswer(cursor.read, message);
  if (!side.speaks(cursor.turn)) return;
  if (message?.role === "assistant") {
    // A speaking call with no reply_to answers the post its own round puts 👀 on or closes, else the post a refused post of the turn was for. A round
    // whose other speaking call sets reply_to aims its posts itself, so its closing calls name nothing: on 11-25 a blind run's comm thread
    // answered p1 with reply_to and the newer p3 with none in one round that marked p2 completed, and the answer to p3 landed in p1's thread.
    const speaking = blocks(message).filter(block => block.type === "toolCall" && sentMessage(block) !== undefined);
    const aimed = speaking.some(block => replyToOf(block) !== undefined);
    const closed = aimed ? [] : blocks(message).flatMap(block => markedPost(block) ?? []);
    const named = closed.length ? closed : cursor.turn?.named;
    for (const block of speaking) {
      const sent = sentMessage(block)!;
      if ((sent.to && !side.aimedHere(sent.to)) || block.type !== "toolCall") continue;
      const why = typeof block.arguments?.why === "string" && block.arguments.why.trim() ? block.arguments.why.trim() : undefined;
      const replyTo = replyToOf(block);
      cursor.open[sent.id] = { text: sent.text, entry: entry.id, ...(why ? { why } : {}), ...(replyTo ? { replyTo } : named?.length ? { named } : {}) };
    }
    return;
  }
  if (message?.role !== "toolResult") return;
  const call = message.toolCallId ? cursor.open[message.toolCallId] : undefined;
  if (call && message.toolCallId) {
    delete cursor.open[message.toolCallId];
    if (message.isError || held(message)) {
      const named = call.replyTo ? [call.replyTo] : call.named;
      if (cursor.turn && named?.length) cursor.turn.named = named;
    } else {
      const pending = cursor.turn?.jobs;
      const post = side.post({ ...spokenOf(thread, message.toolCallId, call, message.timestamp ?? Date.now()), ...(pending?.length ? { jobs: pending } : {}) }, cursor.turn);
      // The call's own execute may have posted it already (`speakNow`), before the turn's waiting jobs were known.
      const missing = (pending ?? []).filter(job => !post.jobs?.includes(job));
      if (missing.length) store.set(post, { jobs: [...(post.jobs ?? []), ...missing] });
      touched.set(post.id, post);
      if (cursor.turn) {
        cursor.turn.lastPost = post.id;
        delete cursor.turn.jobs;
        delete cursor.turn.named;
      }
    }
  }
  const jobs = jobsIn(thread, message);
  if (!jobs.length) return;
  cursor.turn ??= { input: entry.id, channel: false };
  const last = cursor.turn.lastPost ? store.postsOf(side.room).find(p => p.id === cursor.turn!.lastPost) : undefined;
  if (last) {
    const all = [...new Set([...(last.jobs ?? []), ...jobs])];
    if (all.length !== (last.jobs ?? []).length) {
      store.set(last, { jobs: all });
      touched.set(last.id, last);
    }
  } else cursor.turn.jobs = [...new Set([...(cursor.turn.jobs ?? []), ...jobs])];
}

/** A speaking call as the feed posts it: its dedup key from the call's id, so a post its execute made and the feed's read land once. */
function spokenOf(thread: string, callId: string, call: FeedCursor["open"][string], at: number): Spoken {
  return {
    text: call.text, at, requestId: `m:${thread}:${callId}`, ...(call.why ? { why: call.why } : {}),
    ...(call.replyTo ? { replyTo: call.replyTo } : call.named?.length ? { named: call.named } : {}), source: { thread, conversation: 1, entry: call.entry },
  };
}

/** What a speaking call's execute gets from `speakNow`: the post it made, the posts that held it, or nothing when the feed has no such call. */
export type SpeakAnswer = { kind: "posted"; room: RoomId; id: string } | { kind: "held"; text: string } | { kind: "unknown" };

/**
 * A speaking call's post, made while its execute runs so the tool can answer with the post's id, after the read-before-send check
 * (moved.ts): when the thread the post goes in moved since the agent last read it, nothing posts and the answer holds the new posts, which
 * then count as read. The feed must have read the call's entry; the result the feed reads later answers the same post by its dedup key.
 */
export function speakNow(store: AgentStore, side: FeedSide, thread: string, cursor: FeedCursor, callId: string, agent: string, name: (author: string) => string, changed: (posts: RoomPost[]) => void): SpeakAnswer {
  const call = cursor.open[callId];
  if (!call) return { kind: "unknown" };
  const now = Date.now();
  const spoken = spokenOf(thread, callId, call, now);
  // A call pi-durable runs again after a crash answers the post its first run made.
  const made = store.byRequestId(side.room, spoken.requestId);
  if (made) return { kind: "posted", room: side.room, id: made.id };
  // A reply_to in another room named no post here, and the post went in the turn's thread with no word: 4 times in the 7 days to 11-25.
  const elsewhere = spoken.replyTo?.includes("/") ? spoken.replyTo.slice(0, spoken.replyTo.indexOf("/")).trim() : undefined;
  if (elsewhere && elsewhere !== side.room) {
    return { kind: "held", text: `Not sent: reply_to names ${spoken.replyTo}, a post in another room, and this call posts only in ${side.room}. Leave reply_to out, or name a post of this room, such as ${side.room}/p12.` };
  }
  const moved = movedPosts(store.postsOf(side.room), agent, thread, cursor.read, side.target(spoken, cursor.turn));
  if (moved.length) {
    cursor.read = readMoved(cursor.read!, moved, now);
    store.saveFeed();
    return { kind: "held", text: movedNote(moved, name, "post") };
  }
  const post = side.post(spoken, cursor.turn);
  changed([post]);
  return { kind: "posted", room: side.room, id: post.id };
}

/** An agent post's why, its "Show work" link to the turn that holds its call, and its job pills. */
export function agentPostParts(threads: Threads, post: RoomPost): { why?: string; work?: { conversation: string; around: string }; jobs?: JobRef[] } {
  const thread = post.source?.thread;
  const jobs: JobRef[] = (post.jobs ?? []).map(id => {
    const [jobThread, n] = [id.slice(0, id.lastIndexOf(":")), Number(id.slice(id.lastIndexOf(":") + 1))];
    const node = threads.tree(jobThread).find(x => x.id === n);
    return { conversation: id, name: node?.name ?? `job ${n}`, status: threads.statusOfConversation(jobThread, n), replies: 0, lastAt: node?.createdAt ?? post.at };
  });
  return {
    ...(post.why ? { why: post.why } : {}),
    ...(post.source ? { work: { conversation: post.source.conversation === 1 ? post.source.thread : `${post.source.thread}:${post.source.conversation}`, around: `e${post.source.entry}` } } : {}),
    ...(jobs.length ? { jobs } : {}),
  };
}

/** The `via` of a test send's agent message: the post itself, delivered after its mark, and the notice for one the owner's delivery took. */
export const TEST_SEND_VIA = "test-send";

/**
 * A feed poll's marks of what it read (`Rooms.seen`, `GroupRooms.seen`), kept as caches (store.ts `cache`) across a hand-over. Without
 * them a new server's first poll read every agent's feed at once: 1,076 page reads, up to 1,088 calls open at once on pi-host, in the first
 * 10 s of each start on 11-22, which queued the owner's first page reads behind them. A mark is kept only for a feed with no read going,
 * so it names a thread state whose entries were all read; a feed whose thread changed since reads again.
 */
export function readSeen<V>(store: Pick<Store, "cache">, name: string): Map<string, V> {
  return new Map(Object.entries(store.cache<Record<string, V>>(name, {})));
}

export function keepSeen<V>(store: Pick<Store, "saveCache">, name: string, seen: ReadonlyMap<string, V>, reading: ReadonlyMap<string, unknown>, again: ReadonlySet<string>): void {
  store.saveCache(name, Object.fromEntries([...seen].filter(([key]) => !reading.has(key) && !again.has(key))));
}

/** The agent message that tells an agent a post in its DM came from a job's test, not from the owner. */
export function testSendNotice(post: RoomPost, mark: TestSend, by: string): string {
  const quoted = post.text.length > 200 ? `${post.text.slice(0, 200)}…` : post.text;
  return `[test send from ${by}] Post ${post.id} in your DM, "${quoted}", came from ${by}'s test, not from the owner. ${mark.reason.trim()}\n\n` +
    "It asked you for nothing. Drop anything you did or planned because of it, and do not answer it.";
}

export class Rooms {
  /** The wait before the next try of a delivery; a test shortens it. */
  backoff: (attempts: number) => number = retryWait;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inflight = new Set<string>();
  private stopped = true;
  /** The feed read going per agent, and whether another must follow it. */
  private readonly reading = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  /** The feed thread and its `updatedAt` at the last feed read per agent, as `<thread>@<updatedAt>`. */
  private readonly seen: Map<string, string>;
  private readonly statuses = new Map<RoomId, RunStatus>();
  private readonly commStatuses = new Map<RoomId, RunStatus | undefined>();
  /** `testSendsOf` per work thread, dropped when a mark changes. */
  private readonly testSends = new Map<string, Map<number, { by: string; reason: string }>>();
  /** `allTestSends` under the agent store version it read, dropped with `testSends`. */
  private allTests?: { version: number; entries: TestSendEntry[] };
  private readonly settleTries = new Map<string, number>();

  constructor(private readonly deps: RoomDeps) {
    this.seen = readSeen<string>(deps.state, "feed-seen-dm");
  }

  private get store(): AgentStore {
    return this.deps.store;
  }

  /**
   * Resumes the deliveries a stop left and starts the feed poll. The scan reads every agent room's posts, one room per turn of the event
   * loop, so calls get answers between rooms: at load 170 on 11-22 the scan in one go held a new server's event loop 1,094 ms. A send that
   * comes during the scan schedules itself, since `stopped` is already false.
   */
  start(): Promise<void> {
    this.stopped = false;
    const records = this.deps.agents.list();
    return (async () => {
      for (const record of records) {
        if (this.stopped) return;
        for (const post of this.store.postsOf(record.room)) {
          if (post.testSend && (post.testSend.entry === undefined || post.testSend.notice === undefined)) void this.settleTestSend(record, post);
          if (post.author !== "owner" || post.imported || /^[hi]:/.test(post.requestId)) continue;
          // A post written just before a crash may have no delivery line yet.
          if (!post.delivery) this.store.set(post, { delivery: this.newDelivery(post, record) });
          if (post.delivery!.state === "sending") this.schedule(post, 0);
        }
        await new Promise(resolve => setImmediate(resolve));
      }
      if (this.stopped) return;
      this.store.saveTestSends(this.allTestSends());
      this.poll();
    })();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    keepSeen(this.deps.state, "feed-seen-dm", this.seen, this.reading, this.again);
  }

  /** Forgets the feed marks of dropped test agents and the statuses of their DM rooms (spent-tests.ts). */
  forgetDropped(agents: ReadonlySet<AgentId>, rooms: ReadonlySet<RoomId>): void {
    for (const id of agents) this.seen.delete(id);
    for (const room of rooms) {
      this.statuses.delete(room);
      this.commStatuses.delete(room);
    }
  }

  /** After each thread list read: status changes go out, and each agent whose feed thread changed gets a feed read. */
  poll(): void {
    let changed = false;
    for (const record of this.deps.agents.list()) {
      if (this.statusChanged(record)) changed = true;
      const thread = this.deps.agents.roomThread(record);
      const row = this.deps.threads.thread(thread);
      if (row && this.seen.get(record.id) !== `${thread}@${row.updatedAt}`) void this.feed(record, `${thread}@${row.updatedAt}`);
    }
    if (changed) this.deps.events.changed();
  }

  /**
   * A run of the DM's comm or work thread started or ended: the room's status goes out now, as the next list read would send it. Before,
   * only the comm thread's start went out at once, so a comm turn that ended before a list read saw it running, such as one that posted
   * nothing, left Stop on the DM until some later change.
   */
  settle(record: AgentRecord): void {
    if (this.statusChanged(record)) this.deps.events.changed();
  }

  /** Sends the room's status when it changed, and answers whether the room's row changed since an earlier check. */
  private statusChanged(record: AgentRecord): boolean {
    const status = this.status(record);
    const commStatus = this.commStatus(record);
    if (this.statuses.get(record.room) === status && this.commStatuses.get(record.room) === commStatus) return false;
    const known = this.statuses.has(record.room);
    if (this.statuses.get(record.room) !== status) this.deps.events.status(record.room, status);
    this.statuses.set(record.room, status);
    this.commStatuses.set(record.room, commStatus);
    return known;
  }

  /**
   * The DM's status: working while its comm thread answers and sleeping while its turn waits for a working slot or an account, which
   * pi-durable holds as a sleep (pi-pool's pool-provider.ts), else the agent's (its work thread and jobs). Both threads' own runs read live
   * while watched (`Threads.runStatus`). A run on an away box reads away here as on the agent's card.
   */
  status(record: AgentRecord): RunStatus {
    const comm = this.commStatus(record);
    if (comm === "working" || comm === "sleeping" || comm === "away") return comm;
    const agent = this.deps.threads.agent(record.id)?.status;
    // The agent's jobs work, or every run of its sits on an away box, while its work thread's own turn has ended.
    const jobs = (agent === "working" || agent === "away") && this.deps.threads.statusOfConversation(record.workThread, 1) !== "working";
    return jobs ? agent : this.deps.threads.runStatus(record.workThread, 1);
  }

  /** The DM comm thread's own state, when the agent has one. */
  commStatus(record: AgentRecord): RunStatus | undefined {
    const comm = record.comm?.[record.room];
    return comm ? this.deps.threads.runStatus(comm, 1) : undefined;
  }

  // Owner posts

  /**
   * Writes the owner's post, shows it, and starts its delivery; the same requestId again answers the first post. With `threadRoot` it is a
   * reply in the thread of that root post, as in a channel, and his reply in a done thread reopens it.
   */
  post(record: AgentRecord, request: SendRequest, forward?: ForwardedPost): SendResult {
    const existing = this.store.byRequestId(record.room, request.requestId);
    if (existing) return existing.delivery?.state === "failed" ? this.retry(record, existing.requestId) : this.result(existing);
    if (record.archived) throw new Error(`An archived agent takes no messages; unarchive ${record.name} to message it.`);
    const root = request.threadRoot ? this.store.postsOf(record.room).find(p => p.id === request.threadRoot && !p.threadRoot) : undefined;
    if (request.threadRoot && !root) throw new Error(`No thread ${request.threadRoot} in ${record.room}.`);
    const images = (request.images ?? []).map(image => this.deps.uploaded(image));
    const { post } = this.store.append({
      room: record.room, author: "owner", text: request.text ?? "", images, at: Date.now(), requestId: request.requestId, ...(root ? { threadRoot: root.id } : {}),
      ...(forward ? { forward } : {}),
    });
    this.store.set(post, { delivery: this.newDelivery(post, record) });
    if (root && reopens(root, post)) this.store.set(root, { done: { done: false, at: post.at } });
    this.deps.state.state.reads[record.room] = { at: post.at, seq: post.seq };
    this.deps.state.saveMarks();
    this.changed(record, [post]);
    this.schedule(post, 0);
    return this.result(post);
  }

  /** Tries a post's delivery again now. */
  retry(record: AgentRecord, requestId: string): SendResult {
    const post = this.store.byRequestId(record.room, requestId);
    if (!post?.delivery) throw new Error(`No post ${requestId} in ${record.room} waits for delivery.`);
    if (post.delivery.state !== "delivered") {
      // A bundle's members go again together, under the bundle's key.
      const members = this.members(post);
      for (const member of members) {
        const { error: _error, away: _away, ...rest } = member.delivery!;
        this.store.set(member, { delivery: { ...rest, state: "sending", at: Date.now() } });
      }
      this.changed(record, members);
      this.schedule(members[0] ?? post, 0);
    }
    return this.result(post);
  }

  private newDelivery(post: RoomPost, record: AgentRecord): NonNullable<RoomPost["delivery"]> {
    return { target: record.id, state: "sending", attempts: 0, at: post.at, requestId: `d:${post.id}:${record.id}` };
  }

  private result(post: RoomPost): SendResult {
    const item = this.item(post);
    return { item, deliveries: item.kind === "message" ? item.deliveries : [] };
  }

  private schedule(post: RoomPost, delay: number): void {
    if (this.stopped) return;
    const key = `${post.room}/${post.id}`;
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => void this.deliver(post), delay));
  }

  /**
   * What the agent reads for an owner post: the post, and for a reply in a thread a line that names the thread and the thread's earlier posts,
   * as a channel reply's envelope carries them (group-rooms.ts), so a short "and the second one?" reads in its thread.
   */
  private inputText(post: RoomPost): string {
    const rootId = post.threadRoot;
    const posts = this.store.postsOf(post.room);
    const line = (p: RoomPost) => `${p.seq} ${this.deps.threads.principal(p.author).name}: ${p.text.slice(0, CONTEXT_CLIP)}`;
    const pinned = pinnedSection(posts, line);
    if (!rootId) return [withForward(post.text, post.forward), ...pinned].join("\n");
    const root = posts.find(p => p.id === rootId);
    const thread = posts.filter(p => (p.id === rootId || p.threadRoot === rootId) && p.seq < post.seq && p.deletedAt === undefined).slice(-CONTEXT_POSTS);
    return [`[a reply in the thread of post ${root?.seq ?? rootId} in your DM; your answer goes in that thread]`, "", withForward(post.text, post.forward), "", "(thread so far)", ...thread.map(line), ...pinned].join("\n");
  }

  /** The posts a bundle names, oldest first; a member the log lacks drops out. */
  private members(post: RoomPost): RoomPost[] {
    const bundle = post.delivery?.bundle;
    if (!bundle) return [post];
    const posts = this.store.postsOf(post.room);
    return bundle.members.flatMap(id => posts.find(p => p.id === id) ?? []);
  }

  private async deliver(post: RoomPost): Promise<void> {
    const bundle = post.delivery?.bundle;
    // A bundle goes as its first post's delivery; any other member's turn hands over to it.
    if (bundle && bundle.members[0] !== post.id) {
      const head = this.store.postsOf(post.room).find(p => p.id === bundle.members[0]);
      if (head && head !== post) return this.deliver(head);
    }
    const key = `${post.room}/${post.id}`;
    this.timers.delete(key);
    const delivery = post.delivery;
    const record = delivery && this.deps.agents.record(delivery.target);
    if (this.stopped || !delivery || !record || delivery.state !== "sending" || this.inflight.has(key)) return;
    this.inflight.add(key);
    const members = this.members(post);
    const set = (patch: (d: NonNullable<RoomPost["delivery"]>) => NonNullable<RoomPost["delivery"]>) => {
      for (const member of members) if (member.delivery) this.store.set(member, { delivery: patch(member.delivery) });
    };
    // A post left sending when its agent was archived, such as one a restart picks up, goes no further.
    if (record.archived) {
      set(d => ({ ...d, state: "failed", at: Date.now(), error: `An archived agent takes no messages; unarchive ${record.name} to message it.` }));
      this.inflight.delete(key);
      this.changed(record, members);
      return;
    }
    const images = members.flatMap(p => p.images).map(ref => this.deps.readUpload(ref)).filter((image): image is { data: string; mimeType: string } => !!image);
    try {
      const thread = await this.commThread(record);
      // A test send reaches the agent as the job's agent message, so the agent never read it as the owner's words.
      const asTest = post.testSend;
      const from = asTest ? { entry: { kind: "agent.message" as const, data: { from: asTest.by, via: TEST_SEND_VIA } } } : { ownerTurn: true };
      const now = Date.now();
      const posts = members.map(p => ({ at: p.at, text: this.deps.fileNotes(this.inputText(p), p.images) }));
      const text = bundle ? bundlePosts(posts, record.host, now) : delivery.waited ? agedPost(posts[0]!.text, post.at, record.host, now) : posts[0]!.text;
      const result = await this.deps.host.submit(thread, {
        text, ...(images.length ? { images } : {}), requestId: bundle?.requestId ?? delivery.requestId, whenBusy: "steer", ...from,
      });
      set(d => ({
        target: d.target, state: "delivered", attempts: d.attempts + 1, at: Date.now(), requestId: d.requestId, submission: result.submission, thread,
        ...(asTest ? { testSend: true as const } : {}), ...(d.waited ? { waited: true as const } : {}), ...(d.bundle ? { bundle: d.bundle } : {}),
      }));
      // A mark that came while the owner's input was on its way: the agent got it as the owner's, so it gets the notice.
      if (post.testSend && !asTest) void this.settleTestSend(record, post);
      this.changed(record, members);
      this.deps.events.submitted(thread, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const away = isHostAway(error) ? error.box : this.deps.linkOf?.(record.host) === "away" ? record.host : undefined;
      const attempts = delivery.attempts + 1;
      if (away) {
        // It waits with no timer; the box's link coming back sends it (`release`).
        this.deps.log(`rooms: ${record.room} ${post.id} waits, ${away} is offline`);
        set(d => ({ ...d, at: Date.now(), away, error: queuedNote(away) }));
      } else if (refusedForGood(message)) {
        this.deps.log(`rooms: ${record.room} ${post.id} refused: ${message}`);
        set(d => ({ ...d, state: "failed", attempts, at: Date.now(), error: message }));
      } else {
        const wait = this.backoff(attempts);
        this.deps.log(`rooms: ${record.room} ${post.id} attempt ${attempts} failed, retry in ${wait} ms: ${message}`);
        // The post stays `sending`; after a few tries the page shows the reason, so a long pi-host restart is visible.
        set(d => {
          const { away: _away, error: _error, ...rest } = d;
          return { ...rest, attempts, at: Date.now(), ...(attempts >= 3 ? { error: message } : {}) };
        });
        this.schedule(post, wait);
      }
      this.changed(record, members);
    } finally {
      this.inflight.delete(key);
    }
  }

  /**
   * `box`'s link came back: per agent on it, every post that waited goes in order. A bundle saved before goes again as it is; the other
   * waiting posts go as one new bundle, saved on each member before the submit, or alone when only one waits. A post to an agent the
   * owner archived meanwhile is dropped with a note.
   */
  async release(box: string): Promise<void> {
    for (const record of this.deps.agents.list()) {
      const waiting = this.store.postsOf(record.room).filter(p => p.author === "owner" && p.delivery?.state === "sending" && p.delivery.away === box);
      if (!waiting.length) continue;
      const clear = (d: NonNullable<RoomPost["delivery"]>): NonNullable<RoomPost["delivery"]> => {
        const { away: _away, error: _error, ...rest } = d;
        return { ...rest, waited: true, at: Date.now() };
      };
      if (record.archived) {
        for (const post of waiting) {
          this.store.set(post, { delivery: { ...post.delivery!, state: "failed", at: Date.now(), error: `dropped, ${record.name} was archived while ${box} was offline` } });
        }
        this.deps.log(`rooms: ${waiting.length} post(s) to ${record.id} dropped, the agent was archived while ${box} was offline`);
        this.changed(record, waiting);
        continue;
      }
      const saved = waiting.filter(p => p.delivery!.bundle);
      // A test send goes on its own, as the job's agent message.
      const fresh = waiting.filter(p => !p.delivery!.bundle && !p.testSend);
      const alone = waiting.filter(p => !p.delivery!.bundle && p.testSend);
      for (const post of waiting) this.store.set(post, { delivery: clear(post.delivery!) });
      if (fresh.length > 1) {
        const bundle = { requestId: `b:${fresh[0]!.id}:${record.id}`, members: fresh.map(p => p.id) };
        for (const post of fresh) this.store.set(post, { delivery: { ...post.delivery!, bundle } });
      }
      this.changed(record, waiting);
      const heads = [...saved.filter(p => p.delivery!.bundle!.members[0] === p.id), ...(fresh[0] ? [fresh[0]] : []), ...alone].sort((a, b) => a.seq - b.seq);
      for (const head of heads) await this.deliver(head);
    }
  }

  /**
   * The room's comm thread, made on the first delivery, with the feed moved onto it first: a post reaches the comm thread only once the
   * feed has read the work thread to its end and reads the comm thread, so no work-thread entry after the switch becomes a post.
   */
  async commThread(record: AgentRecord): Promise<string> {
    const thread = await this.deps.agents.ensureComm(record);
    if (this.store.rooms.feed[record.id]?.thread !== thread) await this.feed(record);
    if (this.store.rooms.feed[record.id]?.thread !== thread) throw new Error(`The feed of ${record.id} has not moved to its comm thread ${thread} yet.`);
    await this.deps.events.thread(record, thread);
    return thread;
  }

  // Test sends

  /**
   * Marks an owner post as job `by`'s test send, with the reason. The post reads as the job's from now on. A post still on its way goes to
   * the agent as the job's agent message; for one the owner's delivery already took, `settleTestSend` tells the agent and finds its entry.
   */
  markTestSend(record: AgentRecord, postId: string, input: { by?: unknown; reason?: unknown }): SendResult {
    const by = typeof input.by === "string" ? input.by.trim() : "";
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    if (!by || !reason) throw new Error("A test send needs `by`, the job that sent it, and `reason`, both strings that are not blank.");
    const post = this.store.postsOf(record.room).find(p => p.id === postId);
    if (!post) throw new Error(`No post ${postId} in ${record.room}.`);
    if (post.author !== "owner" || post.imported) throw new Error(`A test send is an owner post typed in the room; ${postId} in ${record.room} is not one.`);
    if (post.testSend?.by !== by || post.testSend.reason !== reason) {
      this.store.set(post, { testSend: { ...post.testSend, by, reason, at: Date.now() } });
      this.dropTestSends(post.delivery?.thread ?? record.workThread);
      this.changed(record, [post]);
    }
    void this.settleTestSend(record, post);
    return this.result(post);
  }

  /** The test sends the owner's delivery took to the work thread: the agent gets the notice once, then the post's entry is found. */
  private async settleTestSend(record: AgentRecord, post: RoomPost): Promise<void> {
    const mark = post.testSend;
    const delivery = post.delivery;
    const key = `t:${post.room}/${post.id}`;
    if (this.stopped || !mark || delivery?.state !== "delivered" || delivery.testSend || this.inflight.has(key)) return;
    this.inflight.add(key);
    try {
      const thread = delivery.thread ?? record.workThread;
      if (mark.notice === undefined) {
        const text = testSendNotice(post, mark, this.deps.threads.principal(mark.by).name);
        await this.deps.host.submit(thread, {
          text, requestId: `t:${post.id}:${record.id}`, whenBusy: "steer", entry: { kind: "agent.message", data: { from: mark.by, via: TEST_SEND_VIA } },
        });
        this.store.set(post, { testSend: { ...post.testSend!, notice: Date.now() } });
      }
      if (post.testSend!.entry === undefined && delivery.submission !== undefined) {
        const { entry } = await this.deps.host.wait(thread, delivery.submission);
        if (entry !== undefined) {
          this.store.set(post, { testSend: { ...post.testSend!, entry } });
          this.dropTestSends(thread);
          this.store.saveTestSends(this.allTestSends());
        }
      }
      this.settleTries.delete(key);
    } catch (error) {
      const tries = (this.settleTries.get(key) ?? 0) + 1;
      this.settleTries.set(key, tries);
      const wait = this.backoff(tries);
      this.deps.log(`rooms: test send ${record.room} ${post.id} attempt ${tries} failed, retry in ${wait} ms: ${error instanceof Error ? error.message : String(error)}`);
      if (!this.stopped) setTimeout(() => void this.settleTestSend(record, post), wait);
    } finally {
      this.inflight.delete(key);
    }
  }

  /** The inputs of a work or comm thread that were test sends, by entry id, for search and the thread's timeline. */
  testSendsOf(thread: string): ReadonlyMap<number, { by: string; reason: string }> {
    let found = this.testSends.get(thread);
    if (found) return found;
    found = new Map();
    const record = this.deps.agents.ofWorkThread(thread) ?? this.deps.agents.ofComm(thread)?.record;
    for (const post of record ? this.store.postsOf(record.room) : []) {
      if (post.testSend?.entry !== undefined && (post.delivery?.thread ?? record!.workThread) === thread) found.set(post.testSend.entry, { by: post.testSend.by, reason: post.testSend.reason });
    }
    this.testSends.set(thread, found);
    return found;
  }

  private dropTestSends(thread: string): void {
    this.testSends.delete(thread);
    this.allTests = undefined;
  }

  /**
   * Every room's test sends whose entry is known, for search. Kept until a mark or an agent record changes: each search read every agent's
   * work and comm threads for them, 0.9 to 1.5 ms on 11-23.
   */
  allTestSends(): TestSendEntry[] {
    const { version } = this.store;
    if (this.allTests?.version !== version) {
      const entries = this.deps.agents.list().flatMap(record => [record.workThread, ...Object.values(record.comm ?? {})])
        .flatMap(thread => [...this.testSendsOf(thread)].map(([entry, mark]) => ({ thread, entry, ...mark })));
      this.allTests = { version, entries };
    }
    return this.allTests.entries;
  }

  /**
   * Whether search reads a DM post as a post: its words live in a comm thread, which search leaves out. An owner post that went or goes to
   * the comm thread counts, and an agent post whose call the comm thread holds; everything before the split is in the work thread.
   */
  searchListed(record: AgentRecord, post: RoomPost): boolean {
    const comm = record.comm?.[record.room];
    if (!comm) return false;
    return post.author === "owner"
      ? !post.imported && !!post.delivery && (post.delivery.thread === comm || (post.delivery.thread === undefined && post.delivery.state !== "delivered"))
      : post.source?.thread === comm;
  }

  /** Sends the posts, with the roots of the thread replies among them, to the room's watchers, and the room's row to the sidebar. */
  changed(record: AgentRecord, posts: RoomPost[]): void {
    const all = this.store.postsOf(record.room);
    const ids = new Set(posts.flatMap(p => (p.threadRoot ? [p.id, p.threadRoot] : [p.id])));
    this.deps.events.items(record.room, all.filter(p => ids.has(p.id)).map(post => this.item(post, all)));
    this.deps.events.changed();
  }

  // The feed

  /** Reads the agent's feed thread after its cursor; a read asked for while one runs follows it. */
  feed(record: AgentRecord, seen?: string): Promise<void> {
    if (seen !== undefined) this.seen.set(record.id, seen);
    const going = this.reading.get(record.id);
    if (going) {
      this.again.add(record.id);
      return going;
    }
    const run = (async () => {
      do {
        this.again.delete(record.id);
        await this.readFeed(record);
      } while (this.again.has(record.id) && !this.stopped);
    })()
      .catch(error => {
        // pi-host is away; the next poll that sees the thread change reads again.
        this.seen.delete(record.id);
        this.deps.log(`rooms: feed of ${record.id} failed: ${String(error)}`);
      })
      .finally(() => this.reading.delete(record.id));
    this.reading.set(record.id, run);
    return run;
  }

  /**
   * Reads the feed thread after the cursor. When the record's comm thread is not the cursor's thread, the old thread is read to its end
   * first, and the cursor then starts the comm thread at its first entry; a crash in between resumes the old thread from the saved cursor.
   */
  private async readFeed(record: AgentRecord): Promise<void> {
    const target = this.deps.agents.roomThread(record);
    let cursor = this.store.rooms.feed[record.id];
    if (!cursor) {
      // The migrate CLI sets the cursor of each agent it makes; a record without one starts at the thread's newest entry.
      const newest = (await this.deps.host.entries(target, { conversation: 1, limit: 1 })).entries[0]?.id ?? 0;
      cursor = this.store.rooms.feed[record.id] ??= { entry: newest, open: {}, ...(target === record.workThread ? {} : { thread: target }) };
      this.store.saveFeed();
    }
    if ((cursor.thread ?? record.workThread) !== target) {
      await this.readThread(record, cursor);
      cursor = this.store.rooms.feed[record.id] = { thread: target, entry: 0, open: {} };
      this.store.saveFeed();
    }
    await this.readThread(record, cursor);
  }

  private async readThread(record: AgentRecord, cursor: FeedCursor): Promise<void> {
    await readFeedThread(this.deps.host, this.store, this.dmSide(record, cursor.thread ?? record.workThread), cursor.thread ?? record.workThread, cursor, posts => this.changed(record, posts));
  }

  /**
   * The DM's side of the feed: a turn a channel post started in the work thread before phase 5 speaks to that channel, so it posts nothing here.
   * A post with no `reply_to` answers the one post its round's 👀 and closing calls name (`markedPost`), else its turn's owner post, and in a turn no
   * owner post started, such as one a work thread's report woke, the newest owner post sent here that no post of the agent answers yet.
   * On 11-21 a blind run's comm thread answered the owner's quick question in the turn the work thread's report woke, with no reply_to, and
   * the answer named no post.
   */
  private dmSide(record: AgentRecord, thread: string): FeedSide {
    const posts = () => this.store.postsOf(record.room);
    const sentHere = (d: RoomDelivery | undefined): boolean => d !== undefined && (d.thread ?? (d.state === "delivered" ? record.workThread : thread)) === thread;
    const open = (all: readonly RoomPost[]): RoomPost | undefined =>
      all.findLast(p => p.author === "owner" && sentHere(p.delivery) && !all.some(q => q.author === record.id && q.answers === p.id));
    const aim = (replyTo: string | undefined, named: string[] | undefined, turn: FeedCursor["turn"]) => {
      const all = posts();
      const asked = turn?.post ? all.find(p => p.id === turn.post) : undefined;
      const answered = repliedPost(all, record, thread, record.room, replyTo) ?? namedPost(all, record, thread, record.room, named) ??
        (turn?.post ? asked : replyTo?.trim() ? undefined : open(all));
      return { answered, threadRoot: answerThread(answered, asked) };
    };
    return {
      room: record.room,
      turn: entry => {
        const channel = entry.kind === "agent.message" && isChannelVia((entry.data as { via?: unknown } | undefined)?.via);
        // The owner post an input delivered is the oldest one sent to this thread before the input's time whose text the input holds and whose
        // input has not entered yet, else the newest one sent before it. On 11-21 his p2, queued behind a long turn, entered after his p3 was
        // posted, and the newest-post match named p3. The feed may read the input while its delivery still reads as sending, with no thread
        // yet, so this skips agentPost's delivered check.
        const at = entry.kind === "pi.user" ? entry.model?.[0]?.timestamp : undefined;
        const all = posts();
        const sent = typeof at === "number" ? all.filter(p => p.author === "owner" && p.at <= at && sentHere(p.delivery)) : [];
        const matched = sent.find(p => p.inputs?.some(i => i.thread === thread && i.at === at)) ??
          sent.find(p => !p.inputs?.some(i => i.thread === thread) && p.text.trim() !== "" && entryText(entry).trim().startsWith(p.text.trim()));
        if (matched && typeof at === "number") this.store.noteInput(matched, thread, at);
        const post = matched ?? sent.at(-1);
        return { input: entry.id, channel, ...(post ? { post: post.id } : {}) };
      },
      speaks: turn => !turn?.channel,
      aimedHere: () => false,
      post: ({ replyTo, named, ...spoken }, turn) => {
        const { answered, threadRoot } = aim(replyTo, named, turn);
        return this.store.append({
          room: record.room, author: record.id, images: [], ...spoken, ...(threadRoot ? { threadRoot } : {}), ...(answered?.author === "owner" ? { answers: answered.id } : {}),
        }).post;
      },
      target: ({ replyTo, named }, turn) => aim(replyTo, named, turn).threadRoot,
    };
  }

  /** A speaking call's post made while its execute runs, after the read-before-send check (rooms.ts `speakNow`). */
  async speak(record: AgentRecord, thread: string, callId: string): Promise<SpeakAnswer> {
    await this.feed(record);
    const cursor = this.store.rooms.feed[record.id];
    if (!cursor || (cursor.thread ?? record.workThread) !== thread) return { kind: "unknown" };
    return speakNow(this.store, this.dmSide(record, thread), thread, cursor, callId, record.id, id => this.deps.threads.principal(id).name, posts => this.changed(record, posts));
  }

  // Reading

  /** The owner's Save for later mark on a post, as the page reads it. */
  private laterOf(post: RoomPost): { later?: LaterMark } {
    const later = this.deps.laterMark?.(post);
    return later ? { later } : {};
  }

  item(post: RoomPost, all = this.store.postsOf(post.room)): Item {
    const record = this.deps.agents.record(post.room);
    const replies = post.threadRoot ? [] : all.filter(p => p.threadRoot === post.id && p.deletedAt === undefined);
    const authors = [...new Set(replies.map(r => r.author))].slice(0, 3).map(a => this.deps.threads.principal(a));
    const base = {
      kind: "message" as const, id: post.id, seq: post.seq, at: post.at, text: post.text, images: post.images, mentions: [], ...localImageSizes(post.text, post.author),
      ...(post.threadRoot ? { threadRoot: post.threadRoot } : {}),
      ...(replies.length ? { thread: { replies: replies.length, lastAt: replies.at(-1)!.at, lastSeq: replies.at(-1)!.seq, authors } } : {}),
      ...reactionsOf(id => this.deps.threads.principal(id), post), ...doneOf(post),
      ...pinOf(id => this.deps.threads.principal(id), post), ...postState(post), ...this.laterOf(post), ...forwardPart(post),
    };
    if (post.author === "owner") {
      const d = post.delivery;
      const test = post.testSend ? { by: this.deps.threads.principal(post.testSend.by), reason: post.testSend.reason } : undefined;
      const deliveries: Delivery[] = d
        ? [{ target: d.target, name: record?.name ?? d.target, state: d.state === "sending" ? "queued" : d.state, at: d.at, ...(d.error ? { error: d.error } : {}) }]
        : [];
      return {
        ...base, author: test?.by ?? OWNER, deliveries, requestId: post.requestId, ...(test ? { testSend: test } : {}),
        ...(d ? { send: d.state === "delivered" ? "sent" as const : d.state === "stopped" ? "failed" as const : d.state, ...(d.error ? { sendError: d.error } : {}) } : {}),
      };
    }
    return {
      ...base, author: this.deps.threads.principal(post.author), deliveries: [], ...(post.answers ? { answers: post.answers } : {}), ...agentPostParts(this.deps.threads, post),
    };
  }

  /** A page of the room's root posts, oldest first; `before`, `after` and `around` are post ids, and `around` a thread reply opens its root. */
  timeline(record: AgentRecord, opts: { before?: string; after?: string; around?: string; limit?: number }): TimelinePage {
    const all = this.store.postsOf(record.room);
    const posts = all.filter(p => !p.threadRoot);
    const limit = Math.min(Math.max(opts.limit ?? PAGE, 1), 200);
    const index = (id: string) => {
      const at = posts.findIndex(p => p.id === id);
      if (at < 0) throw new Error(`No post ${id} in ${record.room}.`);
      return at;
    };
    let start: number;
    let end: number;
    let focus: string | undefined;
    if (opts.around) {
      const target = all.find(p => p.id === opts.around);
      focus = target?.threadRoot ?? opts.around;
      const at = index(focus);
      start = Math.max(0, at - Math.ceil(limit / 2));
      end = Math.min(posts.length, at + Math.floor(limit / 2) + 1);
    } else if (opts.after) {
      start = index(opts.after) + 1;
      end = Math.min(posts.length, start + limit);
    } else {
      end = opts.before ? index(opts.before) : posts.length;
      start = Math.max(0, end - limit);
    }
    const page = posts.slice(start, end);
    return {
      items: page.map(post => this.item(post, all)),
      ...(start > 0 && page[0] ? { older: page[0].id } : {}),
      ...(end < posts.length && page.at(-1) ? { newer: page.at(-1)!.id } : {}),
      ...(focus ? { focus } : {}),
    };
  }

  /**
   * What a page that holds the DM up to the post `after` missed, as `changed` would have sent it: each newer post with the roots of the
   * replies among them, so a kept root shows its new replies (group-rooms.ts `since`). An `after` the DM holds no post of, or one more than
   * a page behind, gets the newest page; the watch's read of the roots after it threw on an unknown post.
   */
  since(record: AgentRecord, after: string): Item[] {
    const all = this.store.postsOf(record.room);
    const from = all.find(p => p.id === after);
    const newer = from ? all.filter(p => p.seq > from.seq) : [];
    if (!from || newer.length > MISSED_POSTS) return this.timeline(record, {}).items;
    const ids = new Set(newer.flatMap(p => (p.threadRoot ? [p.id, p.threadRoot] : [p.id])));
    return all.filter(p => ids.has(p.id)).map(post => this.item(post, all));
  }

  /** A thread in the DM: the root post and every reply, oldest first. */
  replies(record: AgentRecord, root: string): { root: Item; items: Item[] } {
    const all = this.store.postsOf(record.room);
    const rootPost = all.find(p => p.id === root && !p.threadRoot);
    if (!rootPost) throw new Error(`No post ${root} in ${record.room}.`);
    return { root: this.item(rootPost, all), items: all.filter(p => p.threadRoot === root).map(p => this.item(p, all)) };
  }

  /** The DM's row: `status` is the agent's or working while the comm thread answers, and `commStatus` the comm thread's own. */
  summary(record: AgentRecord): ConversationSummary {
    const agent = this.deps.threads.agent(record.id);
    const commStatus = this.commStatus(record);
    const posts = this.store.postsOf(record.room);
    const last = posts.at(-1);
    const read = this.deps.state.state.reads[record.room];
    const mark = read?.seq ?? 0;
    const unread = posts.filter(p => p.seq > mark && (p.author !== "owner" || p.id === read?.from)).length;
    const status = this.status(record);
    const name = agent?.name ?? record.name;
    return {
      id: record.room, kind: "dm", name, status, archived: agent?.archived ?? record.archived,
      lastActivityAt: posts.reduce((max, p) => Math.max(max, p.at), record.createdAt), preview: last ? last.text.slice(0, 200) : "",
      unread, hasNew: unread > 0, ...(read?.from && posts.some(p => p.id === read.from && p.seq > mark) ? { unreadFrom: read.from } : {}), working: status === "working" ? [{ id: record.id, name }] : [], agent: record.id,
      ...(commStatus ? { commStatus } : {}),
    };
  }

  /**
   * Every DM's row, or the rows of the records `keep` picks, which builds no other: on 11-29, 1,900 of the box's 1,919 DM rooms were
   * archived test agents', and each sidebar and each list of the conversations built them all to drop them (9 to 10 ms of each).
   */
  summaries(keep?: (record: AgentRecord) => boolean): ConversationSummary[] {
    const records = this.deps.agents.list();
    return (keep ? records.filter(keep) : records).map(record => this.summary(record));
  }

  /** Moves the read point to `seq`, the newest post when absent, or with `unreadFrom` to just before that post, as Slack's Mark unread does. */
  markRead(record: AgentRecord, seq?: number, unreadFrom?: string): void {
    this.deps.state.state.reads[record.room] = readMark(this.store.postsOf(record.room), seq, unreadFrom, record.name, this.deps.state.state.reads[record.room]);
    this.deps.state.saveMarks();
    this.deps.events.changed();
  }

  readSeq(record: AgentRecord): number | undefined {
    return this.deps.state.state.reads[record.room]?.seq;
  }
}
