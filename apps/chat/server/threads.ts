/**
 * Threads, jobs and agents as the pages see them, built from pi-host's thread list and trees, and the live side: one host watch per
 * conversation a page has open, turned into item upserts and status. Nothing streams: a turn shows as each entry with text or a
 * send_message call lands.
 */
import type {
  AgentId, AgentSummary, ConversationId, ConversationSummary, Item, JobNode, ModelRef, Principal, RunStatus, ThinkingLevel, TimelinePage,
} from "../web/src/lib/api/types.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { isHostAway, statusOf, type AgentEvent, type CreateOptions, type DurableEvent, type DurableThread, type EntriesQuery, type EntryRecord, type Host, type ThreadStatus, type TreeNode } from "./host/types.ts";
import type { Changed, Store } from "./store.ts";
import type { AgentRecord } from "./agent-store.ts";
import { agentSummary, hostFields, isAgentId, isRoomId, rootRetrying, type AgentRows, type Agents } from "./agents.ts";
import { TailCache } from "./tail-cache.ts";
import { wakeSession, wakeTarget } from "./wakes.ts";
import { buildItems, earliest, entryOf, firstSendIn, isInput, openSendIn, itemIdFor, sentMessages, speaks, speaksThroughSendMessage, stepOutputOf, type TimelineContext } from "./timeline.ts";
import { itemsDelta, type ItemsDelta } from "../web/src/lib/api/shared/item-delta.ts";
import type { BoxLinks } from "../web/src/lib/api/shared/host-links.ts";
import type { LinkState } from "./host/relay-host.ts";

export const OWNER: Principal = { id: "owner", kind: "owner", name: "You", avatar: { initials: "Me", hue: 210 } };

export function avatarOf(name: string): Principal["avatar"] {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).filter(Boolean);
  const initials = ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? words[0]?.[1] ?? "")).toUpperCase();
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return { initials, hue: hash % 360 };
}

const MODEL_LABELS: Record<string, string> = {
  "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-fable-5-2": "Fable 5.2", "claude-fable-5-1": "Fable 5.1", "gpt-6.2-sol": "GPT-6.2 sol", "gpt-6.1-sol": "GPT-6.1 sol", "gpt-6-luna": "GPT-6 luna",
};
export function modelRef(spec: string | null | undefined): ModelRef | null {
  if (!spec || !spec.includes("/")) return null;
  const [provider, ...rest] = spec.split("/");
  const id = rest.join("/");
  return { provider: provider!, id, label: MODEL_LABELS[id] ?? id };
}

/** `<thread>` or `<thread>:<conversation>`. */
export function parseConversationId(id: ConversationId): { thread: string; conversation: number } {
  const match = /^(.+):(\d+)$/.exec(id);
  return match ? { thread: match[1]!, conversation: Number(match[2]) } : { thread: id, conversation: 1 };
}
export const conversationIdOf = (thread: string, conversation: number): ConversationId => (conversation === 1 ? thread : `${thread}:${conversation}`);

const PAGE = 40;
/** A turn with more entries than this is cut at a page edge instead of read whole. */
const TURN_READ_CAP = 2000;
/** How many entries one widening read asks for, past the page, to reach the input that starts the page's oldest turn. */
const WIDEN = 100;

const FIRST_SENDS_CACHE = "first-sends";
/** How often the first-send scans are saved at most (`Threads.saveScans`). */
const SCANS_SAVE_MS = 2000;
/**
 * How long a thread of an archived test agent stays in the thread list after its last change (`Threads.spent`). On 11-30 the list held
 * 5,998 threads, 4,414 of them of the 2,151 archived walk agents with no change in 6 h, and every start read, diffed and summarized them all:
 * the thread cache read took 250 to 440 ms and the first list diff 300 to 500 ms of a hand-over, while calls waited for the port.
 */
export const SPENT_TEST_MS = 6 * 3_600_000;
/**
 * Version 2 counts only a speaking call that went out (timeline.ts `firstSendIn`). A version 1 scan that found a call may have found one that
 * failed, so it is read again; one that found none still holds.
 */
const FIRST_SENDS_VERSION = 2;
type FirstSendsCache = { v: typeof FIRST_SENDS_VERSION; scans: Record<string, FirstSendScan> };
/** How many entries one read of a scan for a conversation's earliest speaking call asks for, the most one timeline page reads. */
const SCAN_READ = 200;
/**
 * What a scan knows of one conversation's earliest speaking call: every entry up to `to` was read, and `first` is the earliest call among
 * them, which no later read can move. Before it, a page drew its turns by the earliest call any read had seen so far, so a read of an older
 * page could turn a later page's bubbles into private notes: on 11-22 at 05:35 UTC six turns of the agent factory's work thread and one of
 * vent's lost their text between two reads of the same page, and each open of a page kept before that waited a round trip for the change
 * (work/p157-opens/kept-follow.mjs).
 */
type FirstSendScan = { to: number; first?: number };

interface LiveConversation {
  thread: string;
  conversation: number;
  /** Entries from the newest input on, oldest first. */
  recent: EntryRecord[];
  running: boolean;
  /** pi-host's newest status event: "sleeping" while the run waits for a working slot or an account, which no run event says. */
  hostStatus?: RunStatus;
  /** Set while the list reads the conversation away, so its run reads from the list again once its box is back. */
  away?: true;
  runningTools: Set<string>;
  /** The last status sent for the conversation (`sendStatus`): none before its first one, and none after a watch answer that differs from it. */
  sent?: RunStatus;
  /** The live items as last numbered (`liveList`), which each watching page holds and the next change follows; none before the first watch answer. */
  shown?: LiveList;
  stop?: () => Promise<void>;
  watchers: number;
  ready: Promise<void>;
}

/** A watched conversation's live items with the number of this version of the list, which no other list of this server has. */
export interface LiveList { rev: number; items: Item[] }

/** What `Threads.change` sends a thread's host without waiting for it: every field of `Host.set` but the folder, which the host checks. */
export interface ThreadChange { name?: string; model?: string; thinkingLevel?: string; archived?: boolean }

/**
 * The thread changes a box that was away could not take, kept across restarts and sent once its link is back (`Threads.sendAway`). On
 * 12-03 the archive of the Mac test agent ag_p525-mac-walk3 met "mac is offline", the next list read showed its threads unarchived again,
 * and its folders stayed on both boxes while the folder copy wrote its brief here each minute (p551).
 */
const AWAY_CHANGES_CACHE = "away-changes";
type AwayChangesCache = { changes: [string, ThreadChange][] };

/** The row with the change on it, as the list shows it before the host answers. */
function changedRow(row: DurableThread, set: ThreadChange): DurableThread {
  const [provider, ...model] = set.model?.split("/") ?? [];
  return {
    ...row, ...(set.name !== undefined ? { name: set.name } : {}), ...(set.archived !== undefined ? { archived: set.archived } : {}),
    ...(set.thinkingLevel !== undefined ? { thinkingLevel: set.thinkingLevel } : {}), ...(provider ? { provider, modelId: model.join("/") } : {}),
  };
}

/**
 * The agent, job and conversation rows of one list read that differ from the rows the read before sent only in their time, each as it is
 * now. A page takes them as their ids under the new time (web/src/lib/api/shared/row-times.ts).
 */
export interface MovedRows { agents: AgentSummary[]; jobs: AgentSummary[]; conversations: ConversationSummary[] }

export interface ThreadEvents {
  /** Registered agents only. */
  agents(changed: AgentSummary[], removed: AgentId[]): void;
  /** Jobs that work for a registered agent (`jobList`). */
  jobList(changed: AgentSummary[], removed: AgentId[]): void;
  conversations(changed: ConversationSummary[]): void;
  /** The rows of a list read whose time alone moved, which `agents`, `jobList` and `conversations` then leave out. */
  times(moved: MovedRows): void;
  /** Each box's link as the rows carry it, at a list read where one changed, before that read's rows (`boxLinks`, shared/host-links.ts). */
  hosts(boxes: BoxLinks): void;
  /** The agent and job rows of a list read whose `hostState` and `hostSeenAt` alone moved, which `agents` and `jobList` then leave out. */
  hostRows(moved: MovedRows): void;
  /**
   * A watched conversation's live items, built again after an entry landed or its run started or ended. `change` says what differs from
   * the list its watchers hold, and is absent when nothing does or no watcher has a list yet.
   */
  items(conversation: ConversationId, items: Item[], change?: ItemsDelta): void;
  /** A watched conversation's own run status, each time it differs from the last one sent for it (`Threads.sendStatus`). */
  status(conversation: ConversationId, status: RunStatus): void;
}

/**
 * Where one timeline read's handler time went, for its request log line: `calls` pi-host entries reads that took `host` ms and brought
 * `entries` entries, and which page it asked for (`newest`, `before`, `after` or `around`). The line's `run` less `host` is the drawing.
 */
export type ItemsSplit = Record<string, number>;
const itemsSplit = new AsyncLocalStorage<ItemsSplit>();

const THREADS_CACHE = "threads";
/**
 * Each job's time as this server held it at its stop (`jobTime`), which the next server starts on. The times lived in memory only, so a new
 * server gave every job that did not run its thread's time: each such row differed from the old server's, and a page that reconnected
 * after a release hand-over got 34 to 36 parts and 4.4 to 4.7 MB of hello on 11-29 although it named the lists it held
 * (~/work/d2-reload-open/handover/live-2.json). The same stamp made a thread's jobs change together later: the first job of agent
 * factory's work thread to run moved 391 rows off the thread's time, and a reconnect to the same server got 205 of 256 job buckets
 * again, 4.0 MB (hello-diff.jsonl, 17:01:00Z).
 */
const JOB_TIMES_CACHE = "job-times";
type JobTimesCache = { times: [ConversationId, { seen: string; at: number }][] };
/** Lets the calls waiting on the event loop run, such as a search whose Meilisearch answer came in. */
export const yieldLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
type ThreadsCache = { threads: DurableThread[]; trees: [string, { updatedAt: number; nodes: TreeNode[] }][] };

export class Threads {
  private list = new Map<string, DurableThread>();
  /** The rows `put` holds until a list read as new as each comes back. */
  private readonly fresh = new Map<string, DurableThread>();
  /** How many thread list reads have begun. */
  private listReadsBegun = 0;
  /**
   * A watched thread's newest status event, with the count of list reads begun when it came. A read that began before it brings an
   * older row: on 11-29 three agent cards in 952 s on live said working 172 to 1,088 ms after their run's idle status event, each with
   * the row's time from before the run ended, and the next read took 1.0 to 1.2 s to put them back (~/work/p445-agents-reds/flips).
   */
  private readonly heard = new Map<string, { status: ThreadStatus; read: number }>();
  /**
   * A watched job conversation's newest run start or end, with the count of list reads begun when it came: `heard` for a tree node. A read
   * that began before it brings an older tree. On 12-01 nine job rows in 952 s on live said working 215 to 342 ms after the job's idle
   * status event and stayed so 0.9 to 3.2 s, until the next read (~/work/p445-agents-reds/flips/after3-short-rows.txt).
   * The event also changes the tree held here at once (`hearRun`): a list read reads many trees and yields before it sends its rows, and
   * with only the read's own tree corrected, 6 job rows of one thread said working 14 to 538 ms after their idle status event on 12-01
   * from 11:43Z, each for one read (after4-short-rows.txt).
   */
  private readonly heardRuns = new Map<ConversationId, { status: TreeNode["status"]; read: number }>();
  /** Each thread's last change sent to its host, which its next change waits for. */
  private readonly changing = new Map<string, Promise<void>>();
  /** The changes whose box was away, by thread, which each list read puts on the row until the box takes them (`AWAY_CHANGES_CACHE`). */
  private readonly awayChanges: Map<string, ThreadChange>;
  private trees = new Map<string, { updatedAt: number; nodes: TreeNode[] }>();
  private agentCache = new Map<AgentId, string>();
  /** Agent and thread ids by name, for `principal`; refresh drops it. */
  private names?: Map<string, AgentId>;
  /** `rootChats` under the store versions it read; a change to the list drops it. */
  private roots?: { key: string; threads: string[] };
  /** Each thread's summaries (`agentsOf`) with the row they were built from. */
  private readonly summaries = new Map<string, { row: DurableThread; out: AgentSummary[] }>();
  /**
   * The summaries a drop took out of `summaries`, until the thread's are built again: a summary built the same as the one before stays that
   * object (`keepSame`). A running thread's row changes at nearly every 2 s list read, and each change built all its jobs' summaries again:
   * on live :5184 at 21:44Z on 12-04 the summaries, their JSON and their rows were about 460 MB of the 2,357 MB the server allocated in 120 s. They lived until the next build, so most went to the old space, and a major GC came every
   * 25 to 40 s (`--trace-gc`, ~/work/p583-gc).
   */
  private readonly former = new Map<string, AgentSummary[]>();
  /** Each job summary by the tree node it was built from, which a build of the same node takes again (`buildAgentsOf`). */
  private readonly builtFrom = new WeakMap<TreeNode, AgentSummary>();
  /**
   * The threads whose summaries read each fact outside their own row and tree, so a change of one fact drops those alone: by `rows`
   * another thread's row (an agent's summary carries its job and comm threads' rows), by `names` another thread's name (a job names its
   * agent and its parent by their threads' names), and by `records` an agent id or a thread id the build asked the agent records about.
   * A thread list read names the rows and names that changed (`forget`), and a save names the ids it changed (`saved`).
   */
  private readonly readers: Record<"rows" | "names" | "records", Map<string, Set<string>>> = { rows: new Map(), names: new Map(), records: new Map() };
  /** The thread whose summaries `buildAgentsOf` builds now, which each such read is kept for (`reads`). */
  private building?: string;
  /** The box links the summaries were built under (`hostStates`); none before the first build. */
  private keyLinks?: ReadonlyMap<string, LinkState | undefined>;
  /** The agent records' store's save count at the last look for a room change (`forgetRooms`), and each agent's rooms as its summary read them. */
  private keyRooms = -1;
  private readonly roomSigs = new Map<string, string>();
  /** Whether a summary was dropped or built since the last thread list read compared the summaries; a read with none compares nothing. */
  private summariesMoved = true;
  /** Each thread's conversation rows (`rowConversations`), kept while its summaries stay the same object. */
  private readonly convRows = new Map<string, { out: AgentSummary[]; rows: ConversationSummary[] }>();
  /** The link state of each box that holds a thread or an agent, read at each thread list read, the same object while no link changes (`hostStates`). */
  private hostLinks: ReadonlyMap<string, LinkState | undefined> = new Map();
  /** The JSON of the box links the last `hosts` event sent (`boxLinks`). */
  private linksSent?: string;
  /**
   * What changed since the list cache was last saved (`saveListCache`): "threads" for a thread made, gone, renamed or archived or a tree
   * changed, which a list read saves at once, and "rows" for any other field, which only the stop saves. Saving the whole list at each read
   * a row changed took about 25 ms of CPU every 2 s on 11-24, since a running thread's row changes at nearly every read.
   */
  private listChanged: "no" | "rows" | "threads" = "no";
  /** The job rows (`jobList`) and conversation rows (`threadConversations`) the last read sent, by thread, each with its JSON. */
  private readonly jobCache = new Map<string, Map<AgentId, string>>();
  /** Each job's time and the run status, name and retry note it was taken at, by conversation id (`jobTime`). */
  private readonly jobTimes = new Map<ConversationId, { seen: string; at: number }>();
  private readonly convCache = new Map<string, Map<ConversationId, string>>();
  /** The threads whose summaries were dropped (`drop`) or built (`agentsOf`) since the last thread list read compared them, or all of them (`rebuiltAll`). */
  private readonly rebuilt = new Set<string>();
  private rebuiltAll = true;
  private readonly live = new Map<ConversationId, LiveConversation>();
  /** Each conversation's first entry id, which never changes once it exists. */
  private readonly firstEntries = new Map<ConversationId, number>();
  /**
   * The earliest send_message call seen in each conversation, from every page and live entry read: a page of a conversation that talks
   * through send_message reads that way even when the page itself holds no call, such as a run of quiet turns.
   */
  private readonly firstSends = new Map<ConversationId, number>();
  /** Each conversation's scan for its earliest speaking call (`settleFirstSend`), kept in the cache across restarts. */
  private readonly scans: Map<ConversationId, FirstSendScan>;
  private readonly scanning = new Set<ConversationId>();
  /** The scans run one at a time, so a release that reads many conversations at once starts no burst of history reads on pi-host. */
  private scanQueue: Promise<void> = Promise.resolve();
  private readonly tails: TailCache;
  private timer?: NodeJS.Timeout;
  /** The channels and Solo rooms (group-rooms.ts), merged into conversations(). */
  groupSummaries: () => ConversationSummary[] = () => [];
  /** The agents' DM rooms (rooms.ts), merged into conversations(). */
  roomSummaries: () => ConversationSummary[] = () => [];
  /** The channels and Solo rooms each agent is a member of, by agent id. */
  roomsOf: (agent: AgentId) => string[] = () => [];
  /** A `doc` event from a watched thread, such as the chat writing `chat.board`. */
  onDoc: (thread: string, name: string, value: unknown) => void = () => {};
  /** Runs after each thread list read, so the DM rooms read the work threads that changed. */
  onRefresh: () => void = () => {};
  /** The agent records (agents.ts), set once the app has made them; each save of theirs names what it changed (`saved`). */
  get agentRecords(): Agents | undefined {
    return this.records;
  }
  set agentRecords(agents: Agents | undefined) {
    this.records = agents;
    if (agents) agents.store.onAgents = changed => this.saved("records", changed);
  }
  private records?: Agents;
  /** The `<thread>--<conversation>` of each board.wake that has not gone out (Boards), read once per thread list read. */
  pendingWakes: () => readonly string[] = () => [];
  /** The conversations with a pending board.wake as of the last thread list read; a job of one that is idle reads sleeping (`jobStatus`). */
  private waking: ReadonlySet<string> = new Set();
  /** The threads of `waking`, so a job of any other thread reads its status with no session id built (`waitsOnWake`). */
  private wakingThreads: ReadonlySet<string> = new Set();
  private takeWaking(waking: ReadonlySet<string>): void {
    this.waking = waking;
    this.wakingThreads = new Set([...waking].map(w => wakeTarget(w).thread));
  }
  /** A work thread's inputs that were a job's test send (rooms.ts `testSendsOf`), set once the app has made the rooms. */
  testSendsOf: (thread: string) => ReadonlyMap<number, { by: string; reason: string }> = () => new Map();

  private refreshing?: Promise<void>;
  /** The live item lists numbered so far (`liveList`). One count for every conversation, so a watch that starts again never reuses a number. */
  private lists = 0;
  /** Thread creates in flight (`create`); a thread list read meanwhile holds back each thread it has not listed before. */
  private creating = 0;

  constructor(readonly host: Host, readonly store: Store, readonly events: ThreadEvents, readonly box: string, private readonly log: (line: string) => void = () => {}) {
    store.onState = changed => this.saved("state", changed);
    const cache = store.cache<ThreadsCache>(THREADS_CACHE, { threads: [], trees: [] });
    this.list = new Map(cache.threads.map(t => [t.id, t]));
    this.trees = new Map(cache.trees);
    for (const [id, time] of store.cache<JobTimesCache>(JOB_TIMES_CACHE, { times: [] }).times) this.jobTimes.set(id, time);
    const away = store.cache<Partial<AwayChangesCache>>(AWAY_CHANGES_CACHE, {}).changes;
    this.awayChanges = new Map(Array.isArray(away) ? away.filter(([thread, set]) => typeof thread === "string" && typeof set === "object" && set !== null) : []);
    this.tails = new TailCache({ entries: (thread, query) => this.entries(thread, query) }, 64, TURN_READ_CAP + 200 + WIDEN, join(store.dir, "cache", "tails"));
    this.scans = new Map(firstSendScans(store.cache<FirstSendsCache | Record<string, FirstSendScan>>(FIRST_SENDS_CACHE, {})));
    for (const [id, scan] of this.scans) if (scan.first !== undefined) this.firstSends.set(id, scan.first);
  }

  /**
   * With a thread list cached from the last run, the server serves it at once and reads pi-host behind it: after a restart on 10-28,
   * pi-host took 8 to 13 s to listen, and the chat waited for it before it opened its port, so the sidebar was blank all that time.
   */
  async start(pollMs = 2000): Promise<void> {
    for (const [id, row] of this.list) {
      if (!this.spent(row)) continue;
      this.list.delete(id);
      this.trees.delete(id);
      this.listChanged = "threads";
    }
    // The cached list's summaries are built under the boxes' links as they read now, so the first list read finds no link moved; built under
    // no links, each start counted the boxes it saw as a box gone away or back and built every agent's summaries twice.
    this.hostLinks = this.hostStates();
    // The pending board.wakes, which make an idle job sleeping (`jobStatus`), before the cached list's summaries are built: read at the first
    // list read only, the first hellos of each hand-over sent those jobs idle to pages that held them sleeping (test/server/handover-hello.test.ts).
    this.takeWaking(new Set(this.pendingWakes()));
    if (this.list.size) this.sentAsListed();
    const first = this.poll();
    if (!this.list.size) await first;
    this.timer = setInterval(() => void this.poll(), pollMs);
  }

  /**
   * Takes the rows of the cached list as sent: a page that joins before the first list read ends holds them from its hello, so that read
   * sends only the rows that changed since. It found every row new, and on 11-29 a server sent each page 5,573 `job` and 5,724
   * `conversation` events in the 15 s after each release hand-over. A page builds its whole list again at each one, so a post in the room
   * it had open showed up to 40 s late, and the next reload drew that room from a kept page without it (~/work/d2-reload-open/summary.md).
   */
  private sentAsListed(): void {
    this.summariesFresh();
    this.agentCache = diff(this.agentCache, this.agents({ archived: true })).cache;
    diffThreads(this.jobCache, this.list.keys(), thread => this.threadJobs(thread));
    diffThreads(this.convCache, this.list.keys(), thread => this.rowsOfThread(thread));
  }

  /**
   * Whether the list leaves a thread out: one of a walk's test agent that is archived, with no change in `SPENT_TEST_MS`, or one of a test
   * agent the chat dropped (spent-tests.ts), whatever its age. A page or walk that opens it reads the thread from pi-host. Each spent thread
   * of an agent that still has its record goes in `spentThreads`, which the drop reads.
   */
  private spent(row: DurableThread): boolean {
    const store = this.agentRecords?.store;
    if (store?.droppedThreads.has(row.id)) return true;
    if (Date.now() - row.updatedAt <= SPENT_TEST_MS || store?.spentTest(row.id) !== true) return false;
    this.spentThreads.set(row.id, row.updatedAt);
    return true;
  }
  /** The threads `spent` left out whose agent the chat has not dropped yet, each with its last change, which the drop's 72 h reads. */
  readonly spentThreads = new Map<string, number>();

  /** One refresh at a time: while pi-host restarts, a read waits up to 30 s, and the 2 s poll must not stack more behind it. */
  poll(): Promise<void> {
    this.refreshing ??= this.refresh()
      .catch(error => this.log(`thread refresh failed: ${String(error)}`))
      .finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  /**
   * Ends the poll and every watch, and saves the thread list. The unwatches go out together and the stop waits for none of them. A stop
   * that awaited each in turn took one relay round trip per watched conversation while a hand-over's calls waited in the socket's queue,
   * and a successor's relay counted 114 watches in its first 10 s on 11-29. pi-host drops a connection's watches when it closes. Returns
   * how many conversations were watched.
   */
  stop(): number {
    clearInterval(this.timer);
    this.stopped = true;
    const watched = [...this.live.values()];
    this.live.clear();
    for (const live of watched) void live.stop?.().catch(() => undefined);
    if (this.scansTimer) this.writeScans();
    this.saveListCache(true);
    this.store.saveCache(JOB_TIMES_CACHE, { times: [...this.jobTimes].filter(([id]) => this.list.has(parseConversationId(id).thread)) } satisfies JobTimesCache);
    this.tails.stop();
    return watched.length;
  }

  /** Set by `stop`: a watch event that comes after it changes nothing. */
  private stopped = false;

  /**
   * Saves the thread list the next server starts on (`start`), with every thread this one knows, one made since the last list read too.
   * The cache held only what the last read listed: on 11-22 a hand-over came 3 s after the Agent memory duty made 12 test agents, the new
   * server served a cache without them, and the duty's 12 sends got 404 "No thread" (~/work/agent-memory/d3-hand-2611220900.json).
   */
  private saveListCache(atStop = false): void {
    if (this.listChanged === "no" || (this.listChanged === "rows" && !atStop)) return;
    this.listChanged = "no";
    // The rows and trees as they are: the cache's write renders each row and writes only those that changed (kept-json.ts). Until 12-05 the
    // whole list went into one string of about 2 MB, compared with the last one and parsed back at each job made or renamed anywhere, 80 MB in
    // 120 s on live :5184 on 12-04, and the string lived in the old space until the next save.
    this.store.saveCache(THREADS_CACHE, { threads: [...this.list.values()], trees: [...this.trees] } satisfies ThreadsCache);
  }

  /**
   * Makes a thread and runs `claim` on it (its agent record, alias, job meta or comm thread) before any thread list read lists it. A read
   * during the create listed the new thread as a root chat no agent holds, so on 11-03 a walk's test DM and channel comm threads went to
   * the owner's page as Solo rows.
   */
  async create(opts: CreateOptions, claim: (thread: DurableThread) => void = () => {}): Promise<DurableThread> {
    this.creating += 1;
    try {
      const thread = await this.host.create(opts);
      claim(thread);
      return thread;
    } finally {
      this.creating -= 1;
    }
  }

  /**
   * A row pi-host answered a create or a change with, in the list at once, and the next poll sends what changed. A change used to wait for a
   * whole thread list read: on 11-21 the owner's model change on his agent's DM took 590 to 1830 ms in the handler, since the read lists 979
   * threads (467 KB from the box's pi-host, 50 to 530 ms) and waits for the Mac's relay as well. The row stays over any list read older than it.
   */
  put(row: DurableThread): void {
    const before = this.list.get(row.id);
    this.fresh.set(row.id, row);
    this.list.set(row.id, row);
    this.forget(new Set([row.id]), before !== undefined && before.name !== row.name ? [row.id] : []);
    this.listChanged = "threads";
    this.agentRecords?.follow(this.list);
    void this.poll();
  }

  /**
   * A change of a thread's name, model, thinking level or archive, shown at once and sent to its host behind the thread's earlier changes.
   * With the list's own read out of the way, the owner's change on a test agent's DM still took 17 to 1179 ms on 11-21 at a box load of 121,
   * all of it pi-host's answer to durable_set, so the answer no longer waits for it. If the host refuses, the list reads the thread as it
   * stands again and the pages follow. Answers false for a thread the list does not hold.
   */
  change(thread: string, set: ThreadChange): boolean {
    const row = this.list.get(thread);
    if (!row) return false;
    this.put({ ...changedRow(row, set), updatedAt: Math.max(Date.now(), row.updatedAt + 1) });
    // A change that still waits for an away box goes along, so the box ends with both.
    this.send(thread, { ...this.awayChanges.get(thread), ...set });
    return true;
  }

  /**
   * Sends a change to the thread's host behind its earlier ones. A box that is away keeps the change in `awayChanges`, which each list read puts
   * on the row and sends again once the box is up (`sendAway`); any other refusal reads the thread as it stands again.
   */
  private send(thread: string, set: ThreadChange): void {
    const sent: Promise<void> = (this.changing.get(thread) ?? Promise.resolve()).then(() => this.host.set(thread, set)).then(
      answered => {
        const kept = this.awayChanges.get(thread);
        if (kept && Object.entries(kept).every(([field, value]) => set[field as keyof ThreadChange] === value)) this.keepAway(thread, undefined);
        // The answer to an earlier change would show the thread without the later ones until they land.
        if (this.changing.get(thread) === sent) this.put(answered);
      },
      error => {
        if (isHostAway(error)) {
          if (!this.awayChanges.has(thread)) this.log(`change of ${thread} (${JSON.stringify(set)}) waits, ${error.box} is offline; it goes when ${error.box} is back`);
          this.keepAway(thread, { ...this.awayChanges.get(thread), ...set });
          return;
        }
        this.log(`change of ${thread} (${JSON.stringify(set)}) failed, so the list reads it again: ${String(error)}`);
        this.keepAway(thread, undefined);
        this.fresh.delete(thread);
        void this.poll();
      },
    );
    this.changing.set(thread, sent);
    void sent.finally(() => { if (this.changing.get(thread) === sent) this.changing.delete(thread); });
  }

  /** Sends each change that waited for its box, once the box reads up at a list read. */
  private sendAway(): void {
    for (const [thread, set] of this.awayChanges) {
      if (this.changing.has(thread) || this.hostLinks.get(this.list.get(thread)?.box ?? this.box)?.state === "away") continue;
      this.send(thread, set);
    }
  }

  private keepAway(thread: string, set: ThreadChange | undefined): void {
    if (set) this.awayChanges.set(thread, set);
    else if (!this.awayChanges.delete(thread)) return;
    this.store.saveCache(AWAY_CHANGES_CACHE, { changes: [...this.awayChanges] } satisfies AwayChangesCache);
  }

  /** Reads the thread list, and the tree of every thread whose file changed, and sends what changed. */
  async refresh(): Promise<void> {
    // A box link that went up or down reads in the summaries before the list does.
    this.hostLinks = this.hostStates();
    // A job whose board.wake went out or came reads another status (`jobStatus`).
    const waking = new Set(this.pendingWakes());
    const changed = new Set([...waking].filter(w => !this.waking.has(w)).concat([...this.waking].filter(w => !waking.has(w))).map(w => wakeTarget(w).thread));
    this.takeWaking(waking);
    const known = new Set(this.list.keys());
    const reading = ++this.listReadsBegun;
    // A row with the same fields as the listed one is that object from here on, so the read's copy dies young: the read is held across
    // the tree reads below, one host call per running thread, and its 6,000 rows lived through minor GCs into the old space.
    const read = (await this.host.threads()).map(t => {
      const before = this.list.get(t.id);
      return before && sameRow(before, t) ? before : t;
    });
    // A thread new to this read may be one a create in flight has not claimed yet; the next read lists it.
    const listed = (this.creating ? read.filter(t => this.list.has(t.id)) : read).filter(t => {
      if (!this.spent(t)) return true;
      this.trees.delete(t.id);
      return false;
    });
    for (const thread of listed) {
      const tree = this.trees.get(thread.id);
      // A retrying run sleeps between attempts and writes no newer row, so its tree is read again while the row carries pi-host's flag.
      // A job run that ends with no root entry leaves the row's updatedAt as it was, so a tree kept with a running job is read again: on
      // 11-24 a removed job, "thread open walk" (28350de8:73), read working 89 h after its run ended.
      if (thread.children > 0 && (!tree || tree.updatedAt !== thread.updatedAt || thread.status === "running" || thread.retrying !== undefined
        || liveNodes(tree.nodes))) {
        const nodes = this.heardNodes(thread.id, await this.host.tree(thread.id).catch(() => tree?.nodes ?? []), reading);
        const same = !!tree && sameNodes(nodes, tree.nodes);
        // A tree read again with the same nodes keeps its node objects, so the thread's summaries stay.
        this.trees.set(thread.id, { updatedAt: thread.updatedAt, nodes: same ? tree.nodes : nodes });
        if (!same) {
          changed.add(thread.id);
          // A job made, gone or renamed is a change the next server must start with; a run status is read again at its first list read.
          const shape = (list: readonly TreeNode[]) => list.map(n => `${n.id}:${n.name}`).join("\n");
          this.listChanged = !tree || shape(tree.nodes) !== shape(nodes) ? "threads" : this.listChanged === "threads" ? "threads" : "rows";
        }
      }
    }
    // A row `put` while this read ran is newer than the read's, so it stays, as does a change the host has not answered yet.
    // A row with the same fields as the listed one stays the same object, so its thread's summaries and conversation rows stay (`agentsOf`).
    const renamed: string[] = [];
    for (const [id, heard] of this.heardRuns) if (heard.read < reading) this.heardRuns.delete(id);
    const threads = listed.map(t => {
      const kept = this.fresh.get(t.id);
      const waiting = this.awayChanges.get(t.id);
      let row = waiting ? changedRow(t, waiting) : t;
      if (kept && (this.changing.has(t.id) || kept.updatedAt > t.updatedAt)) row = kept;
      else if (kept) this.fresh.delete(t.id);
      const heard = this.heard.get(t.id);
      if (heard && heard.read < reading) this.heard.delete(t.id);
      else if (heard && heard.status !== row.status) row = { ...row, status: heard.status };
      const before = this.list.get(row.id);
      if (before && (before === row || sameRow(before, row))) return before;
      changed.add(row.id);
      if (before && before.name !== row.name) renamed.push(row.id);
      if (!before || before.name !== row.name || before.archived !== row.archived) this.listChanged = "threads";
      return row;
    });
    const next = new Map(threads.map(t => [t.id, t]));
    // A thread `put` while this read ran is one the read began too early to list. On 11-22 such reads dropped 6 of 8 agents the Agent memory
    // duty made at once, and each send to them right after answered 404.
    for (const [id, row] of this.list) if (!known.has(id) && !next.has(id)) next.set(id, row);
    for (const id of this.list.keys()) {
      if (next.has(id)) continue;
      changed.add(id);
      this.listChanged = "threads";
    }
    this.list = next;
    this.forget(changed, renamed);
    this.agentRecords?.dropUntitled(next);
    this.agentRecords?.follow(next);
    this.sendAway();
    await this.agentRecords?.fileSpawned(next);
    this.saveListCache();
    // Each part below builds or compares every thread's summaries, and run back to back they held the event loop 130 to 200 ms on 11-23 with
    // 2,091 threads, so a ⌘K search that came then waited for all of it; a yield between parts lets waiting calls run.
    await yieldLoop();
    // A read that dropped and built no summary since the last one has nothing to compare: each agent, job and conversation row is the
    // object the last read compared. Most reads are such; until 11-29 each still listed the 1,919 agents and made a map of their
    // rows, part of the 3 MB a second the list read allocated with nobody on a page (~/work/p155-sweep/rig-split.md).
    this.summariesFresh();
    // A page that asked for the box links puts them on its rows before this read's rows come (shared/host-links.ts).
    const links = this.boxLinks();
    if (links !== this.linksSent) {
      this.linksSent = links;
      this.events.hosts(JSON.parse(links) as BoxLinks);
    }
    const moved = this.summariesMoved || this.rebuiltAll;
    this.summariesMoved = false;
    if (moved) {
      const timeOnly: MovedRows = { agents: [], jobs: [], conversations: [] };
      const hostOnly: MovedRows = { agents: [], jobs: [], conversations: [] };
      const agents = diff(this.agentCache, this.agents({ archived: true }), timeOnly.agents, hostOnly.agents);
      this.agentCache = agents.cache;
      if (agents.changed.length || agents.removed.length) this.events.agents(agents.changed, agents.removed);
      await yieldLoop();
      // Only the threads whose summaries were built again since the last read can send a changed job or conversation row, and every thread
      // when all were built again (`agentsOf`).
      const compared = this.rebuiltAll ? new Set([...this.list.keys(), ...this.jobCache.keys(), ...this.convCache.keys()]) : new Set([...this.rebuilt, ...changed]);
      this.rebuiltAll = false;
      this.rebuilt.clear();
      const jobs = diffThreads(this.jobCache, compared, thread => this.threadJobs(thread), { field: "updatedAt", rows: timeOnly.jobs }, hostOnly.jobs);
      // A page holds `jobList()`, which leaves archived jobs out, so a row that reads archived now leaves it as a removal. Sent as a row,
      // it stayed on each page, which held 21 rows the server no longer listed on 12-01 (test/server/archived-job-leaves-page.test.ts).
      const gone = jobs.changed.filter(job => job.archived).map(job => job.id);
      const listedJobs = jobs.changed.filter(job => !job.archived);
      if (listedJobs.length || jobs.removed.length || gone.length) this.events.jobList(listedJobs.sort(newestFirst), [...jobs.removed, ...gone]);
      await yieldLoop();
      const conversations = diffThreads(this.convCache, compared, thread => this.rowsOfThread(thread), { field: "lastActivityAt", rows: timeOnly.conversations });
      // A row that leaves the list (a thread an agent claimed) sends the sidebar again too.
      if (conversations.changed.length || conversations.removed.length) this.events.conversations(conversations.changed);
      if (timeOnly.agents.length || timeOnly.jobs.length || timeOnly.conversations.length) this.events.times(timeOnly);
      if (hostOnly.agents.length || hostOnly.jobs.length) this.events.hostRows(hostOnly);
    }
    // A dropped thread the compare did not build again, such as a comm thread or one that left the list, keeps no old summaries.
    this.former.clear();
    for (const live of this.live.values()) {
      const status = this.statusOfConversation(live.thread, live.conversation);
      // A watched run on a box that went away gets no run event, so the list ends it here and starts it again when the box is back.
      const away = status === "away";
      if (away !== !!live.away || ((status === "working") !== live.running && !live.recent.length)) {
        live.away = away || undefined;
        live.running = status === "working";
        this.sendStatus(conversationIdOf(live.thread, live.conversation), live, status);
      }
    }
    await yieldLoop();
    this.onRefresh();
  }

  thread(id: string): DurableThread | undefined {
    return this.list.get(id);
  }
  threadsList(): DurableThread[] {
    return [...this.list.values()];
  }
  tree(thread: string): TreeNode[] {
    return this.trees.get(thread)?.nodes ?? [];
  }
  meta(thread: string): { kind: "chat" | "job"; parent?: AgentId } {
    return this.store.state.threads[thread] ?? { kind: "chat" };
  }

  /** Whether the owner archived a job inside `thread`, or a job it runs under, so archiving a job takes the jobs it started with it. */
  jobArchived(thread: string, conversation: number, parents?: ReadonlyMap<number, number | null>): boolean {
    const archived = this.store.state.archivedJobs;
    if (!archived) return false;
    const nodes = this.tree(thread);
    const parentOf = (id: number) => (parents ? parents.get(id) : nodes.find(n => n.id === id)?.parent);
    for (let at: number | null | undefined = conversation; at && at !== 1; at = parentOf(at)) {
      if (archived[conversationIdOf(thread, at)] !== undefined) return true;
    }
    return false;
  }

  /** Archives or restores a job inside a thread; a root thread's archive is pi-host's. */
  setJobArchived(thread: string, conversation: number, archived: boolean): void {
    const id = conversationIdOf(thread, conversation);
    const all = (this.store.state.archivedJobs ??= {});
    if (archived === (all[id] !== undefined)) return;
    if (archived) all[id] = Date.now();
    else delete all[id];
    this.store.saveState([thread]);
  }

  /** Whether the chat server has no link to the box that holds the thread, so the row and tree it lists are that box's last answer. */
  away(row: DurableThread | undefined): boolean {
    return !!row && this.linkOf(row.box ?? this.box)?.state === "away";
  }

  /**
   * A box's link as the last thread list read took it (`hostStates`), which the rows and the `hosts` event both carry, so a page that puts
   * the event on its rows holds the rows the server sends; a box that read has not seen yet reads its link now.
   */
  private linkOf(box: string): LinkState | undefined {
    return this.hostLinks.has(box) ? this.hostLinks.get(box) : this.agentRecords?.link(box);
  }

  /** A tree as a list read brought it, with each job node at the status its run's newest start or end said when that came after the read began. */
  private heardNodes(thread: string, nodes: TreeNode[], reading: number): TreeNode[] {
    if (!this.heardRuns.size) return nodes;
    let out = nodes;
    nodes.forEach((node, at) => {
      const heard = node.parent === null ? undefined : this.heardRuns.get(conversationIdOf(thread, node.id));
      if (!heard || heard.read < reading || heard.status === node.status) return;
      if (out === nodes) out = [...nodes];
      out[at] = { ...node, status: heard.status };
    });
    return out;
  }

  /**
   * Takes a watched job conversation's run start or end: an older list read's tree gives way to it (`heardNodes`), and the tree held now
   * says it too, so rows built before the next read agree with the status event the page already has.
   */
  private hearRun(id: ConversationId, thread: string, conversation: number, status: TreeNode["status"]): void {
    this.heardRuns.set(id, { status, read: this.listReadsBegun });
    const tree = this.trees.get(thread);
    const at = tree ? tree.nodes.findIndex(node => node.id === conversation) : -1;
    if (!tree || at < 0 || tree.nodes[at]!.status === status) return;
    const nodes = [...tree.nodes];
    nodes[at] = { ...nodes[at]!, status };
    this.trees.set(thread, { updatedAt: tree.updatedAt, nodes });
    this.forget(new Set([thread]), []);
  }

  /** A listed thread's own run status (`statusOf`). */
  rowStatus(row: DurableThread, status: ThreadStatus = row.status): RunStatus {
    return statusOf(status, this.away(row));
  }

  /** A conversation's listed status, sleeping while it is idle with a board.wake pending (`jobStatus`), as its rows read. */
  statusOfConversation(thread: string, conversation: number): RunStatus {
    const row = this.list.get(thread);
    if (!row) return "idle";
    if (conversation === 1) return this.jobStatus(thread, 1, row.status);
    const node = this.tree(thread).find(n => n.id === conversation);
    // With `rowStatus` here a page that watched a waiting job got idle in the watch's answer and held it under the rows' sleeping, and
    // each hello after sent that bucket again: 15 jobs and 15 conversations buckets at a hand-over on 12-01 at 17:25Z (p486).
    return node ? this.jobStatus(thread, conversation, nodeStatus(node)) : "idle";
  }

  /**
   * A conversation's run status, where a watched one's live run and pi-host's newest status event win over the list's row. The list reads
   * every 2 s, so a run that starts and ends between two reads never shows in it, and a read that began before the run ended still lists it
   * running. A run that waits for a working slot or an account is sleeping, from pi-host's status event only.
   */
  runStatus(thread: string, conversation: number): RunStatus {
    const listed = this.statusOfConversation(thread, conversation);
    const live = this.live.get(conversationIdOf(thread, conversation));
    if (!live || listed === "away") return listed;
    if (live.running) return "working";
    if (live.hostStatus && live.hostStatus !== "working") return live.hostStatus;
    return listed === "working" ? "idle" : listed;
  }

  /** Who an id or a name is. A name finds a registered agent before any job or thread of the same name. */
  principal(id: string): Principal {
    if (id === "owner") return OWNER;
    const agent = this.agent(id);
    if (agent) return { id: agent.id, kind: agent.kind, name: agent.name, avatar: agent.avatar, ...(agent.parent ? { parent: agent.parent.id } : {}) };
    const record = this.agentRecords?.record(id);
    if (record) return { id: record.id, kind: "chat", name: record.name, avatar: avatarOf(record.name) };
    const byName = this.idByName(id);
    if (byName) return this.principal(byName);
    return { id, kind: "job", name: id, avatar: avatarOf(id) };
  }

  /**
   * The id a name finds, a registered agent's before any thread's or job's, from an index built once per thread list read: a solo thread's
   * page names its board's sender ("board") on dozens of inputs, and a scan of every thread and job for each took 300 ms on 11-03.
   */
  private idByName(name: string): AgentId | undefined {
    if (!this.names) {
      this.names = new Map();
      for (const agent of [...this.agents({ archived: true }), ...this.allSummaries({ archived: true })]) if (!this.names.has(agent.name)) this.names.set(agent.name, agent.id);
    }
    return this.names.get(name);
  }

  /**
   * The registered agent a mention or a channel member names: an agent id, its DM room id, its work thread id or its name. A job, a root
   * job thread, a thread no agent holds and a name only a job has name none, so nothing is delivered to them.
   */
  registered(id: string): AgentRecord | undefined {
    const records = this.agentRecords;
    if (!records) return undefined;
    if (isAgentId(id) || isRoomId(id)) return records.record(id);
    return records.ofWorkThread(id) ?? records.list().find(r => (this.list.get(r.workThread)?.name || r.name) === id);
  }

  /**
   * An agent (`ag_<slug>`, or its DM room `dm_<slug>`), a job (`<thread>:<n>`, or a root job thread), or a root chat no agent holds yet. A
   * work thread's id answers its agent.
   */
  agent(id: AgentId): AgentSummary | undefined {
    const comm = this.agentRecords?.ofComm(id);
    if (comm) return this.agent(comm.record.id);
    if (isAgentId(id) || isRoomId(id)) {
      const record = this.agentRecords?.record(id);
      const row = record && this.list.get(record.workThread);
      if (!record) return undefined;
      return this.withJobCount(row ? this.agentsOf(row)[0]! : agentSummary(record, { tree: [], jobs: [], comm: this.commRows(record) }, { model: null, rooms: this.roomsOf(record.id), link: this.linkOf(record.host) }));
    }
    const { thread, conversation } = parseConversationId(id);
    const row = this.list.get(thread);
    if (!row) return undefined;
    const found = this.agentsOf(row).find(a => a.conversation === conversation);
    return found && isAgentId(found.id) ? this.withJobCount(found) : found;
  }

  /** Each listed thread's count of its jobs by agent (`jobCounts`), kept for the threads that hold one. */
  private readonly jobTally = new Map<string, Map<string, number>>();
  /** The sum of `jobTally` by agent. */
  private readonly jobTotals = new Map<string, number>();
  /** The threads whose summaries were dropped since `jobCounts` last counted them, or all of them (`tallyAll`). */
  private readonly tallyDirty = new Set<string>();
  private tallyAll = true;
  /** The comm threads `jobCounts` left out, and the agent records' save count it last looked for a thread turned comm or back at. */
  private readonly tallyComm = new Set<string>();
  private tallyRecords = -1;
  /** The agent summary with its count, the same object while neither changes, so its JSON is made once (`jsonOf`). */
  private readonly countedAgents = new WeakMap<AgentSummary, { count: number; out: AgentSummary }>();

  /**
   * Each registered agent's jobs that are not archived, by agent id: the rows `jobList({ agent })` holds. A hello lists only recent jobs
   * (hello-lists.ts `helloJobs`), so an agent's card reads its count from here, and an `agent` event carries it when a job comes or goes.
   * Each thread's count stays until its summaries are dropped (`drop`), which every change of its row, its tree or a fact they read does.
   * Until 12-05 each thread list read counted every listed thread's jobs again: about 15,000 summaries, and on live :5184 at 08:10Z a
   * handler began 394 ms late behind 262 ms of it.
   */
  private jobCounts(): ReadonlyMap<string, number> {
    this.summariesFresh();
    this.tallyAllDirty();
    const store = this.agentRecords?.store;
    if (store && store.version !== this.tallyRecords) {
      this.tallyRecords = store.version;
      // A thread turned comm or back changes what is counted with no drop of its summaries.
      for (const id of this.jobTally.keys()) if (this.isComm(id)) this.tallyDirty.add(id);
      for (const id of this.tallyComm) if (!this.isComm(id)) this.tallyDirty.add(id);
    }
    // A build below may drop another thread's summaries, or all of them (`dropAll`), which come into the set and are counted in this loop.
    for (const id of this.tallyDirty) {
      this.tallyAllDirty();
      this.tallyDirty.delete(id);
      for (const [agent, n] of this.jobTally.get(id) ?? []) {
        const left = this.jobTotals.get(agent)! - n;
        if (left) this.jobTotals.set(agent, left);
        else this.jobTotals.delete(agent);
      }
      this.jobTally.delete(id);
      this.tallyComm.delete(id);
      const thread = this.list.get(id);
      if (!thread || thread.archived) continue;
      if (this.isComm(id)) {
        this.tallyComm.add(id);
        continue;
      }
      // The summaries `allSummaries({})` lists.
      let counts: Map<string, number> | undefined;
      for (const job of this.agentsOf(thread)) {
        if (job.archived || job.kind !== "job" || job.agent === undefined) continue;
        counts ??= new Map();
        counts.set(job.agent.id, (counts.get(job.agent.id) ?? 0) + 1);
      }
      if (!counts) continue;
      this.jobTally.set(id, counts);
      for (const [agent, n] of counts) this.jobTotals.set(agent, (this.jobTotals.get(agent) ?? 0) + n);
    }
    return this.jobTotals;
  }

  private tallyAllDirty(): void {
    if (!this.tallyAll) return;
    this.tallyAll = false;
    for (const id of this.list.keys()) this.tallyDirty.add(id);
    for (const id of this.jobTally.keys()) this.tallyDirty.add(id);
  }

  private withJobCount(agent: AgentSummary): AgentSummary {
    const count = this.jobCounts().get(agent.id) ?? 0;
    const held = this.countedAgents.get(agent);
    if (held?.count === count) return held.out;
    const out = { ...agent, jobCount: count };
    this.countedAgents.set(agent, { count, out });
    return out;
  }

  /** The pi-host conversation an id names: the work thread of an agent, its DM room or one of its comm threads, and any other id as it is. */
  conversationOf(id: string): ConversationId {
    const comm = this.agentRecords?.ofComm(id);
    if (comm) return comm.record.workThread;
    return (isAgentId(id) || isRoomId(id)) ? this.agentRecords?.record(id)?.workThread ?? id : id;
  }

  /**
   * The agent's comm threads, one per room it talks in. A real agent's comm thread in a walk's test room is left out, as every owner list
   * leaves the room out: until 11-29 a blind test agent's "@agent factory" gave agent factory comm threads in #blind-replies-* rooms, and
   * its Threads tab listed them.
   */
  private commRows(record: AgentRecord): NonNullable<AgentRows["comm"]> {
    const shown = ([room]: [string, string]): boolean => record.test === true || !this.agentRecords?.store.isTest(room);
    return Object.entries(record.comm ?? {}).filter(shown).map(([room, thread]) => {
      this.reads("rows", thread);
      return { room, thread, ...(this.list.has(thread) ? { row: this.list.get(thread)! } : {}) };
    });
  }

  /** Keeps that the summaries being built read `key`: another thread's row or name, or what the records say of an agent or thread id. */
  private reads(kind: "rows" | "names" | "records", key: string): void {
    const thread = this.building;
    if (thread === undefined || thread === key) return;
    const readers = this.readers[kind].get(key);
    if (readers) readers.add(thread);
    else this.readers[kind].set(key, new Set([thread]));
  }

  /** The name of the agent `record`: its work thread's, read as that thread's name, else the record's. */
  private nameOf(record: AgentRecord): string {
    this.reads("names", record.workThread);
    return this.list.get(record.workThread)?.name || record.name;
  }

  /** The record an agent id or a thread id names, read as that id's record and, when found, as the agent's. */
  private recordOf(id: string): AgentRecord | undefined {
    this.reads("records", id);
    const record = this.agentRecords?.record(id);
    if (record) this.reads("records", record.id);
    return record;
  }

  /** Whether the thread is an agent's comm thread, which no list shows (phase 4). */
  private isComm(thread: string): boolean {
    return this.agentRecords?.isComm(thread) ?? false;
  }

  /**
   * The registered agent a thread works for: its own record when it is a work thread, the record it is aliased to, or for a root job thread
   * the agent its kind's parent names.
   */
  private ownerOf(row: DurableThread): AgentRecord | undefined {
    const records = this.agentRecords;
    if (!records) return undefined;
    const direct = records.ofWorkThread(row.id) ?? this.recordOf(row.id);
    if (direct) return direct;
    const meta = this.meta(row.id);
    if (meta.kind !== "job" || !meta.parent) return undefined;
    return this.recordOf(meta.parent) ?? this.recordOf(parseConversationId(meta.parent).thread);
  }

  /** The agent a root job thread belongs to, from its kind's parent, through the agent's aliases. */
  private parentOf(meta: { parent?: AgentId }): { id: AgentId; name: string } | null {
    if (!meta.parent) return null;
    const thread = parseConversationId(meta.parent).thread;
    const record = this.recordOf(meta.parent) ?? this.recordOf(thread);
    if (record) return { id: record.id, name: this.nameOf(record) };
    this.reads("names", thread);
    return { id: meta.parent, name: this.list.get(thread)?.name ?? meta.parent };
  }

  /**
   * What the summaries cost since the start: how often a save of the agent records or of the thread kinds that named nothing dropped them
   * all, how many boxes went away or came back (each builds its threads' and the agents' summaries again), how many thread rows were built
   * and the ms spent on them. The first build counts as none of these: it counted as a box link change until 12-01, so the line read 1 even
   * when no box moved. main.ts logs it a minute after the listen, where late server lines
   * of 11-29 named the room and agent summaries for 93 s of loop stalls between 19:00 and 02:00 KST, most within a minute of a start.
   */
  readonly summaryWork = { records: 0, state: 0, hosts: 0, built: 0, ms: 0 };

  /**
   * A thread's summaries, built once until its row, its tree or its pending wakes change, a row or a name they read changes (`forget`), a save
   * of the agent records or the thread kinds names an id they read (`saved`), the rooms they read change (`forgetRooms`), or a box's link
   * changes. On 11-03 the 2 s thread list read, each board, duty and For you read and
   * the step owners' tick built every thread's summaries again, up to once per chat, and held the event loop for 250 to 310 ms at a time. Until
   * p276 each thread list read built every summary again, about 140 ms of CPU every 2 s on 11-24 with 2,300 threads.
   */
  private agentsOf(row: DurableThread): AgentSummary[] {
    this.summariesFresh();
    const hit = this.summaries.get(row.id);
    if (hit?.row === row) return hit.out;
    this.rebuilt.add(row.id);
    this.summariesMoved = true;
    // Summaries built again from another row with no drop before count again too.
    if (hit) this.tallyDirty.add(row.id);
    const began = performance.now();
    this.building = row.id;
    let out: AgentSummary[];
    try {
      const former = this.former.get(row.id);
      out = keepSame(former, this.buildAgentsOf(row, former));
    } finally {
      this.building = undefined;
      this.former.delete(row.id);
    }
    this.summaryWork.ms += performance.now() - began;
    this.summaryWork.built += 1;
    this.summaries.set(row.id, { row, out });
    const record = this.agentRecords?.ofWorkThread(row.id);
    if (record) this.roomSigs.set(row.id, this.roomSig(record));
    return out;
  }

  /**
   * Drops the summaries a change since the last look made old: all of them after a change of a box's link, and after a save of the rooms
   * those of the agents whose rooms changed (`forgetRooms`). A save of the agent records or the thread kinds drops its own at once (`saved`).
   */
  private summariesFresh(): void {
    const store = this.agentRecords?.store;
    const boxes = this.linksMoved();
    if (boxes === "all") {
      this.keyRooms = store?.version ?? 0;
      this.dropAll();
      return;
    }
    if (boxes.away.size) {
      this.summaryWork.hosts += boxes.away.size;
      for (const row of this.list.values()) if (boxes.away.has(row.box ?? this.box)) this.drop(row.id);
      for (const record of this.agentRecords?.list() ?? []) this.drop(record.workThread);
    } else if (boxes.moved.size) for (const record of this.agentRecords?.list() ?? []) if (boxes.moved.has(record.host)) this.drop(record.workThread);
    if (store && store.version !== this.keyRooms) {
      this.keyRooms = store.version;
      // An agent whose work thread is not listed has a summary built at each ask, which reads its rooms too.
      this.summariesMoved = true;
      this.forgetRooms();
    }
  }

  /** What an agent's summary reads of the rooms: the open group rooms it is a member of, and which rooms of its comm threads are a walk's test rooms. */
  private roomSig(record: AgentRecord): string {
    const store = this.agentRecords!.store;
    let sig = this.roomsOf(record.id).join(",");
    for (const room in record.comm) if (store.isTest(room)) sig += `|${room}`;
    return sig;
  }

  /**
   * After a save of the rooms alone, drops the summaries of each agent whose rooms read another way than when its summary was built: a
   * member added to or removed from a room, a room archived, or a room turned into a test room. A thread's summaries read nothing else of
   * the rooms. Until 11-29 such a save dropped every thread's summaries: the 20 member changes of a walk step built 5,300 threads'
   * summaries again each, 7.5 MB a second in `buildAgentsOf` and 4.4 in the compare after it (~/work/p155-sweep/rig-split.md).
   */
  private forgetRooms(): void {
    const records = this.agentRecords;
    if (!records) return;
    for (const [thread, sig] of this.roomSigs) {
      const record = records.ofWorkThread(thread);
      if (record && this.roomSig(record) === sig) continue;
      this.drop(thread);
    }
  }

  /** Drops one thread's summaries, which the next thread list read compares with the rows it sent. */
  private drop(thread: string): void {
    const hit = this.summaries.get(thread);
    if (hit) this.former.set(thread, hit.out);
    this.summaries.delete(thread);
    this.roomSigs.delete(thread);
    this.convRows.delete(thread);
    this.rebuilt.add(thread);
    this.summariesMoved = true;
    this.tallyDirty.add(thread);
  }

  /** Drops the summaries of each thread that read `key` (`readers`). A thread reads its keys again when its summaries are built again. */
  private dropReaders(kind: "rows" | "names" | "records", key: string): void {
    const readers = this.readers[kind].get(key);
    if (!readers) return;
    this.readers[kind].delete(key);
    for (const thread of readers) this.drop(thread);
  }

  private dropAll(): void {
    for (const [thread, hit] of this.summaries) this.former.set(thread, hit.out);
    this.summaries.clear();
    this.roomSigs.clear();
    this.convRows.clear();
    for (const readers of Object.values(this.readers)) readers.clear();
    this.rebuiltAll = true;
    this.summariesMoved = true;
    this.tallyAll = true;
  }

  /**
   * A save of the agent records or of the state: drops the summaries of each thread it names and of each thread that read an id it names
   * (`readers`), and every summary for a save that names nothing. Until 11-30 every such save dropped them all. On the live box between
   * 17:30Z and 18:55Z on 11-29 that was 44 new test agents, 62 comm threads, 45 archives and 1 duty job, about 107 saves an hour,
   * each followed by 6,040 threads' summaries built and compared again: 60 to 130 ms of the loop at a time on a copy of that data, and
   * the request lines named the summaries for 36 of 123 seconds with a line over 100 ms late (~/work/d2-steady-holds/summary.md).
   */
  private saved(kind: "records" | "state", changed: Changed): void {
    this.names = undefined;
    if (changed === "all") {
      this.summaryWork[kind] += 1;
      this.dropAll();
      return;
    }
    for (const id of changed) {
      if (this.list.has(id)) this.drop(id);
      this.dropReaders("records", id);
    }
  }

  /**
   * Drops the summaries a change of the threads `ids` makes old: their own, and those that read their rows, which are each agent's whose
   * root job threads or comm threads they are. A thread in `renamed` drops those that read its name too: its agent's jobs and the jobs
   * under it. Until 11-30 a renamed thread dropped every summary.
   */
  private forget(ids: ReadonlySet<string>, renamed: readonly string[]): void {
    if (!ids.size) return;
    this.names = undefined;
    this.roots = undefined;
    if (this.listChanged === "no") this.listChanged = "rows";
    for (const id of ids) {
      this.drop(id);
      this.dropReaders("rows", id);
    }
    for (const id of renamed) this.dropReaders("names", id);
  }

  /** Each box that holds an agent or a listed thread with its link state, which their summaries and statuses carry. */
  private hostStates(): ReadonlyMap<string, LinkState | undefined> {
    const records = this.agentRecords;
    if (!records) return this.hostLinks;
    const links = new Map<string, LinkState | undefined>();
    for (const record of records.list()) links.set(record.host, records.link(record.host));
    for (const row of this.list.values()) {
      const box = row.box ?? this.box;
      if (!links.has(box)) links.set(box, records.link(box));
    }
    const same = links.size === this.hostLinks.size && [...links].every(([box, link]) => this.hostLinks.has(box) && sameLink(this.hostLinks.get(box), link));
    return same ? this.hostLinks : links;
  }

  /**
   * Each box's link as the rows carry it (shared/host-links.ts), as JSON with the boxes in name order. An away link's time moves only when
   * the box goes away again, since the relay keeps it from that moment (relay-host.ts `setLink`), so a box sends it once per change.
   */
  private boxLinks(): string {
    const boxes: BoxLinks = {};
    for (const box of [...this.hostLinks.keys()].sort()) {
      const link = this.hostLinks.get(box);
      boxes[box] = !link ? null : link.state === "away" ? { state: "away", seenAt: link.since } : { state: "up" };
    }
    return JSON.stringify(boxes);
  }

  /** Each box's link as the rows built now carry it, which a hello sends as `hosts` for the page to put on its rows (shared/host-links.ts). */
  boxLinksNow(): BoxLinks {
    return JSON.parse(this.boxLinks()) as BoxLinks;
  }

  /**
   * The boxes whose link changed since the summaries were built under them (`keyLinks`), or "all" before the first build. `away` holds each
   * box that went away or came back, which changes the status and fields of each thread it holds (`away`) and of every agent, whose jobs and
   * comm threads may run there. `moved` holds each box whose link went from none to up or back, as each box's does at a start, which changes
   * the `hostState` of its agents' own summaries alone (`hostFields`). Until 12-01 each such change dropped every summary, one whole rebuild
   * of about 5,300 threads, 2 to 4 times per start (p461), and again each time the Mac's box went away or came back.
   */
  private linksMoved(): "all" | { moved: ReadonlySet<string>; away: ReadonlySet<string> } {
    const before = this.keyLinks;
    const after = this.hostLinks;
    const moved = new Set<string>();
    const away = new Set<string>();
    if (before === after) return { moved, away };
    this.keyLinks = after;
    if (!before) return "all";
    for (const box of new Set([...before.keys(), ...after.keys()])) {
      const was = before.get(box);
      const now = after.get(box);
      if (sameLink(was, now)) continue;
      // A box that went away again carries its new last answer on every row (`hostSeenAt`).
      if ((was?.state === "away") !== (now?.state === "away") || now?.state === "away") away.add(box);
      else moved.add(box);
    }
    return { moved, away };
  }

  /**
   * A job's time (`AgentSummary.updatedAt`, its conversation's `lastActivityAt`): its thread's while it runs, else the thread's time when its
   * run status, name or retry note last changed. pi-host's tree has no time per conversation. When every job carried its thread's time, each
   * change of agent factory's work thread sent its 390 jobs again as 780 job and conversation events within 1 s, and a page that took them
   * held a ⌘K answer up to 950 ms after its network ended (11-23, ~/work/p224-search-page).
   */
  private jobTime(row: DurableThread, node: TreeNode): number {
    const key = conversationIdOf(row.id, node.id);
    const seen = `${node.status}\u0000${node.name}\u0000${node.retrying ?? ""}`;
    const known = this.jobTimes.get(key);
    if (node.status !== "running" && known?.seen === seen) return known.at;
    this.jobTimes.set(key, { seen, at: row.updatedAt });
    return row.updatedAt;
  }

  private buildAgentsOf(row: DurableThread, former?: readonly AgentSummary[]): AgentSummary[] {
    const meta = this.meta(row.id);
    const rootModel = modelRef(`${row.provider}/${row.modelId}`);
    const record = this.agentRecords?.ofWorkThread(row.id);
    if (record) this.reads("records", record.id);
    const host = row.box ?? this.box;
    // A job and a thread no agent holds name their box's link only while it is away, which the pages read to ask that box for nothing.
    const gone = this.away(row) ? hostFields(this.linkOf(host)) : {};
    const root: AgentSummary = record
      ? agentSummary(record, {
        row, tree: this.tree(row.id),
        jobs: this.agentRecords!.jobThreads(record).flatMap(id => {
          this.reads("rows", id);
          return this.list.has(id) ? [this.list.get(id)!] : [];
        }),
        comm: this.commRows(record), away: thread => this.away(thread),
      }, { model: rootModel, rooms: this.roomsOf(record.id), link: this.linkOf(record.host) })
      : {
        id: row.id, kind: meta.kind, name: row.name || "Untitled", avatar: avatarOf(row.name || row.id), model: rootModel,
        thinkingLevel: (row.thinkingLevel as ThinkingLevel) ?? null, status: meta.kind === "job" ? this.jobStatus(row.id, 1, row.status) : this.rowStatus(row),
        parent: meta.kind === "job" ? this.parentOf(meta) : null,
        thread: row.id, conversation: 1, archived: row.archived, createdAt: row.createdAt, updatedAt: row.updatedAt,
        preview: row.preview.split("\n").find(line => line.trim()) ?? "", rooms: [], host, ...gone,
        ...(rootRetrying({ row, tree: this.tree(row.id) }) ? { retrying: rootRetrying({ row, tree: this.tree(row.id) })! } : {}),
      };
    const owner = this.ownerOf(row);
    const worksFor = owner ? { id: owner.id, name: this.nameOf(owner) } : undefined;
    if (worksFor && !record) root.agent = worksFor;
    const out = [root];
    const nodes = this.tree(row.id);
    const names = new Map<number, string>();
    const parents = new Map<number, number | null>();
    for (const node of nodes) {
      if (!names.has(node.id)) names.set(node.id, node.name);
      if (!parents.has(node.id)) parents.set(node.id, node.parent);
    }
    for (const node of nodes) {
      if (node.parent === null) continue;
      // A job whose tree node is the object its last summary was built from reads the same unless one of the facts it takes from outside
      // the node moved: that summary stays, and nothing is built. With 2,003 jobs in agent factory's work thread, each change of the thread
      // built them all, and on live :5184 on 12-05 they were 270 MB of the 453 MB that lived through a minor GC in 120 s (?promoted=120).
      const status = this.jobStatus(row.id, node.id, nodeStatus(node));
      const archived = row.archived || this.jobArchived(row.id, node.id, parents);
      const updatedAt = this.jobTime(row, node);
      const was = this.builtFrom.get(node);
      const parentName = node.parent === 1 ? root.name : names.get(node.parent);
      if (was && was.thread === row.id && was.updatedAt === updatedAt && was.status === status && was.archived === archived && was.thinkingLevel === root.thinkingLevel && was.host === host
        && was.hostState === (gone as AgentSummary).hostState && was.hostSeenAt === (gone as AgentSummary).hostSeenAt && was.agent?.id === worksFor?.id
        && was.agent?.name === worksFor?.name && (node.parent === 1 ? was.parent?.id === root.id && was.parent.name === root.name : parentName !== undefined && was.parent?.name === parentName)) {
        out.push(was);
        continue;
      }
      const id = conversationIdOf(row.id, node.id);
      const parentId = node.parent === 1 ? root.id : conversationIdOf(row.id, node.parent);
      const built: AgentSummary = {
        id, kind: "job", name: node.name, avatar: avatarOf(node.name), model: modelRef(node.model), thinkingLevel: root.thinkingLevel,
        status, parent: { id: parentId, name: parentName ?? parentId }, thread: row.id, conversation: node.id, archived,
        createdAt: node.createdAt ?? row.createdAt, updatedAt, preview: "", rooms: [], host, ...gone,
        ...(worksFor ? { agent: worksFor } : {}), ...(node.retrying ? { retrying: node.retrying } : {}),
      };
      // The summary the thread held at this place, when it reads the same, so the node names the object the caches hold.
      const held = former?.[out.length];
      const kept = held?.id === id && sameJson(held, built) ? held : built;
      this.builtFrom.set(node, kept);
      out.push(kept);
    }
    return out;
  }

  /**
   * Every thread and every conversation in it as a summary, registered or not, newest first, except comm threads. Lookups read it; no list
   * the owner sees does, because it holds threads no agent owns. `keep` picks summaries before the sort: on 11-29 the box had 7,328
   * summaries over 5,065 threads, and listing and sorting them all for the 1,076 jobs of one agent took 3 ms of each read of its config at box load 160
   * (~/work/p383-config/summary.md).
   */
  allSummaries(opts: { archived?: boolean } = {}, keep: (summary: AgentSummary) => boolean = () => true): AgentSummary[] {
    const out: AgentSummary[] = [];
    for (const thread of this.list.values()) {
      if ((!opts.archived && thread.archived) || this.isComm(thread.id)) continue;
      for (const summary of this.agentsOf(thread)) if ((opts.archived || !summary.archived) && keep(summary)) out.push(summary);
    }
    return out.sort(newestFirst);
  }

  /** The registered agents (`agents.json`), newest first. A thread is an agent only through a record. */
  agents(opts: { archived?: boolean; test?: boolean } = {}): AgentSummary[] {
    return (this.agentRecords?.list() ?? []).flatMap(record => {
      if (record.test && !opts.test) return [];
      const agent = this.agent(record.id);
      return agent && (opts.archived || !agent.archived) ? [agent] : [];
    }).sort(newestFirst);
  }

  /**
   * The jobs of registered agents, newest first: each child conversation of an agent's work thread or of its root job threads, and each root
   * job thread, with `agent` set. A job of a thread no agent owns is not in it. With `agent` it holds that agent's jobs only, a test
   * agent's too, though the whole list leaves them out.
   */
  jobList(opts: { archived?: boolean; agent?: AgentId } = {}): AgentSummary[] {
    const listed = opts.agent
      ? (a: AgentSummary) => a.agent?.id === opts.agent
      : (a: AgentSummary) => a.agent !== undefined && !this.agentRecords?.record(a.agent.id)?.test;
    return this.allSummaries(opts, a => a.kind === "job" && listed(a));
  }

  /** A thread's rows of `jobList({ archived: true })`. */
  private threadJobs(thread: string): AgentSummary[] {
    const row = this.list.get(thread);
    if (!row || this.isComm(thread)) return [];
    return this.agentsOf(row).filter(a => a.kind === "job" && a.agent !== undefined && !this.agentRecords?.record(a.agent.id)?.test);
  }

  /** A thread's rows of `threadConversations`. */
  private rowsOfThread(thread: string): ConversationSummary[] {
    const row = this.list.get(thread);
    return row && !this.isComm(thread) && !this.agentRecords?.store.isTest(thread) ? this.rowConversations(row) : [];
  }

  /** One registered agent's jobs, archived ones too: the same rows `jobList` holds for it, so its Jobs tab and its card count the same jobs. */
  jobsOf(agent: AgentId): AgentSummary[] {
    return this.jobList({ archived: true, agent });
  }

  jobs(thread: string): JobNode[] {
    return this.tree(thread).map(node => ({
      id: conversationIdOf(thread, node.id), parent: node.parent === null ? null : conversationIdOf(thread, node.parent), name: node.name, depth: node.depth,
      status: node.parent === null ? statusOf(node.status, this.away(this.list.get(thread))) : this.jobStatus(thread, node.id, nodeStatus(node)), model: node.model, createdAt: node.createdAt,
    }));
  }

  /**
   * A job's status: a job whose run ended while a board.wake of its conversation is pending waits on that wake, so it reads sleeping, shown as
   * Waiting and listed under Active, as Prime's chat counts a job asleep on its wakes as live (legacy wakes.ts `treeWakes`). On 11-23 the
   * Threads tab listed "release handover race" under Finished while it slept on a check wake.
   */
  private jobStatus(thread: string, conversation: number, status: ThreadStatus): RunStatus {
    const waits = status === "idle" && this.waitsOnWake(thread, conversation);
    return statusOf(waits ? "sleeping" : status, this.away(this.list.get(thread)));
  }

  /**
   * Whether an idle conversation waits on a pending board.wake of its own and so reads sleeping, in its list row (`jobStatus`) and in the
   * status event its run's end sends (`sendStatus`) alike: a job conversation, or the root of a job thread. An agent's own work thread
   * does not. Its card and its row read the thread's row as pi-host gives it (`agentStatus`, `rowStatus`), and a wake it holds is a
   * check it set for later, not a run that is on: on 12-01 15 of 17 agents held one. The status event took the label for a work thread
   * too from c02791d2f on, so the page showed such an agent Waiting, in the sidebar's Working section, until a card of it came: 33 times
   * on 9 agents in 952 s on 12-01 from 14:15Z, up to 358 s at a time (~/work/p445-agents-reds/flips/after5-wake-label.txt).
   */
  private waitsOnWake(thread: string, conversation: number): boolean {
    if (!this.wakingThreads.has(thread) || !this.waking.has(wakeSession(thread, conversation))) return false;
    return conversation !== 1 || (this.meta(thread).kind === "job" && !this.agentRecords?.ofWorkThread(thread));
  }

  /** Unread for a thread: it changed after the owner's read mark and its run has ended. */
  private unread(id: ConversationId, updatedAt: number, status: RunStatus): number {
    const mark = this.store.state.reads[id];
    return status !== "working" && status !== "away" && updatedAt > (mark?.at ?? 0) ? 1 : 0;
  }

  /**
   * A row per thread and job for the directory, search and the transcript view. A root chat no agent holds yet is `solo`, and no sidebar
   * group lists it; an agent's work thread and every job are `job`, under the agent's DM room or their parent. A
   * comm thread and its jobs, and every thread of a walk's test agent, have no row here; `conversation` still finds them, so they open as a
   * transcript by id.
   */
  threadConversations(): ConversationSummary[] {
    return [...this.list.values()].filter(row => !this.isComm(row.id) && !this.agentRecords?.store.isTest(row.id)).flatMap(row => this.rowConversations(row));
  }

  /** The conversation rows of `threads`, a test agent's too, which `threadConversations` leaves out: its fenced list (fence-guard.ts `ownList`). */
  threadRows(threads: readonly string[]): ConversationSummary[] {
    return threads.flatMap(id => {
      const row = this.list.get(id);
      return row && !this.isComm(id) ? this.rowConversations(row) : [];
    });
  }

  /**
   * The threads that are root chats no agent holds, the `solo` rows of `threadConversations`, read with no summary built. Kept until the
   * thread list, the agent records or the thread kinds change: each search asked it, 1,000 to 2,000 threads, 0.4 to 1 ms on 11-23.
   */
  rootChats(): readonly string[] {
    // The save count of the agent records alone: a root chat reads no room.
    const key = `${this.agentRecords?.store.agentsVersion ?? -1}:${this.store.version}`;
    if (this.roots?.key !== key) {
      this.roots = { key, threads: [...this.list.keys()].filter(id => this.meta(id).kind !== "job" && !this.agentRecords?.ofWorkThread(id) && !this.isComm(id)) };
    }
    return this.roots.threads;
  }

  /** The summary of any conversation by id: a DM room, a channel or Solo room, a thread or job, or a comm or test thread or one of its jobs. */
  conversation(id: ConversationId): ConversationSummary | undefined {
    const row = this.list.get(parseConversationId(id).thread);
    return (row ? this.rowConversation(row, id) : undefined) ?? this.conversations().find(c => c.id === id);
  }

  /**
   * One row of `conversations()` by id, built alone (`rowConversation`), none for a comm or test thread's: GET /api/conversations?id=, which a
   * page reads a job row with that its hello left out (hello-lists.ts `helloConversations`).
   */
  listedConversation(id: ConversationId): ConversationSummary | undefined {
    const thread = parseConversationId(id).thread;
    const row = this.list.get(thread);
    if (row) return this.isComm(thread) || this.agentRecords?.store.isTest(thread) ? undefined : this.rowConversation(row, id);
    return [...this.roomSummaries(), ...this.groupSummaries()].find(c => c.id === id);
  }

  /** The conversation `id` of the thread `row`, built alone: agent factory's work thread has 390 jobs, and a search hit needs one of them. */
  private rowConversation(row: DurableThread, id: ConversationId): ConversationSummary | undefined {
    if (id === row.id) return this.rootConversation(row, this.agentsOf(row));
    const job = this.agentsOf(row).slice(1).find(agent => agent.id === id);
    return job && Threads.jobRow(job);
  }

  private rowConversations(row: DurableThread): ConversationSummary[] {
    const agents = this.agentsOf(row);
    const kept = this.convRows.get(row.id);
    if (kept?.out === agents) return kept.rows;
    const rows = [this.rootConversation(row, agents), ...agents.slice(1).map(Threads.jobRow)];
    this.convRows.set(row.id, { out: agents, rows });
    return rows;
  }

  private rootConversation(row: DurableThread, agents: readonly AgentSummary[]): ConversationSummary {
    const meta = this.meta(row.id);
    const root = agents[0]!;
    const record = this.agentRecords?.ofWorkThread(row.id);
    const comm = this.agentRecords?.ofComm(row.id);
    const working = agents.filter(a => a.status === "working").map(a => ({ id: a.id, name: a.name }));
    // A pending board.wake makes the thread sleeping, as its job row and its run's status event say (`jobStatus`, `sendStatus`); with
    // `rowStatus` here a page that took the event held sleeping where this row read idle, and each hello sent that bucket again (p486).
    const status = this.jobStatus(row.id, 1, row.status);
    const solo = !record && !comm && meta.kind !== "job";
    const parent = record ? record.room : comm ? comm.room : meta.kind === "job" ? root.parent?.id : undefined;
    return {
      id: row.id, kind: solo ? "solo" : "job", name: row.name || "Untitled", status, archived: row.archived,
      lastActivityAt: row.updatedAt, preview: row.preview.slice(0, 200), unread: solo ? this.unread(row.id, row.updatedAt, status) : 0,
      hasNew: solo && row.updatedAt > (this.store.state.reads[row.id]?.at ?? 0), working, agent: root.id, ...(parent ? { parent } : {}),
    };
  }

  private static jobConversation(agent: AgentSummary): ConversationSummary {
    return {
      id: agent.id, kind: "job", name: agent.name, status: agent.status, archived: agent.archived, lastActivityAt: agent.updatedAt,
      preview: "", unread: 0, hasNew: false, working: agent.status === "working" ? [{ id: agent.id, name: agent.name }] : [], agent: agent.id,
      ...(agent.parent ? { parent: agent.parent.id } : {}),
    };
  }

  /** A job's conversation row, the same object while its summary is (`keepSame`). */
  private static jobRow(agent: AgentSummary): ConversationSummary {
    let row = jobRows.get(agent);
    if (!row) jobRows.set(agent, row = Threads.jobConversation(agent));
    return row;
  }

  conversations(): ConversationSummary[] {
    return [...this.roomSummaries(), ...this.threadConversations(), ...this.groupSummaries()];
  }

  /**
   * Keeps the earliest send_message call in `entries` as the conversation's, and returns the earliest known: the scan's once it found one.
   * `run` says the entries are a run of the conversation read in order, such as a page, which can extend its scan; a live entry is not.
   */
  noteSends(thread: string, conversation: number, entries: readonly EntryRecord[], run = true): number | undefined {
    const id = conversationIdOf(thread, conversation);
    const mine = entries.filter(e => e.conversationId === conversation);
    if (run) this.noteRun(thread, conversation, mine);
    const first = this.scans.get(id)?.first ?? earliest(this.firstSends.get(id), firstSendIn(mine));
    if (first !== undefined) this.firstSends.set(id, first);
    return first;
  }

  /** Extends the conversation's scan with a run that joins it, or starts a scan from where the last one stopped when the run is past it. */
  private noteRun(thread: string, conversation: number, entries: readonly EntryRecord[]): void {
    const id = conversationIdOf(thread, conversation);
    const scan = this.scans.get(id);
    if (!entries.length || scan?.first !== undefined || this.scanning.has(id)) return;
    const ids = entries.map(e => e.id);
    const oldest = Math.min(...ids);
    const newest = Math.max(...ids);
    if (!scan || oldest > scan.to) return this.settleFirstSend(thread, conversation);
    if (newest <= scan.to) return;
    const fresh = entries.filter(e => e.id > scan.to);
    const first = firstSendIn(fresh);
    const open = first === undefined ? openSendIn(fresh) : undefined;
    this.scans.set(id, { to: open === undefined ? newest : open - 1, ...(first === undefined ? {} : { first }) });
    this.saveScans();
  }

  /**
   * Reads the conversation forward from where its scan stopped, the first entry at the start, until a speaking call or its newest entry.
   * It runs behind the read that asked, so that read draws its page as before; the reads after it draw by the scan's call.
   */
  private settleFirstSend(thread: string, conversation: number): void {
    const id = conversationIdOf(thread, conversation);
    if (this.scanning.has(id)) return;
    this.scanning.add(id);
    this.scanQueue = this.scanQueue.then(async () => {
      let scan = this.scans.get(id) ?? { to: 0 };
      while (scan.first === undefined) {
        const got = await this.entries(thread, { conversation, after: scan.to, limit: SCAN_READ, lean: true });
        if (!got.entries.length) break;
        const mine = got.entries.filter(e => e.conversationId === conversation);
        const first = firstSendIn(mine);
        const open = first === undefined ? openSendIn(mine) : undefined;
        const before = scan.to;
        scan = { to: open === undefined ? got.entries.at(-1)!.id : open - 1, ...(first === undefined ? {} : { first }) };
        this.scans.set(id, scan);
        if (!got.more || scan.to <= before) break;
      }
      if (scan.first !== undefined) this.firstSends.set(id, scan.first);
      this.saveScans();
    }).catch(error => this.log(`first send scan of ${id} failed: ${String(error)}`)).finally(() => this.scanning.delete(id));
  }

  /**
   * Saves the scans at most once a SCANS_SAVE_MS. Each save writes all of them, 4,434 on 11-29 at about 50 ms of the loop, and each page's
   * watch of a conversation after a release made one, so the first minute of a new server spent seconds in them (~/work/release-wait).
   */
  private saveScans(): void {
    this.scansTimer ??= setTimeout(() => this.writeScans(), SCANS_SAVE_MS);
    this.scansTimer.unref?.();
  }

  private scansTimer: NodeJS.Timeout | undefined;

  private writeScans(): void {
    clearTimeout(this.scansTimer);
    this.scansTimer = undefined;
    this.store.saveCache(FIRST_SENDS_CACHE, { v: FIRST_SENDS_VERSION, scans: Object.fromEntries(this.scans) } satisfies FirstSendsCache);
  }

  /** Ends when every scan started so far has ended; tests wait on it. */
  scansDone(): Promise<void> {
    return this.scanQueue;
  }

  /** The conversation's earliest known send_message call; with none known yet, reads its newest page, as the page the owner opens would. */
  async firstSend(thread: string, conversation: number): Promise<number | undefined> {
    const known = this.firstSends.get(conversationIdOf(thread, conversation));
    if (known !== undefined) return known;
    return this.noteSends(thread, conversation, (await this.pageBefore(thread, conversation, undefined, PAGE)).entries);
  }

  /**
   * One turn's entries, oldest first, from a settled submission: the entries after its input up to its answer, or back from its answer to
   * the input before it when the record has no input entry.
   */
  async turnOf(thread: string, conversation: number, settled: { entry?: number; answer?: number }): Promise<EntryRecord[]> {
    let entries: EntryRecord[];
    if (settled.entry !== undefined) entries = (await this.pageAfter(thread, conversation, settled.entry, 1)).entries.filter(e => !isInput(e));
    else if (settled.answer !== undefined) entries = (await this.pageBefore(thread, conversation, settled.answer + 1, 1)).entries.filter(e => !isInput(e));
    else return [];
    const turn = settled.answer === undefined ? entries : entries.filter(e => e.id <= settled.answer!);
    this.noteSends(thread, conversation, turn);
    return turn;
  }

  /** Only what a settled turn sent with send_message, never its final answer, which stays in its thread (a check-in job's report, `reportCheckIn`). */
  async sent(thread: string, conversation: number, settled: { entry?: number; answer?: number }): Promise<{ text: string; to?: string }[]> {
    return sentMessages(await this.turnOf(thread, conversation, settled)).map(({ text, to }) => ({ text, ...(to ? { to } : {}) }));
  }

  /**
   * What a settled turn said to people, for a channel thread or a duty report: its send_message messages, or none, when the agent talks
   * through send_message (`speaksThroughSendMessage`); otherwise, for an agent that has never called it, its answer's text as one message.
   */
  async said(thread: string, conversation: number, settled: { entry?: number; answer?: number }): Promise<{ text: string; to?: string }[]> {
    const turn = await this.turnOf(thread, conversation, settled);
    if (speaksThroughSendMessage(turn, await this.firstSend(thread, conversation))) return sentMessages(turn).map(({ text, to }) => ({ text, ...(to ? { to } : {}) }));
    const answer = settled.answer === undefined ? undefined : (await this.entries(thread, { conversation, before: settled.answer + 1, limit: 1 })).entries[0]?.model?.[0];
    if (answer?.role !== "assistant") return [];
    const text = typeof answer.content === "string" ? answer.content : answer.content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("\n\n");
    return text.trim() ? [{ text }] : [];
  }

  context(thread: string, conversation: number, live?: LiveConversation): TimelineContext {
    const agent = this.principal(conversationIdOf(thread, conversation));
    const firstSend = this.firstSends.get(conversationIdOf(thread, conversation));
    return {
      ...(firstSend === undefined ? {} : { firstSend }),
      thread, conversation, agent, ...(agent.parent ? { parent: this.principal(agent.parent) } : {}),
      ...(this.firstEntries.has(conversationIdOf(thread, conversation)) ? { firstEntry: this.firstEntries.get(conversationIdOf(thread, conversation))! } : {}),
      principal: from => this.principal(from),
      ...(conversation === 1 ? { testSends: this.testSendsOf(thread) } : {}),
      tree: this.tree(thread),
      jobStatus: id => this.statusOfConversation(thread, id),
      running: live ? live.running : this.statusOfConversation(thread, conversation) === "working",
      ...(live ? { runningTools: live.runningTools } : {}),
    };
  }

  /**
   * Entries before `before` (exclusive), oldest first, widened up to the input that starts the oldest turn; lean, as a page draws them.
   * The first read asks for WIDEN entries past `limit`, so a page whose oldest turn starts within them takes one pi-host call, not two. The
   * reads go through `tails`, so a repeat read of a page it holds costs one one-entry pi-host read.
   */
  private async pageBefore(thread: string, conversation: number, before: number | undefined, limit: number): Promise<{ entries: EntryRecord[]; more: boolean }> {
    const read = await this.tails.reader(thread, conversation, before);
    const got = await read(before, limit + WIDEN);
    const entries = got.entries.slice(0, limit);
    let rest = got.entries.slice(limit);
    let hostMore = got.more;
    while (entries.length && !isInput(entries.at(-1)!) && entries.length < TURN_READ_CAP) {
      if (!rest.length) {
        if (!hostMore) break;
        const next = await read(entries.at(-1)!.id, WIDEN);
        rest = next.entries;
        hostMore = next.more;
        if (!rest.length) {
          hostMore = false;
          break;
        }
      }
      const cut = rest.findIndex(isInput);
      entries.push(...(cut >= 0 ? rest.slice(0, cut + 1) : rest));
      rest = cut >= 0 ? rest.slice(cut + 1) : [];
      if (cut >= 0) break;
    }
    return { entries: entries.reverse(), more: rest.length > 0 || hostMore };
  }

  /** Entries after `after` (exclusive), oldest first, stopped before the next input once `limit` is reached. */
  private async pageAfter(thread: string, conversation: number, after: number, limit: number): Promise<{ entries: EntryRecord[]; more: boolean }> {
    const entries: EntryRecord[] = [];
    let cursor = after;
    for (;;) {
      const got = await this.entries(thread, { conversation, after: cursor, limit: 100, lean: true });
      for (const entry of got.entries) {
        if (entries.length >= limit && isInput(entry)) return { entries, more: true };
        entries.push(entry);
      }
      if (!got.more || !got.entries.length) return { entries, more: false };
      cursor = got.entries.at(-1)!.id;
    }
  }

  /** Reads and keeps the conversation's first entry id, so `context` can name the author of a job's task. */
  async loadFirstEntry(thread: string, conversation: number): Promise<void> {
    const id = conversationIdOf(thread, conversation);
    if (this.firstEntries.has(id)) return;
    const first = (await this.entries(thread, { conversation, after: 0, limit: 1, lean: true })).entries[0];
    if (first) this.firstEntries.set(id, first.id);
  }

  /** pi-host's entries read, counted into the split of the timeline read it runs for. */
  private async entries(thread: string, query: EntriesQuery): Promise<{ entries: EntryRecord[]; more: boolean }> {
    const split = itemsSplit.getStore();
    if (!split) return this.host.entries(thread, query);
    const started = performance.now();
    const got = await this.host.entries(thread, query);
    split.calls = (split.calls ?? 0) + 1;
    split.host = (split.host ?? 0) + performance.now() - started;
    split.entries = (split.entries ?? 0) + got.entries.length;
    return got;
  }

  async timeline(id: ConversationId, opts: { before?: string; after?: string; around?: string; limit?: number }, split?: ItemsSplit): Promise<TimelinePage> {
    if (!split) return this.read(id, opts);
    split[opts.around ? "around" : opts.after ? "after" : opts.before ? "before" : "newest"] = 1;
    return itemsSplit.run(split, () => this.read(id, opts));
  }

  private async read(id: ConversationId, opts: { before?: string; after?: string; around?: string; limit?: number }): Promise<TimelinePage> {
    const { thread, conversation } = parseConversationId(id);
    await this.loadFirstEntry(thread, conversation);
    const limit = Math.min(Math.max(opts.limit ?? PAGE, 1), 200);
    const live = this.live.get(id);
    const ctx = this.context(thread, conversation, live);
    if (opts.around) {
      const target = entryOf(opts.around);
      if (target === undefined) throw new Error(`around must be an item id like e12, got ${opts.around}`);
      const older = await this.pageBefore(thread, conversation, target + 1, Math.ceil(limit / 2));
      const newer = await this.pageAfter(thread, conversation, target, Math.floor(limit / 2));
      const entries = [...older.entries, ...newer.entries];
      this.noteSends(thread, conversation, entries);
      const items = buildItems(entries, { ...this.context(thread, conversation, live), running: ctx.running && !newer.more });
      const focus = opts.around.startsWith("t") && items.some(i => i.id === opts.around) ? opts.around : itemIdFor(entries, target);
      return { items, ...(older.more && entries[0] ? { older: `e${entries[0].id}` } : {}), ...(newer.more && entries.at(-1) ? { newer: `e${entries.at(-1)!.id}` } : {}), ...(focus ? { focus } : {}) };
    }
    if (opts.after) {
      const after = entryOf(opts.after);
      if (after === undefined) throw new Error(`after must be an item id like e12, got ${opts.after}`);
      // After an input, read from the input itself, so the turn that answers it keeps the input's id; the input item is dropped below.
      const page = await this.pageAfter(thread, conversation, opts.after.startsWith("e") ? after - 1 : after, limit);
      // After a turn means after the whole turn: its own entries past the input belong to the item the page holds.
      if (opts.after.startsWith("t")) {
        const next = page.entries.findIndex(isInput);
        page.entries = next < 0 ? [] : page.entries.slice(next);
      }
      this.noteSends(thread, conversation, page.entries);
      const items = buildItems(page.entries, { ...this.context(thread, conversation, live), running: ctx.running && !page.more }).filter(item => item.id !== opts.after);
      return { items, ...(page.more && page.entries.at(-1) ? { newer: `e${page.entries.at(-1)!.id}` } : {}) };
    }
    const before = entryOf(opts.before);
    const page = await this.pageBefore(thread, conversation, before, limit);
    this.noteSends(thread, conversation, page.entries);
    const items = buildItems(page.entries, { ...this.context(thread, conversation, live), ...(before === undefined ? {} : { running: false }) });
    return { items, ...(page.more && page.entries[0] ? { older: `e${page.entries[0].id}` } : {}) };
  }

  /** A tool step's output (`Step.outputRef`), the text of the conversation's tool result entry `entry`; undefined when it is no such entry. */
  async stepOutput(id: ConversationId, entry: number): Promise<{ output: string } | undefined> {
    const { thread, conversation } = parseConversationId(id);
    const found = (await this.entries(thread, { conversation, before: entry + 1, limit: 1, lean: true })).entries[0];
    const message = found?.id === entry ? found.model?.[0] : undefined;
    return message?.role === "toolResult" ? { output: stepOutputOf(message) } : undefined;
  }

  // Live side

  /** Starts a watch of the conversation and answers its status. The app reads its items with `liveItems` at the moment it sends them. */
  async watch(id: ConversationId): Promise<{ status: RunStatus }> {
    let live = this.live.get(id);
    if (!live) {
      const { thread, conversation } = parseConversationId(id);
      const created: LiveConversation = {
        thread, conversation, recent: [], running: this.statusOfConversation(thread, conversation) === "working", runningTools: new Set(), watchers: 0,
        ready: Promise.resolve(),
      };
      created.ready = this.attach(id, created);
      this.live.set(id, created);
      live = created;
    }
    live.watchers += 1;
    await live.ready;
    const status = live.running ? "working" : this.statusOfConversation(live.thread, live.conversation);
    // The page that asked holds this status. When it is not the last one sent, the pages differ, so the next status goes to all of them.
    if (live.sent !== status) live.sent = undefined;
    return { status };
  }

  /**
   * A watched conversation's live items as they are now, numbered, for a page that starts to watch it or missed a change. When they
   * differ from the list the other watchers hold, as after a job's status moved with no entry, those get the change first.
   */
  liveItems(id: ConversationId): LiveList | undefined {
    const live = this.live.get(id);
    if (!live) return undefined;
    const { list, change } = this.liveList(live);
    if (change) this.events.items(id, list.items, change);
    return list;
  }

  async unwatch(id: ConversationId): Promise<void> {
    const live = this.live.get(id);
    if (!live) return;
    live.watchers -= 1;
    if (live.watchers > 0) return;
    this.live.delete(id);
    await live.stop?.().catch(() => undefined);
  }

  private async attach(id: ConversationId, live: LiveConversation): Promise<void> {
    await this.loadFirstEntry(live.thread, live.conversation);
    // A page, not only the newest turn, so a live quiet turn of a conversation that talks through send_message reads as one. It is read
    // through the read tails, so a watch of a conversation a server read before costs one one-entry read (tail-cache.ts).
    const page = await this.pageBefore(live.thread, live.conversation, undefined, this.firstSends.has(id) ? 1 : PAGE);
    const newest = page.entries.at(-1)?.id;
    if (newest !== undefined) {
      this.noteSends(live.thread, live.conversation, page.entries);
      const start = page.entries.findLastIndex(isInput);
      live.recent = start >= 0 ? page.entries.slice(start) : page.entries;
    }
    live.stop = await this.host.watch(live.thread, { conversation: live.conversation, ...(newest === undefined ? {} : { fromEntry: newest }) }, event => this.onEvent(id, live, event));
  }

  /**
   * Sends a watched conversation's status when it differs from the last one sent for it. pi-host sends a thread's watchers a status at each
   * wake it sets, a job's wake too, and each one went to every page: on 11-30 a page that watched nothing got 7,103 status events in a
   * minute from 16 threads, and 3,027 of 3,048 in a 25 s window said the status the page held, 22 a second for agent factory's work thread
   * (~/work/p466-mac-memory/socket-events/before-kinds-1.txt, before-dupes-1.txt). Each of them also had the app settle the thread's room
   * and build the sidebar. A run's start sends working and its end sends another status, so no start or end is dropped.
   */
  private sendStatus(id: ConversationId, live: LiveConversation, status: RunStatus): void {
    // A run that ended with a board.wake pending sleeps, as its list row says (`jobStatus`). An idle here left the page's row idle under the
    // list's sleeping, and each hello after held its bucket as changed (p486, test/server/wake-status-event.test.ts).
    if (status === "idle" && this.waitsOnWake(live.thread, live.conversation)) status = "sleeping";
    if (live.sent === status) return;
    live.sent = status;
    this.events.status(id, status);
  }

  private onEvent(id: ConversationId, live: LiveConversation, event: DurableEvent): void {
    if (this.stopped) return;
    if (event.type === "doc") {
      this.onDoc(live.thread, event.name, event.value);
      return;
    }
    if (event.type === "status") {
      if (live.conversation === 1) {
        this.heard.set(live.thread, { status: event.status, read: this.listReadsBegun });
        // The event came from the thread's box, so the box is linked.
        const status = statusOf(event.status, false);
        live.hostStatus = status;
        const running = status === "working";
        if (running !== live.running) {
          live.running = running;
          this.emitItems(id, live);
        }
        this.sendStatus(id, live, status);
      }
      return;
    }
    if (event.type !== "events" || event.conversation !== live.conversation) return;
    // No streaming: partial text never goes to the page. Items go out when an input, an answer with text or a send_message call lands,
    // and when a run starts (an empty live turn, drawn as typing dots) or ends. A work thread's turn also goes out with each step that
    // lands, so a page kept from the socket matches the next read: on 11-22 every refresh of a kept work thread while its agent worked
    // brought steps the socket never sent (work/p157-opens/kept-follow.mjs), and its turns were 1.2 to 7.7 KB with up to 18 steps. A job's
    // turn runs to hundreds of steps, so its steps still show with its next item.
    const steps = live.conversation === 1;
    let changed = false;
    for (const agentEvent of event.events as AgentEvent[]) {
      switch (agentEvent.type) {
        case "run_start":
          if (live.conversation !== 1) this.hearRun(id, live.thread, live.conversation, "running");
          if (!live.running) {
            live.running = true;
            changed = true;
            this.sendStatus(id, live, "working");
          }
          break;
        case "run_end":
          if (live.conversation !== 1) this.hearRun(id, live.thread, live.conversation, "idle");
          live.running = false;
          live.runningTools.clear();
          changed = true;
          this.sendStatus(id, live, this.runStatus(live.thread, live.conversation) === "sleeping" ? "sleeping" : "idle");
          break;
        case "message_end":
        case "entry_appended":
          if (this.addEntry(live, agentEvent.entry) && (steps || shows(agentEvent.entry))) changed = true;
          break;
        case "tool_execution_start":
          live.runningTools.add(agentEvent.toolCallId);
          break;
        case "tool_execution_end":
          live.runningTools.delete(agentEvent.toolCallId);
          if (this.addEntry(live, agentEvent.entry) && steps) changed = true;
          break;
        default:
          break;
      }
    }
    if (changed) this.emitItems(id, live);
  }

  private addEntry(live: LiveConversation, entry: EntryRecord | undefined): boolean {
    if (!entry || entry.conversationId !== live.conversation || live.recent.some(e => e.id === entry.id)) return false;
    if (isInput(entry) && live.recent.length && !live.running) live.recent = [];
    live.recent.push(entry);
    live.recent.sort((a, b) => a.id - b.id);
    if (live.recent.length > TURN_READ_CAP) live.recent = live.recent.slice(-TURN_READ_CAP);
    // The whole turn, so a speaking call's result, which says whether it went out, meets its call.
    this.noteSends(live.thread, live.conversation, live.recent, false);
    return true;
  }

  private emitItems(id: ConversationId, live: LiveConversation): void {
    const { list, change } = this.liveList(live);
    this.events.items(id, list.items, change);
  }

  /**
   * Builds a watched conversation's live items and numbers the list when it differs from the last one numbered. The change names both
   * numbers, so a page applies it only to the list it was made from (shared/item-delta.ts). A running turn is one item with every step
   * so far, and each step sent it whole: on 12-01 a socket that watched the 82 working conversations of live :5184 got 6,571 KB of
   * `items` in 5 minutes, 3,463 KB of it one work thread's list 72 times at up to 86 KB, for 18 new steps of 6.6 KB
   * (~/work/p466-mac-memory/p466-turn-steps/live-before.txt).
   */
  private liveList(live: LiveConversation): { list: LiveList; change?: ItemsDelta } {
    const items = buildItems(live.recent, this.context(live.thread, live.conversation, live));
    const shown = live.shown;
    const change = shown && itemsDelta(shown.items, items);
    if (shown && !change) return { list: shown };
    const list = live.shown = { rev: (this.lists += 1), items };
    return { list, ...(shown && change ? { change: { base: shown.rev, rev: list.rev, ...change } } : {}) };
  }
}

/**
 * Newest first. It answers -1, 0 or 1, never the difference: two times more than 12 days apart differ by more than a small integer holds,
 * so each such compare made a heap number, and sorting the 7,300 summaries made about 1.3 MB of them (158 MB in 120 s on live :5184 on 12-04).
 */
const newestFirst = (a: AgentSummary, b: AgentSummary): number => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);

/** Whether two JSON values are the same, compared in place: no JSON is written, so a summary built again costs no string. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  let fields = 0;
  for (const key in a) {
    if (!sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
    fields += 1;
  }
  for (const _ in b) fields -= 1;
  return fields === 0;
}

/**
 * `built` with each summary that holds the same as one in `before` replaced by that one, so its JSON (`jsonOf`), its conversation row
 * (`jobConversation`) and the compare's cache stay, and the new one dies young. A tree keeps its order, so most pairs sit at the same index.
 */
export function keepSame(before: readonly AgentSummary[] | undefined, built: AgentSummary[]): AgentSummary[] {
  if (!before?.length) return built;
  let byId: Map<string, AgentSummary> | undefined;
  for (let i = 0; i < built.length; i++) {
    const now = built[i]!;
    if (now === before[i]) continue;
    let was = before[i];
    if (was?.id !== now.id) was = (byId ??= new Map(before.map(s => [s.id, s]))).get(now.id);
    if (was && sameJson(was, now)) built[i] = was;
  }
  return built;
}

function firstSendScans(cache: FirstSendsCache | Record<string, FirstSendScan>): [string, FirstSendScan][] {
  if ("v" in cache && cache.v === FIRST_SENDS_VERSION) return Object.entries((cache as FirstSendsCache).scans);
  return Object.entries(cache as Record<string, FirstSendScan>).filter(([, scan]) => scan.first === undefined);
}

/** The summaries that differ from `cache`, the ids gone from it, and the next cache. */
/**
 * A job node's run status as its row reads it: a run that only waits for pi-pool, an account slot or its turn, sleeps, as a thread row
 * whose run waits does (pi-host `onlyWaits`), and every screen shows it Waiting. On 12-04 at 19:03Z 135 jobs on us-metal02 waited in
 * pi-pool's turn queue and each read working in GET /api/jobs and on the Agents page (p574).
 */
export function nodeStatus(node: Pick<TreeNode, "status" | "poolWaitSince">): ThreadStatus {
  return node.status === "running" && node.poolWaitSince !== undefined ? "sleeping" : node.status;
}

/** Whether a tree holds a running or retrying conversation, kept per node list, which a list read keeps while the tree is the same. */
const liveKept = new WeakMap<readonly TreeNode[], boolean>();
function liveNodes(nodes: readonly TreeNode[]): boolean {
  let live = liveKept.get(nodes);
  if (live === undefined) liveKept.set(nodes, live = nodes.some(n => n.retrying || n.status === "running"));
  return live;
}

/** Whether two rows of a thread list, or two tree nodes, carry the same fields, each a string, number, boolean or null. */
function sameRow<T extends DurableThread | TreeNode>(a: T, b: T): boolean {
  // Counted in place: two Object.keys arrays for each of 5,300 rows of each 2 s list read were 0.6 MB a second on live on 11-29.
  let fields = 0;
  for (const key in a) {
    if (a[key] !== b[key]) return false;
    fields += 1;
  }
  for (const _ in b) fields -= 1;
  return fields === 0;
}

/**
 * Whether two reads of a tree hold the same nodes. A JSON compare of both took most of a list read's own CPU on 11-24, since each read
 * reads again the tree of every running thread, and agent factory's work thread holds over 400 jobs.
 */
function sameNodes(a: readonly TreeNode[], b: readonly TreeNode[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameRow(a[i]!, b[i]!)) return false;
  return true;
}

/** Each job summary's conversation row (`Threads.jobRow`). */
const jobRows = new WeakMap<AgentSummary, ConversationSummary>();

/** A summary's JSON, kept with the summary object: a thread list read sends what changed and writes JSON only for the summaries it built again. */
const jsonKept = new WeakMap<object, string>();
export function jsonOf(value: object): string {
  let text = jsonKept.get(value);
  if (text === undefined) jsonKept.set(value, text = JSON.stringify(value));
  return text;
}

/**
 * The rows of `threads` that changed since `cache` took them, and the ids of those gone, with `cache` set to the rows now. A thread list read
 * compares the threads whose summaries were built again only: comparing every job and conversation row took about 30 ms of each 2 s read on
 * 11-24.
 */
function diffThreads<T extends { id: string }>(cache: Map<string, Map<string, string>>, threads: Iterable<string>, rowsOf: (thread: string) => T[], time?: TimeOnly<T>, host?: T[]): { changed: T[]; removed: string[] } {
  const changed: T[] = [];
  const removed: string[] = [];
  for (const thread of threads) {
    const before = cache.get(thread);
    const next = new Map<string, string>();
    let same = before?.size;
    for (const row of rowsOf(thread)) {
      const text = jsonOf(row);
      next.set(row.id, text);
      const was = before?.get(row.id);
      if (was === text) continue;
      same = undefined;
      (time && onlyTimeMoved(was, text, row, time.field) ? time.rows : host && onlyHostMoved(was, text, row) ? host : changed).push(row);
    }
    // A thread whose rows all read the same keeps its map, so the new one dies young instead of in the old space.
    if (same !== undefined && same === next.size) continue;
    for (const id of before?.keys() ?? []) if (!next.has(id)) removed.push(id);
    if (next.size) cache.set(thread, next);
    else cache.delete(thread);
  }
  return { changed, removed };
}

/**
 * Where a diff puts the rows whose `field`, a time, alone differs from the row the cache holds, in place of `changed`. On 12-01 those
 * were 1,433 of the 1,858 agent, job and conversation rows a list read sent in 120 s on live :5184, since a running job carries its
 * thread's time (`jobTime`).
 */
type TimeOnly<T> = { field: "updatedAt" | "lastActivityAt"; rows: T[] };

/**
 * Whether `row`, whose JSON is `now`, is the row `was` is the JSON of with another `field` and no other change: the row with the old
 * time gives the old text. A time keeps its 13 digits, so texts of two lengths are no such pair, which spares most other rows the parse.
 */
function onlyTimeMoved(was: string | undefined, now: string, row: object, field: TimeOnly<unknown>["field"]): boolean {
  if (was === undefined || was.length !== now.length) return false;
  const before = (JSON.parse(was) as Record<string, unknown>)[field];
  return typeof before === "number" && JSON.stringify({ ...row, [field]: before }) === was;
}

/** Whether `row`, whose JSON is `now`, differs from the row `was` is the JSON of in its box's link alone (`hostState`, `hostSeenAt`). */
function onlyHostMoved(was: string | undefined, now: string, row: object): boolean {
  if (was === undefined || (!was.includes('"hostState"') && !now.includes('"hostState"'))) return false;
  const { hostState: _was, hostSeenAt: _wasSeen, ...before } = JSON.parse(was) as Record<string, unknown>;
  const { hostState: _now, hostSeenAt: _nowSeen, ...after } = row as Record<string, unknown>;
  return JSON.stringify(before) === JSON.stringify(after);
}

/** Whether two reads of a box's link give its rows the same fields: the same state, and for an away box the same last answer. */
function sameLink(a: LinkState | undefined, b: LinkState | undefined): boolean {
  return a?.state === b?.state && (a?.state !== "away" || a.since === b?.since);
}

function diff(cache: ReadonlyMap<AgentId, string>, list: AgentSummary[], moved?: AgentSummary[], host?: AgentSummary[]): { changed: AgentSummary[]; removed: AgentId[]; cache: Map<AgentId, string> } {
  const next = new Map(list.map(a => [a.id, jsonOf(a)]));
  const changed = list.filter(a => {
    const [was, now] = [cache.get(a.id), next.get(a.id)!];
    if (was === now) return false;
    if (moved && onlyTimeMoved(was, now, a, "updatedAt")) moved.push(a);
    else if (host && onlyHostMoved(was, now, a)) host.push(a);
    else return true;
    return false;
  });
  return { changed, removed: [...cache.keys()].filter(id => !next.has(id)), cache: next };
}

/** An entry the page sees at once: an input, an answer with text, or a tell_owner or send_message call, whose message shows the moment it is sent. */
export function shows(entry: EntryRecord): boolean {
  if (isInput(entry)) return true;
  const message = entry.model?.[0];
  if (message?.role !== "assistant") return false;
  return typeof message.content === "string"
    ? !!message.content.trim()
    : message.content.some(b => (b.type === "text" && b.text.trim()) || speaks(b));
}
