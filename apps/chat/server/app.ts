/**
 * Wires the host seam, the chat server's store and the services, and holds the one live hub every page connects to over /api/live.
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { StopTimes } from "./stop-times.ts";
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { watchAbout } from "./about.ts";
import type {
  AgentHostList, AgentId, AgentSummary, ConversationHeader, ConversationId, Delivery, ConversationPatch, ConversationSummary, ImageRef, Item, LiveCommand, LiveEvent, Me, ModelCatalog, ModelInfo, OpenedPage, ProjectList, Reaction, ReadPoint, Room, RunStatus, SendRequest, SendResult, Sidebar, ThinkingLevel,
  TimelinePage, WaitingAgent,
} from "../web/src/lib/api/types.ts";
import type { AllowedModel } from "../../../config/allowed-models.ts";
import type { FeedRow } from "../../../components/prime-relay/agents/protocol.ts";
import { AgentFolders, agentFolderDir, diskFiles, type BoxFiles } from "./agent-folder.ts";
import { ownFolder, ownLedgerPath } from "../../../packages/pi-host/src/durable/own-ledger.ts";
import { piThreadHeader } from "../../../packages/pi-rlm/src/core/bus/header.ts";
import { COPY_STATE_FILE, FolderCopies } from "./folder-copy.ts";
import { BoxPrivateTools } from "./box-private-tools.ts";
import { AgentStore, type AgentRecord, type MemberChange, type RoomDelivery, type RoomId, type RoomPost, type WakeOn } from "./agent-store.ts";
import { Agents, isGroupRoomId, isRoomId } from "./agents.ts";
import type { Caller } from "./caller-thread.ts";
import { Boards } from "./boards.ts";
import { AREA_REVIEW_NAME, areaReviewDuty } from "./common-duties.ts";
import { MIN_BYTES } from "./compress.ts";
import { CHANNEL_COPY_LIKE, GroupRooms, roomLabel } from "./group-rooms.ts";
import { assertEditable, deleteNotice, deliveriesOf, editNotice } from "./post-edits.ts";
import { editHold } from "../../../packages/pi-host/src/durable/long-edit.ts";
import { ForMe, parseItemId } from "./for-me.ts";
import { Later } from "./later.ts";
import { LATER, LaterFiles, LaterRows } from "./later-db.ts";
import { FolderWakes, WAKES, WakeRows } from "./wakes-db.ts";
import { DUTIES, DutyFiles, DutyJsonFiles } from "./duties-db.ts";
import { BOARD_WRITES, BoardWrites, BoardWritesFile } from "./board-writes-db.ts";
import { LaterDue } from "./later-due.ts";
import { answers, nextMorning } from "./keep-unread.ts";
import { AgentLater } from "./later-agents.ts";
import type { ForMeItem, ForMeList, ForMeStatus, LaterItem } from "../web/src/lib/api/types.ts";
import type { ConversationPrefs, PrefsPatch } from "../web/src/lib/api/types.ts";
import type { SavedLayout } from "../web/src/lib/api/types.ts";
import { DEFAULT_MODEL, DEFAULT_THINKING, type Config } from "./config.ts";
import { MultiHost } from "./host/multi-host.ts";
import { type DurableThread, type Host, type Submitted } from "./host/types.ts";
import { Outbox, type OutboxRow } from "./outbox.ts";
import { DbOutboxLog, JsonOutboxLog, OUTBOX } from "./outbox-db.ts";
import { boxCwd, projectCwd, projectList, usualProject } from "./projects.ts";
import { agentPost, react, ReactionError, reactionInput, reactionList, reactionsOf, reactionText } from "./reactions.ts";
import { searchReach } from "./test-reach.ts";
import { harnessGlobalRefusal, isHarnessGlobal, ledgerRefusal, OWN_TMP } from "../../../packages/pi-host/src/durable/fence.ts";
import { parseRefuseHosts } from "../../../packages/pi-host/src/durable/fence-net.ts";
import { CHECKOUT_ROOTS, copyRefusal, keptPath, type Overlay, parseOverlays } from "../../../packages/pi-host/src/durable/fence.ts";
import { doneInput, markDone, threadRootOf } from "./thread-done.ts";
import { markPin, pinInput, pinnedPosts } from "./pins.ts";
import { forwardInput, forwardOf } from "./forward.ts";
import type { ForwardedPost } from "../web/src/lib/api/types.ts";
import { Rooms, type SpeakAnswer } from "./rooms.ts";
import { movedNote, movedPosts, readMoved } from "./moved.ts";
import { applyPrefs, withPrefs } from "./sidebar-prefs.ts";
import { noSidebarChange, sidebarRows } from "../web/src/lib/api/shared/sidebar-rows.ts";
import type { ItemsDelta } from "../web/src/lib/api/shared/item-delta.ts";
import { rowTimes } from "../web/src/lib/api/shared/row-times.ts";
import type { BoxLinks } from "../web/src/lib/api/shared/host-links.ts";
import { parseLayout } from "../web/src/lib/api/shared/sidebar-layout.ts";
import { answerTag } from "../web/src/lib/api/shared/answer-tag.ts";
import { eventMark, type EventsSent } from "../web/src/lib/api/shared/event-marks.ts";
import { parseMark, PARTIAL_LISTS, type PartialList } from "../web/src/lib/api/shared/hello-buckets.ts";
import {
  ENTRY_PARAM, ENTRY_PARTS, HELLO_PARTS, PART_PARAM, parseEntries, partDelta, partDigest, type HelloPart, type PartDelta,
} from "../web/src/lib/api/shared/hello-parts.ts";
import type { HeapSampler } from "./heap-report.ts";
import { bucketItems, firstCut, helloConversations, helloJobs, helloLists, JOB_HELLO_WINDOW_MS, seenRows, type HelloBase, type HelloLists } from "./hello-lists.ts";
import { ROW_MARKS, RowMarks } from "./row-marks.ts";
import { type ClientVia, viaOf } from "./request-log.ts";
import { PageEvents } from "./page-events.ts";
import { boardDelta, boardKey, boardStep, parseBoardsParam } from "../web/src/lib/api/shared/board-delta.ts";
import { openNotes, openNotesDelta } from "../web/src/lib/api/shared/board-notes.ts";
import type { ChatBoard } from "../web/src/lib/api/shared/types.ts";
import { OwnerSettingsStore } from "./owner-settings.ts";
import { ownerPatch } from "./owner-patch.ts";
import { Unfurler } from "./unfurl.ts";
import { fixtureUnfurler } from "./fixture/link-site.ts";
import { POST_KINDS, postHas, Search } from "./search.ts";
import { likeRegex, postDocId, SEARCH_DOC_VERSION, SearchEngine, SqliteEntries, type EntrySource, type PostDoc, type SearchLayout } from "./search-engine.ts";
import { STORE_FULL_PULL_MS, StoreUsage, storeReader, type UsageSums } from "./usage-store.ts";
import { UsageAnswers } from "./usage-answers.ts";
import { Meili, startOwnMeili, type OwnMeili } from "./meili.ts";
import type { FixtureHost } from "./host/fixture.ts";
import { drained } from "./disk.ts";
import { ChatDb } from "./chat-db.ts";
import { JsonMove, returnDropped, type JsonKind } from "./json-move.ts";
import { CACHE_KIND, HOST_ROUTES_KIND, KeptJson } from "./kept-json.ts";
import { ChatRecords, docKind, type DocSpec } from "./chat-records.ts";
import { AGENTS, CHANNELS, FOR_ME, ROOMS, STATE } from "./record-kinds.ts";
import { POSTS } from "./post-log.ts";
import { readJson, Store, threadMarks, writeJson } from "./store.ts";
import { modelRef, OWNER, parseConversationId, Threads, yieldLoop, type ItemsSplit, type MovedRows } from "./threads.ts";
import { TurnWaits, type KeptWaits } from "./turn-waits.ts";
import { QueueWatch, waitingPlace } from "./queue.ts";
import { webEntry } from "./web-entry.ts";
import { isImage, isModelImage, uploadExtension, withFileNotes } from "./files.ts";
import { namedImages, type PostImages } from "./post-images.ts";
import { copyState, localImagePaths, useBoxCopies, writePart, type LocalImageState } from "./box-images.ts";
import { hasSignature, LocalImageError, localImageFile, MAX_LOCAL_IMAGE_BYTES, useOwnTmp } from "./local-image.ts";
import { fileImageSize, imageSize, withSize } from "./image-size.ts";
import { askNoticeOf, noticeOf, noticeReason } from "./notices.ts";
import { readDropped, SpentTests } from "./spent-tests.ts";

/** An image as a page from before 11-03 15:01Z sends it: its base64 bytes inline (see `App.uploaded`). */
type LegacyImage = { data: string; mimeType: string };

/** A model the pickers offer, which must be one of config/allowed-models.ts (owner rule c185: the newest model of each tier only). */
function offered(key: AllowedModel, label: string, family: string, levels: ThinkingLevel[]): ModelInfo {
  const [provider, id] = key.split("/") as [string, string];
  return { provider, id, label, family, levels };
}

export const MODELS: ModelCatalog = {
  models: [
    offered("anthropic/claude-opus-5-5", "Opus 5.5", "claude", ["off", "low", "medium", "high", "xhigh"]),
    offered("anthropic/claude-sonnet-5-5", "Sonnet 5.5", "claude", ["off", "low", "medium", "high"]),
    offered("anthropic/claude-fable-5-2", "Fable 5.2", "claude", ["off", "low", "medium", "high", "xhigh"]),
    offered("openai-codex/gpt-6.2-sol", "GPT-6.2 sol", "gpt", ["low", "medium", "high", "xhigh"]),
    offered("openai-codex/gpt-6-luna", "GPT-6 luna", "gpt", ["low", "medium", "high", "xhigh"]),
  ],
  default: { model: DEFAULT_MODEL, thinkingLevel: DEFAULT_THINKING },
};

/** The watch prefix of an agent's For list: `for:<agent id>`. */
const FOR_ME_WATCH = "for:";

/** The watch of a page that shows walks' test-room posts in Saved, as `#/c/saved?test=1` does; it gets their `later` events. */
const LATER_TEST_WATCH = "later:test";

/** The cache of the model account waits a server knew, which the next one starts with (turn-waits.ts `KeptWaits`). */
const TURN_WAITS_CACHE = "turn-waits";

/** How long a call through this box's own relay waits for its first hello after a start, PiHost's wait for a pi-host restart (RESTART_WAIT_MS in host/pi-host.ts). */
const OWN_RELAY_WAIT_MS = 30_000;
/**
 * How recent another box's last answer must be for a start to read its link up until its relay's first hello (relay-host.ts `presumeUp`),
 * when the server before read the link up as it stopped (`wasUpWithin`).
 * A box that is up saves its last answer once a minute (relay-host.ts CONTACT_SAVE_MS) and the old server saves it again as it stops, so a
 * box that was up at the hand-over answered within this. Before, the Mac's link read away from the start until its hello, and the next
 * server's first hellos sent every job of the Mac's agents away: 52 jobs buckets at each of two releases on 12-01 at 14:03Z and 14:15Z,
 * 0.84 to 0.87 MB to a page that held them up (~/work/p486-hello/rig5.jsonl).
 */
const RECENT_CONTACT_MS = 120_000;
/**
 * How long such a box's link reads up with no hello. Its calls are not held, so a box that went away meanwhile stalls no thread list read;
 * a link with no answer reads away after the same wait as the relay's liveness ping (relay-host.ts LIVENESS_MS).
 */
const PRESUME_UP_MS = 15_000;

/** `watching` maps each conversation a page watches to the thread conversations that watch holds open. */
/** `boards` is the `boardKey` of each board the page holds, as its socket's `boards=` named it and each board event since left it. */
type Client = {
  socket: WebSocket; watching: Map<ConversationId, ConversationId[]>; req: IncomingMessage | undefined; boards: Map<string, string>;
  /** The socket asked for a sidebar change as its rows (`/api/live?sidebar=rows`). A page loaded before 11-30 reads only whole sidebars. */
  rows: boolean;
  /** The socket asked for the rows whose time alone moved as their ids (`/api/live?times=ids`). A page loaded before 12-01 reads only whole rows. */
  times: boolean;
  /** The socket asked for each box's link as one `hosts` event (`/api/live?hosts=boxes`), in place of the rows whose link alone changed. */
  hosts?: true;
  /** Its hello went, so it holds the sidebar every page holds (`App.sidebarNow`). */
  greeted?: true;
  /**
   * Sends the hello of a socket that asked to say first that it opened (`/api/live?greet=ask`), at its `greet` command. A page drops a
   * try that has not opened in 2 to 4 s (web live.svelte.ts `tryOpen`), and the server sent each such try a hello it never read: his
   * hidden page nzkyiycu opened 6 sockets in 26 s at 06:34:48Z 12-03, each with a hello of 166 to 264 KB, about 1.4 MB.
   */
  greet?: () => void;
  /**
   * The socket asked for a change of a thread's live items as what changed (`/api/live?items=delta`). A page loaded before 12-01 reads
   * only whole items.
   */
  deltas?: true;
};

/**
 * Runs a GET route for a page over its live socket (`LiveCommand` read), as http.ts answers it over HTTP; http.ts `serve` sets it. A
 * page reads its open panels this way when its socket opens again, since its HTTP connection may still wait in TCP's retries after a cut:
 * in the wake walk on 11-22 (~/work/p209-wake/after4) the panels' HTTP reads at the open took 4.7 s behind a read the cut had caught.
 */
export type SocketRead = (path: string, req: IncomingMessage | undefined) => Promise<{ status: number; value?: unknown; error?: string }>;

/**
 * How long an agent message's answer waits for the target box's pi-host to take it before it answers `queued` (`agentMessageAsAgent`).
 * pi-host's call to this server gives up after 15 s (chat-app.ts), and a submit through a link that closes under it can wait 30 s for the
 * link to come back (relay-host.ts `RECONNECT_WAIT_MS`).
 */
const AGENT_MESSAGE_ANSWER_MS = 10_000;

/** One agent message the outbox still keeps for a thread on another box (`App.agentMessagesWaiting`). */
export interface WaitingAgentMessage {
  requestId: string;
  from: string;
  to: string;
  name: string;
  box: string;
  at: number;
  away: boolean;
  upSince?: number;
  text: string;
}

/** The usage store `APPS_CHAT_USAGE_STORE` names, keeping its snapshot in the data dir; undefined when it names none. */
export function storeUsageOf(config: Config, log: (line: string) => void): StoreUsage | undefined {
  return config.usageStore
    ? new StoreUsage(storeReader(config.usageStore), config.usageStore.table, log, Date.now, STORE_FULL_PULL_MS, join(config.dataDir, "usage-sums.json"))
    : undefined;
}

export class App {
  /** chat.sqlite, which holds each kind of record moved out of the JSON files (chat-db.ts), and those moves by kind (json-move.ts). */
  readonly chatDb: ChatDb;
  readonly moves = new Map<string, JsonMove>();
  /** The JSON documents of Store, AgentStore and ForMe, kept as rows of chat.sqlite for each kind `config.dbKinds` names (chat-records.ts). */
  readonly records: ChatRecords;
  readonly store: Store;
  readonly agentStore: AgentStore;
  readonly agents: Agents;
  readonly rooms: Rooms;
  readonly threads: Threads;
  /** Channels and Solo rooms. */
  readonly groups: GroupRooms;
  /** Drops the walk test agents archived over `SPENT_TEST_MS` ago, a minute after the loops start and then hourly. */
  readonly spentTests: SpentTests;
  readonly boards: Boards;
  readonly search: Search;
  readonly queues: QueueWatch;
  /** Which agents' turns wait for a model account, read at each thread list read (`followWaits`). */
  readonly turnWaits: TurnWaits;
  readonly searchEngine: SearchEngine;
  private searchStop: () => void = () => {};
  /** The process's heap sampler, which main.ts starts before anything else allocates (heap-report.ts); GET /api/debug/heap reads it. */
  heapSampler?: HeapSampler;
  /** api/usage's sums: the usage store's, kept in memory, or the fixture's own. */
  readonly usage: UsageSums;
  private readonly storeUsage?: StoreUsage;
  /** api/usage's answers, kept between changes of the sums (server/usage-answers.ts). */
  readonly usageAnswers: UsageAnswers;
  readonly outbox: Outbox;
  /** The boxes agents run on, when the host is a `MultiHost` (server/host/multi-host.ts); a fixture or test host has one box. */
  readonly routing?: MultiHost;
  /** Each agent's folder, on this box's disk or through its box's relay. */
  readonly folders: AgentFolders;
  /** The copies of agents' folders on other boxes than their own, and the rounds that keep them equal (folder-copy.ts). */
  readonly copies: FolderCopies;
  /** Each agent's For list and its completed marks (for-me.ts). */
  readonly forMe: ForMe;
  /** Save for later: each principal's saved room posts (later.ts). */
  readonly later: Later;
  /** Remind me: the one timer that fires the owner's due reminders (later-due.ts). */
  readonly laterDue: LaterDue<LaterItem>;
  /** The agents' side of Save for later and Remind me: their tools' answers and their reminders' wakes (later-agents.ts). */
  readonly agentLater: AgentLater;
  /** The owner's status, notification setting and recent searches, shared by every browser (owner-settings.ts). */
  readonly ownerSettings: OwnerSettingsStore;
  private readonly clients = new Set<Client>();
  private sidebarTimer?: NodeJS.Timeout;
  /** Stops About's reads of each relay box on its link up and each hour (about.ts `watchAbout`). */
  private aboutStop?: () => void;
  /** The sidebar every page holds since its hello: the one the last hello or sidebar event left it with (`sidebarNow`). */
  private sidebarHeld?: Sidebar;
  /** How many sidebars were asked for to send, and which of them read the For you count the held one carries. */
  private readonly sidebarAsks = { count: 0, held: 0 };
  /** Each DM room's summary as last sent, so a room event goes out only when its row changed. */
  private roomCache = new Map<string, string>();
  /** The `ensureComms` pass going now, and the one queued behind it, so passes run one at a time. */
  private commsRun?: Promise<void>;
  private commsNext?: Promise<void>;
  /** The `<agent>/<room>` pairs whose last comm thread try failed, so a failure logs once until it heals. */
  private readonly commFailed = new Set<string>();
  /** The edit texts each thread's edit was held for (`editHold`), so the same text sent again edits the post (c98). */
  private readonly heldEdits = new Map<string, Set<string>>();
  /**
   * The socket compresses each frame over one packet (permessage-deflate). On 11-20 the hello frame was 742 KB of JSON, sent on every connect
   * to the owner 197 ms away; zlib level 3 made it 88 KB in 4.7 ms on us-metal02 (min of 30), against 80 KB in 14.1 ms at the default level 6.
   */
  readonly wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: MIN_BYTES, zlibDeflateOptions: { level: 3 } } });
  /** Slack-style link previews of the web links posts hold (unfurl.ts); the fixture's also read its own web site (fixture/link-site.ts). */
  readonly unfurl: Unfurler;

  /**
   * What the state read spent per part, such as "chat.sqlite 12 ms (1 on CPU), agents and rooms 400 ms (180 on CPU)", which main.ts puts
   * beside the state read on the start line. On 11-30 the state read took 1.3 s at a hand-over, while the port waited on it, and no line
   * said where; at box load 200 a part's wall time on the start rig swung 5 times between runs, so each part also gives its loop CPU.
   */
  readParts = "";

  /** `early.storeUsage` is the usage store a successor made and `prepare`d before the server it follows stopped (main.ts). */
  constructor(readonly config: Config, readonly host: Host, readonly log: (line: string) => void = line => console.log(line), early: { storeUsage?: StoreUsage } = {}) {
    const parts: string[] = [];
    let partAt = performance.now();
    let partCpu = process.threadCpuUsage();
    const part = (name: string) => {
      const now = performance.now();
      const cpu = process.threadCpuUsage(partCpu);
      parts.push(`${name} ${Math.round(now - partAt)} ms (${Math.round((cpu.user + cpu.system) / 1000)} on CPU)`);
      partAt = now;
      partCpu = process.threadCpuUsage();
    };
    this.unfurl = config.fixture ? fixtureUnfurler() : new Unfurler();
    this.chatDb = new ChatDb(join(config.dataDir, "chat.sqlite"), { log });
    part("chat.sqlite");
    // A kind a server moved that APPS_CHAT_DB_KINDS no longer names, a rollback by kind, goes back to its files before any store reads them.
    const kinds: JsonKind[] = [AGENTS, ROOMS, STATE, FOR_ME].map(spec => docKind(spec as unknown as DocSpec<object>));
    kinds.push(CHANNELS, POSTS, CACHE_KIND, HOST_ROUTES_KIND, WAKES, LATER, DUTIES, BOARD_WRITES, OUTBOX);
    returnDropped(this.chatDb, config.dataDir, kinds, config.dbKinds ?? [], log);
    this.records = new ChatRecords(this.chatDb, config.dataDir, kind => this.move(kind), config.dbKinds ?? []);
    if (this.records.inDb(CHANNELS.kind)) this.records.move(CHANNELS);
    this.store = new Store(config.dataDir, this.records);
    if (config.dbKinds?.includes(CACHE_KIND.kind)) this.store.caches = new KeptJson(this.chatDb, CACHE_KIND, kind => this.move(kind));
    part("state and caches");
    // The row marks the server before kept at its stop, so a page's mark of it still holds here (row-marks.ts `from`).
    this.marksFile = join(config.dataDir, ROW_MARKS);
    this.marks = RowMarks.from(this.store.caches ? this.store.caches.read(ROW_MARKS) : readJson<unknown>(this.marksFile, null), this.sent.boot);
    this.ownerSettings = new OwnerSettingsStore(this.store, settings => this.broadcast({ type: "owner_settings", settings }));
    mkdirSync(this.store.imagePath(""), { recursive: true });
    useBoxCopies(join(config.dataDir, "box-images"));
    this.agentStore = new AgentStore(config.dataDir, this.records);
    readDropped(this.store, this.agentStore);
    part("agents and rooms");
    this.agents = new Agents(this.agentStore, this.store, host, config, log);
    useOwnTmp(author => this.ownTmp(author));
    part("agent records");
    const routing = host instanceof MultiHost ? host : undefined;
    this.routing = routing;
    if (routing) {
      if (config.dbKinds?.includes(HOST_ROUTES_KIND.kind)) routing.keep(new KeptJson(this.chatDb, HOST_ROUTES_KIND, kind => this.move(kind)));
      for (const relay of routing.relays()) if (this.store.caches) relay.kept = this.store.caches;
      routing.agentHost = thread => this.agents.record(thread)?.host;
      routing.dropped = thread => this.agentStore.droppedThreads.has(thread);
      this.agents.link = box => routing.link(box);
    }
    const disk = diskFiles();
    this.copies = new FolderCopies({
      agentsDir: box => (box === config.box ? config.agentsDir : routing?.info(box)?.agentsDir),
      homeAgentsDir: record => this.agents.agentsDirOf(record),
      files: box => (box === config.box ? disk : this.boxFiles(box)),
      up: box => box === config.box || routing?.link(box).state === "up",
      agents: () => (routing ? this.agents.list() : []),
      boxes: record => this.copyBoxes(record),
      spentTests: () => (routing ? this.agents.spentTests().map(agent => ({ agent, boxes: [agent.host, ...this.copyBoxes(agent)].filter(box => box !== config.box) })).filter(spent => spent.boxes.length) : []),
      log,
    });
    this.folders = new AgentFolders(record => {
      if (!routing || record.host === config.box) return { agentsDir: this.agents.agentsDirOf(record) };
      // While the agent's box is away, this box's copy of its folder answers reads and takes writes, once a round has matched it with the
      // agent's box. The first round after the box is back carries the writes over. Until 11-30 every folder route answered "mac is offline".
      const link = routing.link(record.host);
      if (link.state === "away" && existsSync(join(config.agentsDir, record.slug, COPY_STATE_FILE))) return { agentsDir: config.agentsDir, standIn: { box: record.host, since: link.since } };
      return { agentsDir: this.agents.agentsDirOf(record), files: this.boxFiles(record.host) };
    }, record => this.copies.syncAgent(record));
    if (routing) {
      this.agents.threadBox = thread => routing.boxOf(thread);
      this.agents.copyDir = (record, box) => this.copies.dir(record, box);
      this.agents.copyReady = (record, box) => this.copies.sync(record, box);
    }
    this.forMe = new ForMe({ store: this.agentStore, item: (row, post) => (row.kind === "dm" ? this.rooms.item(post) : this.groups.item(row, post)) });
    const wakeDir = join(config.dataDir, "wakes");
    const wakes = config.dbKinds?.includes(WAKES.kind) ? new WakeRows(this.chatDb, this.move(WAKES), wakeDir, log) : new FolderWakes(wakeDir);
    this.later = new Later({
      store: this.agentStore, principal: id => this.threads.principal(id),
      lists: config.dbKinds?.includes(LATER.kind) ? new LaterRows(this.chatDb, this.move(LATER)) : new LaterFiles(config.dataDir),
      item: (row, post) => (row.kind === "dm" ? this.rooms.item(post) : this.groups.item(row, post)),
    });
    this.later.onChange(({ by, item, removed }) => {
      const row = this.later.row(item);
      const event: LiveEvent = { type: "later", by, open: this.later.openCount(by), row, ...(removed ? { removed } : {}) };
      // A walk's save in a test room is on no owner list, so it goes only to the pages that show test-room posts in Saved.
      if (row.test) this.toWatchers(LATER_TEST_WATCH, event);
      else this.broadcast(event);
      const post = by === "owner" && item.room !== undefined ? this.agentStore.postsOf(item.room).find(p => p.id === item.post) : undefined;
      if (post && item.room !== undefined) this.emitPosts(item.room, [post]);
    });
    this.laterDue = new LaterDue({
      items: () => this.later.items("owner"),
      notified: (item, at) => (this.later.get("owner", item.id) ? this.later.update("owner", item.id, { notifiedAt: at }) : undefined),
      fire: item => {
        if (item.unread && item.room !== undefined) {
          try {
            this.roomUnreadFrom(item.room, item.post);
          } catch (error) {
            log(`later: ${item.id} kept unread, but its room or post is gone: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        const row = this.later.list("owner", "open", { test: true }).items.find(r => r.id === item.id);
        // A walk's reminder in a test room toasts and notifies only on the pages that have that room open, never in the owner's own windows.
        if (row?.test) this.toWatchers(row.room, { type: "later_due", row });
        else if (row) this.broadcast({ type: "later_due", row });
      },
      log,
    });
    this.later.onChange(({ by, item, removed }) => {
      if (by !== "owner") return;
      this.laterDue.arm();
      // Checking a Keep unread item off, archiving it or unsaving it handles the post, so its room stops reading unread from it.
      if (item.unread && item.room !== undefined && (removed || item.state !== "open") && this.store.state.reads[item.room]?.from === item.post) this.markRead(item.room);
    });
    const linkOf = routing ? (box: string) => routing.link(box).state : undefined;
    const fileNotes = (text: string, refs: readonly ImageRef[]) => withFileNotes(text, refs, config.box, ref => this.uploadPath(ref));
    part("for me, later and wakes");
    this.threads = new Threads(host, this.store, {
      agents: (changed, removed) => {
        for (const agent of changed) this.broadcast({ type: "agent", agent });
        for (const id of removed) this.broadcast({ type: "agent_removed", id });
        this.sidebarSoon();
      },
      jobList: (changed, removed) => {
        for (const job of changed) this.broadcast({ type: "job", job });
        for (const id of removed) this.broadcast({ type: "job_removed", id });
      },
      conversations: changed => this.conversationsChanged(changed),
      times: moved => this.rowsMoved(moved),
      hosts: boxes => this.hostsMoved(boxes),
      hostRows: moved => this.hostRowsMoved(moved),
      items: (conversation, items, change) => {
        if (change) this.itemsChanged(conversation, items, change);
        this.outbox.reconcile(conversation, items);
        // A watched DM watches the thread its feed reads too, so a new speaking call posts without waiting for the next thread list read.
        const comm = this.agents.ofComm(conversation);
        if (comm && isGroupRoomId(comm.room)) {
          void this.groups.feed(conversation);
          return;
        }
        const record = this.agents.ofWorkThread(conversation) ?? comm?.record;
        if (record) void this.rooms.feed(record);
      },
      status: (conversation, status) => {
        this.broadcast({ type: "status", conversation, status });
        // The room a comm or work thread belongs to works out its status from both, on the path each thread list read takes.
        const comm = this.agents.ofComm(conversation);
        if (comm && isGroupRoomId(comm.room)) this.groups.settle(comm.room);
        else {
          const record = this.agents.ofWorkThread(conversation) ?? comm?.record;
          if (record) this.rooms.settle(record);
        }
        // A run that works or ended may have left its wait for a model account, which the room's line says now and not at the next list read.
        if (status !== "sleeping" && this.turnWaits.ended(conversation)) this.sendWaits([conversation]);
        this.sidebarSoon();
      },
    }, config.box, log);
    this.threads.agentRecords = this.agents;
    this.turnWaits = new TurnWaits(
      this.store.cache<{ waits: KeptWaits }>(TURN_WAITS_CACHE, { waits: [] }).waits, waits => this.store.saveCache(TURN_WAITS_CACHE, { waits }),
    );
    part("threads");
    this.agents.createThread = (opts, claim) => this.threads.create(opts, claim);
    this.rooms = new Rooms({
      store: this.agentStore, state: this.store, host, threads: this.threads, agents: this.agents,
      events: {
        items: (room, items) => {
          this.toWatchers(room, { type: "items", conversation: room, items });
          this.forMeChanged();
        },
        status: (room, status) => this.roomStatus(room, status),
        changed: () => this.roomsChanged(),
        thread: (record, thread) => this.watchRoomThread(record.room, thread),
        submitted: (thread, result) => this.queues.follow(thread, result.ticket?.place ?? null),
      },
      uploaded: ref => this.uploaded(ref), readUpload: ref => this.readUpload(ref), fileNotes, log, ...(linkOf ? { linkOf } : {}),
      laterMark: post => this.later.mark("owner", post.room, post.id),
    });
    this.threads.roomSummaries = () => this.rooms.summaries(record => !this.agentStore.isTest(record.room));
    this.threads.testSendsOf = thread => this.rooms.testSendsOf(thread);
    this.threads.onRefresh = () => {
      this.followWaits();
      this.rooms.poll();
      this.groups.poll();
      this.sweepRefs();
      void this.ensureComms();
    };
    this.groups = new GroupRooms({
      store: this.agentStore, state: this.store, host, threads: this.threads, agents: this.agents,
      events: {
        items: (room, items) => {
          // The room's count of open threads goes with each change, since a post, a done mark or a delete may move it.
          const group = this.groups.row(room);
          this.toWatchers(room, { type: "items", conversation: room, items, ...(group ? { openThreads: this.groups.openCount(group) } : {}) });
          this.forMeChanged();
        },
        room: room => this.broadcast({ type: "room", room }),
        conversations: changed => this.conversationsChanged(changed),
        status: (room, status) => this.roomStatus(room, status),
        thread: (room, thread) => this.watchRoomThread(room, thread),
        submitted: (thread, result) => this.queues.follow(thread, result.ticket?.place ?? null),
      },
      uploaded: ref => this.uploaded(ref), readUpload: ref => this.readUpload(ref), fileNotes, log, ...(linkOf ? { linkOf } : {}),
      laterMark: post => this.later.mark("owner", post.room, post.id),
      agentLaterMark: (agent, post) => this.later.mark(agent, post.room, post.id),
    });
    this.threads.groupSummaries = () => this.groups.summaries(row => !this.agentStore.isTest(row.id));
    this.threads.roomsOf = agent => this.groups.memberRooms(agent).map(row => row.id);
    this.threads.pendingWakes = () => wakes.list().map(({ wake }) => wake.session);
    this.spentTests = new SpentTests({
      store: this.agentStore, state: this.store, threads: this.threads, log,
      forget: [
        drop => this.agents.forgetDropped(drop.records, drop.threads),
        drop => this.routing?.forget(drop.threads),
        drop => {
          this.rooms.forgetDropped(drop.agents, drop.rooms);
          this.groups.forgetDropped(drop.rooms, drop.threads);
        },
      ],
    });
    part("rooms, later and wakes");
    const inDb = (kind: JsonKind) => config.dbKinds?.includes(kind.kind) === true;
    this.boards = new Boards(host, this.store, this.threads, this.agents, {
      duties: inDb(DUTIES) ? new DutyFiles(this.chatDb, this.move(DUTIES)) : new DutyJsonFiles(config.dataDir),
      writes: inDb(BOARD_WRITES) ? new BoardWrites(this.chatDb, this.move(BOARD_WRITES)) : new BoardWritesFile(config.dataDir),
      wakes,
    }, {
      board: (chatId, board, awaitingGo, lists, before) => this.boardChanged(chatId, board, before, { awaitingGo, ...lists }),
      row: (chatId, row) => this.broadcast({ type: "board_row", chatId, row }),
      forYou: count => {
        this.broadcast({ type: "for_you", count });
        this.sidebarSoon();
      },
      asksDue: (items, at) => {
        for (const item of items) this.broadcast({ type: "notice", notice: askNoticeOf(item, at) });
      },
      duties: (chatId, duties) => this.broadcast({ type: "duties", chatId, duties }),
    }, log);
    this.boards.selfUrl = `http://127.0.0.1:${config.port}`;
    this.boards.helperChatPort = config.port;
    this.agentLater = new AgentLater({
      later: this.later, wakes, postsOf: room => this.agentStore.postsOf(room), principal: id => this.threads.principal(id),
      label: (record, room) => {
        const row = this.groups.row(room);
        const other = row || room === record.room ? undefined : this.agents.record(room);
        return row ? roomLabel(row) : room === record.room ? "DM" : other?.room === room ? `${other.name}'s DM` : room;
      },
      thread: (record, room) => (room === record.room ? this.agents.roomThread(record) : this.groups.row(room) ? record.comm?.[room] : undefined),
      record: id => this.agents.record(id), log,
    });
    this.later.onChange(({ item, removed }) => this.agentLater.syncWake(item, removed));
    this.boards.wakeHooks = { expand: text => this.agentLater.expand(text), delivered: text => this.agentLater.delivered(text) };
    // An agent's board op that takes an open ask off names the owner's answer by a message id that read_post takes, in any room it reads.
    this.boards.ownerPost = (thread, message) => {
      const { room, post } = this.agentMessage(thread, message, "chat_board", true);
      if (post.author !== "owner") throw new ReactionError(400, `${room}/p${post.seq} is not the owner's post; "answered" names his post or DM that answered the ask.`);
      return `${room}/p${post.seq}`;
    };
    if (routing) {
      // A check wake of a thread on another box runs its check there.
      this.boards.checkOn = thread => {
        const box = routing.boxOf(thread);
        const relay = box === config.box ? undefined : routing.relay(box);
        return relay ? (command, timeoutMs, owner, tags) => relay.check(command, timeoutMs, owner, tags) : undefined;
      };
      for (const relay of routing.relays()) relay.onFeed = row => this.feedRow(row);
      this.boards.whenBoxUp = (box, after) => routing.relay(box)?.upAfter(after) ?? Promise.resolve();
      // A duty run that could not reach a box reruns once the box said hello after it (`hostBackDue`), never on a link a restart presumes up.
      this.boards.boxLink = box => {
        const relay = routing.relay(box);
        return relay && (relay.answering() ? relay.state() : { state: "away", since: relay.state().since });
      };
      // pi-history on every other box reads the chat's private-tool-threads.json from its own disk (box-private-tools.ts).
      const privateTools = new BoxPrivateTools({
        boxes: () => routing.list().map(b => b.box).filter(box => box !== config.box),
        relay: box => routing.relay(box), up: box => routing.link(box).state === "up",
        text: () => this.agentStore.privateToolThreadsText(), log,
      });
      this.agentStore.onPrivateToolThreads = () => privateTools.changed();
      routing.onLink((box, link) => {
        // A box that is back takes the folder writes that waited for it in the copies, without waiting for the minute's round.
        if (link.state === "up") {
          this.agents.forgetWanted();
          void this.copies.all(box);
          void privateTools.send(box);
        }
        // The agents' hostState follows on the thread list read; deliveries that waited for the box go once it is back.
        // The box's thread list is read first, so an agent archived there meanwhile reads as archived before its waiting posts go.
        const refreshed = this.threads.refresh().catch(error => this.log(`thread refresh after ${box} went ${link.state} failed: ${String(error)}`));
        if (link.state === "up") {
          void refreshed.then(() => this.rooms.release(box)).catch(error => this.log(`rooms: release of ${box} failed: ${String(error)}`));
          void refreshed.then(() => this.groups.release(box)).catch(error => this.log(`group rooms: release of ${box} failed: ${String(error)}`));
        }
      });
    }
    this.threads.onDoc = (thread, name, value) => {
      if (name === "chat.board") this.boards.docChanged(thread, value);
    };
    part("boards");
    this.searchEngine = this.newSearchEngine(routing?.list()[0]!.host ?? host, routing);
    if (config.usageStore) {
      this.usage = this.storeUsage = early.storeUsage ?? storeUsageOf(config, log)!;
      // The snapshot is read while the server starts, since a restart's first api/usage call waited 1.2 s for it and the tail read on
      // 11-24. The store itself is read only for a reader (`StoreUsage.fresh`).
      void this.storeUsage.prepare();
    }
    else if (config.fixture && (host as Partial<UsageSums>).usage) this.usage = host as Host & UsageSums;
    else this.usage = { usage: () => Promise.reject(new Error("no usage store: APPS_CHAT_USAGE_STORE names none")) };
    this.usageAnswers = new UsageAnswers(this.usage, this.threads);
    this.search = new Search(this.threads, this.groups, this.searchEngine, room => this.agentStore.postsOf(room));
    if (routing) {
      this.search.boxes = () => routing.list().filter(b => b.box !== config.box).map(b => ({ box: b.box, link: () => routing.link(b.box) }));
    }
    this.search.testSends = () => this.rooms.allTestSends();
    this.search.saved = () => this.later.items("owner").flatMap(item => (item.state === "open" && !item.unread && item.room !== undefined ? [postDocId(item.room, item.post)] : []));
    // Search leaves out every comm thread and every thread of a walk's test agent.
    this.searchEngine.hiddenThreads = () => this.agentStore.hiddenThreads();
    // Search keeps the tool calls and tool output of every agent with `privateTools` out of each answer.
    this.searchEngine.privateThreads = () => this.agentStore.privateToolThreads().threads;
    this.agentStore.onPost = post => this.searchEngine.postChanged(postDocId(post.room, post.id), this.postDoc(post.room, post));
    // The drafts set a post's deliveries and fields in the same append, so the notice reads them after it settles.
    this.agentStore.onAppend = post => queueMicrotask(() => this.notice(post));
    this.queues = new QueueWatch(host, this.threads, (conversation, place) => {
      this.toWatchers(conversation, { type: "queue", conversation, place });
      const record = this.agents.ofWorkThread(conversation) ?? this.agents.ofComm(conversation)?.record;
      if (record && this.agents.roomThread(record) === conversation) this.toWatchers(record.room, { type: "queue", conversation: record.room, place });
    }, log);
    const outboxLog = config.dbKinds?.includes(OUTBOX.kind) ? new DbOutboxLog(this.chatDb, this.move(OUTBOX)) : new JsonOutboxLog(config.dataDir);
    this.outbox = new Outbox(outboxLog, {
      host,
      submitted: (row, result) => this.queues.follow(row.conversation, result.ticket?.place ?? null),
      refWritten: thread => this.agents.refWritten(thread),
      mentions: row => this.deliverMentions(row),
      changed: (conversation, items, removed) => this.toWatchers(conversation, { type: "items", conversation, items, ...(removed.length ? { removed } : {}) }),
      image: ref => this.readUpload(ref),
      fileNotes,
      ...(routing ? { whenBoxUp: (box: string, after: number) => routing.relay(box)?.upAfter(after) ?? Promise.resolve() } : {}),
      log,
    });
    this.boards.sends = this.outbox;
    this.wss.on("connection", (socket: WebSocket, req?: IncomingMessage) => this.connect(socket, req));
    part("search, usage and outbox");
    this.readParts = parts.join(", ");
  }

  /**
   * Starts the relays and the thread list, then the loops unless `loops` is false, when `startLoops` runs them later. Resolves with how long
   * each part took, which a hand-over's log names.
   */
  async start(options: { loops?: boolean } = {}): Promise<string> {
    const began = performance.now();
    // This box's own agents go through its relay too. Its calls wait for the relay's hello (`holdCalls`), so the server listens before it:
    // the start awaited the hello on 11-29, 45 to 643 ms of each hand-over while calls waited in the socket's queue. A start with no saved
    // thread list still waits for its first list read, which waits for the hello.
    const own = this.routing?.relays().find(relay => relay.name === this.config.box);
    own?.holdCalls(OWN_RELAY_WAIT_MS);
    for (const relay of this.routing?.relays() ?? []) if (relay !== own && relay.wasUpWithin(RECENT_CONTACT_MS)) relay.presumeUp(PRESUME_UP_MS);
    for (const relay of this.routing?.relays() ?? []) relay.start();
    const relayed = performance.now();
    await this.threads.start(this.config.fixture ? 1000 : 2000);
    const listed = performance.now();
    const loops = options.loops === false ? "loops after the listen" : `loops ${this.startLoops()} ms`;
    return `relays started ${Math.round(relayed - began)} ms, thread list ${Math.round(listed - relayed)} ms, ${loops}`;
  }

  /**
   * Starts the rooms' deliveries, the boards, the outbox, Later and usage, and returns how many ms that took. A send that comes before
   * this waits as "sending" in its room's log, and the rooms' start schedules every such post. At load 110 to 125 on 11-22 this took
   * 1,256 ms of a successor's 1,518 ms between the old server's stop and its listen, mostly the rooms' scan of every agent room's posts.
   */
  startLoops(): number {
    const began = performance.now();
    this.rooms.start();
    this.groups.start();
    this.boards.start();
    this.outbox.start();
    this.laterDue.arm();
    this.spentTests.start();
    this.usageAnswers.start();
    if (this.routing) this.copies.start();
    if (this.routing) this.aboutStop ??= watchAbout(this.routing, this.config.dataDir);
    // The index opens now; rows written during the hand-over are found in memory and go with the spaced send the last server's time sets.
    // A send here at each start was one more Meilisearch batch of 99 to 120 s at the 04:58Z and 05:38Z hand-overs of 12-05 (p581).
    if (this.config.meili) void this.searchEngine.start().then(() => this.searchEngine.scheduleRefresh()).catch(error => this.log(`search: ${String(error)}`));
    return Math.round(performance.now() - began);
  }

  /**
   * Opens the move of one kind of record into chat.sqlite: its new tables, then the import of each of its JSON files whose content the DB
   * has not seen (json-move.ts). A store calls it from the constructor, before the server serves.
   */
  move(kind: JsonKind): JsonMove {
    const move = new JsonMove(this.chatDb, this.config.dataDir, kind, { log: this.log });
    move.open();
    this.moves.set(kind.kind, move);
    return move;
  }

  /**
   * Stops the app's loops and writes its queue. A hand-over's old server passes `keepHost`: its pi-host client stays open for the reads it
   * still finishes after the stop (http.ts `passThrough`), and closes when the process exits.
   */
  async stop(options: { keepHost?: boolean } = {}): Promise<string> {
    const times = new StopTimes();
    // A hand-over's stop writes no usage snapshot: its successor read the last full read's before this stop (usage-store.ts `prepare`).
    this.rooms.stop();
    this.groups.stop();
    this.boards.stop();
    this.outbox.stop();
    this.laterDue.stop();
    this.spentTests.stop();
    this.copies.stop();
    this.queues.stop();
    clearTimeout(this.sidebarTimer);
    this.aboutStop?.();
    this.aboutStop = undefined;
    times.mark("loops");
    // The stop leaves a board put at work running. Its board stays in board-writes.json or chat.sqlite, which `drained` and `chatDb.written`
    // below write, and the next process puts it again, and its newerOnly keeps a later board when it lands after that put (boards.ts `putBoards`). On 11-23 a stop that waited
    // for it held a hand-over's calls up to 28.6 s behind puts held 35 s (~/work/pi-host-stalls/d-put-wait).
    // The host client closes first: a watch's unwatch sent to a pi-host that restarts beside the chat retried for 30 s, past systemd's
    // 20 s stop timeout, so restarting both services on 10-28 ended in a SIGKILL. pi-host drops a closed connection's watches itself.
    if (!options.keepHost) await this.host.close();
    times.mark("host");
    const watched = this.threads.stop();
    times.mark("threads", `${watched} watched conversations`);
    // The thread list's save and the marks' save run in two turns, so a call that came in the first waits for one of them. Run back to back
    // they held a hand-over's calls 500 to 1,325 ms on live on 12-05, while the old server ran outside the core scope. The marks and the
    // sockets' close stay in one turn, so no row event goes to a page after the marks the successor numbers on from.
    await yieldLoop();
    this.keepMarks();
    times.mark("row marks");
    for (const client of this.clients) client.socket.close();
    this.searchStop();
    this.storeUsage?.stop(!options.keepHost);
    this.usageAnswers.stop();
    this.records.flush();
    times.mark("records");
    // A hand-over's successor reads chat.sqlite, so only a stop of the unit writes the JSON exports (json-move.ts `dropExports`).
    const exports: string[] = [];
    if (options.keepHost) {
      const left = [...this.moves.values()].reduce((sum, move) => sum + move.dropExports(), 0);
      exports.push(`${left} left out`);
    } else {
      await Promise.all([...this.moves.values()].map(async move => {
        const began = performance.now();
        await move.flushExports();
        const ms = Math.round(performance.now() - began);
        if (ms >= 1) exports.push(`${move.kind.kind} ${ms} ms`);
      }));
    }
    times.mark("exports", exports.join(", "));
    await this.chatDb.written();
    times.mark("chat.sqlite");
    await drained();
    times.mark("files");
    return times.end();
  }

  /**
   * Search's one Meilisearch index: the Komodo container box-sieun-pi-meilisearch-1 when the config names it, else a Meilisearch of this server's own, started on the
   * first search. Entries come from pi-host's index.sqlite, or from the fixture host's threads.
   */
  private newSearchEngine(local: Host, routing: MultiHost | undefined): SearchEngine {
    const { config } = this;
    const fixture = (local as Partial<Pick<FixtureHost, "readIndex">>).readIndex ? (local as FixtureHost) : undefined;
    const sqlite = !fixture && config.durableIndex ? new SqliteEntries(config.box, config.durableIndex) : undefined;
    const ownSource: EntrySource = sqlite ?? {
      box: config.box, atSearch: true, up: () => true,
      read: cursor => (fixture ? fixture.readIndex(cursor) : { rows: [], cursor: "0", more: false }),
    };
    // Every other box's rows come through its relay into the same index.
    const others: EntrySource[] = (routing?.list() ?? []).flatMap(({ box }) => {
      const relay = box === config.box ? undefined : routing!.relay(box);
      return relay ? [{ box, atSearch: false, up: () => routing!.link(box).state === "up", read: (cursor: string | undefined) => relay.indexRead(cursor) }] : [];
    });
    let own: OwnMeili | undefined;
    let memory: Record<string, string> = {};
    let sentAt: number | undefined;
    const file = join(config.dataDir, "search", "meili.json");
    // With the cache kind in chat.sqlite, the cursor is a cache row under the file's name.
    const { caches } = this.store;
    if (config.meili) {
      // `cursor` is this box's cursor as the file kept it before other boxes were indexed too.
      type Saved = { v?: number; cursor?: string; cursors?: Record<string, string>; sent?: number };
      const saved = caches ? ((caches.read("search/meili.json") ?? {}) as Saved) : readJson<Saved>(file, {});
      if (saved.v === SEARCH_DOC_VERSION) {
        memory = saved.cursors ?? (saved.cursor === undefined ? {} : { [config.box]: saved.cursor });
        sentAt = saved.sent;
      }
    }
    const keepCursors = () => {
      if (!config.meili) return;
      const next = { v: SEARCH_DOC_VERSION, cursors: memory, ...(sentAt === undefined ? {} : { sent: sentAt }) };
      if (caches) void caches.write("search/meili.json", next);
      else writeJson(file, next);
    };
    const cursors = {
      get: (box: string) => memory[box],
      set: (box: string, next: string) => {
        memory = { ...memory, [box]: next };
        keepCursors();
      },
    };
    const sent = {
      get: () => sentAt,
      set: (at: number) => {
        sentAt = at;
        keepCursors();
      },
    };
    // The hidden threads Meilisearch holds flagged, kept for the next start; with the cursors, only for the Meilisearch that outlives the server.
    const flaggedFile = join(config.dataDir, "search", "flagged.json");
    type Flagged = { v?: number; threads?: string[] };
    const flaggedSaved = !config.meili ? {} : caches ? ((caches.read("search/flagged.json") ?? {}) as Flagged) : readJson<Flagged>(flaggedFile, {});
    const flagged = {
      get: () => (flaggedSaved.v === SEARCH_DOC_VERSION ? flaggedSaved.threads ?? [] : []),
      set: (threads: readonly string[]) => {
        if (!config.meili) return;
        const next = { v: SEARCH_DOC_VERSION, threads: [...threads] };
        if (caches) void caches.write("search/flagged.json", next);
        else writeJson(flaggedFile, next);
      },
    };
    // The private-tool threads whose documents Meilisearch holds with no tool output, kept for the next start as the flagged ones are.
    const scrubbedFile = join(config.dataDir, "search", "scrubbed.json");
    const scrubbedSaved = !config.meili ? {} : caches ? ((caches.read("search/scrubbed.json") ?? {}) as Flagged) : readJson<Flagged>(scrubbedFile, {});
    const scrubbed = {
      get: () => (scrubbedSaved.v === SEARCH_DOC_VERSION ? scrubbedSaved.threads ?? [] : []),
      set: (threads: readonly string[]) => {
        if (!config.meili) return;
        const next = { v: SEARCH_DOC_VERSION, threads: [...threads] };
        if (caches) void caches.write("search/scrubbed.json", next);
        else writeJson(scrubbedFile, next);
      },
    };
    // The move to the split indexes (p581) reads its layout from a file a person writes, so a step needs no release; a change is read at the next send.
    const layoutFile = join(config.dataDir, "search", "layout.json");
    let layoutRead: { mtimeMs: number; layout?: SearchLayout } | undefined;
    const layout = (): SearchLayout | undefined => {
      const mtimeMs = statSync(layoutFile, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (layoutRead?.mtimeMs !== mtimeMs) layoutRead = { mtimeMs, layout: mtimeMs ? readJson<{ layout?: SearchLayout }>(layoutFile, {}).layout : undefined };
      return layoutRead.layout;
    };
    const engine = new SearchEngine({
      layout: config.meili ? layout : undefined,
      connect: async () => {
        if (config.meili) return new Meili(config.meili.url, readFileSync(config.meili.keyFile, "utf8").trim());
        own = await startOwnMeili();
        return own.meili;
      },
      sources: [ownSource, ...others], cursors, sent, flagged, scrubbed, channelCopy: likeRegex(CHANNEL_COPY_LIKE), log: this.log,
      allPosts: () => [...this.groups.rows().map(row => row.id), ...this.agents.list().map(record => record.room)]
        .flatMap(room => this.agentStore.postsOf(room).flatMap(post => this.postDoc(room, post) ?? [])),
    });
    // The live index follows pi-host's writes as they land, so the next search has little left to read.
    let watcher: FSWatcher | undefined;
    if (config.meili && config.durableIndex) {
      try {
        watcher = watch(dirname(config.durableIndex), (_event, name) => {
          if (String(name).startsWith("index.sqlite")) engine.rowsLanded();
        });
      } catch (error) {
        this.log(`search: cannot watch ${config.durableIndex} (${String(error)}); entries are read at each search`);
      }
    }
    this.searchStop = () => {
      engine.stop();
      watcher?.close();
      sqlite?.close();
      own?.stop();
    };
    return engine;
  }

  /** A post's search document, or null for a post in no DM, channel or Solo room. */
  private postDoc(room: string, post: RoomPost): PostDoc | null {
    const principal = (id: string) => this.threads.principal(id);
    const base = {
      id: postDocId(room, post.id), source: "post", kind: post.threadRoot ? POST_KINDS.reply : POST_KINDS.root, text: post.text, reactions: reactionList(principal, post),
      at: post.at, tier: 0, author: post.author, room, post: post.id, has: postHas(post, principal),
    } as const;
    const record = this.agents.record(room);
    if (record?.room === room) return { ...base, dm: true, listed: this.rooms.searchListed(record, post), ownerPost: post.author === "owner" && !post.testSend };
    if (this.groups.row(room)?.id === room) return { ...base, dm: false, listed: true, ownerPost: post.author === "owner" };
    return null;
  }

  /** The web build this server serves, read once: a release puts a new build in a new folder and restarts the server. */
  private webBuild: { entry: string | null } | undefined;

  me(): Me {
    this.webBuild ??= { entry: webEntry(this.config.webDir) };
    return {
      owner: OWNER, host: this.config.box, fixture: this.config.fixture, wikiBase: this.config.wikiBase, version: this.config.version,
      web: this.webBuild.entry,
    };
  }

  async sidebar(): Promise<Sidebar> {
    // The count is read first, so the rows are built in the tick the answer leaves in and sidebars go out in the order they were built.
    // With the rows built before this wait, a hello that waited longer than a `sidebar` event went out after it with older rows.
    const forYou = await this.boards.forYouCount().catch(() => 0);
    const byNew = (a: ConversationSummary, b: ConversationSummary) => b.lastActivityAt - a.lastActivityAt;
    const mark = (c: ConversationSummary) => this.marked(c);
    // A test room's row and an archived room's are not built: nearly every room on the box is a walk's (`Rooms.summaries`).
    const groups = this.groups.summaries(row => !row.archived && !this.agentStore.isTest(row.id)).map(mark);
    const solo = groups.filter(c => c.kind === "solo");
    return {
      // Solo rooms only, open ones first. A root thread is a job on its agent's page (agents.ts `fileSpawned`), never a sidebar row.
      solo: [...solo.filter(c => c.closedAt === undefined).sort(byNew), ...solo.filter(c => c.closedAt !== undefined).sort(byNew)],
      channels: groups.filter(c => c.kind === "channel").sort((a, b) => a.name.localeCompare(b.name)),
      dms: this.rooms.summaries(record => !this.agentStore.isTest(record.room)).filter(c => !c.archived).map(mark).sort(byNew),
      forYou,
      ...(this.store.state.sidebarLayout ? { layout: this.store.state.sidebarLayout } : {}),
    };
  }

  /** Saves the owner's whole sidebar layout from one browser and sends the sidebar to every other one. */
  setSidebarLayout(body: unknown): SavedLayout {
    const saved: SavedLayout = { ...parseLayout(body), rev: (this.store.state.sidebarLayout?.rev ?? 0) + 1 };
    this.store.state.sidebarLayout = saved;
    this.store.saveMarks();
    this.sidebarSoon();
    return saved;
  }

  private conversationsChanged(changed: ConversationSummary[]): void {
    for (const conversation of changed) this.broadcast({ type: "conversation", conversation });
    this.sidebarSoon();
  }

  /**
   * Rows of one thread list read whose time alone moved: one `times` event for each time, with the rows' ids, to a socket that asked for
   * them, and each row whole to any other. On 12-01 a page on live :5184 got 1,433 such rows whole in 120 s, about 890 KB of the
   * 1,174 KB its `job`, `conversation` and `agent` events came to, since each entry a thread writes moves the time of every running job
   * of it (shared/row-times.ts).
   */
  private rowsMoved(moved: MovedRows): void {
    // No page gets a row about a walk's test agent (`broadcast`).
    const whole = [
      ...moved.agents.map(agent => ({ type: "agent" as const, agent })), ...moved.jobs.map(job => ({ type: "job" as const, job })),
      ...moved.conversations.map(conversation => ({ type: "conversation" as const, conversation })),
    ].filter(event => !this.aboutTest(event));
    const times = rowTimes(whole).map(event => {
      const n = this.marks.next();
      this.marks.mark(PARTIAL_LISTS, event.ids, n);
      return JSON.stringify({ type: "times", ...event, n } satisfies LiveEvent);
    });
    for (const event of whole) this.counted(event.type);
    let wholeJson: string[] | undefined;
    for (const client of this.clients) {
      if (client.socket.readyState !== WebSocket.OPEN) continue;
      for (const json of client.times ? times : (wholeJson ??= whole.map(event => JSON.stringify(event)))) client.socket.send(json);
    }
    // What a page that asked for the times got.
    for (const json of times) {
      this.counted("times");
      this.toEveryPage.sent("times", json.length);
    }
    // A Solo room's row in the sidebar carries its thread's time.
    if (moved.agents.length || moved.conversations.length) this.sidebarSoon();
  }

  /**
   * Each box's link, at a thread list read where one changed, to a socket that asked for it, which puts it on the rows of the box it holds
   * (shared/host-links.ts); the rows whose link alone changed then go whole only to the other sockets (`hostRowsMoved`). At the 12-01
   * 11:39:46Z pi-host restart the 7,361 job rows of us-metal02 went whole to every page about 7 times, 32 MB.
   */
  private hostsMoved(boxes: BoxLinks): void {
    const json = JSON.stringify({ type: "hosts", boxes, n: this.marks.next() } satisfies LiveEvent);
    this.counted("hosts");
    this.toEveryPage.sent("hosts", json.length);
    for (const client of this.clients) if (client.hosts && client.socket.readyState === WebSocket.OPEN) client.socket.send(json);
  }

  /** The agent and job rows of a thread list read whose box's link alone changed, each whole to a socket that did not ask for `hosts`. */
  private hostRowsMoved(moved: MovedRows): void {
    // No page gets a row about a walk's test agent (`broadcast`).
    const whole = [...moved.agents.map(agent => ({ type: "agent" as const, agent })), ...moved.jobs.map(job => ({ type: "job" as const, job }))].filter(event => !this.aboutTest(event));
    for (const event of whole) this.counted(event.type);
    // These rows are marked as changed for no page: a hello's row leaves the link out (shared/host-links.ts `withoutLinks`), so it is the
    // same row, and a page that asked for `hosts` gets the links in the hello. Marked, each of the box's rows went to every page whose mark
    // was older: after the 08:31:45Z pi-host restart on 12-03 all 8,465 job rows of us-metal02, 1,477,440 characters to his page nzkyiycu
    // at 15:01:29Z (test/server/box-link-events.test.ts). A socket that did not ask names no mark and gets each away bucket whole.
    let json: string[] | undefined;
    for (const client of this.clients) {
      if (client.hosts || client.socket.readyState !== WebSocket.OPEN) continue;
      for (const one of (json ??= whole.map(event => JSON.stringify(event)))) client.socket.send(one);
    }
    if (moved.agents.length) this.sidebarSoon();
  }

  /**
   * DM rooms changed, every one or only `only`'s: a row goes out when it differs from the last one sent. A new agent passes its own, since
   * the summaries of every DM took about 40 ms of a create on 11-23 over the live data dir's agents.
   */
  private roomsChanged(only?: AgentRecord): void {
    // No page gets a test room's row (`broadcast`), so none is built here.
    const rows = only ? [this.rooms.summary(only)] : this.rooms.summaries(record => !this.agentStore.isTest(record.room));
    const changed: ConversationSummary[] = [];
    for (const summary of rows) {
      const json = JSON.stringify(summary);
      if (this.roomCache.get(summary.id) === json) continue;
      this.roomCache.set(summary.id, json);
      changed.push(summary);
    }
    this.conversationsChanged(changed);
  }

  /** Points each listed thread of each agent at its folder with an `agent.ref` doc (agents.ts), in the background. */
  private sweepRefs(): void {
    void this.agents.sweepRefs(thread => this.threads.thread(thread) !== undefined);
  }

  /**
   * Gives each open agent its comm thread in its DM and in each open channel or Solo room it is a member of, in the background after each
   * thread list read, so its work thread holds the work role and only comm threads post in its rooms (docs/agent-model.md). Until 11-21 a
   * room's first delivery made it, so search-product-misc, seo, mcp, api-portal, feature-probe and the knowledge manager had a DM the
   * owner never wrote in, whose feed read the work thread. Their work threads posted there with the chat brief, and the five with no comm
   * thread at all held no work role. An agent whose box is away or whose work thread pi-host does not list waits for the next read.
   * Resolves once a pass that began after this call ends, so the caller's new record or member is in it.
   */
  ensureComms(): Promise<void> {
    if (!this.commsRun) return (this.commsRun = this.commsPass().finally(() => { this.commsRun = undefined; }));
    // A record added while a pass runs gets the next pass, at most one queued behind it.
    return (this.commsNext ??= this.commsRun.then(() => {
      this.commsNext = undefined;
      return this.ensureComms();
    }));
  }

  private async commsPass(): Promise<void> {
    const missing = this.agents.list().filter(record => !record.archived && this.threads.thread(record.workThread) !== undefined
      && this.routing?.link(record.host).state !== "away").flatMap(record => [
      ...(record.comm?.[record.room] ? [] : [{ record, room: record.room, make: () => this.rooms.commThread(record) }]),
      ...this.groups.memberRooms(record.id).filter(row => !record.comm?.[row.id]).map(row => ({ record, room: row.id, make: () => this.groups.commThread(row, record) })),
    ]);
    if (!missing.length) return;
    let made = 0;
    for (const { record, room, make } of missing) {
      const key = `${record.id}/${room}`;
      try {
        const thread = await make();
        made++;
        this.commFailed.delete(key);
        this.log(`agents: ${record.id} has comm thread ${thread} in ${room}`);
      } catch (error) {
        if (!this.commFailed.has(key)) this.log(`agents: no comm thread for ${record.id} in ${room} yet, the next thread list read tries again: ${String(error)}`);
        this.commFailed.add(key);
      }
    }
    if (!made) return;
    await this.threads.refresh();
    this.roomsChanged();
  }

  /** Each page that watches the room watches `thread` too, as a room watch opened after the comm thread came would. */
  private async watchRoomThread(room: ConversationId, thread: ConversationId): Promise<void> {
    const adds: Promise<unknown>[] = [];
    for (const client of this.clients) {
      const targets = client.watching.get(room);
      if (!targets || targets.includes(thread)) continue;
      targets.push(thread);
      adds.push(this.threads.watch(thread).catch(() => undefined));
    }
    await Promise.all(adds);
  }

  /** The agent a DM room id names, or NotFound. */
  private roomAgent(id: ConversationId): AgentRecord {
    const record = this.agents.record(id);
    if (!record || record.room !== id) throw new NotFound(`No DM ${id}.`);
    return record;
  }

  /** A room's row with the owner's star, mute and hidden state, for the sidebar and for the room's header, which a test room's row reads. */
  private marked(summary: ConversationSummary): ConversationSummary {
    return withPrefs(summary, this.store.state.sidebar?.[summary.id], this.agentStore.postsOf(summary.id));
  }

  /** Stars, mutes, closes or leaves a DM, channel or Solo room for the owner's sidebar. */
  setPrefs(id: ConversationId, patch: PrefsPatch): ConversationPrefs {
    if (!this.isGroup(id)) this.roomAgent(id);
    const all = (this.store.state.sidebar ??= {});
    const next = applyPrefs(all[id], patch, Date.now());
    if (next) all[id] = next;
    else delete all[id];
    this.store.saveMarks();
    this.sidebarSoon();
    return next ?? {};
  }

  private sidebarSoon(): void {
    this.sidebarTimer ??= setTimeout(() => {
      this.sidebarTimer = undefined;
      const ask = ++this.sidebarAsks.count;
      void this.sidebar().then(sidebar => this.sidebarNow(sidebar, ask));
    }, 150);
  }

  /**
   * Makes a sidebar just built the one every page holds. A page whose hello went gets what changed since the one before: its rows to a
   * socket that asked for rows, and the whole sidebar to any other, and to every socket when rows can not say the change (`sidebarRows`).
   * An equal sidebar sends nothing. A socket still waiting for its hello gets nothing here, since its hello carries the sidebar as it is then.
   * Sidebars come here in the order their rows were built (`sidebar`), a hello's among them, so each page holds the one a change follows.
   * A sidebar's For you count is read before its rows, so one asked for earlier than the held one (`ask`) may carry an older count and
   * keeps the held one's. Answers the sidebar as the pages hold it, which a hello carries.
   * On 11-30 a status flip of one row sent every page the whole sidebar: 35 events of 18 KB, 640 KB, in one minute on live :5184, and
   * the rows that changed came to 0.6 to 2.3 KB an event (~/work/p466-mac-memory/sidebar-rows/measure.md).
   */
  private sidebarNow(built: Sidebar, ask: number): Sidebar {
    const held = this.sidebarHeld;
    const sidebar = held && ask < this.sidebarAsks.held ? { ...built, forYou: held.forYou } : built;
    this.sidebarAsks.held = Math.max(ask, this.sidebarAsks.held);
    const change = held ? sidebarRows(held, sidebar) : null;
    if (held && change && noSidebarChange(change)) return held;
    this.sidebarHeld = sidebar;
    if (!held) return sidebar;
    const whole: LiveEvent = { type: "sidebar", sidebar };
    const rows: LiveEvent | undefined = change ? { type: "sidebar_rows", ...change } : undefined;
    this.counted((rows ?? whole).type);
    const rowsJson = rows && JSON.stringify(rows);
    let wholeJson: string | undefined;
    for (const client of this.clients) {
      if (!client.greeted || client.socket.readyState !== WebSocket.OPEN) continue;
      client.socket.send(rowsJson && client.rows ? rowsJson : (wholeJson ??= JSON.stringify(whole)));
    }
    // What a page that asked for rows got; the whole sidebar when the change has no rows form.
    this.toEveryPage.sent((rows ?? whole).type, (rowsJson ?? (wholeJson ??= JSON.stringify(whole))).length);
    return sidebar;
  }

  // Conversations

  /** Whether the id names a channel or Solo room. */
  isGroup(id: ConversationId): boolean {
    return this.groups.row(id) !== undefined;
  }

  /** A new conversation's first page and header, as its first open reads them (`OpenedPage`). */
  async opened(id: ConversationId): Promise<OpenedPage> {
    const [page, header] = await Promise.all([this.items(id, {}), this.header(id)]);
    return { page, header };
  }

  async header(id: ConversationId): Promise<ConversationHeader> {
    const group = this.groups.row(id);
    if (group) {
      const readSeq = this.groups.readSeq(group);
      const posts = this.agentStore.postsOf(group.id);
      return {
        summary: this.marked(this.groups.summary(group)), members: this.groups.members(group), model: null, thinkingLevel: null, createdAt: group.createdAt,
        pins: pinnedPosts(posts).map(p => this.groups.item(group, p, posts)),
        openThreads: this.groups.openCount(group), ...(this.store.state.sidebar?.[group.id]?.openOnly ? { openOnly: true as const } : {}),
        boards: group.members.filter(m => this.agents.record(m.agent)).map(m => m.agent),
        ...(group.kind === "channel"
          ? { purpose: group.purpose, ...(group.homeChat ? { homeChat: group.homeChat } : {}) }
          : { agenda: group.agenda, ...(group.closedAt !== undefined ? { closedAt: group.closedAt } : {}) }),
        ...(readSeq !== undefined ? { readSeq } : {}), ...(group.test ? { test: true as const } : {}), ...this.waitsField(id),
      };
    }
    if (isRoomId(id)) {
      const record = this.roomAgent(id);
      const agent = this.threads.agent(record.id);
      if (!agent) throw new NotFound(`No agent ${record.id}.`);
      const readSeq = this.rooms.readSeq(record);
      return {
        summary: this.marked(this.rooms.summary(record)), members: this.members(agent), model: agent.model, thinkingLevel: agent.thinkingLevel, agent,
        queue: this.queues.place(this.agents.roomThread(record)), workThread: record.workThread, ...(readSeq !== undefined ? { readSeq } : {}),
        pins: pinnedPosts(this.agentStore.postsOf(record.room)).map(p => this.rooms.item(p)), ...this.waitsField(id),
      };
    }
    const summary = this.threads.conversation(id);
    const agent = this.threads.agent(id);
    if (!summary || !agent) throw new NotFound(`No conversation ${id}.`);
    return { summary, members: this.members(agent), model: agent.model, thinkingLevel: agent.thinkingLevel, agent, queue: this.queues.place(id) };
  }

  /**
   * The agents whose turn for `room` waits for a model account (turn-waits.ts), longest wait first: each agent's comm thread for the room,
   * and in a DM its agent's own turn when the comm thread does not wait.
   */
  roomWaits(room: ConversationId): WaitingAgent[] {
    const group = this.groups.row(room);
    const dm = group ? undefined : this.agents.record(room);
    const turns = group ? this.groups.commThreads(group).map(c => ({ record: c.agent, wait: this.turnWaits.of(c.thread) }))
      : dm?.room === room ? [{ record: dm, wait: this.turnWaits.of(dm.comm?.[room]) ?? this.turnWaits.of(dm.workThread) }] : [];
    return turns.flatMap(({ record, wait }) => (wait && !record.archived ? [{ agent: record.id, name: this.threads.principal(record.id).name, ...wait }] : []))
      .sort((a, b) => a.since - b.since);
  }

  private waitsField(room: ConversationId): Pick<ConversationHeader, "waits"> {
    const waits = this.roomWaits(room);
    return waits.length ? { waits } : {};
  }

  /**
   * After a thread list read: reads which agents' own turns wait for a model account, from the listed rows of the work thread and the comm
   * threads of each agent that is not archived, on any box. The pages that watch a room whose line changed get it; any other page reads it
   * with the room's header.
   */
  private followWaits(): void {
    const rows: DurableThread[] = [];
    for (const record of this.agents.list()) {
      if (record.archived) continue;
      for (const thread of [record.workThread, ...Object.values(record.comm ?? {})]) {
        const row = this.threads.thread(thread);
        if (row) rows.push(row);
      }
    }
    this.sendWaits(this.turnWaits.follow(rows));
  }

  /** Sends the watchers of each room that shows a turn of `threads`, a comm thread's room or a work thread's DM, who waits there now. */
  private sendWaits(threads: readonly string[]): void {
    const rooms = new Set<ConversationId>();
    for (const thread of threads) {
      const room = this.agents.ofComm(thread)?.room ?? this.agents.ofWorkThread(thread)?.room;
      if (room) rooms.add(room);
    }
    for (const room of rooms) this.toWatchers(room, { type: "waits", conversation: room, waits: this.roomWaits(room) });
  }

  private members(agent: AgentSummary): ConversationHeader["members"] {
    return [{ principal: OWNER, role: "owner", wakeOn: "all" }, { principal: this.threads.principal(agent.id), role: "member", wakeOn: "all", status: agent.status }];
  }

  /**
   * A send lands in the chat server and answers at once, as in Slack: a post in a DM, a channel or a Solo room is written and delivered behind the answer,
   * and a send into a work thread's transcript goes to the outbox, which shows it on every watching page and hands it to pi-host with
   * retries (server/outbox.ts). Its images are refs that POST /api/uploads gave when the owner attached them, so no image bytes ride on the
   * send: on 11-03 a send that carried a 318 KB screenshot took 7.9 s to read off the owner's link.
   */
  async send(id: ConversationId, request: SendRequest): Promise<SendResult> {
    if (!request.text?.trim() && !request.images?.length && !request.forward) throw new Error("A message needs text, an image or a forwarded post.");
    if (!request.requestId) throw new Error("A send needs a requestId, so a retry lands once.");
    const forward = request.forward ? this.forwarded(request.forward) : undefined;
    if (forward && !isRoomId(id) && !this.isGroup(id)) throw new Error("A post forwards into a DM, a channel or a Solo room.");
    if (isRoomId(id)) {
      const record = this.roomAgent(id);
      const result = this.rooms.post(record, request, forward);
      this.answeredKeptUnread(record.room, request.requestId);
      if (request.mentions?.length) void this.deliverMentions({ requestId: request.requestId, conversation: id, text: request.text ?? "", mentions: request.mentions })
        .then(sent => sent.filter(d => d.state === "failed").forEach(d => this.log(`posts: mention of ${d.target} in ${id} ${request.requestId} failed: ${d.error}`)));
      await this.agentStore.written(record.room);
      return result;
    }
    if (this.isGroup(id)) {
      const result = this.groups.post(id, request, forward);
      this.answeredKeptUnread(id, request.requestId);
      await this.agentStore.written(id);
      return result;
    }
    const { thread } = parseConversationId(id);
    if (!this.threads.thread(thread)) throw new NotFound(`No thread ${thread}.`);
    const open = this.outbox.get(request.requestId);
    if (open && open.conversation !== id) throw new Error(`A requestId names one send; ${request.requestId} went to ${open.conversation}.`);
    const images = open ? open.images : (request.images ?? []).map(image => this.uploaded(image));
    const item = this.outbox.add({
      requestId: request.requestId, conversation: id, text: request.text ?? "", images, mentions: (request.mentions ?? []).filter(m => m !== id && m !== "owner"),
      whenBusy: request.whenBusy ?? "steer",
    });
    this.store.state.reads[id] = { at: Date.now() };
    this.store.saveState([thread]);
    await this.outbox.written();
    return { item, deliveries: item.kind === "message" ? item.deliveries : [] };
  }

  /** The post a send forwards, copied as it reads now (forward.ts). */
  private forwarded(input: unknown): ForwardedPost {
    const ref = forwardInput(input);
    const group = this.groups.row(ref.room);
    const record = group ? undefined : isRoomId(ref.room) ? this.roomAgent(ref.room) : undefined;
    const room = group?.id ?? record?.room;
    if (!room) throw new NotFound(`No room ${ref.room}; a forward quotes a post of a DM, a channel or a Solo room.`);
    const post = this.agentStore.postsOf(room).find(p => p.id === ref.post);
    if (!post) throw new NotFound(`No post ${ref.post} in ${ref.room}.`);
    return forwardOf(post, group?.name ?? record!.name, id => this.threads.principal(id));
  }

  /** A thread in a DM, a channel or a Solo room: its root post and every reply, oldest first. */
  replies(id: ConversationId, root: string): { root: Item; items: Item[] } {
    return isRoomId(id) ? this.rooms.replies(this.roomAgent(id), root) : this.groups.replies(id, root);
  }

  /** Tries a failed or waiting send again now. */
  retrySend(id: ConversationId, requestId: string): SendResult {
    if (isRoomId(id)) return this.rooms.retry(this.roomAgent(id), requestId);
    if (this.isGroup(id)) return this.groups.retry(id, requestId);
    const row = this.outbox.get(requestId);
    if (!row || row.conversation !== id) throw new NotFound(`No pending send ${requestId} in ${id}.`);
    const item = this.outbox.retry(requestId)!;
    return { item, deliveries: row.deliveries };
  }

  /** Marks a DM post that a job typed into the owner's composer as that job's test send (rooms.ts `markTestSend`). */
  markTestSend(id: ConversationId, postId: string, input: { by?: unknown; reason?: unknown }): SendResult {
    if (!isRoomId(id)) throw new Error("A test send mark is for a DM post; name its room, such as dm_vent.");
    return this.rooms.markTestSend(this.roomAgent(id), postId, input);
  }

  /** The owner puts an emoji on a room post or takes his own off (reactions.ts `react`); the post's watchers get it at once. */
  react(id: ConversationId, postId: string, input: { emoji?: unknown; on?: unknown }): { item: Item } {
    const room = isRoomId(id) ? this.roomAgent(id).room : this.groups.row(id)?.id;
    if (!room) throw new NotFound(`No room ${id}; reactions go on posts in a DM, a channel or a Solo room.`);
    const post = this.agentStore.postsOf(room).find(p => p.id === postId);
    if (!post) throw new NotFound(`No post ${postId} in ${id}.`);
    const { emoji, on } = reactionInput(input);
    this.setReaction(room, post, "owner", emoji, on);
    if (on) this.handledKeptUnread(room, post.id);
    return { item: this.postItem(room, post) };
  }

  /**
   * Mark unread (keep-unread.ts): the room reads unread from the post, and the post stays in Later's Keep unread stack until the owner
   * handles it, with a reminder at the next 9:00 in Seoul that marks the room unread from it again.
   */
  markUnread(id: ConversationId, post: string): void {
    const room = isRoomId(id) ? this.roomAgent(id).room : this.groups.row(id)?.id;
    if (!room) throw new NotFound(`No room ${id}; Mark unread is for posts in a DM, a channel or a Solo room.`);
    this.roomUnreadFrom(room, post);
    this.later.keepUnread("owner", room, post, nextMorning(Date.now()));
  }

  /** Undo of an unsave from Later (later.ts `restore`): the item comes back as it was, and a post kept unread makes its room unread from it again. */
  restoreLater(id: string, input: Record<string, unknown>): LaterItem {
    const item = this.later.restore("owner", id, input);
    if (item.unread && item.state === "open" && item.room !== undefined) this.roomUnreadFrom(item.room, item.post);
    return item;
  }

  private roomUnreadFrom(room: RoomId, post: string): void {
    if (this.isGroup(room)) this.groups.markRead(room, undefined, post);
    else this.rooms.markRead(this.roomAgent(room), undefined, post);
  }

  /** The owner's send answers each post he kept unread in the room that it replies to, which checks them off. */
  private answeredKeptUnread(room: RoomId, requestId: string): void {
    const reply = this.agentStore.byRequestId(room, requestId);
    if (!reply) return;
    const posts = this.agentStore.postsOf(room);
    for (const item of this.later.items("owner")) {
      if (item.room !== room || !item.unread || item.state !== "open") continue;
      const marked = posts.find(p => p.id === item.post);
      if (marked && answers(marked, reply)) this.later.update("owner", item.id, { state: "done" });
    }
  }

  /** The owner reacted to a post he kept unread, which handles it. */
  private handledKeptUnread(room: RoomId, post: string): void {
    const item = this.later.find("owner", room, post);
    if (item?.unread && item.state === "open") this.later.update("owner", item.id, { state: "done" });
  }

  /**
   * An agent's set_emoji: the thread names the agent and its room (a comm thread its room's, the work thread the DM), and `message` names a
   * post there, or `<room>/<post>` in another room the agent is in (reactions.ts `agentPost`). The answer's `text` is the tool's result.
   */
  reactAsAgent(thread: string, input: { message?: unknown; emoji?: unknown; on?: unknown }): { room: string; post: string; reactions: Reaction[]; text: string } {
    const { emoji, on } = reactionInput(input);
    const { record, room, post } = this.agentMessage(thread, input.message, "set_emoji");
    this.setReaction(room, post, record.id, emoji, on);
    const principal = (id: string) => this.threads.principal(id);
    return { room, post: post.id, reactions: reactionsOf(principal, post).reactions ?? [], text: reactionText(principal, post, emoji, on, String(input.message).includes("/")) };
  }

  /**
   * The agent and post an agent's room tool names: the thread names the agent and its room (a comm thread its room's, the work thread the
   * DM), and `message` names a post there, or `<room>/<post>` in another room the agent is in (reactions.ts `agentPost`).
   */
  private agentMessage(thread: string, message: unknown, tool: string, read = false): { record: AgentRecord; room: RoomId; post: RoomPost } {
    const { record, room, via, id } = this.agentTarget(thread, message, tool, read);
    return { record, room, post: agentPost(this.agentStore.postsOf(room), record, via, room, id) };
  }

  /**
   * The agent, room and post id `message` names, with the thread the agent reads that room's posts through. A read-only tool (`read`) also
   * takes a root job filed under the agent, such as its duty job, which reads the agent's rooms as its work thread does: on 11-26 fable
   * auditor's first Area review job failed 6 read_post calls here. A read also opens a post in any room `search_messages` reaches, which is
   * every channel, Solo room and agent's DM (search.ts `run`, where `in` names any of them), so the agent need not be in the room. A tool
   * that writes, such as edit_message or set_emoji, still takes only the agent's own threads and the rooms the agent is in.
   */
  private agentTarget(thread: string, message: unknown, tool: string, read = false): { record: AgentRecord; room: RoomId; via: string; id: string } {
    const comm = this.agents.ofComm(thread);
    const own = comm?.record ?? this.agents.ofWorkThread(thread);
    const record = own ?? (read ? this.agents.record(thread) : undefined);
    if (!record) throw new ReactionError(404, `Thread ${thread} is no agent's comm thread or work thread${read ? " or job" : ""}; call ${tool} from the agent's own thread.`);
    if (typeof message !== "string" || !message.trim()) {
      throw new ReactionError(400, `${tool} names its post as message, such as p12, dm_vent/p12 or the [message id: ...] value after an owner message.`);
    }
    const slash = message.indexOf("/");
    const room = (slash < 0 ? comm?.room ?? record.room : message.slice(0, slash).trim()) as RoomId;
    const roomThread = room === record.room ? this.agents.roomThread(record) : this.groups.row(room) ? record.comm?.[room] : undefined;
    if (!roomThread) {
      // A read shows nothing the search does not. On 11-30 the jobs of three blind runs made 16 read_post calls on a channel their agent
      // was not in, each refused, and then read the same posts with search_messages (~/work/p454-ask-definition/p454-job-history-tools).
      // A walk's test agent reads only the rooms its search reaches (test-reach.ts `searchReach`): on 12-02 a blind run's work thread read
      // the owner's post ch_4c388a00/p100, the very thread its ask replayed, by the id the corrections ledger gave it.
      const reach = record.test ? searchReach(this.agentStore, record.workThread) : undefined;
      const open = !reach || [...reach.channels, ...reach.solos, ...reach.dms].includes(room);
      if (read && open && (this.groups.row(room) || this.agents.record(room)?.room === room)) return { record, room, via: thread, id: message.slice(slash + 1) };
      if (read) {
        throw new ReactionError(404, `No channel, Solo room or DM has the id ${room}; ${tool} reads a post in one of those, such as ch_1a2b3c4d/p12 or dm_vent/p7. ` +
          `A search hit inside a job or thread, with an id that ends in /e and a number, is read with search_messages, in: that job and full: true.`);
      }
      throw new ReactionError(404, `${record.name} is not in room ${room}; name a post in its DM ${record.room} or in a channel it is in, such as ${record.room}/p12.`);
    }
    return { record, room, via: slash < 0 && own ? thread : roomThread, id: message.slice(slash + 1) };
  }

  /**
   * An agent's edit_message on its own post, through the owner's edit (`rewrite`). `message` names the post as set_emoji does, or as
   * `reply:<id>`, the agent's first post that answers that owner post (`RoomPost.answers`), or `last`, its newest post in the room. The room's
   * feed is read first, so a post the agent's turn made a moment ago is there. An edit that runs long or holds a table is held once here,
   * whether it came from edit_message or from a kernel's own call of this route (`editHold`), and answers 400 with the note.
   */
  async editAsAgent(thread: string, input: { message?: unknown; text?: unknown }): Promise<{ room: string; post: string; text: string }> {
    const named = typeof input.message === "string" ? input.message.trim() : input.message;
    const reply = typeof named === "string" && /^reply:/i.test(named);
    const { record, room, via, id } = this.agentTarget(thread, reply ? (named as string).slice("reply:".length) : named, "edit_message");
    const group = this.groups.row(room);
    await (group ? this.groups.feed(record.comm?.[room] ?? "") : this.rooms.feed(record));
    const posts = this.agentStore.postsOf(room);
    const mine = (p: RoomPost) => p.author === record.id && p.deletedAt === undefined;
    let post: RoomPost | undefined;
    if (reply) {
      const asked = agentPost(posts, record, via, room, id);
      post = posts.find(p => mine(p) && p.answers === asked.id);
      if (!post) throw new ReactionError(404, `${record.name} has no post in ${room} that answers ${asked.id}; name your post by its id, such as ${room}/p12, or as last.`);
    } else if (/^last$/i.test(id.trim())) {
      post = posts.findLast(mine);
      if (!post) throw new ReactionError(404, `${record.name} has no post in ${room} yet; post with tell_owner first.`);
    } else post = agentPost(posts, record, via, room, id);
    if (typeof input.text === "string" && input.text.trim() !== post.text) {
      const held = this.heldEdits.get(thread) ?? new Set<string>();
      this.heldEdits.set(thread, held);
      const note = editHold(input.text.trim(), held);
      if (note) throw new ReactionError(400, note);
      const moved = this.movedSinceRead(record, room, post);
      if (moved) throw new ReactionError(400, moved);
    }
    const changed = this.rewrite(room, post, record.id, input.text, thread) !== undefined;
    return { room, post: post.id, text: changed ? `Edited ${post.id} in ${room}; the room shows the new text with (edited).` : `${post.id} in ${room} already reads that way; nothing changed.` };
  }

  /**
   * The read-before-send check on an agent's edit (moved.ts): the note that holds it once when the thread of `post` moved since the agent's
   * comm thread for the room last read it, else undefined. The posts it shows count as read, so the same edit again goes through.
   */
  private movedSinceRead(record: AgentRecord, room: RoomId, post: RoomPost): string | undefined {
    const group = this.groups.row(room);
    const thread = group ? record.comm?.[room] : this.agents.roomThread(record);
    const cursor = group ? this.agentStore.rooms.commFeed?.[thread ?? ""] : this.agentStore.rooms.feed[record.id];
    if (!thread || !cursor?.read) return undefined;
    const moved = movedPosts(this.agentStore.postsOf(room), record.id, thread, cursor.read, post.threadRoot ?? (group?.kind === "channel" ? post.id : undefined));
    if (!moved.length) return undefined;
    const now = Date.now();
    cursor.read = readMoved(cursor.read, moved, now);
    this.agentStore.saveFeed();
    return movedNote(moved, id => this.threads.principal(id).name, "edit");
  }

  /**
   * A speaking call's post, made while the call's execute runs so the tool answers with its id, after the read-before-send check (rooms.ts
   * `speakNow`): `held` carries the new posts that held it, and `unknown` means the thread is no agent's comm thread or the feed has no such
   * call, so the feed posts it as before once the result lands.
   */
  async speakAsAgent(thread: string, input: { call?: unknown }): Promise<SpeakAnswer> {
    if (typeof input.call !== "string" || !input.call) throw new ReactionError(400, "A speak names its tool call as call.");
    const comm = this.agents.ofComm(thread);
    if (!comm) return { kind: "unknown" };
    return this.groups.row(comm.room) ? this.groups.speak(thread, input.call) : this.rooms.speak(comm.record, thread, input.call);
  }

  /**
   * A pi-host root's agent_message.send to a thread its own pi-host does not run (pi-host rlm.ts `sendAcross`): `to` is the thread's id or
   * its exact name, and the submit goes to the box that runs it, through that box's relay as a room post does. NotFound when no thread has
   * that id or name, so pi-host answers "No sibling matches". The message goes through the outbox (`Outbox.submit`), which keeps it on disk
   * until the box's pi-host takes it: a box that is away, or a try that gets no answer within `AGENT_MESSAGE_ANSWER_MS`, answers `queued`
   * with a plain line, and the message goes once the box's link is back, in send order per thread, under its one request id, which pi-host
   * answers once. On 12-06 fable auditor's 11 sends to the designer on a Mac that stayed up under two minutes at a time all failed. A walk's test
   * agent's thread reaches only a test agent's thread (test-reach.ts), and reads any other thread as one no thread matches: on 12-03 a
   * refusal that named "agent factory · DM" with its id and box told a test agent that the real thread exists. pi-host sends `test` for a
   * thread whose own ref names a test agent, which a root that a test agent's rlm.create_session started holds before this server files it;
   * the field only narrows what a send reaches, so taking pi-host's word gives no thread more reach.
   */
  async agentMessageAsAgent(from: string, input: { to?: unknown; text?: unknown; requestId?: unknown; whenBusy?: unknown; test?: unknown }):
    Promise<{ thread: string; name: string; box: string; requestId: string; submission?: number; queued?: string; kept?: true }> {
    const to = typeof input.to === "string" ? input.to.trim() : "";
    if (!to || typeof input.text !== "string" || !input.text.trim()) throw new ReactionError(400, "An agent message is { to: <thread id or name>, text }.");
    const rows = this.threads.threadsList().filter(row => !row.archived && row.id !== from);
    const byId = rows.find(row => row.id === to);
    const named = byId ? [byId] : rows.filter(row => row.name === to);
    const found = input.test === true || this.testAgentThread(from) ? named.filter(row => this.testAgentThread(row.id)) : named;
    if (!found.length) throw new NotFound(`No thread on any box has the id or name ${JSON.stringify(to)}.`);
    const where = (row: (typeof rows)[number]) => `${row.name} (${row.id}) on ${row.box ?? this.config.box}`;
    if (found.length > 1) throw new ReactionError(400, `${JSON.stringify(to)} names ${found.length} threads: ${found.map(where).join(", ")}; send to one full id.`);
    const target = found[0]!;
    const box = target.box ?? this.config.box;
    // A script's POST, such as a job's curl, carries no header, so the receiver's model could not tell who sent it: the route adds the one
    // pi-host's sendAcross writes, from the path's thread (p617).
    const sender = this.threads.threadsList().find(row => row.id === from);
    const text = input.text.trimStart().startsWith("[agent-message from") ? input.text : `${piThreadHeader(sender?.name ?? from, from)}\n\n${input.text}`;
    // A message with the same sender, target and text as one the outbox still keeps is that message: it is not kept twice, and the answer
    // names the first one's requestId. On 12-06 the apply.sh of three finished designer jobs POSTed their report every 5 min with no
    // requestId while the Mac was away; each POST was kept under a new id, and at the Mac's return 81, 82 and 10 copies each started a
    // turn of the designer (p617). A text that already went is a new message when it comes again.
    const twin = this.outbox.keptSends(send => send.thread === target.id && send.input.entry?.data.via === "agent_message"
      && send.input.entry.data.from === from && send.input.text === text)[0];
    const requestId = twin?.input.requestId ?? (typeof input.requestId === "string" && input.requestId ? input.requestId : `agentmsg:${randomUUID()}`);
    // One line per send and one per try the outbox logs, so a count can group a send's tries by its requestId.
    const said = `agent-message: ${requestId} from ${from} to ${target.id} on ${box}`;
    if (twin) return this.keptAnswer(target, box, requestId, `${said}: same text as the message it keeps`);
    const tried = this.outbox.submit(target.id, {
      text, whenBusy: input.whenBusy === "followUp" ? "followUp" : "steer", requestId, entry: { kind: "agent.message", data: { from, via: "agent_message" } },
    });
    tried.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<"slow">(resolve => { timer = setTimeout(() => resolve("slow"), AGENT_MESSAGE_ANSWER_MS); });
    let sent: Submitted | undefined | "slow";
    try {
      sent = await Promise.race([tried, slow]);
    } catch (error) {
      this.log(`${said}: failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (sent && sent !== "slow") {
      this.log(`${said}: submission ${sent.submission}`);
      return { thread: target.id, name: target.name, box, submission: sent.submission, requestId };
    }
    // A repeated request id whose first send already went.
    if (!this.outbox.keptSends(send => send.input.requestId === requestId).length && this.outbox.finished(requestId)) return { thread: target.id, name: target.name, box, requestId };
    return this.keptAnswer(target, box, requestId, said);
  }

  /**
   * The answer to an agent message the outbox keeps: `kept: true` with its requestId, and `queued` as a plain line. Kept means taken: the
   * message goes once the box takes it, so a caller sends it again never, also a script that looks for `submission`.
   */
  private keptAnswer(target: { id: string; name: string }, box: string, requestId: string, said: string) {
    const waits = this.outbox.keptSends(send => send.input.requestId === requestId)[0];
    const away = waits?.away !== undefined || this.boards.boxLink?.(box)?.state === "away";
    const queued = away ? `queued: ${box} is away; it goes out when the box is back.` : `queued: ${box} has not taken it yet; this server keeps it and sends it again until it does.`;
    this.log(`${said}: ${queued}`);
    return { thread: target.id, name: target.name, box, queued, kept: true as const, requestId };
  }

  /**
   * The agent messages the outbox still keeps (`agentMessageAsAgent`), oldest first: from thread `from`, or from every thread when it is
   * undefined. `upSince` is when the target box's link came up, while it is up; `away` says the box is away now.
   */
  agentMessagesWaiting(from?: string): { waiting: WaitingAgentMessage[] } {
    const kept = this.outbox.keptSends(send => send.input.entry?.data.via === "agent_message" && (from === undefined || send.input.entry.data.from === from));
    if (!kept.length) return { waiting: [] };
    const rows = new Map(this.threads.threadsList().map(row => [row.id, row]));
    return {
      waiting: kept.map(send => {
        const row = rows.get(send.thread);
        const box = row?.box ?? this.config.box;
        const link = this.boards.boxLink?.(box);
        return {
          requestId: send.input.requestId, from: send.input.entry!.data.from, to: send.thread, name: row?.name ?? send.thread, box, at: send.at,
          away: send.away !== undefined || link?.state === "away", ...(link?.state === "up" ? { upSince: link.since } : {}), text: (send.input.text ?? "").slice(0, 300),
        };
      }),
    };
  }

  /** An agent's save_message or remind_me (later-agents.ts `set`); the answer's `text` is the tool's result. */
  laterAsAgent(thread: string, input: { message?: unknown; state?: unknown; remindAt?: unknown; memo?: unknown }): { text: string } {
    const { record, room, post } = this.agentMessage(thread, input.message, input.remindAt !== undefined ? "remind_me" : "save_message");
    return { text: this.agentLater.set(record, room, post, input) };
  }

  /**
   * An agent's read_post (later-agents.ts `read`): the post `message` names, as set_emoji names it, and its thread. In a room the agent is
   * in, the feed is read first, so a post its turn made a moment ago is there. A room it is not in has no thread of the agent to read, so
   * its posts are read as stored, which is what a search shows of them.
   */
  async readAsAgent(thread: string, message: unknown): Promise<{ room: string; post: string; text: string }> {
    const { record, room } = this.agentTarget(thread, message, "read_post", true);
    const group = this.groups.row(room);
    const comm = group ? record.comm?.[room] : room === record.room ? this.agents.roomThread(record) : undefined;
    if (comm) await (group ? this.groups.feed(comm) : this.rooms.feed(record));
    const { post } = this.agentMessage(thread, message, "read_post", true);
    const { text, shown } = this.agentLater.read(record, room, post);
    // The posts a comm thread read count as read, as a hold's do (`movedSinceRead`), so its send right after is not held for them.
    const cursor = group ? this.agentStore.rooms.commFeed?.[comm ?? ""] : this.agentStore.rooms.feed[record.id];
    if (comm === thread && cursor?.read && !cursor.read.ended) {
      cursor.read = readMoved(cursor.read, shown.map(p => ({ post: p, edited: false })), Date.now());
      this.agentStore.saveFeed();
    }
    return { room, post: post.id, text };
  }

  /**
   * The owner posts with images, in the rooms of the thread's agent, that `text` names or that entered the thread under a message id in
   * `ids`, each with its files' paths (post-images.ts), which pi-host adds to a comm thread's hand-over and to a job's brief. With `ids`
   * the comm thread's feed is read first, so the input a post made a moment ago is on the post. A thread of no agent gets none.
   */
  async postImagesAsAgent(thread: string, input: { text?: unknown; ids?: unknown }): Promise<{ posts: PostImages[] }> {
    const comm = this.agents.ofComm(thread);
    const record = comm?.record ?? this.agents.ofWorkThread(thread) ?? this.agents.record(thread);
    if (!record) return { posts: [] };
    const ids = Array.isArray(input.ids) ? input.ids.filter((id): id is string => typeof id === "string") : [];
    if (comm && ids.length) await (this.groups.row(comm.room) ? this.groups.feed(thread) : this.rooms.feed(record));
    const rooms = [...new Set([record.room, ...Object.keys(record.comm ?? {}) as RoomId[]])].map(id => {
      const row = this.groups.row(id);
      return { id, ...(row?.kind === "channel" ? { channel: row.name } : {}), posts: this.agentStore.postsOf(id) };
    });
    const pathOf = (ref: ImageRef) => {
      const path = ref.url.startsWith("/api/uploads/") ? this.uploadPath(ref) : undefined;
      return path && existsSync(path) ? path : undefined;
    };
    const box = this.routing && record.host !== this.config.box ? { box: this.config.box } : {};
    return { posts: namedImages({ text: typeof input.text === "string" ? input.text : "", ids, thread }, rooms, pathOf).map(post => ({ ...post, ...box })) };
  }

  /**
   * One upload's bytes as base64, by the file name a `postImagesAsAgent` path ends in. pi-host on another box, such as the owner's Mac,
   * copies the file to its own disk from it and names the copy in its line, since a thread there cannot open a path of this box. It is
   * JSON because that box reaches this server through the agent relay's chat proxy, which carries a body as text (`relay-host.ts` `chatHttp`).
   */
  postImageAsAgent(_thread: string, file: string | null): { file: string; data: string } {
    const name = (file ?? "").replace(/[^\w.-]/g, "");
    const path = name ? this.store.imagePath(name) : "";
    if (!path || !existsSync(path) || !statSync(path).isFile()) throw new NotFound(`No uploaded file ${file ?? ""}.`);
    return { file: name, data: readFileSync(path).toString("base64") };
  }

  /**
   * The image files a post's text embeds by path, as the thread's pi-host asks before it posts or edits (box-images.ts): for a thread on
   * this box, whether this box reads each file; for a thread on another box, the copy this server holds of each, which the sender updates.
   */
  async localImagesAsAgent(thread: string, input: { text?: unknown }): Promise<{ files: LocalImageState[] }> {
    if (typeof input.text !== "string") throw new LocalImageError(400, "An image check carries the post's text as text.");
    const box = this.routing?.boxOf(thread) ?? this.config.box;
    const files: LocalImageState[] = [];
    for (const path of localImagePaths(input.text)) {
      if (box !== this.config.box) files.push(copyState(box, path));
      else files.push(await localImageFile(path, thread).then(() => ({ path, state: "here" as const }), (error: unknown) => {
        if (error instanceof LocalImageError) return { path, state: "missing" as const, error: error.message };
        throw error;
      }));
    }
    return { files };
  }

  /**
   * The real path of the folder a test agent on this box sees at /tmp, beside its agent folder, by its agent id or one of its thread ids (pi-host fence.ts `OWN_TMP`,
   * which its fence makes on Linux alone); undefined for every other agent and thread, whose /tmp is this box's.
   */
  private ownTmp(author: string): string | undefined {
    const record = this.agents.record(author) ?? this.agents.ofWorkThread(author) ?? this.agents.ofComm(author)?.record;
    if (!record?.test || record.host !== this.config.box) return undefined;
    try {
      return realpathSync(join(ownFolder(this.agents.folderDirOn(record)), OWN_TMP));
    } catch {
      return undefined;
    }
  }

  /** One part of an embedded image file from a thread on another box (box-images.ts `writePart`). */
  localImagePartAsAgent(thread: string, input: { path?: unknown; size?: unknown; mtimeMs?: unknown; offset?: unknown; data?: unknown }): { have: number; done: boolean } {
    const box = this.routing?.boxOf(thread) ?? this.config.box;
    if (box === this.config.box) throw new LocalImageError(400, `Thread ${thread} runs on ${box}, the chat server's own box, which reads its files where they are.`);
    const { path, size, mtimeMs, offset, data } = input;
    if (typeof path !== "string" || !localImagePaths(path).includes(path)) throw new LocalImageError(400, "An image part names an absolute or ~/ path to a PNG, JPEG, GIF or WebP file as path.");
    const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    if (!whole(size) || !whole(mtimeMs) || !whole(offset) || typeof data !== "string") throw new LocalImageError(400, "An image part is { path, size, mtimeMs, offset, data }, with data as base64.");
    if (size > MAX_LOCAL_IMAGE_BYTES) throw new LocalImageError(413, "Image files over 25 MiB do not show.");
    const type = ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" } as Record<string, string>)[extname(path).toLowerCase()]!;
    try {
      return writePart(box, { path, size, mtimeMs, offset, data }, bytes => (hasSignature(bytes, type) ? undefined : "the file is not the image type its name says."));
    } catch (error) {
      throw new LocalImageError(409, error instanceof Error ? error.message : String(error));
    }
  }

  /** An agent's list_saved_messages (later-agents.ts `listText`). */
  laterListAsAgent(thread: string, state: string | null): { text: string } {
    // A read, so a root job filed under the agent, such as its duty job, lists the agent's saves too (`agentTarget`).
    const record = this.agents.ofComm(thread)?.record ?? this.agents.ofWorkThread(thread) ?? this.agents.record(thread);
    if (!record) throw new ReactionError(404, `Thread ${thread} is no agent's comm thread, work thread or job; call list_saved_messages from the agent's own thread.`);
    if (state !== null && state !== "open" && state !== "done") throw new ReactionError(400, "A saved list's state is open or done.");
    return { text: this.agentLater.listText(record, state ?? "open") };
  }

  /** The owner's own post in a DM, a channel or a Solo room, with the room it is in. */
  private ownPost(id: ConversationId, postId: string): { room: string; post: RoomPost } {
    const room = isRoomId(id) ? this.roomAgent(id).room : this.groups.row(id)?.id;
    if (!room) throw new NotFound(`No room ${id}; you edit and delete posts in a DM, a channel or a Solo room.`);
    const post = this.agentStore.postsOf(room).find(p => p.id === postId);
    if (!post) throw new NotFound(`No post ${postId} in ${id}.`);
    assertEditable(post, "owner");
    return { room, post };
  }

  /** Slack's Edit message on the owner's own post (post-edits.ts): a delivery on its way carries the new text, and an agent that read it gets the edit. */
  editPost(id: ConversationId, postId: string, input: { text?: unknown }): { item: Item } {
    const { room, post } = this.ownPost(id, postId);
    const before = this.rewrite(room, post, "owner", input.text);
    if (before !== undefined) void this.tellReaders(room, post, `e${post.editedAt}`, place => editNotice(post, place, before));
    return { item: this.postItem(room, post) };
  }

  /**
   * The one edit of a room post, the owner's and an agent's alike (post-edits.ts): `by`'s own post gets the new text and `editedAt`, keeps its
   * place, thread, `answers` and reactions, and the room's watchers get it. An agent's edit also stores `from`, the thread that sent it.
   * Returns the text before, or undefined when the text is the same.
   */
  private rewrite(room: string, post: RoomPost, by: RoomPost["author"], input: unknown, from?: string): string | undefined {
    assertEditable(post, by);
    if (typeof input !== "string") throw new ReactionError(400, "A post edit carries text, a string.");
    const text = input.trim();
    if (!text && !post.images.length) throw new ReactionError(400, "A post needs text or an image; delete it instead of clearing it.");
    if (text === post.text) return undefined;
    const before = post.text;
    this.agentStore.set(post, { text, editedAt: Date.now(), ...(from ? { editedFrom: from } : {}) });
    this.emitPosts(room, [post]);
    return before;
  }

  /** Slack's Delete message on the owner's own post (post-edits.ts): its words go, a delivery on its way stops, and an agent that read it is told. */
  deletePost(id: ConversationId, postId: string): { item: Item } {
    const { room, post } = this.ownPost(id, postId);
    const before = post.text;
    const now = Date.now();
    const stop = (d: RoomDelivery): RoomDelivery => (d.state === "sending" ? { ...d, state: "stopped", at: now, error: "You deleted this post before it was delivered." } : d);
    this.agentStore.set(post, {
      text: "", images: [], deletedAt: now,
      ...(post.delivery ? { delivery: stop(post.delivery) } : {}), ...(post.deliveries ? { deliveries: post.deliveries.map(stop) } : {}),
    });
    this.emitPosts(room, [post]);
    void this.tellReaders(room, post, `x${now}`, place => deleteNotice(post, place, before));
    return { item: this.postItem(room, post) };
  }

  /** Each agent that already got the post gets `notice` as an owner input in the thread it got the post in. */
  private async tellReaders(room: string, post: RoomPost, key: string, notice: (place: string) => string): Promise<void> {
    const group = this.groups.row(room);
    const text = notice(group ? roomLabel(group) : "your DM");
    for (const d of deliveriesOf(post)) {
      if (d.state !== "delivered" || !d.thread) continue;
      try {
        await this.outbox.submit(d.thread, { text, requestId: `${key}:${room}:${post.id}:${d.target}`, whenBusy: "steer", ownerTurn: true });
      } catch (error) {
        this.log(`posts: telling ${d.target} about ${room} ${post.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Adds agents to a channel or Solo room and makes each new member's comm thread there in the background (`ensureComms`). */
  addMembers(id: ConversationId, agents: string[], wakeOn?: WakeOn, by: MemberChange["by"] = "owner"): { room: Room; added: AgentId[] } {
    const result = this.groups.addMembers(id, agents, wakeOn, by);
    if (result.added.length) void this.ensureComms();
    return result;
  }

  /**
   * Takes an agent out of a channel or Solo room (group-rooms.ts `removeMember`) and stops its comm thread there, as the room's Stop does,
   * so a turn it was in, or one waiting for a slot in pi-pool's queue, posts nothing after the remove. A later @mention starts a new turn.
   */
  async removeMember(id: ConversationId, agent: string, by: MemberChange["by"] = "owner"): Promise<{ room: Room; removed: boolean; wakeOn?: WakeOn }> {
    const result = this.groups.removeMember(id, agent, by);
    const thread = result.removed ? this.threads.registered(agent)?.comm?.[result.room.id] : undefined;
    if (thread) await this.host.abort(thread).catch(error => this.log(`rooms: stopping ${agent}'s comm thread ${thread} after its remove from ${result.room.id} failed: ${String(error)}`));
    return result;
  }

  /** Whether `thread` is a work thread, comm thread or filed job of a walk's test agent, a dropped one's too. */
  private testAgentThread(thread: string): boolean {
    return this.agents.record(thread)?.test === true || this.agentStore.droppedThreads.has(thread);
  }

  /**
   * An agent's set_room_member: adds `agent`, an agent id or name, to `room`, a channel or Solo room by id or `#name`, or takes it out.
   * The answer's `text` is the tool's result line. A walk's test agent changes only test agents in test rooms (test-reach.ts).
   */
  async memberAsAgent(thread: string, input: { room?: unknown; agent?: unknown; member?: unknown }): Promise<{ room: RoomId; agent: AgentId; member: boolean; text: string }> {
    const record = this.agents.ofComm(thread)?.record ?? this.agents.ofWorkThread(thread);
    if (!record) throw new ReactionError(404, `Thread ${thread} is no agent's comm thread or work thread; call set_room_member from the agent's own thread.`);
    if (typeof input.room !== "string" || !input.room.trim()) throw new ReactionError(400, "set_room_member names the room, such as ch_1a2b3c4d or #general.");
    if (typeof input.agent !== "string" || !input.agent.trim()) throw new ReactionError(400, "set_room_member names the agent by its id, such as ag_vent, or its name.");
    if (typeof input.member !== "boolean") throw new ReactionError(400, "set_room_member's member is true to add the agent or false to remove it.");
    // A test agent's call reads a real room or agent as one that does not exist, as its agent message reads a real thread.
    const row = this.groups.row(input.room.trim());
    if (!row || (record.test && !row.test)) throw new ReactionError(404, `No channel or Solo room ${input.room}; name it by its id, such as ch_1a2b3c4d, or as #name.`);
    const target = this.threads.registered(input.agent.trim());
    if (!target || (record.test && !target.test)) throw new ReactionError(404, `No agent ${input.agent}; name a registered agent by its id, such as ag_vent, or its name.`);
    const where = roomLabel(row);
    if (input.member) {
      const { added } = this.addMembers(row.id, [target.id], undefined, record.id);
      const text = added.length ? `Added ${target.name} to ${where}; it hears every post there from now on.` : `${target.name} is already in ${where}; nothing changed.`;
      return { room: row.id, agent: target.id, member: true, text };
    }
    const { removed } = await this.removeMember(row.id, target.id, record.id);
    const text = removed ? `Removed ${target.name} from ${where}; later posts no longer reach it, unless one @mentions it.` : `${target.name} is not in ${where}; nothing changed.`;
    return { room: row.id, agent: target.id, member: false, text };
  }

  /** The owner marks the thread of a room post done or reopens it (thread-done.ts); the room's watchers get its root at once. */
  threadDone(id: ConversationId, postId: string, input: { done?: unknown }): { item: Item } {
    const room = isRoomId(id) ? this.roomAgent(id).room : this.groups.row(id)?.id;
    if (!room) throw new NotFound(`No room ${id}; a thread is marked done in a DM, a channel or a Solo room.`);
    const posts = this.agentStore.postsOf(room);
    const post = posts.find(p => p.id === postId);
    if (!post) throw new NotFound(`No post ${postId} in ${id}.`);
    const root = threadRootOf(posts, post);
    const flag = markDone(root, doneInput(input));
    if (flag) {
      this.agentStore.set(root, { done: flag });
      this.emitPosts(room, [root]);
    }
    return { item: this.postItem(room, root) };
  }

  /** The owner pins a room post or un-pins it (pins.ts); the room's watchers get the post at once and re-read the header's Pinned list. */
  pin(id: ConversationId, postId: string, input: { pinned?: unknown }): { item: Item } {
    const room = isRoomId(id) ? this.roomAgent(id).room : this.groups.row(id)?.id;
    if (!room) throw new NotFound(`No room ${id}; a post is pinned in a DM, a channel or a Solo room.`);
    const post = this.agentStore.postsOf(room).find(p => p.id === postId);
    if (!post) throw new NotFound(`No post ${postId} in ${id}.`);
    const flag = markPin(post, pinInput(input));
    if (flag) {
      this.agentStore.set(post, { pinned: flag });
      this.emitPosts(room, [post]);
    }
    return { item: this.postItem(room, post) };
  }

  private setReaction(room: string, post: RoomPost, by: "owner" | AgentRecord["id"], emoji: string, on: boolean): void {
    const reactions = react(post, by, emoji, on);
    if (!reactions) return;
    this.agentStore.set(post, { reactions });
    this.emitPosts(room, [post]);
  }

  /** Room posts whose state changed, re-read and sent to the room's watchers. */
  private emitPosts(room: string, posts: RoomPost[]): void {
    const record = this.agents.record(room);
    if (record?.room === room) return this.rooms.changed(record, posts);
    const group = this.groups.row(room);
    if (group) this.groups.emit(group, posts);
  }

  private postItem(room: string, post: RoomPost): Item {
    const group = this.groups.row(room);
    return group ? this.groups.item(group, post) : this.rooms.item(post);
  }

  /** Drops a pending send the owner gave up on. A DM post is stored, so it stays. */
  discardSend(id: ConversationId, requestId: string): void {
    if (isRoomId(id) || this.isGroup(id)) throw new Error("A room post is stored; retry its delivery instead of discarding it.");
    const row = this.outbox.get(requestId);
    if (!row || row.conversation !== id) throw new NotFound(`No pending send ${requestId} in ${id}.`);
    this.outbox.discard(requestId);
  }

  /**
   * Each @mention in a thread send or a DM post goes to the mentioned agent's work thread as an agent message from the owner, once the send
   * reached pi-host. Only a registered agent is a target (`Threads.registered`): a mention of a job, a bare thread, a name only a job has
   * or an archived agent is not delivered. A mention pi-host did not take, as while it restarts for an install, stays in the outbox and
   * goes when pi-host is back (`Outbox.submit`), and reads queued meanwhile.
   */
  private async deliverMentions(row: Pick<OutboxRow, "requestId" | "conversation" | "text" | "mentions">): Promise<Delivery[]> {
    const deliveries: Delivery[] = [];
    const targets = new Map(row.mentions.flatMap(m => {
      const record = this.threads.registered(m);
      return record && !record.archived && record.workThread !== row.conversation && record.room !== row.conversation ? [[record.id, record] as const] : [];
    }));
    for (const [target, record] of targets) {
      const name = this.threads.principal(target).name;
      try {
        const sent = await this.outbox.submit(record.workThread, {
          text: row.text, requestId: `${row.requestId}:${target}`, whenBusy: "followUp",
          entry: { kind: "agent.message", data: { from: "owner", via: row.conversation } }, ownerTurn: true,
        });
        if (!sent) {
          deliveries.push({ target, name, state: "queued", at: Date.now() });
          continue;
        }
        const place = waitingPlace(sent.ticket?.place);
        deliveries.push({ target, name, state: place?.state === "queued" ? "queued" : "delivered", at: Date.now(), ...(place ? { queue: place } : {}) });
        this.queues.follow(record.workThread, sent.ticket?.place ?? null);
      } catch (error) {
        deliveries.push({ target, name, state: "failed", at: Date.now(), error: error instanceof Error ? error.message : String(error) });
      }
    }
    return deliveries;
  }

  /** A timeline page; the newest page of a thread also carries the sends pi-host has not shown yet, after its entries. */
  async items(id: ConversationId, opts: { before?: string; after?: string; around?: string; limit?: number }, split?: ItemsSplit): Promise<TimelinePage> {
    if (isRoomId(id)) return this.rooms.timeline(this.roomAgent(id), opts);
    if (this.isGroup(id)) return this.groups.timeline(id, opts);
    const page = await this.threads.timeline(id, opts, split);
    this.outbox.reconcile(id, page.items);
    if (opts.before || page.newer) return page;
    const pending = this.outbox.items(id);
    return pending.length ? { ...page, items: [...page.items, ...pending] } : page;
  }

  /**
   * POST /api/uploads: an attached file's bytes, kept under a fresh name; a send names the ref it returns. An image answers its size in
   * pixels; any other file (server/files.ts) answers the `name` the page passed and its size in bytes.
   */
  async upload(contentType: string, body: Readable, fileName?: string): Promise<ImageRef> {
    const mimeType = contentType.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
    const name = `${randomUUID()}.${uploadExtension(mimeType, isImage({ mimeType }) ? undefined : fileName)}`;
    const path = this.store.imagePath(name);
    try {
      await pipeline(body, createWriteStream(path));
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    const size = statSync(path).size;
    if (!size) {
      await rm(path, { force: true });
      throw new Error("An upload needs the file's bytes.");
    }
    if (isImage({ mimeType })) return { url: `/api/uploads/${name}`, mimeType, ...fileImageSize(path) };
    return { url: `/api/uploads/${name}`, mimeType, name: fileName?.trim().slice(0, 255) || "file", size };
  }

  /**
   * A send's image: a ref POST /api/uploads gave, whose file is here. A page loaded before b2058046 (11-03 15:01Z) still sends the image's
   * base64 bytes as `{data, mimeType}`; those are kept as an upload on arrival, because on 11-04 at 03:09Z the owner's open tab sent two
   * posts that way and both came back Not delivered with "No upload undefined". The server takes the send form of the build before the
   * current one in this way each time a release changes it, and pages reload themselves to the new build at a safe moment
   * (web/src/lib/api/reload.ts); each arrival logs a line, so the log shows when no older page sends it any more.
   */
  private uploaded(ref: ImageRef | LegacyImage): ImageRef {
    const legacy = ref as Partial<LegacyImage>;
    if (typeof legacy?.data === "string" && typeof legacy.mimeType === "string" && legacy.mimeType.startsWith("image/") && legacy.data) {
      const name = `${randomUUID()}.${legacy.mimeType.split("/")[1]!.replace(/[^a-z0-9]/g, "") || "bin"}`;
      const bytes = Buffer.from(legacy.data, "base64");
      writeFileSync(this.store.imagePath(name), bytes);
      this.log(`send: an inline image from a page on a web build before b2058046, kept as /api/uploads/${name}`);
      return { url: `/api/uploads/${name}`, mimeType: legacy.mimeType, ...imageSize(bytes) };
    }
    ref = ref as ImageRef;
    const name = typeof ref?.url === "string" && ref.url.startsWith("/api/uploads/") ? ref.url.slice("/api/uploads/".length).replace(/[^\w.-]/g, "") : "";
    if (!name || !existsSync(this.store.imagePath(name))) {
      throw new Error(`No upload ${String(ref?.url)}; post the image to POST /api/uploads first and send the {url, mimeType} it answers.`);
    }
    if (!isImage(ref)) {
      const label = typeof ref.name === "string" && ref.name.trim() ? ref.name.trim().slice(0, 255) : "file";
      return { url: `/api/uploads/${name}`, mimeType: ref.mimeType, name: label, size: statSync(this.store.imagePath(name)).size };
    }
    const image = withSize({ url: `/api/uploads/${name}`, mimeType: ref.mimeType }, () => fileImageSize(this.store.imagePath(name)));
    if (isModelImage(ref)) return image;
    const label = typeof ref.name === "string" && ref.name.trim() ? ref.name.trim().slice(0, 255) : "image";
    return { ...image, name: label, size: statSync(this.store.imagePath(name)).size };
  }

  /** Where an upload's bytes sit on this box, which an agent reads a file that is not an image from (server/files.ts). */
  uploadPath(ref: ImageRef): string {
    return this.store.imagePath(ref.url.slice("/api/uploads/".length).replace(/[^\w.-]/g, ""));
  }

  /** An attached image's bytes for a model; any other file, a TIFF or SVG image too, reaches the agent as a line with its path instead. */
  private readUpload(ref: ImageRef): { data: string; mimeType: string } | undefined {
    const name = ref.url.startsWith("/api/uploads/") ? ref.url.slice("/api/uploads/".length).replace(/[^\w.-]/g, "") : "";
    if (!name || !isModelImage(ref)) return undefined;
    try {
      return { data: readFileSync(this.store.imagePath(name)).toString("base64"), mimeType: ref.mimeType };
    } catch {
      return undefined;
    }
  }

  /** Stops the conversation's turn, a running one or one that waits for a working slot, and its wait line goes at the next queue read. */
  async abort(id: ConversationId): Promise<void> {
    if (this.isGroup(id)) {
      await this.groups.abort(id);
      for (const comm of this.groups.commThreads(this.groups.require(id))) this.queues.stopped(comm.thread);
      return;
    }
    if (isRoomId(id)) {
      const record = this.roomAgent(id);
      const threads = [...new Set([record.workThread, this.agents.roomThread(record)])];
      await Promise.all(threads.map(thread => this.host.abort(thread)));
      for (const thread of threads) this.queues.stopped(thread);
      return;
    }
    const { thread, conversation } = parseConversationId(id);
    await this.host.abort(thread, conversation === 1 ? undefined : conversation);
    this.queues.stopped(id);
  }

  /**
   * On a DM, a rename or archive changes the agent and its work thread, cwd changes the agent's home, which is its work thread's folder and
   * every comm thread's, and model and thinking level change the work thread and every comm thread, since a comm thread took the work
   * thread's model only when it was made (`threadModel`). `owner` says
   * the owner's own page sent the change, which an agent's record keeps for its model (`Agents.modelSet`).
   */
  async patch(id: ConversationId, patch: ConversationPatch, owner = false): Promise<ConversationHeader> {
    if (this.isGroup(id)) {
      this.groups.update(id, {
        ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.archived !== undefined ? { archived: patch.archived } : {}), ...(patch.test !== undefined ? { test: patch.test } : {}),
      });
      return this.header(id);
    }
    const { thread, conversation } = parseConversationId(isRoomId(id) ? this.roomAgent(id).workThread : id);
    if (patch.test !== undefined) {
      const record = conversation === 1 ? this.agents.ofWorkThread(thread) : undefined;
      if (patch.test !== true) throw new Error("An agent only turns into a test agent; test is true when given.");
      if (!record) throw new Error("Only an agent or a room turns into a test one; name the agent's DM room or its work thread.");
      this.agents.markTest(record);
    }
    if (conversation !== 1 && patch.name !== undefined) throw new Error("Rename the job's thread instead; a job inside a thread has no name of its own in pi-host.");
    if (conversation !== 1 && patch.cwd !== undefined) throw new Error("A job inside a thread runs in its thread's folder; move the thread's root instead.");
    // pi-host archives only a root thread, so the archive of a job inside a thread is the chat server's own flag.
    const jobArchive = conversation !== 1 && patch.archived !== undefined;
    if (jobArchive) this.threads.setJobArchived(thread, conversation, patch.archived!);
    // A job's model goes to that job conversation alone (`host.setJob`), never to the thread: on 12-01 at 05:59 KST 43 PATCHes of
    // agent factory's jobs went to `set` and moved its work thread off the Fable 5.2 the owner had set, while each job kept Fable (p483).
    const jobModel = conversation !== 1 && (patch.model !== undefined || patch.thinkingLevel !== undefined);
    if (jobModel) {
      if (patch.model !== undefined && !MODELS.models.some(m => `${m.provider}/${m.id}` === patch.model)) throw new Error(`A job runs only a model this chat offers, and ${patch.model} is not one.`);
      await this.host.setJob(thread, conversation, {
        ...(patch.model !== undefined ? { model: patch.model } : {}), ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
      }).catch(error => { throw new Error(`A job's model did not change: ${error instanceof Error ? error.message : String(error)}`); });
      void this.threads.refresh().catch(() => undefined);
    }
    const set = {
      ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.archived !== undefined && !jobArchive ? { archived: patch.archived } : {}),
      ...(patch.cwd !== undefined ? { cwd: projectCwd(this.config, patch.cwd) } : {}),
      ...(patch.model !== undefined && !jobModel ? { model: patch.model } : {}), ...(patch.thinkingLevel !== undefined && !jobModel ? { thinkingLevel: patch.thinkingLevel } : {}),
    };
    const known = patch.model === undefined || MODELS.models.some(m => `${m.provider}/${m.id}` === patch.model);
    if (!Object.keys(set).length) void this.threads.poll();
    else if (!(patch.cwd === undefined && known && this.threads.change(thread, set))) this.threads.put(await this.host.set(thread, set));
    const archivedAgent = conversation === 1 && patch.archived !== undefined ? this.agents.ofWorkThread(thread) : undefined;
    if (archivedAgent) await this.archiveRest(archivedAgent, patch.archived!);
    // A work thread's new folder is its agent's home: the record keeps it for the comm threads made later, and each comm thread it has
    // moves too, so its prompt reads the same AGENTS.md chain. The same call again finishes a move that stopped half way.
    const moved = conversation === 1 && set.cwd !== undefined ? this.agents.ofWorkThread(thread) : undefined;
    if (moved) {
      const home = set.cwd!;
      this.agents.homeSet(moved, home);
      await Promise.all(Object.values(moved.comm ?? {}).map(async comm => this.threads.put(await this.host.set(comm, { cwd: home }))));
    }
    const model = { ...(set.model !== undefined ? { model: set.model } : {}), ...(set.thinkingLevel !== undefined ? { thinkingLevel: set.thinkingLevel } : {}) };
    const record = conversation === 1 && Object.keys(model).length ? this.agents.ofWorkThread(thread) : undefined;
    if (record) this.agents.modelSet(record, { owner, model: this.modelOf(thread), newModel: set.model !== undefined, at: Date.now() });
    if (isRoomId(id) && Object.keys(model).length) {
      const comms = Object.values(this.roomAgent(id).comm ?? {});
      await Promise.all(comms.map(async comm => { if (!(known && this.threads.change(comm, model))) this.threads.put(await this.host.set(comm, model)); }));
    }
    return this.header(id);
  }

  /**
   * An agent's archive reaches every thread of it, since pi-host ends and refuses each archived thread on its own (`durable_set`): its comm
   * threads follow the work thread both ways, and its root job threads, such as a duty's or a check-in's, are archived with it and stay
   * archived when it comes back. Before this an archived agent's comm and job threads kept their kernels and took follow-ups. It sets only
   * the threads that differ, so the same archive sent again finishes one that was cut off.
   */
  private async archiveRest(record: AgentRecord, archived: boolean): Promise<void> {
    const rest = [...Object.values(record.comm ?? {}), ...(archived ? this.agents.jobThreads(record) : [])];
    await Promise.all(rest.map(async id => {
      const row = this.threads.thread(id);
      if (!row || row.archived === archived) return;
      try {
        if (!this.threads.change(id, { archived })) this.threads.put(await this.host.set(id, { archived }));
      } catch (error) {
        this.log(`agents: ${record.id}'s thread ${id} was not ${archived ? "archived" : "unarchived"}: ${String(error)}`);
      }
    }));
  }

  /** The model a thread runs, as `provider/id`. */
  private modelOf(thread: string): string | undefined {
    const row = this.threads.thread(thread);
    return row && `${row.provider}/${row.modelId}`;
  }

  /**
   * Records the owner as the setter of an agent's current model from his PATCH at `at`, which the request log holds, for a change he made
   * before the server kept the setter. Refused unless the log has his PATCH and no caller on the box sent a later one (hard: auth, since
   * this record tells the sweep whose choice a Fable work thread is).
   */
  async adoptOwnerModel(id: string, at: number): Promise<AgentSummary> {
    const record = this.agents.record(id);
    if (!record) throw new NotFound(`No agent ${id}`);
    const model = this.modelOf(record.workThread);
    if (!model) throw new Error(`No model is known for ${record.id}, since its work thread is not listed.`);
    const found = await ownerPatch(join(this.config.dataDir, "requests"), [record.room, record.workThread].map(one => `/api/c/${one}`), at);
    if (!found.owner) throw new Error(`No PATCH of ${record.room} or its work thread by the owner at ${at} is in the request log.`);
    if (found.later !== undefined) throw new Error(`A caller on this box sent a PATCH of ${record.id} at ${found.later}, after the owner's, so the model may be that caller's.`);
    this.agents.modelSet(record, { owner: true, model, newModel: false, at });
    return this.threads.agent(record.id)!;
  }

  /** A feed row from a box's relay: the room whose thread spoke reads its feed, and the relay client acks the row after it. */
  private async feedRow(row: FeedRow): Promise<void> {
    const comm = this.agents.ofComm(row.thread);
    if (comm && isGroupRoomId(comm.room)) return this.groups.feed(row.thread);
    const record = this.agents.ofWorkThread(row.thread) ?? comm?.record;
    if (record) await this.rooms.feed(record);
  }

  /**
   * The boxes other than the agent's own that keep a copy of its folder (folder-copy.ts): this server's box for an agent of another box,
   * since every duty and check-in job is made here (`boards.ts` `startDutyJob`), and the box of each root job thread of the agent.
   */
  private copyBoxes(record: AgentRecord): string[] {
    const routing = this.routing;
    if (!routing) return [];
    const boxes = new Set<string>(record.host === this.config.box ? [] : [this.config.box]);
    for (const thread of this.agents.jobThreads(record)) boxes.add(routing.boxOf(thread));
    boxes.delete(record.host);
    return [...boxes].filter(box => this.copies.dir(record, box) !== undefined);
  }

  /**
   * The corrections ledger GET /api/corrections answers a test agent on another box of `routing` with: its own copy there (pi-host own-ledger.ts), read
   * through that box's relay, as this box cannot see it. Its fence makes the copy before its first command runs, so no copy reads as an
   * empty ledger, never as the owner's ledger on this box.
   */
  async awayLedger(record: AgentRecord): Promise<unknown> {
    const file = await this.boxFiles(record.host).get(ownLedgerPath(agentFolderDir(this.agents.agentsDirOf(record), record)));
    return file.exists && file.text ? JSON.parse(file.text) : { corrections: [] };
  }

  /** Files on another box, through its relay. */
  private boxFiles(box: string): BoxFiles {
    const relay = () => {
      const found = this.routing?.relay(box);
      if (!found) throw new Error(`No relay for box ${box}, so its agent folders cannot be read here.`);
      return found;
    };
    return {
      get: async path => relay().fileGet(path), put: async (path, text) => relay().filePut(path, text), memory: async (dir, request) => relay().memory(dir, request),
      removeFolder: async path => relay().folderRemove(path),
      removeScratch: async name => relay().scratchRemove(name),
      removeEgressLog: async agent => relay().egressLogRemove(agent),
    };
  }

  /** The boxes a new agent can run on, with their link state and project folders. */
  agentHosts(): AgentHostList {
    const routing = this.routing;
    if (!routing) {
      const list = projectList(this.config);
      return { hosts: [{ box: this.config.box, label: this.config.box, self: true, state: "up", home: list.home, projects: list.projects.map(p => p.path) }] };
    }
    return {
      hosts: routing.list().map(b => {
        const link = routing.link(b.box);
        const info = routing.info(b.box);
        const usual = info && usualProject(info.projects, this.homesOn(b.box));
        return { box: b.box, label: b.label, self: b.box === this.config.box, state: link.state, since: link.since, ...(info ? { home: info.home, projects: info.projects } : {}), ...(usual ? { usualProject: usual } : {}) };
      }),
    };
  }

  /**
   * The project folders a new agent can run in on this box (`server/projects.ts`). `default`, the folder the Create agent dialog starts
   * on, is the one most real agents of this box run in, else the server's own default.
   */
  projects(): ProjectList {
    const list = projectList(this.config);
    return { ...list, default: usualProject(list.projects.map(p => p.path), this.homesOn(this.config.box)) ?? list.default };
  }

  /** The homes of the real agents on `box`: no archived agent and no walk's test agent. */
  private homesOn(box: string): string[] {
    return this.agents.list().filter(record => record.host === box && !record.archived && !record.test).map(record => record.home);
  }

  /**
   * A new agent: its work thread in the project folder its maker names (never the home folder), its record and its DM room, made at once.
   * The live server refuses a real agent with no folder named. With `kind: "job"` or a `parent`, the thread is a root job filed under that
   * agent instead. With `test` it is a walk's
   * throwaway agent, which no owner list, live event or badge shows (`AgentStore.isTest`). `brief`, the owner's words for what the agent is
   * for, becomes its brief.md: until 11-21 creation wrote none, so the knowledge manager agent (11-20) sat with an empty board and a
   * responsibility only its name held, and its check-ins said "nothing changed" for a day.
   */
  async createAgent(input: {
    name?: string; brief?: string; model?: string; thinkingLevel?: string; cwd?: string; kind?: "chat" | "job"; parent?: string; test?: boolean; host?: string;
    overlays?: unknown; corrections?: unknown; refuseHosts?: unknown; rulesAt?: unknown; harnessGlobal?: unknown;
  }, owner = false, caller?: Promise<Caller | undefined>): Promise<AgentSummary> {
    const box = input.host ?? this.config.box;
    const overlays = this.overlaysOf(input, box);
    const corrections = this.correctionsOf(input, box);
    const refuseHosts = this.refuseHostsOf(input);
    const rulesAt = this.rulesAtOf(input);
    const harnessGlobal = this.harnessGlobalOf(input, box);
    let cwd: string;
    let agentsDir: string | undefined;
    // A root job filed under an agent on the same box works in that agent's home. A walk's test agent, made for no app, and every agent
    // of a server with `projectDefault` get the box's first project. Any other create with no folder named is refused (`projectCwd`).
    const parent = input.parent ? this.agents.record(input.parent) : undefined;
    const named = input.cwd?.trim() ? input.cwd : parent?.host === box ? parent.home : undefined;
    const first = input.test === true || this.config.projectDefault === "first";
    if (box === this.config.box) cwd = projectCwd(this.config, named ?? (first ? projectList(this.config).projects[0]?.path : undefined));
    else {
      if (!this.routing?.has(box)) throw new Error(`No box ${box} runs agents; GET /api/agent-hosts lists the boxes.`);
      const info = this.routing.info(box);
      if (!info) throw new Error(`A new agent on ${box} needs its relay's hello first, for its project folders, and ${box} has not said hello since this server started.`);
      cwd = boxCwd(info, named ?? (first ? info.projects[0] : undefined));
      agentsDir = info.agentsDir;
    }
    let record: AgentRecord | undefined;
    const created = await this.threads.create({
      ...(input.name ? { name: input.name } : {}), model: input.model ?? MODELS.default.model, thinkingLevel: input.thinkingLevel ?? MODELS.default.thinkingLevel, cwd,
      ...(box === this.config.box ? {} : { box }),
    }, thread => {
      if (input.kind === "job" || input.parent) {
        this.store.state.threads[thread.id] = { kind: "job", ...(input.parent ? { parent: this.agents.record(input.parent)?.id ?? input.parent } : {}) };
        this.store.saveState([thread.id]);
        if (input.parent) this.agents.alias(thread.id, input.parent);
        return;
      }
      record = this.agents.add(thread, agentsDir, input.test === true, overlays, corrections, refuseHosts, rulesAt, harnessGlobal);
    });
    this.threads.put(created);
    // The answer does not wait for the new thread's first agent.ref: the outbox holds a send into the thread until it lands (outbox.ts
    // `refWritten`). On 11-23 that wait was two pi-host round trips of the create, and a thread list read that answered meanwhile held the
    // event loop before the answer went out.
    if (!record) return this.threads.agent(created.id)!;
    // `caller`, the thread or duty agent whose process sent the create (caller-thread.ts), read while the thread was made, is a test agent's maker.
    const maker = record.test ? await caller : undefined;
    if (maker) this.agents.madeBySet(record, maker);
    // The model of an agent the owner made in his Create agent dialog is his choice, as a later change from his page is (`patch`).
    if (owner) this.agents.modelSet(record, { owner, model: this.modelOf(created.id), newModel: true, at: Date.now() });
    if (input.brief?.trim()) await this.folders.writeBrief(record, input.brief.trim());
    await this.commonDuties(record.id, input.test === true);
    this.roomsChanged(record);
    return this.threads.agent(record.id)!;
  }

  /**
   * The checkout copies a blind run's driver asks a new test agent's fence to show at real checkout paths (pi-host fence.ts `Overlay`): a
   * list of `{ real, copy, keep?, standIns? }` absolute paths, on a test agent on a Linux box alone. pi-host checks the folders when the fence is made.
   */
  private overlaysOf(input: { overlays?: unknown; test?: boolean; kind?: string; parent?: string }, box: string): Overlay[] | undefined {
    if (input.overlays === undefined) return undefined;
    if (input.test !== true || input.kind === "job" || input.parent) throw new Error("A new agent's overlays are for a test agent only, made with test: true.");
    const pairs = parseOverlays(input.overlays);
    if (!pairs?.length) throw new Error(`A new agent's overlays are a list of { real, copy }, each an absolute path, a real checkout and its copy under ~/work, ~/scratch or ${CHECKOUT_ROOTS.join(" or ")}.`);
    const platform = box === this.config.box ? process.platform : this.routing?.info(box)?.platform;
    if (platform !== "linux") throw new Error(`A checkout copy at a real checkout's path is not available on ${platform === "darwin" ? "macOS" : platform ?? box}; it needs bwrap on Linux.`);
    // Each copy's folder by its path when the checkout is on this server's box (`copyRefusal`); pi-host checks it again at each fence.
    for (const pair of box === this.config.box ? pairs : []) {
      const why = copyRefusal(pair.copy);
      if (why) throw new Error(`A new agent's checkout copy is refused. ${why}`);
    }
    // Each kept path (`Overlay.keep`), checked on disk when the checkout is on this server's box; pi-host checks it again at each fence.
    // A message that starts with "A " answers 400 (http.ts).
    const kept = (real: string, path: string): string => {
      try {
        return keptPath(real, path, box === this.config.box);
      } catch (error) {
        throw new Error(`A new agent's kept path is refused. ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    return pairs.map(pair => ({ ...pair, ...pair.keep ? { keep: pair.keep.map(path => kept(pair.real, path)) } : {} }));
  }

  /**
   * The corrections ledger a blind run's driver names for a new test agent, shown in place of the owner's in its prompt, its board skill and
   * its fence (pi-host fence.ts `NamedLedger`): an absolute path under ~/work or ~/scratch to a file in the owner's ledger format. A file on
   * this server's box is checked here (`ledgerRefusal`); pi-host checks it again at each fence and starts no kernel without it.
   */
  private correctionsOf(input: { corrections?: unknown; test?: boolean; kind?: string; parent?: string }, box: string): string | undefined {
    if (input.corrections === undefined) return undefined;
    if (input.test !== true || input.kind === "job" || input.parent) throw new Error("A new agent's corrections file is for a test agent only, made with test: true.");
    const file = input.corrections;
    if (typeof file !== "string" || !isAbsolute(file)) throw new Error("A new agent's corrections is the absolute path of a ledger file under ~/work or ~/scratch.");
    const why = box === this.config.box ? ledgerRefusal(file) : undefined;
    if (why) throw new Error(why);
    return file;
  }

  /**
   * The hosts a blind run's driver closes to a new test agent's egress proxy (pi-host fence-net.ts `parseRefuseHosts`): exact host names, or
   * suffixes written `.convex.cloud` or `*.convex.cloud`. A request to one fails as an unreachable host does.
   */
  private refuseHostsOf(input: { refuseHosts?: unknown; test?: boolean; kind?: string; parent?: string }): string[] | undefined {
    if (input.refuseHosts === undefined) return undefined;
    if (input.test !== true || input.kind === "job" || input.parent) throw new Error("A new agent's refuseHosts are for a test agent only, made with test: true.");
    const hosts = parseRefuseHosts(input.refuseHosts);
    if (!hosts) throw new Error("A new agent's refuseHosts are a list of host names, each exact or a suffix written .example.com or *.example.com.");
    return hosts;
  }

  /**
   * The global harness store a blind run's driver names for a new test agent, read in place of the owner's global store by its prompt's
   * digest, its refines and its kernel's `rlm.harness` (pi-host fence.ts `harnessGlobalRefusal`): "empty", or an absolute path under ~/work or ~/scratch
   * to a harness_state.json, which is checked here when it is on this server's box.
   */
  private harnessGlobalOf(input: { harnessGlobal?: unknown; test?: boolean; kind?: string; parent?: string }, box: string): string | undefined {
    if (input.harnessGlobal === undefined) return undefined;
    if (input.test !== true || input.kind === "job" || input.parent) throw new Error("A new agent's harness-global is for a test agent only, made with test: true.");
    // A file on another box is checked by its shape alone, as this server cannot read that box's files.
    const why = box === this.config.box ? harnessGlobalRefusal(input.harnessGlobal)
      : isHarnessGlobal(input.harnessGlobal) ? undefined : `A new agent's harness-global is "empty" or the absolute path of a harness_state.json.`;
    if (why) throw new Error(why);
    return input.harnessGlobal as string;
  }

  /**
   * When a new test agent's threads load a path-scoped rule file (`AgentRecord.rulesAt`): "touch" at the first touch of its paths, "write",
   * the default, at the first write. A real agent gets it by `PUT /api/agents/:id/rules-at` from its owner.
   */
  private rulesAtOf(input: { rulesAt?: unknown; test?: boolean; kind?: string; parent?: string }): "touch" | undefined {
    if (input.rulesAt === undefined) return undefined;
    if (input.test !== true || input.kind === "job" || input.parent) throw new Error("A new agent's rulesAt is for a test agent only, made with test: true; a real agent's owner sets it with PUT /api/agents/:id/rules-at.");
    if (input.rulesAt !== "touch" && input.rulesAt !== "write") throw new Error('A new agent\'s rulesAt is "touch" or "write".');
    return input.rulesAt === "touch" ? "touch" : undefined;
  }

  /**
   * Sets the common daily duty "Area review" on a new agent (common-duties.ts, c249); the 3-hourly board push is its check-in. A walk's test
   * agent gets it paused, so a throwaway agent shows the duty and starts no daily job. A failure is logged and leaves the agent made.
   */
  private async commonDuties(agent: string, test: boolean): Promise<void> {
    try {
      if (this.boards.dutiesKept(agent)?.duties.some(duty => duty.name === AREA_REVIEW_NAME)) return;
      const { duties } = await this.boards.dutyAction(agent, { action: "set", duty: areaReviewDuty(agent) });
      const review = duties.find(row => row.duty.name === AREA_REVIEW_NAME);
      if (test && review) await this.boards.dutyAction(agent, { action: "pause", duty: review.duty.id });
    } catch (error) {
      this.log(`agent ${agent}: setting its common duties failed: ${String(error)}`);
    }
  }

  /** The agent's For list (for-me.ts); `id` is its agent id or one of its thread ids, so a pi-host tool passes its own thread. */
  forMeList(id: string, status: ForMeStatus | "all"): ForMeList {
    const record = this.forMeAgent(id);
    const list = this.forMe.list(record, status);
    return {
      ...list, items: list.items.map(item => {
        const later = this.later.mark(record.id, item.room, item.post);
        return later ? { ...item, later } : item;
      }),
    };
  }

  /**
   * Marks an item on the agent's For list completed or pending; a page that watches the list hears of a change at once. `messageId` is the
   * item's `<room>/<post>` id, or, when `id` is one of the agent's threads, any id its other room tools take (`agentPost`), such as p12 or
   * the [message id: ...] value: on 11-21 mark_message refused the raw message id that set_emoji had just taken for the same post.
   */
  markForMe(id: string, message: unknown, completed: boolean): { item: ForMeItem; pending: number } {
    const record = this.forMeAgent(id);
    const messageId = this.forMeItemId(id, message);
    const marked = this.forMe.mark(record, messageId, completed);
    if (!marked) throw new NotFound(`${messageId} is not on ${record.name}'s For list; pass an id that GET /api/agents/${record.id}/for-me?status=all lists.`);
    if (marked.changed) this.forMeChanged(record.id);
    return { item: marked.item, pending: marked.pending };
  }

  /**
   * Marks several items of the agent's For list at once, for Mark all completed and its Undo and for mark_message's message_ids, each named
   * as `markForMe` takes it: in 7 days to 11-25 real agents made 590 mark_message calls that one call with a list would have made.
   */
  markManyForMe(id: string, messages: readonly unknown[], completed: boolean): { changed: string[]; missing: string[]; pending: number } {
    const record = this.forMeAgent(id);
    const messageIds = [...new Set(messages.map(message => this.forMeItemId(id, message)))];
    const { changed, missing, pending } = this.forMe.markMany(record, messageIds, completed);
    if (missing.length === messageIds.length && missing.length) throw new NotFound(`None of ${missing.slice(0, 3).join(", ")} is on ${record.name}'s For list; pass ids that GET /api/agents/${record.id}/for-me?status=all lists.`);
    if (changed.length) this.forMeChanged(record.id);
    return { changed, missing, pending };
  }

  /**
   * The For item id `<room>/<post>` that `message` names: that form itself, or, when `id` is one of the agent's threads, any id its other room
   * tools take (`agentPost`), such as p12 or the [message id: ...] value.
   */
  private forMeItemId(id: string, message: unknown): string {
    const named = parseItemId(message);
    if (named) return `${named.room}/${named.post}`;
    if (!this.agents.ofComm(id) && !this.agents.ofWorkThread(id)) {
      throw new ReactionError(400, `${JSON.stringify(message ?? "")} is no For item id; pass messageId as <room id>/<post id>, such as dm_vent/p41 or ch_1a2b3c4d/p12.`);
    }
    const { room, post } = this.agentMessage(id, message, "mark_message");
    return `${room}/${post.id}`;
  }

  private forMeAgent(id: string): AgentRecord {
    const record = this.agents.record(id);
    if (!record) throw new NotFound(`No agent ${id}; pass an agent id such as ag_vent, or the id of one of its threads.`);
    return record;
  }

  /** Each page that watches `for:<agent>` gets the agent's pending count, computed only for agents some page watches. */
  private forMeChanged(only?: AgentRecord["id"]): void {
    const keys = new Set<string>();
    for (const client of this.clients) for (const key of client.watching.keys()) if (key.startsWith(FOR_ME_WATCH)) keys.add(key);
    for (const key of keys) {
      const record = this.agents.record(key.slice(FOR_ME_WATCH.length));
      if (record && (!only || record.id === only)) this.toWatchers(key, { type: "for_me", agent: record.id, pending: this.forMe.pending(record) });
    }
  }

  /** An agent's DM row; every agent has one. */
  openDm(agent: string): ConversationSummary {
    const record = this.agents.record(agent);
    if (!record) throw new NotFound(`No agent ${agent}.`);
    return this.rooms.summary(record);
  }

  /** The owner read the conversation to `seq`, or to its newest post. */
  markRead(id: ConversationId, seq?: number): void {
    if (isRoomId(id)) {
      this.rooms.markRead(this.roomAgent(id), seq);
      return;
    }
    if (this.isGroup(id)) {
      this.groups.markRead(id, seq);
      return;
    }
    this.store.state.reads[id] = { at: Date.now() };
    this.store.saveState([parseConversationId(id).thread]);
    void this.threads.refresh();
  }

  /**
   * The owner's page read to `seq`. A room shows a thread reply only as its root's count, so a read past every post the room shows moves
   * the read point past the replies after them too: in a DM they read with it, also in a thread whose root is off the page, while in a
   * channel or a Solo room each thread keeps its own read point (`readThread`).
   */
  readShown(id: ConversationId, seq?: number): void {
    const shown = (p: RoomPost): boolean => !p.threadRoot || !!p.alsoInChannel;
    const rooms = seq !== undefined && (isRoomId(id) || this.isGroup(id));
    this.markRead(id, rooms && !this.agentStore.postsOf(id as RoomId).some(p => p.seq > seq && shown(p)) ? undefined : seq);
  }

  /** The owner opened a thread of a channel or a Solo room, or a reply came while it was open: the thread reads to its newest reply (group-rooms.ts `readThread`). */
  readThread(id: ConversationId, root: string): void {
    if (!this.isGroup(id)) throw new NotFound(`No channel or Solo room ${id}; a DM's thread reads with the DM.`);
    this.groups.readThread(id, root);
  }

  /**
   * Mark all as read: reads each room to its newest post, a channel's or a Solo room's threads with it, and answers where each read point
   * was, which `restoreReads` puts back for Undo.
   */
  markAllRead(ids: readonly ConversationId[]): ReadPoint[] {
    return ids.map(id => {
      const was = this.store.state.reads[id];
      if (this.isGroup(id)) this.groups.readAll(id);
      else this.markRead(id);
      return { room: id, seq: was?.seq ?? 0, ...(was?.from ? { from: was.from } : {}), ...threadMarks(was) };
    });
  }

  /** Undo of Mark all as read: each room reads from where it did, unread from its marked post again when it had one, and its threads from where they did. */
  restoreReads(points: readonly ReadPoint[]): void {
    for (const point of points) {
      if (this.isGroup(point.room)) this.groups.restoreRead(point.room, point);
      else if (point.from && isRoomId(point.room)) this.roomUnreadFrom(point.room, point.from);
      else this.markRead(point.room, point.seq);
    }
  }

  // Live hub

  /** http.ts `serve` sets it; without it a page's socket read answers 503 and the page reads over HTTP. */
  socketRead: SocketRead | undefined;
  /** The last hello's lists, which the next hello reuses item by item (hello-lists.ts `helloLists`). */
  private readonly hello: { base?: HelloBase } = {};
  /** The most characters of list items one hello message carries (`helloMessages`); a spec sets it lower to split a fixture's hello. */
  helloPartChars = HELLO_PART_CHARS;
  /** How long an idle job stays in a hello's job and conversation lists after its last change (hello-lists.ts `helloJobs`, `helloConversations`); a test sets it lower. */
  helloJobWindowMs = JOB_HELLO_WINDOW_MS;

  /**
   * The lists every hello, `lists` and `buckets` answer and the marks' save read: the recent jobs (`helloJobs`) and the conversations with
   * only the recent job rows (`helloConversations`), both by `helloJobWindowMs`.
   */
  private helloSource(): { jobs: AgentSummary[]; conversations: ConversationSummary[] } {
    const now = Date.now();
    return { jobs: helloJobs(this.threads.jobList(), this.helloJobWindowMs, now), conversations: helloConversations(this.threads.conversations(), this.helloJobWindowMs, now) };
  }
  /** The events this server has sent, counted, with the count at the last one of each type (shared/event-marks.ts). */
  private readonly sent: EventsSent & { count: number } = { boot: randomUUID().slice(0, 8), count: 0, last: {} };
  /** The events that went to every page, a page that watches no room too, and their JSON text (`GET /api/debug/events`). */
  readonly toEveryPage = new PageEvents();
  /** The row event each job and conversation row last changed at, which a page's `?n=` reads against (row-marks.ts). */
  private readonly marks: RowMarks;

  /** The count of sent events now, which an /api answer begun now names: it holds every event sent so far. */
  eventMark(): string {
    return eventMark(this.sent.boot, this.sent.count);
  }

  /** Counts an event about to go to pages, whichever pages get it. */
  private counted(type: LiveEvent["type"]): void {
    this.sent.last[type] = ++this.sent.count;
  }

  private connect(socket: WebSocket, req?: IncomingMessage): void {
    const held = new URL(req?.url ?? "/", "http://x").searchParams;
    const client: Client = { socket, watching: new Map(), req, boards: parseBoardsParam(held.get("boards")), rows: held.get("sidebar") === "rows", times: held.get("times") === "ids" };
    if (held.get("items") === "delta") client.deltas = true;
    if (held.get("hosts") === "boxes") client.hosts = true;
    this.clients.add(client);
    // The counts as the socket joins: it gets every event sent from here on.
    const events: EventsSent = { boot: this.sent.boot, last: { ...this.sent.last } };
    // A socket that asked (`greet=ask`) gets its hello once the page says it opened (`Client.greet`).
    const opened = held.get("greet") === "ask" ? new Promise<void>(resolve => (client.greet = resolve)) : Promise.resolve();
    let ask = 0;
    void opened.then(() => {
      ask = ++this.sidebarAsks.count;
      return this.sidebar();
    }).then(built => {
      // The hello's sidebar is the one every page holds from here on, so the rows of the next change follow it on this page too.
      const sidebar = this.sidebarNow(built, ask);
      client.greeted = true;
      // A page's mark of this server or of one it took the marks from (row-marks.ts `from`).
      const mark = held.get("n");
      const boot = mark?.slice(0, mark.lastIndexOf("."));
      const since = boot && this.marks.knows(boot) ? parseMark(mark!, boot, this.marks.n) : undefined;
      const whole = helloLists(held, this.helloSource(), this.hello, { marks: this.marks, since, linked: !client.hosts });
      // A page that holds no lists yet gets the first screen's rows now and asks for the rest once his calls are done (`lists`).
      const first = held.get("first") === "1" && !whole.partial;
      const lists = first ? firstCut(whole, this.hello.base!, held.getAll("open")) : whole;
      const head = {
        type: "hello" as const, me: this.me(), sidebar, agents: this.threads.agents(), events, n: this.marks.n,
        ...(client.hosts ? { hosts: this.threads.boxLinksNow() } : {}), ...(first ? { rest: true as const } : {}),
      };
      // The parts the page holds as the server would send them stay out (shared/hello-parts.ts).
      const parts = { sidebar: head.sidebar, agents: head.agents, times: lists.times };
      const same = HELLO_PARTS.filter(part => held.has(PART_PARAM[part]) && held.get(PART_PARAM[part]) === partDigest(part, parts[part]));
      // A page that names the agents and the times entry by entry gets only the entries it does not hold (`partDelta`).
      const delta: PartDelta = {};
      for (const part of ENTRY_PARTS) {
        const entries = parseEntries(held.get(ENTRY_PARAM[part]));
        if (!entries || same.includes(part)) continue;
        const found = partDelta(part, entries, parts[part]);
        if (found === "same") same.push(part);
        else Object.assign(delta, { [part]: found });
      }
      const messages = helloMessages(head, lists, this.helloPartChars, same, delta);
      for (const message of messages) if (client.socket.readyState === WebSocket.OPEN) client.socket.send(message);
      const sentChars = (part: HelloPart): number =>
        same.includes(part) ? 0 : JSON.stringify(part === "agents" || part === "times" ? (delta[part] ?? parts[part]) : parts[part]).length;
      this.log(helloNote(messages, lists, first, helloPage(held, req), { agents: sentChars("agents"), times: sentChars("times") }));
    });
    socket.on("message", data => {
      let command: LiveCommand;
      try {
        command = JSON.parse(String(data)) as LiveCommand;
      } catch {
        return;
      }
      void this.command(client, command).catch(error => this.send1(client, { type: "error", message: error instanceof Error ? error.message : String(error) }));
    });
    socket.on("close", () => {
      this.clients.delete(client);
      for (const targets of client.watching.values()) for (const target of targets) void this.threads.unwatch(target);
    });
  }

  private async command(client: Client, command: LiveCommand): Promise<void> {
    if (command.type === "ping") return this.send1(client, { type: "pong" });
    if (command.type === "greet") {
      const greet = client.greet;
      client.greet = undefined;
      return greet?.();
    }
    if (command.type === "lists") {
      // The whole lists after a first cut (`firstCut`), in order with the events, so they are newer than every event before them.
      const lists = helloLists(new URLSearchParams(), this.helloSource(), this.hello, { marks: this.marks, linked: !client.hosts });
      for (const message of helloMessages({ type: "lists" }, lists, this.helloPartChars)) if (client.socket.readyState === WebSocket.OPEN) client.socket.send(message);
      return;
    }
    if (command.type === "buckets") {
      // In order with the events, so the items are newer than every event before them, as a `lists` answer is.
      helloLists(new URLSearchParams(), this.helloSource(), this.hello, { marks: this.marks });
      const base = this.hello.base!;
      const items = bucketItems(base, command.buckets);
      const head = JSON.stringify({ type: "buckets", times: base.times, buckets: command.buckets });
      const json = `${head.slice(0, -1)},"jobs":[${items.jobs.join(",")}],"conversations":[${items.conversations.join(",")}]}`;
      if (client.socket.readyState === WebSocket.OPEN) client.socket.send(json);
      this.log(`hello buckets ${JSON.stringify({ chars: json.length, buckets: Object.fromEntries(PARTIAL_LISTS.map(name => [name, command.buckets[name]?.length ?? 0])), ...helloPage(new URL(client.req?.url ?? "/", "http://x").searchParams, client.req) })}`);
      return;
    }
    if (command.type === "boards") {
      for (const [chat, key] of parseBoardsParam(command.held)) client.boards.set(chat, key);
      return;
    }
    if (command.type === "read") {
      const answer: { status: number; value?: unknown; error?: string } = await (this.socketRead?.(command.path, client.req) ?? Promise.resolve({ status: 503, error: "This server reads no route over the socket." }));
      const same = command.tag !== undefined && answer.status === 200 && answer.value !== undefined && answerTag(answer.value) === command.tag;
      return this.send1(client, same ? { type: "answer", id: command.id, status: 200, same: true } : { type: "answer", id: command.id, ...answer });
    }
    if (command.type === "watch") {
      if (client.watching.has(command.conversation)) return;
      // An agent's For list holds no thread open; the page gets its pending count now and on every change.
      if (command.conversation.startsWith(FOR_ME_WATCH)) {
        const record = this.forMeAgent(command.conversation.slice(FOR_ME_WATCH.length));
        client.watching.set(command.conversation, []);
        this.send1(client, { type: "for_me", agent: record.id, pending: this.forMe.pending(record) });
        return;
      }
      client.watching.set(command.conversation, []);
      if (command.conversation === LATER_TEST_WATCH) return;
      if (isRoomId(command.conversation)) {
        const record = this.roomAgent(command.conversation);
        if (command.after) {
          const items = this.rooms.since(record, command.after);
          if (items.length) this.send1(client, { type: "items", conversation: command.conversation, items });
        }
        this.send1(client, { type: "status", conversation: command.conversation, status: this.rooms.status(record) });
        this.send1(client, { type: "queue", conversation: command.conversation, place: this.queues.place(this.agents.roomThread(record)) });
        this.send1(client, { type: "waits", conversation: command.conversation, waits: this.roomWaits(command.conversation) });
        // The work thread for its status, and the comm thread, whose speaking calls are the room's posts.
        const targets = [...new Set([record.workThread, this.agents.roomThread(record)])];
        client.watching.set(command.conversation, targets);
        await Promise.all(targets.map(target => this.threads.watch(target)));
        return;
      }
      const group = this.groups.row(command.conversation);
      if (group) {
        if (command.after) {
          const items = this.groups.since(group.id, command.after);
          if (items.length) this.send1(client, { type: "items", conversation: command.conversation, items });
        }
        this.send1(client, { type: "status", conversation: command.conversation, status: this.groups.status(group) });
        this.send1(client, { type: "waits", conversation: command.conversation, waits: this.roomWaits(command.conversation) });
        // The members' comm threads for the room, whose speaking calls are its posts; a comm thread made later joins through `thread`.
        const targets = this.groups.commThreads(group).map(c => c.thread);
        client.watching.set(command.conversation, targets);
        await Promise.all(targets.map(target => this.threads.watch(target)));
        return;
      }
      if (command.after) {
        const page = await this.threads.timeline(command.conversation, { after: command.after, limit: 200 });
        this.outbox.reconcile(command.conversation, page.items);
        if (page.items.length) this.send1(client, { type: "items", conversation: command.conversation, items: page.items });
      }
      client.watching.set(command.conversation, [command.conversation]);
      const { status } = await this.threads.watch(command.conversation);
      // The list is read at the send, with no wait between, so every change numbered after it reaches this socket after it.
      const live = this.threads.liveItems(command.conversation);
      if (live) {
        this.outbox.reconcile(command.conversation, live.items);
        const items: Item[] = [...live.items, ...this.outbox.items(command.conversation)];
        // A socket that reads changes needs the list's number to follow them, an empty list's too.
        if (items.length || client.deltas) this.send1(client, { type: "items", conversation: command.conversation, items, rev: live.rev });
      }
      this.send1(client, { type: "status", conversation: command.conversation, status });
      this.send1(client, { type: "queue", conversation: command.conversation, place: this.queues.place(command.conversation) });
    } else if (command.type === "items") {
      // The page holds no list the last change follows, so it gets the list whole. A conversation it watches through a room has none.
      if (!client.watching.get(command.conversation)?.includes(command.conversation)) return;
      const live = this.threads.liveItems(command.conversation);
      if (live) this.send1(client, { type: "items", conversation: command.conversation, items: live.items, rev: live.rev });
    } else if (command.type === "unwatch") {
      const targets = client.watching.get(command.conversation);
      if (!targets) return;
      client.watching.delete(command.conversation);
      for (const target of targets) await this.threads.unwatch(target);
    }
  }

  private send1(client: Client, event: LiveEvent): void {
    if (client.socket.readyState === WebSocket.OPEN) client.socket.send(JSON.stringify(event));
  }

  /** Sends a room's status to every page; a test room's goes only to the pages that watch it, so a walk sees its own Stop come and go. */
  private roomStatus(room: ConversationId, status: RunStatus): void {
    const event: LiveEvent = { type: "status", conversation: room, status };
    if (this.agentStore.isTest(room)) this.toWatchers(room, event);
    else this.broadcast(event);
  }

  /** Sends an event to every page, except one about a walk's test agent, room or job, which no owner list shows. */
  broadcast(event: LiveEvent): void {
    this.counted(event.type);
    if (this.aboutTest(event)) return;
    const json = JSON.stringify(this.numbered(event));
    this.toEveryPage.sent(event.type, json.length);
    for (const client of this.clients) if (client.socket.readyState === WebSocket.OPEN) client.socket.send(json);
  }

  /**
   * A board change to every page: what changed to a page that holds the board kept before it, and the whole board to any other, which then
   * holds this one. On 11-23 agent factory's whole board was 219 KB of JSON and 80 KB on the wire in each event, to every open tab, while a
   * change touched one step; what changed came to 0.1 to 0.3 KB on the wire (~/work/p231-slow-calls/p231-board-event).
   * Both come without the finished steps' notes, as a page reads the board (shared/board-notes.ts).
   */
  private boardChanged(chatId: string, board: ChatBoard, before: ChatBoard | null, rest: Omit<Extract<LiveEvent, { type: "board" }>, "type" | "chatId" | "board" | "delta">): void {
    const whole: LiveEvent = { type: "board", chatId, board: openNotes(board), ...rest };
    this.counted(whole.type);
    if (this.aboutTest(whole)) return;
    const base = before && boardKey(before);
    const step = before && boardStep(before, board);
    let wholeJson: string | undefined;
    const deltaJson = base && step ? JSON.stringify({ type: "board", chatId, delta: openNotesDelta(boardDelta(base, board, [step])), ...rest } satisfies LiveEvent) : undefined;
    const key = boardKey(board);
    for (const client of this.clients) {
      if (client.socket.readyState !== WebSocket.OPEN) continue;
      client.socket.send(deltaJson && client.boards.get(chatId) === base ? deltaJson : (wholeJson ??= JSON.stringify(whole)));
      client.boards.set(chatId, key);
    }
    // What a page that held the board got: the change, or the whole board when the change has no short form. No page open counts no text.
    this.toEveryPage.sent(whole.type, (deltaJson ?? wholeJson)?.length ?? 0);
  }

  /** Where a stop keeps the row marks without chat.sqlite's caches (`keepMarks`). */
  private readonly marksFile: string;

  /**
   * Keeps the row marks for the next server, which takes them at its start (row-marks.ts `saved`), with each row's digest as the last
   * hello's lists read it, or as the server before kept it when this one built no hello. Until 12-05 the stop built the hello lists again
   * here to digest every row as it stood then: 278 to 305 ms of CPU on a copy of the live data for a server that had built no hello, in
   * the turn that held a hand-over's calls (~/work/p583-gc/stop-window). A server with neither builds them.
   */
  private keepMarks(): void {
    if (!this.hello.base && !this.marks.carried) helloLists(new URLSearchParams(), this.helloSource(), this.hello, { marks: this.marks });
    const saved = this.marks.saved(this.marks.carried ? undefined : seenRows(this.hello.base!));
    if (this.store.caches) void this.store.caches.write(ROW_MARKS, saved);
    else writeJson(this.marksFile, saved);
  }

  /** A row event with its number among row events, its rows marked with it (row-marks.ts); any other event as it is. */
  private numbered(event: LiveEvent): LiveEvent {
    if (event.type !== "job" && event.type !== "job_removed" && event.type !== "conversation" && event.type !== "status") return event;
    const n = this.marks.next();
    if (event.type === "job") this.marks.mark(["jobs"], [event.job.id], n);
    else if (event.type === "job_removed") this.marks.remove("jobs", event.id, n);
    else if (event.type === "conversation") this.marks.mark(["conversations"], [event.conversation.id], n);
    else this.marks.mark(PARTIAL_LISTS, [event.conversation], n);
    return { ...event, n };
  }

  private aboutTest(event: LiveEvent): boolean {
    const id = event.type === "agent" ? event.agent.id : event.type === "job" ? event.job.agent?.id ?? event.job.id
      : event.type === "conversation" ? event.conversation.agent ?? event.conversation.id : event.type === "room" ? event.room.id
      : event.type === "status" ? event.conversation : event.type === "board" || event.type === "board_row" || event.type === "duties" ? event.chatId
      : event.type === "accounts" ? event.thread ?? undefined : undefined;
    return id !== undefined && this.agentStore.isTest(id);
  }

  /** Sends a new post's notice to every page; a test room's goes only to the pages that watch it, so a walk can see its own. */
  private notice(post: RoomPost): void {
    const row = this.agentStore.groupRoom(post.room) ?? this.agentStore.rooms.rooms.find(r => r.id === post.room);
    if (!row) return;
    const reason = noticeReason(row, post, this.agentStore.postsOf(row.id), Date.now());
    if (!reason) return;
    const event: LiveEvent = { type: "notice", notice: noticeOf(row, post, reason, this.threads.principal(post.author), id => this.threads.principal(id).name) };
    if (this.agentStore.isTest(row.id)) this.toWatchers(row.id, event);
    else this.broadcast(event);
  }

  private toWatchers(conversation: ConversationId, event: LiveEvent): void {
    this.counted(event.type);
    const json = JSON.stringify(event);
    for (const client of this.clients) if (client.watching.has(conversation) && client.socket.readyState === WebSocket.OPEN) client.socket.send(json);
  }

  /**
   * A thread's live items changed (`Threads.liveList`): what changed to each watching socket that asked for changes, and the whole list
   * to any other. Both count as `items`, the event a page's reads are compared with (shared/event-marks.ts).
   */
  private itemsChanged(conversation: ConversationId, items: Item[], change: ItemsDelta): void {
    this.counted("items");
    let delta: string | undefined;
    let whole: string | undefined;
    for (const client of this.clients) {
      if (!client.watching.has(conversation) || client.socket.readyState !== WebSocket.OPEN) continue;
      client.socket.send(client.deltas
        ? (delta ??= JSON.stringify({ type: "items_delta", conversation, ...change } satisfies LiveEvent))
        : (whole ??= JSON.stringify({ type: "items", conversation, items, rev: change.rev } satisfies LiveEvent)));
    }
  }
}

export class NotFound extends Error {}

export { modelRef };

/**
 * The most characters of list items one hello message carries. A browser builds each socket message's string in one task before any
 * script runs: on 11-25 a cold load of live :5184 got a 2.5 MB hello (2,731 jobs, 3,025 conversations), and Chrome built its string for
 * 130 to 145 ms and the whole task took 528 to 697 ms at CPU rate 1 and 2,101 ms at rate 4 (~/work/p300-channel-open/trace-summary.md).
 * At 128 KB a part is about 7 ms of that string work at rate 1, and a reload's partial hello of 81 to 146 KB stays one or two messages.
 */
export const HELLO_PART_CHARS = 128 * 1024;

/**
 * Which page a socket is: how many seconds its last socket lived (`?lived=`), its name and web build (`?page=`, `?web=`, web live.svelte.ts),
 * the browser its user agent names, where it runs, and the peer port, which `ss -tnp` on the box ties to a process. On 12-01 and 12-02 box
 * pages got hellos of 1.2 to 6.0 MB at hand-overs and no line said which page they were (~/work/d2-box-hellos/summary.md).
 */
export type HelloPage = { lived: number | undefined; page: string | null; web: string | null; ua: string | null; via: ClientVia; port: number | undefined };

export function helloPage(held: URLSearchParams, req: IncomingMessage | undefined): HelloPage {
  const lived = Number(held.get("lived") ?? NaN);
  const web = held.get("web");
  return {
    lived: Number.isFinite(lived) ? lived : undefined, page: held.get("page"), web: web && (/index-([^./]+)\.js$/.exec(web)?.[1] ?? web),
    ua: /\b(HeadlessChrome|Edg|Chrome|Firefox|Safari)\//.exec(String(req?.headers["user-agent"] ?? ""))?.[1] ?? null,
    via: req ? viaOf(req) : "local", port: req?.socket.remotePort,
  };
}

/**
 * The journal line of one hello: its characters and `list_part` count, the kind, the buckets a partial hello resent, and which page got it
 * (`helloPage`). Until 12-02 no line gave a hello's size with its socket's age, and a walk's own pages measured hellos only after sockets of
 * 3 to 33 min, since releases came that often (p486).
 */
export function helloNote(messages: readonly string[], lists: HelloLists, first: boolean, page: HelloPage, partChars?: Record<"agents" | "times", number>): string {
  const chars = messages.reduce((sum, message) => sum + message.length, 0);
  const partial = lists.partial;
  const known = Object.fromEntries(Object.entries(page).filter(([, value]) => value !== undefined && value !== null));
  return `hello ${JSON.stringify({
    chars, parts: messages.length - 1, kind: first ? "first" : partial ? "partial" : "whole",
    ...(partial ? { buckets: Object.fromEntries(PARTIAL_LISTS.map(name => [name, partial[name]?.length ?? 0])) } : {}),
    ...(lists.rows ? { rowBuckets: Object.fromEntries(PARTIAL_LISTS.map(name => [name, Object.keys(lists.rows?.[name] ?? {}).length])) } : {}),
    ...(partChars ? { partChars } : {}),
    ...known,
  })}`;
}

/**
 * The hello as socket messages. While its lists' items fit in `budget` characters it is one whole hello. Else the hello carries the first
 * part of the items and `parts`, the number of `list_part` messages that follow it with the rest, in list order, which the page joins
 * before it takes the lists (stores.svelte.ts). The item JSON comes from `helloLists` (hello-lists.ts), so no item is stringified again here.
 */
export function helloMessages(
  head: Pick<Extract<LiveEvent, { type: "hello" }>, "type" | "me" | "sidebar" | "agents" | "events" | "rest" | "n" | "hosts"> | { type: "lists" }, lists: HelloLists, budget: number,
  same: readonly HelloPart[] = [], delta: PartDelta = {},
): string[] {
  const empty = (): Record<PartialList, string[]> => ({ jobs: [], conversations: [] });
  const parts = [empty()];
  let size = 0;
  for (const name of PARTIAL_LISTS) {
    for (const item of lists[name]) {
      if (size && size + item.length > budget) {
        parts.push(empty());
        size = 0;
      }
      parts.at(-1)![name].push(item);
      size += item.length + 1;
    }
  }
  const body = (part: Record<PartialList, string[]>): string => `"jobs":[${part.jobs.join(",")}],"conversations":[${part.conversations.join(",")}]`;
  const [first, ...rest] = parts;
  const whole: Record<string, unknown> = { ...head, times: lists.times };
  // A part the page named as it holds it goes as its name in `same` (shared/hello-parts.ts).
  for (const part of same) delete whole[part];
  // A part the page named entry by entry goes as the entries it does not hold (shared/hello-parts.ts `partDelta`).
  for (const part of Object.keys(delta)) delete whole[part];
  const hello = JSON.stringify({
    ...whole, ...(same.length ? { same } : {}), ...(Object.keys(delta).length ? { delta } : {}), ...(lists.partial ? { partial: lists.partial } : {}), ...(lists.rows ? { rows: lists.rows } : {}), ...(lists.gone ? { gone: lists.gone } : {}),
    ...(rest.length ? { parts: rest.length } : {}),
  });
  return [`${hello.slice(0, -1)},${body(first!)}}`, ...rest.map(part => `{"type":"list_part",${body(part)}}`)];
}
