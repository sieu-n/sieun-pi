import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { SessionSummary } from "prime-agent";
import type { DaemonClient } from "./daemon-sdk.ts";
import { parseSummaries, PROJECTION_SLICE_MS } from "./chat-catalog.ts";
import { noteWork } from "./chat-latency.ts";
import { keptFirst } from "./first-task.ts";

/**
 * The live fields Prime's daemon row carries only while they are set: `waitingFor` and `waitingSince` during an extension's wait,
 * `directAttachedClients` above 0, and `holdsDetachedProcesses`, `hasActiveHeartbeat` and `isQuotaParked` only when true. A newer row without
 * one means it cleared. Until 10-27 a row kept the old value: a run that once waited for a pi-pool slot read `waitingFor` after it got the
 * slot, so from 02:39Z us-metal02's watch counted 0 to 5 of the 12 slot holders as working and d7 read their trees as quiet (31.92 GB at
 * 02:58Z), while `prime-agent list` named 12 working.
 */
const SPARSE_FIELDS = ["waitingFor", "waitingSince", "credentialPark", "directAttachedClients", "holdsDetachedProcesses", "hasActiveHeartbeat", "isQuotaParked",
  "pendingCwd"] as const;
/**
 * The verdict Prime sends on a row only while it is current (`isSummaryCurrent`), on live and saved rows alike, so a newer row without it means
 * a later message landed. A kept taskState "waiting" would read a resumed session as still parked (`primePark` in src/slot-park.ts).
 */
const CURRENT_FIELDS = ["taskState"] as const;

const LIVE_FIELDS = ["activeSessionId", "rosterStatus", "isStreaming", "isCompacting", "isBashRunning", "isRunningTools", "hasRunningRlmChildren", "isSessionActive",
  "workerState", "workerPid", ...SPARSE_FIELDS] as const;

/** The key the daemon merges its own `list all` by, so a live roster row replaces the saved row of the same session. */
export const rowKey = (row: SessionSummary): string => row.sessionFile ?? `id:${row.sessionId}`;

/**
 * What a session's worker holds while it is loaded, which the daemon's full list leaves off a saved row. A row the roster dropped kept them
 * until 11-24, so the Mac's copy listed 01a20f99 on claude-opus-5-5/off from its unload at 22:09:52Z and its archive at 22:16Z until the full
 * list at 22:30:52Z, and d7 counted it in sessions_off_high at 22:14Z and 22:30Z.
 */
const LOADED_FIELDS = ["model", "thinkingLevel"] as const;

/** A row as saved: the daemon's passivated form of a session whose worker stopped. */
export function saved(row: SessionSummary): SessionSummary {
  const copy: Record<string, unknown> = { ...row, activity: "idle" };
  for (const field of [...LIVE_FIELDS, ...LOADED_FIELDS]) delete copy[field];
  return copy as unknown as SessionSummary;
}

/** The rows with a roster list laid over them: its rows replace or join theirs, and a row live before but missing from it is saved now. */
export function rosterMerge(rows: ReadonlyMap<string, SessionSummary>, live: readonly SessionSummary[]): Map<string, SessionSummary> {
  const next = new Map(rows);
  const liveKeys = new Set(live.map(rowKey));
  for (const [key, row] of next) if (row.activeSessionId !== undefined && !liveKeys.has(key)) next.set(key, saved(row));
  for (const row of live) { dropStarting(next, row); next.set(rowKey(row), merged(next.get(rowKey(row)), row)); }
  return next;
}

/**
 * A subagent's roster entry before its session file exists names its child id as its session id and has no file, so it sits under key
 * `id:<child id>`. Its real row comes under its file's key and takes its place. On 10-18 on us-metal02 the starting row stayed beside the
 * real one until the next full list, so the chat listed the job twice under one key and the page threw each_key_duplicate about every 3 s.
 */
function dropStarting(rows: Map<string, SessionSummary>, row: SessionSummary): void {
  if (!row.sessionFile || !row.rlmChildId) return;
  const key = `id:${row.rlmChildId}`;
  const starting = rows.get(key);
  if (starting && !starting.sessionFile && starting.rlmChildId === row.rlmChildId && starting.parentSessionId === row.parentSessionId) rows.delete(key);
}

/**
 * A row laid over the copy's row of the same session. A row with no active session is saved, so it drops the old row's live fields: the
 * roster lists inactive agents too (233 of 336 entries on the box on 10-18), and a spread alone kept the stopped worker's active session id.
 * The fields the daemon leaves out while unset (SPARSE_FIELDS) or no longer current (CURRENT_FIELDS) come from the new row alone.
 */
function merged(old: SessionSummary | undefined, row: SessionSummary): SessionSummary {
  const kept: Record<string, unknown> = { ...old };
  for (const field of [...SPARSE_FIELDS, ...CURRENT_FIELDS]) delete kept[field];
  const next = { ...kept, ...row } as SessionSummary;
  return row.activeSessionId === undefined ? saved(next) : next;
}

/**
 * The roster's agent id for a row, as the daemon forms it (rosterAgentIdForSummary): a subagent is its parent's session path and child id, any
 * other session its session id. The daemon canonicalizes the parent path; the listed path is the same string on both boxes today.
 */
export function agentIdOf(row: Pick<SessionSummary, "runtimeKind" | "rlmChildId" | "sessionId" | "parentSessionPath" | "parentActiveSessionId">): string {
  if (row.runtimeKind === "subagent" && row.rlmChildId) {
    const parent = row.parentSessionPath ?? row.parentActiveSessionId;
    return parent ? `${parent}#${row.rlmChildId}` : row.rlmChildId;
  }
  return row.sessionId;
}

/** True when two JSON values hold the same data; a row from a list or a clone has only plain objects, arrays and primitives. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((value, at) => sameJson(value, (b as unknown[])[at]));
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (!Object.hasOwn(b, key) || !sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  return true;
}

/**
 * A full list's rows by rowKey, in the copy's order with new keys after, each row equal to the copy's row kept as that same object. The
 * catalog's index, its projections, the other boxes' mirrored rows and the save's JSON all key on row objects, so a list that made every row
 * new made them all run on every row. Each 30 min Mac list did that to its 2,864 rows: the chat's loop stalled 270 ms in the median of 246
 * such minutes from 11-18 to 12-02 against 103 ms in all minutes, and 2.4 s at 06:55Z on 12-02 with a 1.1 s minor GC. In a scratch serve
 * with both boxes' copies that day, one of ten such lists held the loop 2.5 s in one SessionIndex.update, and with the rows kept no list held
 * it over 74 ms. Comparing takes about 65 ms for this box's 12,992 rows, so it gives the loop a turn every PROJECTION_SLICE_MS.
 */
export async function keptRows(copy: ReadonlyMap<string, SessionSummary>, listed: readonly SessionSummary[]): Promise<Map<string, SessionSummary>> {
  const fresh = new Map(listed.map(row => [rowKey(row), row]));
  const rows = new Map<string, SessionSummary>();
  let slice = performance.now();
  for (const [key, row] of copy) {
    const now = fresh.get(key);
    if (now === undefined) continue;
    rows.set(key, sameJson(row, now) ? row : now);
    if (performance.now() - slice >= PROJECTION_SLICE_MS) { await new Promise<void>(resolve => { setImmediate(resolve); }); slice = performance.now(); }
  }
  for (const [key, row] of fresh) if (!rows.has(key)) rows.set(key, row);
  return rows;
}

/** Every live row's agent id to its row key, so a later removal finds its row. */
export function liveAgents(rows: ReadonlyMap<string, SessionSummary>): Map<string, string> {
  const agents = new Map<string, string>();
  for (const [key, row] of rows) if (row.activeSessionId !== undefined) agents.set(agentIdOf(row), key);
  return agents;
}

/** One `roster_update`: the agents whose summary changed, and the agent ids that left the roster. */
export type RosterUpdate = { changed?: { agentId: string; status?: string; summary: Partial<SessionSummary> & { sessionId: string } }[]; removed?: string[]; resync?: true };

/**
 * A roster_update laid over the rows in place: a changed agent's summary replaces or joins its row, and a removed one's row is saved. It returns
 * true when the update names an agent the rows cannot place, so the caller lists the roster to catch up.
 * It sets `ids.changed` when a row joined or left or a row's session id or active session id changed, so the caller's `idsVersion` moves.
 *
 * Until 10-30 each update copied the whole map first. With 7,876 rows on us-metal02 and about 330 updates a minute, that copy was 375 MB of
 * the 1,012 MB a minute a scratch serve on a copy of the live data dir allocated, and the live chat ran a major GC nearly every minute.
 */
export function applyRosterUpdate(rows: Map<string, SessionSummary>, agents: Map<string, string>, update: RosterUpdate, ids = { changed: false }): boolean {
  let unknown = update.resync === true;
  for (const entry of update.changed ?? []) {
    const row = keptFirst({ ...entry.summary, ...(entry.status ? { rosterStatus: entry.status } : {}) } as SessionSummary);
    const key = rowKey(row);
    const size = rows.size;
    dropStarting(rows, row);
    const before = rows.get(key);
    const next = merged(before, row);
    rows.set(key, next);
    if (rows.size !== size || before?.sessionId !== next.sessionId || before?.activeSessionId !== next.activeSessionId) ids.changed = true;
    agents.set(entry.agentId, key);
  }
  for (const agentId of update.removed ?? []) {
    const key = agents.get(agentId) ?? keyOfAgent(rows, agentId);
    const row = key === undefined ? undefined : rows.get(key);
    if (key === undefined || !row) { unknown = true; continue; }
    rows.set(key, saved(row));
    if (row.activeSessionId !== undefined) ids.changed = true;
    agents.delete(agentId);
  }
  return unknown;
}

function keyOfAgent(rows: ReadonlyMap<string, SessionSummary>, agentId: string): string | undefined {
  for (const [key, row] of rows) if (agentIdOf(row) === agentId) return key;
  return undefined;
}

/**
 * How old a box's last full list may get before its copy runs one again in the background. Owner, 10-18 15:18 KST: "그냥 종종 싱크 맞춰"
 * (just sync now and then); the roster stream keeps live rows current between. The Mac's full list was 3,051 rows, 38 MB and 11.0 s on 10-18.
 */
export const RESYNC_MS = 30 * 60_000;
/** A full list writes the copy to disk at once, and other changes at most this often, since the Mac's copy is about 38 MB of JSON to write. */
const SAVE_MS = 5 * 60_000;
/** A save writes the copy in pieces of about this many characters, so no piece needs one buffer of the whole file. */
const SAVE_CHUNK_CHARS = 1 << 20;
/** Updates the rows cannot place within this wait share one roster list. */
const CATCH_UP_MS = 1000;

/** connecting: no answer yet on this link (start, or the link just closed); up: subscribed to the roster; down: the last connect failed. */
export type PeerState = "connecting" | "up" | "down";

/**
 * The copy on disk: the rows, and when their last full list ran. A save puts the header, each row and the closing on lines of their own, so
 * the file stays one JSON value and `readCopy` parses it a row at a time.
 */
type SavedCopy = { version: 1; fullAt: number; rows: SessionSummary[] };

/**
 * The copy in `file`, parsed one row line at a time with a turn for the event loop every PROJECTION_SLICE_MS. A copy saved on one line, as
 * before 10-26, is parsed whole. At the 06:41:36Z start on 10-26 the Mac's 38 MB copy and this box's 46 MB one each held the main thread about
 * 0.25 s in one JSON.parse, while the reads of the start waited behind them.
 */
export async function readCopy(file: string): Promise<Partial<SavedCopy>> {
  const data = await readFile(file);
  let end = data.indexOf(0x0a);
  if (end < 0) return JSON.parse(data.toString("utf8")) as Partial<SavedCopy>;
  const copy = JSON.parse(`${data.toString("utf8", 0, end)}]}`) as Partial<SavedCopy>;
  const rows: unknown[] = [];
  let slice = performance.now();
  for (let start = end + 1; start < data.length; start = end + 1) {
    end = data.indexOf(0x0a, start);
    if (end < 0) end = data.length;
    const line = data.toString("utf8", start, end);
    if (line === "]}") return { ...copy, rows: rows as SessionSummary[] };
    if (line) rows.push(JSON.parse(line.endsWith(",") ? line.slice(0, -1) : line));
    if (performance.now() - slice >= PROJECTION_SLICE_MS) { await new Promise<void>(resolve => { setImmediate(resolve); }); slice = performance.now(); }
  }
  throw new Error("the copy ends before its closing line");
}

/**
 * How long a roster list on a peer's link goes unanswered before the peer asks whether a new connection to the box answers (`probe`). The
 * Mac's roster lists answered in 0.2 s at the median and 7.7 s at p99 over 40,831 Mac lists to 12-03. From 05:49:51Z to 05:58:54Z on 12-03
 * the link to the Mac carried a roster list that never answered while the relay read the Mac each minute over new connections, and the idle
 * check's get_state to it timed out at 30 s in each of 9 minutes. Lists on that link closed after 950 to 1,040 s, Linux's TCP retransmit
 * limit, 18 times from 11-26 to 12-03.
 */
export const ROSTER_STALL_MS = 20_000;

export type PeerOptions = {
  /** The box's hosts.json name, for logs and errors. */
  name: string;
  client: DaemonClient;
  /**
   * A new client for one full list, closed once it answers. Unset, the full list goes through `client`, and every reply on that link waits
   * behind its answer: on 10-28 the Mac's supervisor answered get_state in 6 ms at 16:19:11Z and 16:19:35Z, and the chat on us-metal02 read
   * the first as a 30 s timeout and the second after 26.8 s, at 16:20:02.6Z, when the Mac's 2,869-row full list that began at 16:18:20Z ended.
   * Each 30 min resync held the idle checks on that link 7.9 to 21.8 s the same way that day.
   */
  fullClient?: () => DaemonClient;
  /**
   * The full list off the main thread, as the daemon's `{ sessions }` (src/full-list.ts); when it returns a promise, that runs instead of a
   * request on `fullClient` or `client`. This box's 65 MB list held the chat's event loop 777 ms and a major GC 814 ms more at 06:24Z on 11-01.
   */
  fullList?: () => Promise<unknown> | null;
  /** Where the copy is kept across restarts; null keeps it in memory only. */
  file: string | null;
  /** Deadlines of the socket connect, the daemon hello and roster_subscribe on this link. */
  deadlines: { socketMs: number; helloMs: number; subscribeMs?: number };
  /** Roster updates are laid into one change per this wait. */
  changeMs: number;
  /** The wait before a closed or failed link connects again. */
  reconnectMs: number;
  /** Why the box cannot be dialed now, such as Tailscale reading it offline, so the connect fails at once instead of on its deadlines; null to dial. */
  reach?: () => Promise<string | null>;
  /**
   * Set: the link never subscribes to the roster, and the copy lists the roster (live sessions only) every this many ms instead. Unset: the
   * copy follows the roster_update stream.
   */
  pollMs?: number;
  /**
   * Whether a new connection to the box answers its hello now (`HostCatalogs` dials one through the bridge). Set, a roster list on `client`
   * with no answer in ROSTER_STALL_MS asks it, and a yes means `client`'s link died while the box stayed up, so the link is dropped and dialed
   * again. Unset, a roster list waits until the link closes.
   */
  probe?: () => Promise<boolean>;
  /** The wait before `probe` is asked; unset, ROSTER_STALL_MS. */
  stallMs?: number;
  log: (line: string) => void;
  /** The rows or the state changed. */
  onChange: () => void;
  onHello?: (hello: { appVersion?: string; supervisorGeneration?: string }) => void;
};

/**
 * One box's sessions, kept here so every page and list reads them from memory. The copy starts from the disk copy of the last run, a
 * connect lays the box's roster list (live sessions only) over it, roster_update messages keep it current, and a full list runs only when
 * there is no copy or the last one is RESYNC_MS old, in the background. Every box, this one included, goes through the same copy.
 */
export class SessionPeer {
  /** The rows by rowKey. */
  private rows = new Map<string, SessionSummary>();
  /** Each roster agent id the updates named, to the row key it changed. */
  private agents = new Map<string, string>();
  /** True once the copy holds rows from a full list, this run's or the disk copy's. */
  listed = false;
  /** True once a full list or roster list of this run answered, so a session the copy lacks is known to be off the roster. */
  synced = false;
  /** When the copy's last full list answered, in epoch ms. */
  fullAt = 0;
  state: PeerState = "connecting";
  subscribed = false;
  error: string | undefined;
  /** How many full lists, roster lists and roster updates this copy took since the service started. */
  readonly counts = { full: 0, roster: 0, updates: 0 };
  /** Goes up on every change of the rows or the state, so a reader's index of them knows when to rebuild. */
  version = 0;
  /**
   * Goes up when the rows' session ids or active session ids may have changed: a row joined, left, started or stopped, or the state moved.
   * Most of the ~330 roster updates a minute on us-metal02 change only a live row's status or activity, and until 11-04 each one made the
   * catalog's `ownNow` and `isActive` build Sets of all ~8,400 rows' ids again: 2.4 s of main-thread time from 22:15:00Z to 22:17:27Z on 11-03,
   * and Sets that size go to V8's large-object space, which only a major GC frees. That minute ended in an 847 ms major GC and a 1.4 s stall.
   */
  idsVersion = 0;
  private readonly loading: Promise<void>;
  private connecting: Promise<void> | undefined;
  private syncing: Promise<void> | undefined;
  private syncNext: Promise<void> | undefined;
  /** The last failed sync's message, logged once until a sync answers or another failure comes. */
  private failure: string | undefined;
  private fullList: Promise<void> | undefined;
  private changeTimer: ReturnType<typeof setTimeout> | undefined;
  private catchUpTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private resyncTimer: ReturnType<typeof setTimeout> | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly options: PeerOptions) {
    options.client.onMessage(message => { if (message.type === "roster_update") this.onRoster(message as RosterUpdate); });
    options.client.onClose(error => {
      this.subscribed = false;
      this.error = error.message;
      this.setState("connecting");
      this.scheduleReconnect();
    });
    this.loading = this.load();
  }

  get name(): string { return this.options.name; }

  /** Resolves once the disk copy of the last run is read (or found missing), so a caller right after a start sees what it saved. */
  loaded(): Promise<void> { return this.loading; }

  /**
   * The rows as the box's daemon gave them; every live row reads as saved while the box is down. The answer is kept per `version`, since each
   * watch tick asks for it several times: on 10-24, with the Mac down for 30 min, copying every row to its saved form on each call held the
   * chat's event loop up to 376 ms and 59 s in 50 min (CPU profile pid626077).
   */
  list(): readonly SessionSummary[] {
    if (this.answer?.version !== this.version) {
      const rows = [...this.rows.values()];
      this.answer = { version: this.version, rows: this.state === "down" ? rows.map(saved) : rows };
    }
    return this.answer.rows;
  }
  private answer: { version: number; rows: readonly SessionSummary[] } | undefined;

  /** True when the box's daemon runs the session (a session id or active session id) now. */
  isActive(id: string): boolean {
    if (this.state === "down") return false;
    if (this.active?.version !== this.idsVersion) {
      const ids = new Set<string>();
      for (const row of this.rows.values()) if (row.activeSessionId !== undefined) { ids.add(row.sessionId); ids.add(row.activeSessionId); }
      this.active = { version: this.idsVersion, ids };
    }
    return this.active.ids.has(id);
  }
  /**
   * The session ids and active session ids of the rows with a worker, as of `idsVersion`. Until 10-20 each call walked every row, and the catalog
   * asks for each row this box and the Mac both list on every projection: 2.2 s of a 304 s profile of a scratch serve on a copy of the live data dir.
   */
  private active: { version: number; ids: Set<string> } | undefined;

  /**
   * The rows with a worker, as `list` holds them now; none while the box is down. Their keys are kept per `idsVersion`, so a status-only roster
   * update costs a lookup per live row (a few hundred) instead of a pass over every row (about 8,400). At 23:21:49Z on 11-03 the idle unload's
   * park watch walked `list` on each of these updates, and with CI on 38 of 80 cores that pass sat 0.8 s between two CPU samples inside a
   * 1.3 s stall of the chat's event loop.
   */
  liveRows(): SessionSummary[] {
    if (this.state === "down") return [];
    if (this.liveKeys?.version !== this.idsVersion) {
      const keys: string[] = [];
      for (const [key, row] of this.rows) if (row.activeSessionId !== undefined) keys.push(key);
      this.liveKeys = { version: this.idsVersion, keys };
    }
    const rows: SessionSummary[] = [];
    for (const key of this.liveKeys.keys) {
      const row = this.rows.get(key);
      if (row?.activeSessionId !== undefined) rows.push(row);
    }
    return rows;
  }
  private liveKeys: { version: number; keys: string[] } | undefined;

  /** Changes the copy's row of a session this server changed itself, such as a saved session's new name. */
  patch(sessionId: string, fields: Partial<SessionSummary>): boolean {
    let found = false;
    for (const [key, row] of this.rows) if (row.sessionId === sessionId) { this.rows.set(key, { ...row, ...fields }); found = true; }
    if (found) this.changed();
    return found;
  }

  /** A connected client subscribed to the box's roster. */
  async connect(): Promise<void> {
    const { client, deadlines } = this.options;
    if (client.isConnected && this.subscribed) return;
    this.connecting ??= (async () => {
      try {
        const away = await this.options.reach?.();
        if (away) throw new Error(away);
        await client.reconnect(deadlines.socketMs);
        const hello = await client.waitForHello(deadlines.helloMs);
        this.options.onHello?.(hello);
        if (this.options.pollMs === undefined) {
          const response = await client.request({ type: "roster_subscribe" }, deadlines.subscribeMs, { recoverable: false });
          if (!response.success) throw new Error(response.error);
        }
        this.subscribed = true;
        this.error = undefined;
        this.setState("up");
      } catch (error) {
        client.resetTransportForReconnect();
        this.error = error instanceof Error ? error.message : String(error);
        this.setState("down");
        this.scheduleReconnect();
        throw error;
      } finally { this.connecting = undefined; }
    })();
    return this.connecting;
  }

  /**
   * Brings the copy up to date with the box: a full list when the copy is empty, else the roster list laid over it. A sync asked for while one
   * runs shares one run after it, so its caller sees what changed before it asked. `connect` is the owner's own connect, which reports a failure.
   */
  sync(connect: () => Promise<void> = () => this.connect()): Promise<void> {
    if (this.syncing) return this.syncNext ??= this.syncing.catch(() => {}).then(() => { this.syncNext = undefined; return this.sync(connect); });
    this.syncing = (async () => {
      await this.loading;
      await connect();
      if (!this.listed) await this.full();
      else await this.roster();
      this.scheduleResync();
    })().then(() => { this.failure = undefined; }, error => {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.closed && message !== this.failure) this.options.log(`copy ${this.name}: ${message}`);
      this.failure = message;
      throw error;
    }).finally(() => { this.syncing = undefined; this.schedulePoll(); });
    return this.syncing;
  }

  private async request(all: boolean): Promise<SessionSummary[]> {
    const listed = all ? this.options.fullList?.() : null;
    if (listed) return parseSummaries(await listed);
    const own = all ? this.options.fullClient?.() : undefined;
    try {
      if (own) {
        await own.reconnect(this.options.deadlines.socketMs);
        await own.waitForHello(this.options.deadlines.helloMs);
      }
      // No deadline: the list keeps running until the box answers or the link closes, and a slow one only delays the copy.
      const asked = (own ?? this.options.client).request(all ? { type: "list", all: true } : { type: "list" }, 2 ** 31 - 1, { recoverable: false });
      const stall = all ? undefined : this.watchStall(asked);
      try {
        const response = await asked;
        if (!response.success) throw new Error(response.error);
        return parseSummaries(response.data);
      } finally { clearTimeout(stall); }
    } finally { own?.close(); }
  }

  /**
   * Once `asked`, a list on the peer's link, has gone ROSTER_STALL_MS with no answer, asks `probe` whether a new connection to the box answers,
   * and when one does while `asked` still waits, drops the link (its waiting requests fail) and dials it again.
   */
  private watchStall(asked: Promise<unknown>): ReturnType<typeof setTimeout> | undefined {
    const probe = this.options.probe;
    if (!probe) return undefined;
    const stallMs = this.options.stallMs ?? ROSTER_STALL_MS;
    let answered = false;
    void asked.then(() => { answered = true; }, () => { answered = true; });
    const timer = setTimeout(() => {
      void probe().catch(() => false).then(fresh => {
        if (!fresh || answered || this.closed) return;
        this.options.log(`copy ${this.name}: a roster list had no answer in ${stallMs / 1000} s while a new connection to the box answered its hello, so the link is dialed again`);
        this.options.client.resetTransportForReconnect();
        this.subscribed = false;
        this.error = "the link stopped answering";
        this.setState("connecting");
        this.scheduleReconnect();
      });
    }, stallMs);
    timer.unref?.();
    return timer;
  }

  private async roster(): Promise<void> {
    const live = await this.request(false);
    this.rows = rosterMerge(this.rows, live);
    this.agents = liveAgents(this.rows);
    this.synced = true;
    this.counts.roster++;
    this.changed();
  }

  /** The one full list in flight, then the roster laid over it for the updates it may have missed while it ran. */
  private full(): Promise<void> {
    this.fullList ??= (async () => {
      const started = Date.now();
      const rows = await this.request(true);
      noteWork(`copy ${this.name}: full list`);
      this.rows = await keptRows(this.rows, rows);
      this.agents = liveAgents(this.rows);
      this.listed = true;
      this.synced = true;
      this.fullAt = Date.now();
      this.counts.full++;
      this.options.log(`copy ${this.name}: full list answered in ${((Date.now() - started) / 1000).toFixed(1)} s, ${rows.length} rows`);
      this.changed();
      this.save();
    })().finally(() => { this.fullList = undefined; });
    return this.fullList;
  }

  /**
   * The background full list, once the last one is RESYNC_MS old, and after a failed one again in reconnectMs, the link's reconnect pace. Until
   * 10-25 a failed one went again at once, since `fullAt` stays old: with the Mac offline the chat service on us-metal02 tried about 750 times
   * a second and wrote 11.8 million "background full list" lines to service.log from 10-23 to 10-25, which reached 1.4 GB.
   */
  private scheduleResync(failed = false): void {
    if (this.closed || this.resyncTimer) return;
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      void this.connect().then(() => this.full()).then(() => this.roster()).then(() => { this.resyncFailure = undefined; return false; }, error => {
        const message = error instanceof Error ? error.message : String(error);
        if (!this.closed && message !== this.resyncFailure) this.options.log(`copy ${this.name}: background full list: ${message}`);
        this.resyncFailure = message;
        return true;
      }).then(again => this.scheduleResync(again));
    }, failed ? this.options.reconnectMs : Math.max(0, this.fullAt + RESYNC_MS - Date.now()));
    this.resyncTimer.unref?.();
  }
  /** The last failed background list's message, logged once until one answers or another failure comes. */
  private resyncFailure: string | undefined;

  private onRoster(update: RosterUpdate): void {
    if (!this.listed) return;
    this.counts.updates++;
    const ids = { changed: false };
    const unknown = applyRosterUpdate(this.rows, this.agents, update, ids);
    this.changed(ids.changed);
    if (unknown) this.catchUp();
  }

  /** One roster list for the updates of the next second that the rows could not place. */
  private catchUp(): void {
    if (this.closed || this.catchUpTimer) return;
    this.catchUpTimer = setTimeout(() => { this.catchUpTimer = undefined; void this.sync().catch(() => {}); }, CATCH_UP_MS);
  }

  /** The next roster list of a polled link, after each sync whether it answered or failed. */
  private schedulePoll(): void {
    const pollMs = this.options.pollMs;
    if (pollMs === undefined || this.closed || this.pollTimer) return;
    this.pollTimer = setTimeout(() => { this.pollTimer = undefined; void this.sync().catch(() => {}); }, pollMs);
    this.pollTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; void this.sync().catch(() => {}); }, this.options.reconnectMs);
    this.reconnectTimer.unref?.();
  }

  private setState(state: PeerState): void {
    const changed = this.state !== state;
    this.state = state;
    if (changed) { this.version++; this.idsVersion++; }
    if (changed && !this.closed) this.options.onChange();
  }

  private changed(ids = true): void {
    this.version++;
    if (ids) this.idsVersion++;
    if (this.closed) return;
    if (!this.saveTimer && this.options.file) {
      this.saveTimer = setTimeout(() => { this.saveTimer = undefined; this.save(); }, SAVE_MS);
      this.saveTimer.unref?.();
    }
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => { this.changeTimer = undefined; if (!this.closed) this.options.onChange(); }, this.options.changeMs);
  }

  private async load(): Promise<void> {
    const file = this.options.file;
    if (!file) return;
    try {
      const copy = await readCopy(file);
      if (copy.version !== 1 || !Array.isArray(copy.rows) || !copy.rows.length || this.listed) return;
      const rows = parseSummaries({ sessions: copy.rows });
      this.rows = new Map(rows.map(row => [rowKey(row), row]));
      this.agents = liveAgents(this.rows);
      this.listed = true;
      this.fullAt = typeof copy.fullAt === "number" ? copy.fullAt : 0;
      this.version++;
      this.idsVersion++;
      this.options.log(`copy ${this.name}: ${rows.length} rows from ${file}, full list ${Math.round((Date.now() - this.fullAt) / 60_000)} min old`);
      this.options.onChange();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.options.log(`copy ${this.name}: ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private saving: Promise<void> | undefined;
  /**
   * Each row's JSON from the last save. A row that changes is a new object, so a save writes the cached text of every row that did not.
   * On 10-20 one JSON.stringify of the whole copy (19 MB for us-metal02, 39 MB for the Mac) held the chat's event loop 0.7 to 1.6 s every
   * SAVE_MS: 10 of the 12 runs over 0.7 s in the live chat's profile from 04:36Z to 05:47Z.
   */
  private readonly rowJson = new WeakMap<SessionSummary, string>();
  private save(): void {
    const file = this.options.file;
    if (!file || !this.listed || this.closed) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    const fullAt = this.fullAt;
    const rows = [...this.rows.values()];
    const run = async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const handle = await open(`${file}.tmp`, "w", 0o600);
      try {
        let chunk = `{"version":1,"fullAt":${JSON.stringify(fullAt)},"rows":[\n`;
        let slice = performance.now();
        for (const [index, row] of rows.entries()) {
          let text = this.rowJson.get(row);
          if (text === undefined) { text = JSON.stringify(row); this.rowJson.set(row, text); }
          chunk += index ? `,\n${text}` : text;
          if (chunk.length >= SAVE_CHUNK_CHARS || performance.now() - slice >= PROJECTION_SLICE_MS) {
            await handle.write(chunk);
            chunk = "";
            slice = performance.now();
          }
        }
        await handle.write(`${chunk}\n]}`);
      } finally { await handle.close(); }
      await rename(`${file}.tmp`, file);
    };
    this.saving = (this.saving ?? Promise.resolve()).then(run).catch(error => {
      this.options.log(`copy ${this.name}: save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Resolves once the last save asked for is on disk. */
  flushed(): Promise<void> { return this.saving ?? Promise.resolve(); }

  close(): void {
    this.closed = true;
    for (const timer of [this.changeTimer, this.catchUpTimer, this.reconnectTimer, this.resyncTimer, this.saveTimer, this.pollTimer]) clearTimeout(timer);
  }
}
