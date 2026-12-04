/**
 * `Host` over one box's agent relay (apps/chat/docs/agent-model.md, section 4 and phase 6): the `/v2/agents` WebSocket at
 * `ws://<box>:<agentRelayPort>/v2/agents` with the box's bearer token, and the frames in components/prime-relay/agents/protocol.ts.
 *
 * 1. The client dials, waits for `hello`, and answers `welcome` with the feed cursor it saved for the box. Each pi-host command goes as a
 *    `call` frame and comes back as `result`.
 * 2. Watches are `watch` calls under this client's own watch ids; after a reconnect each live watch opens again from the newest entry it saw.
 * 3. While the link is down a call fails at once with `HostAway`. A call that was in flight when the link dropped goes again after the
 *    reconnect when sending it twice cannot act twice (as PiHost's call loop decides), and fails with `HostAway` otherwise.
 * 4. Each feed `event` runs the App's handler, which reads the room feed of the row's thread; only after it finishes is the cursor saved and
 *    `ack` sent, so a crash in between replays the row and the room feed's own dedup keeps one post.
 * 5. A thread on the box reaches this server's HTTP API through the relay as a `chat_http` call, which this client forwards to 127.0.0.1.
 */
import type { IndexRead } from "../../../../packages/pi-host/src/durable/index-db.ts";
import type { MemoryAnswer, MemoryRequest } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import WebSocket from "ws";
import {
  AGENT_RELAY_PROTOCOL, parseFrame, type BoxInfo, type ChatHttpArgs, type ChatHttpResult, type FeedRow, type InstructionsAnswer, type RelayFrame, type ServerFrame,
  type ServerOp,
} from "../../../../components/prime-relay/agents/protocol.ts";
import { readLatest, writeJsonLater } from "../disk.ts";
import type { Kept } from "../kept-json.ts";
import {
  completeCallMs, HostAway, threadPageOf, type CompleteAnswer, type CompleteRequest, type CreateOptions, type DurableEvent, type DurableThread, type EntriesQuery, type EntryRecord, type Host, type Ping,
  type JobModel, type SubmissionRecord, type Submitted, type SubmitInput, type ThreadPage, type Ticket, type TreeNode,
} from "./types.ts";

/** The same answer limit PiHost gives a pi-host command. */
const COMMAND_TIMEOUT_MS = 120_000;
/** How long an in-flight call that may go twice waits for the link to come back, PiHost's wait for a pi-host restart. */
const RECONNECT_WAIT_MS = 30_000;
/** Redial waits double from 1 s to this and stay there, PiHost's reconnect ceiling; the client dials forever. */
const MAX_REDIAL_MS = 10_000;
/**
 * A sleeping Mac keeps no TCP state, so its half-open link answers nothing and never closes. The client pings at this pace and drops a link
 * that brought no byte in a whole interval, and a dial that has not upgraded in one interval gives up, so a sleep reads as away within 30 s.
 * Any byte counts, not only the pong: the pong queues behind what the box sent before it, and on 12-03 at 05:59:27Z a link that had
 * brought 330 KB in the last 15 s at 25 KB/s was dropped for its late pong (~/work/mac-link-drops).
 * No option shortens it: a test fires each tick itself on a mocked setInterval (`mock.timers.tick(LIVENESS_MS)`). Tests that ran a real
 * 100 ms pace dropped their links at a box load over 250 on 11-29, when the test process got no CPU for longer than that.
 */
export const LIVENESS_MS = 15_000;
/** How often an up link saves its last contact, so a server that crashes keeps it to within this much. */
const CONTACT_SAVE_MS = 60_000;

/** `since` is when the link came up, or for an away link the last time the box answered, kept across restarts in `relay/<box>.json`. */
export type LinkState = { state: "up" | "away"; since: number };
/**
 * What `relay/<box>.json` keeps: the feed cursor, the last time the box answered, and `away` while the server that saved it reads the link
 * away, which the next server reads as it starts (`wasUpWithin`).
 */
type Saved = { feedAfter: number; lastContactAt?: number; away?: true };
/** A shell check's result on the box, legacy wakes.ts `CheckResult` with the exit code the relay adds. */
export interface BoxCheck { ok: boolean; output: string; code?: number | null }
/** A file on the box, as the relay's `file_get` reads it. */
export interface BoxFile { exists: boolean; text?: string; size?: number; modifiedAt?: number }

export interface RelayHostOptions {
  box: string;
  /** `ws://<address>:<agentRelayPort>/v2/agents`. */
  url: string;
  token: string;
  /** Where the box's feed cursor is saved, `<data dir>/relay/<box>.json`. */
  dataDir: string;
  /** This server's port, for `chat_http` calls up. */
  chatPort?: number;
  /** Reads the room feed a feed row names; the row is acked only after it resolves. */
  onFeed?: (row: FeedRow) => Promise<void>;
  log?: (line: string) => void;
  /** The wait before redial `attempt` (1, 2, ...); a test shortens it. */
  redialWait?: (attempt: number) => number;
}

type Pending = {
  op: ServerOp; args: Record<string, unknown>; timeoutMs: number; repeatable: boolean; sent: boolean; sentAt?: number; outBytes?: number;
  resolve: (data: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout; waitTimer?: NodeJS.Timeout;
};
type Watch = { id: string; thread: string; conversation?: number; fromEntry?: number; sink: (event: DurableEvent) => void; open: boolean; stopped: boolean };

const headersOf = (headers: Headers): Record<string, string> => {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => (out[key] = value));
  return out;
};

/** Whether sending the call twice cannot act twice, as PiHost's call loop reads it. */
const repeatable = (op: ServerOp, args: Record<string, unknown>): boolean =>
  !(op === "durable_create" && !args.thread) && op !== "durable_import" && op !== "file_put" && op !== "check" && !(op === "durable_submit" && !args.requestId);

/** How long after its first hello a server counts what it asks of the box, once per process (`StartTally`). */
const TALLY_MS = 10_000;

/**
 * What this server asked of the box in its first TALLY_MS after its first hello, logged once: a successor's start reads queue on pi-host's
 * one event loop with every other caller's, and at box load over 200 on 11-22 the first page read after two hand-overs took 9 to 11 s.
 */
class StartTally {
  private readonly ops = new Map<string, { n: number; slowest: number }>();
  private readonly spans: Array<[number, number]> = [];
  private out = 0;
  private in = 0;
  private open = 0;
  private peak = 0;
  private feed = { n: 0, bytes: 0 };
  private events = { n: 0, bytes: 0 };
  constructor(private readonly began: number) {}

  counting(at = Date.now()): boolean {
    return at - this.began < TALLY_MS;
  }

  sent(bytes: number): void {
    this.out += bytes;
    this.open += 1;
    this.peak = Math.max(this.peak, this.open);
  }

  answered(op: string, sentAt: number, bytes: number): void {
    const now = Date.now();
    this.open = Math.max(0, this.open - 1);
    this.in += bytes;
    this.spans.push([sentAt, now]);
    const each = this.ops.get(op) ?? { n: 0, slowest: 0 };
    each.n += 1;
    each.slowest = Math.max(each.slowest, now - sentAt);
    this.ops.set(op, each);
  }

  pushed(kind: "feed" | "events", bytes: number): void {
    const into = kind === "feed" ? this.feed : this.events;
    into.n += 1;
    into.bytes += bytes;
  }

  line(box: string): string {
    const end = this.began + TALLY_MS;
    let busy = 0, upTo = this.began;
    for (const [from, to] of [...this.spans].sort((a, b) => a[0] - b[0])) {
      const start = Math.max(from, upTo), stop = Math.min(to, end);
      if (stop > start) busy += stop - start;
      upTo = Math.max(upTo, Math.min(to, end));
    }
    const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;
    const calls = [...this.ops].sort((a, b) => b[1].n - a[1].n).map(([op, each]) => `${op} ${each.n} (slowest ${each.slowest} ms)`).join(", ");
    return `relay ${box}: in its first ${TALLY_MS / 1000} s after the link this server had ${this.spans.length} calls answered${calls ? ` (${calls})` : ""}, ` +
      `${kb(this.out)} out and ${kb(this.in)} in; a call was open ${busy} ms of the ${TALLY_MS} ms, up to ${this.peak} at once; ` +
      `${this.feed.n} feed rows (${kb(this.feed.bytes)}) and ${this.events.n} watch events (${kb(this.events.bytes)}) came in`;
  }
}

export class RelayHost implements Host {
  readonly name: string;
  private socket?: WebSocket;
  private ready = false;
  /** `since` is unset until the link first changes, and `state()` then reads the saved last contact. */
  private link: { state: LinkState["state"]; since?: number } = { state: "away" };
  private readonly started = Date.now();
  /** The last time the box answered: any frame or pong. */
  private contactAt?: number;
  private readonly pending = new Map<string, Pending>();
  private readonly watches = new Map<string, Watch>();
  private readonly listeners = new Set<(link: LinkState) => void>();
  private closed = false;
  private attempt = 0;
  private redialTimer?: NodeJS.Timeout;
  private livenessTimer?: NodeJS.Timeout;
  private feedChain: Promise<void> = Promise.resolve();
  /** Set when a feed row's handler failed: later rows wait for the next `welcome`, which replays from the saved cursor. */
  private feedHalted = false;
  /** What the relay said in its last `hello`. */
  hello?: Extract<RelayFrame, { type: "hello" }>;
  /** When the box last answered a liveness ping, kept after the link drops. */
  lastPongAt?: number;
  onFeed?: (row: FeedRow) => Promise<void>;
  /** chat.sqlite's cache rows, which the App sets when APPS_CHAT_DB_KINDS names the cache kind; the cursor is then kept there as `relay/<box>.json`. */
  kept?: Kept;
  private saved?: Saved;
  private readonly log: (line: string) => void;
  private readonly cursorFile: string;
  private readonly cursorName: string;
  private tally?: StartTally;

  constructor(readonly options: RelayHostOptions) {
    this.name = options.box;
    this.log = options.log ?? (() => {});
    this.onFeed = options.onFeed;
    this.cursorName = `relay/${options.box.replace(/[^\w.-]/g, "_")}.json`;
    this.cursorFile = join(options.dataDir, this.cursorName);
  }

  /** The box's BoxInfo from its last `hello`, kept after the link drops. */
  get info(): BoxInfo | undefined {
    return this.hello?.info;
  }

  state(): LinkState {
    if (this.holding() || (this.presumed && !this.ready)) return { state: "up", since: this.started };
    return { state: this.link.state, since: this.link.since ?? this.load().lastContactAt ?? this.started };
  }

  /** Whether the box said hello on the link now: unlike `state()`, false while the link reads up only as held or presumed before a hello. */
  answering(): boolean {
    return this.ready;
  }

  /** Set while a call before the link's first hello waits for it (`holdCalls`); the hello or `holdTimer` ends it. */
  private held = false;
  private holdTimer?: NodeJS.Timeout;
  private holding(): boolean {
    return !this.ready && this.held;
  }

  /**
   * Makes each call before the link's first hello wait up to `ms` for it instead of failing as away, and the link read as up meanwhile.
   * The chat server's start used to await its own box's hello before it listened: 45 to 643 ms of each hand-over on 11-29, while the
   * owner's calls waited in the socket's queue. Now it listens at once, a call that needs the box waits here for the hello, and the
   * rest answer from the stores. When no hello comes in `ms`, the waiting calls fail as away and the link reads away from then.
   *
   * The one timer ends the hold for `state()`, the waiting calls and the listeners alike. Until 11-30 each compared Date with a saved end,
   * and a timer can fire while Date still reads under that end: of 60 holds with no hello, 3 calls failed as away while `state()` read
   * up, and in 4 the hold's timer returned early and told no listener (~/work/p457-loud-checks/tail/p457-t1b-relay-host-tick/hold-early.txt).
   */
  holdCalls(ms: number): void {
    if (this.ready) return;
    this.held = true;
    clearTimeout(this.holdTimer);
    this.holdTimer = setTimeout(() => {
      this.held = false;
      this.log(`relay ${this.name}: no hello in ${ms / 1000} s, its calls fail as away until it comes`);
      for (const listener of this.listeners) {
        try {
          listener(this.state());
        } catch (error) {
          this.log(`relay ${this.name}: link listener failed: ${String(error)}`);
        }
      }
    }, ms);
    this.holdTimer.unref?.();
  }

  /**
   * Whether the box answered in the last `ms` with its link up, to this process or, by what it saved, to the server before it. A Mac whose
   * link came up for 30 s and dropped at 20:07:42Z on 12-01 had answered 40 s before the 20:07:52Z start, and the new server read it up for
   * `presumeUp`'s 15 s while the old one had read it away: the hellos of those 15 s sent 50 to 65 jobs buckets, 0.73 to 1.16 MB, to each of
   * 57 reconnecting pages (journal, app.ts `helloNote`).
   */
  wasUpWithin(ms: number): boolean {
    const saved = this.load();
    if (this.contactAt === undefined && saved.away) return false;
    const at = this.contactAt ?? saved.lastContactAt;
    return at !== undefined && Date.now() - at <= ms;
  }

  /** Set while the link reads up before its first hello (`presumeUp`); calls still fail as away at once. */
  private presumed = false;

  /**
   * Reads the link up for up to `ms` or until the first hello, without holding any call: a box that was up when the server before this one
   * stopped is most likely still up, and its relay says hello a few seconds into the start. When no hello comes in `ms`, the link reads away
   * from then and the listeners hear it.
   */
  presumeUp(ms: number): void {
    if (this.ready) return;
    this.presumed = true;
    const timer = setTimeout(() => {
      if (!this.presumed) return;
      this.presumed = false;
      if (this.ready) return;
      this.save({ away: true });
      for (const listener of this.listeners) {
        try {
          listener(this.state());
        } catch (error) {
          this.log(`relay ${this.name}: link listener failed: ${String(error)}`);
        }
      }
    }, ms);
    timer.unref?.();
  }

  /** Resolves true once the link is up, or false after `timeoutMs`. */
  whenUp(timeoutMs: number): Promise<boolean> {
    if (this.ready) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, timeoutMs);
      const off = this.onLink(link => {
        if (link.state !== "up") return;
        clearTimeout(timer);
        off();
        resolve(true);
      });
    });
  }

  /**
   * Resolves once the link reads up from a time later than `after`, the `since` of the HostAway a call just got. A link that reads up since
   * that time or earlier is the one that failed the call, so it waits for the next up.
   */
  upAfter(after: number): Promise<void> {
    const fresh = (link: LinkState): boolean => link.state === "up" && link.since > after;
    if (fresh(this.state())) return Promise.resolve();
    return new Promise(resolve => {
      const off = this.onLink(link => {
        if (!fresh(link)) return;
        off();
        resolve();
      });
    });
  }

  /** Calls `listener` on every change between up and away. */
  onLink(listener: (link: LinkState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The seq of the newest feed row this server acked for the box. */
  cursor(): number {
    return this.load().feedAfter;
  }

  private load(): Saved {
    if (this.saved) return this.saved;
    let value: { feedAfter?: unknown; lastContactAt?: unknown; away?: unknown } | undefined;
    if (this.kept) value = this.kept.read(this.cursorName) as typeof value;
    else {
      try {
        value = JSON.parse(readLatest(this.cursorFile) ?? "") as typeof value;
      } catch {
        value = undefined;
      }
    }
    const contact = Number(value?.lastContactAt);
    return (this.saved = { feedAfter: Number(value?.feedAfter) || 0, ...(contact > 0 ? { lastContactAt: contact } : {}), ...(value?.away === true ? { away: true as const } : {}) });
  }

  private save(next: Partial<Saved>): void {
    const saved = (this.saved = { ...this.load(), ...next });
    if (this.kept) void this.kept.write(this.cursorName, saved);
    else writeJsonLater(this.cursorFile, saved);
  }

  /** Notes that the box answered, and saves it once a CONTACT_SAVE_MS. */
  private heard(): void {
    const at = (this.contactAt = Date.now());
    if (at - (this.load().lastContactAt ?? 0) >= CONTACT_SAVE_MS) this.save({ lastContactAt: at });
  }

  /** Starts dialing; the client redials with backoff until `close`. */
  start(): void {
    if (this.closed || this.socket) return;
    this.dial();
  }

  private dial(): void {
    if (this.closed) return;
    const socket = new WebSocket(this.options.url, { headers: { authorization: `Bearer ${this.options.token}` }, handshakeTimeout: LIVENESS_MS });
    this.socket = socket;
    let alive = true;
    socket.on("pong", () => {
      alive = true;
      this.lastPongAt = Date.now();
      this.heard();
    });
    // The listener goes on once ws reads the socket itself: one added at "upgrade" sets it flowing first and takes the relay's hello away.
    let raw: NodeJS.ReadableStream | undefined;
    socket.once("upgrade", response => (raw = response.socket));
    let lastByteAt = Date.now();
    socket.once("open", () => raw?.on("data", () => {
      alive = true;
      lastByteAt = Date.now();
    }));
    socket.once("open", () => {
      clearInterval(this.livenessTimer);
      this.livenessTimer = setInterval(() => {
        if (socket !== this.socket) return;
        if (!alive) {
          this.log(`relay ${this.name}: no byte and no pong in ${LIVENESS_MS / 1000} s (last byte ${((Date.now() - lastByteAt) / 1000).toFixed(1)} s ago), dropping the link`);
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      }, LIVENESS_MS);
    });
    socket.on("message", data => this.onMessage(socket, String(data)));
    socket.on("close", () => this.onClose(socket));
    // An offline box fails every redial; its first failure is logged, and the link state says the rest.
    socket.on("error", error => {
      if (this.attempt <= 1) this.log(`relay ${this.name}: ${error.message}`);
    });
  }

  private setLink(state: LinkState["state"]): void {
    if (this.link.state === state) return;
    // An away link reads as away since the box last answered, which a sleeping Mac's dropped link learns up to two pings later.
    this.save({ ...(state === "away" && this.contactAt ? { lastContactAt: this.contactAt } : {}), away: state === "away" ? true : undefined });
    this.link = { state, since: state === "away" ? this.contactAt ?? this.state().since : Date.now() };
    this.log(`relay ${this.name}: link ${state}`);
    for (const listener of this.listeners) {
      try {
        listener(this.state());
      } catch (error) {
        this.log(`relay ${this.name}: link listener failed: ${String(error)}`);
      }
    }
  }

  /** Sends one frame and returns its length, or 0 when the link is down. */
  private send(frame: ServerFrame): number {
    if (this.socket?.readyState !== WebSocket.OPEN) return 0;
    const text = JSON.stringify(frame);
    this.socket.send(text);
    return text.length;
  }

  private onMessage(socket: WebSocket, text: string): void {
    if (socket !== this.socket) return;
    this.heard();
    const frame = parseFrame<RelayFrame>(text);
    if (!frame) return;
    switch (frame.type) {
      case "hello": {
        if (Math.floor(frame.protocol) !== AGENT_RELAY_PROTOCOL) {
          this.log(`relay ${this.name}: refused protocol ${frame.protocol}, this server speaks ${AGENT_RELAY_PROTOCOL}`);
          socket.close(1002, "protocol");
          return;
        }
        this.hello = frame;
        // A relay whose pi-host is down says so in its hello and closes the link at once (prime-relay agents/link.ts). Read as up, each
        // such hello made the box go up and away again: 5 times in 4 s at the 12-01 11:39:46Z pi-host restart, and each change sent every
        // page every job row of the box whole (test/server/box-link-events.test.ts). The redial stays at its first wait.
        if (frame.piHost?.up === false) {
          this.attempt = 0;
          this.log(`relay ${this.name}: hello says pi-host is down${frame.piHost.error ? ` (${frame.piHost.error})` : ""}, so the link stays away`);
          return;
        }
        this.send({ type: "welcome", protocol: AGENT_RELAY_PROTOCOL, feedAfter: this.cursor() });
        this.ready = true;
        this.held = false;
        clearTimeout(this.holdTimer);
        this.attempt = 0;
        this.feedHalted = false;
        this.feedChain = Promise.resolve();
        this.setLink("up");
        if (!this.tally) {
          const tally = (this.tally = new StartTally(Date.now()));
          setTimeout(() => this.log(tally.line(this.name)), TALLY_MS).unref();
        }
        for (const [id, pending] of this.pending) if (!pending.sent) this.write(id, pending);
        void this.rewatch();
        return;
      }
      case "result": {
        const pending = this.pending.get(frame.id);
        if (!pending) return;
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (pending.sentAt !== undefined && this.tally?.counting(pending.sentAt)) this.tally.answered(pending.op, pending.sentAt, text.length);
        if (frame.ok) pending.resolve(frame.data ?? {});
        else pending.reject(new Error(frame.error));
        return;
      }
      case "watch_event": {
        const watch = this.watches.get(frame.watch);
        if (!watch || watch.stopped) return;
        const event = frame.event as DurableEvent;
        if (this.tally?.counting()) this.tally.pushed("events", text.length);
        if (event.type === "events") {
          for (const agentEvent of event.events) {
            const entry = agentEvent.type === "entry_appended" || agentEvent.type === "message_end" ? (agentEvent as { entry?: EntryRecord }).entry : undefined;
            if (entry && typeof entry.id === "number") watch.fromEntry = Math.max(watch.fromEntry ?? 0, entry.id);
          }
        }
        watch.sink(event);
        return;
      }
      case "event": {
        const row = frame.row;
        if (this.tally?.counting()) this.tally.pushed("feed", text.length);
        this.feedChain = this.feedChain.then(() => this.readRow(socket, row));
        return;
      }
      case "call": {
        if (frame.op === "chat_http") void this.chatHttp(frame.id, frame.args);
        else this.send({ type: "result", id: frame.id, ok: false, error: `unknown op ${String(frame.op)}` });
        return;
      }
    }
  }

  /** Runs the App's handler for one feed row, then saves the cursor and acks; a failure halts the feed until the next welcome replays it. */
  private async readRow(socket: WebSocket, row: FeedRow): Promise<void> {
    if (this.feedHalted || socket !== this.socket) return;
    if (row.seq <= this.cursor()) {
      this.send({ type: "ack", seq: row.seq });
      return;
    }
    try {
      await this.onFeed?.(row);
    } catch (error) {
      this.feedHalted = true;
      this.log(`relay ${this.name}: feed row ${row.seq} (${row.thread}) failed, it comes again after the next hello: ${String(error)}`);
      return;
    }
    if (socket !== this.socket) return;
    this.save({ feedAfter: row.seq });
    this.send({ type: "ack", seq: row.seq });
  }

  private async chatHttp(id: string, args: ChatHttpArgs): Promise<void> {
    if (!this.options.chatPort) {
      this.send({ type: "result", id, ok: false, error: "this chat server has no HTTP port to forward to" });
      return;
    }
    try {
      const response = await fetch(`http://127.0.0.1:${this.options.chatPort}${args.path}`, {
        method: args.method, ...(args.headers ? { headers: args.headers } : {}), ...(args.body !== undefined && args.method !== "GET" && args.method !== "HEAD" ? { body: args.body } : {}),
      });
      const result: ChatHttpResult = { status: response.status, headers: headersOf(response.headers), body: await response.text() };
      this.send({ type: "result", id, ok: true, data: result });
    } catch (error) {
      this.send({ type: "result", id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private onClose(socket: WebSocket): void {
    if (socket !== this.socket) return;
    clearInterval(this.livenessTimer);
    this.socket = undefined;
    this.ready = false;
    this.setLink("away");
    for (const watch of this.watches.values()) watch.open = false;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      if (!pending.sent) continue;
      if (pending.repeatable && !this.closed) {
        // It goes again after the next hello, or fails as away when the link stays down.
        pending.sent = false;
        pending.waitTimer = setTimeout(() => this.fail(id, new HostAway(this.name, this.state().since)), RECONNECT_WAIT_MS);
      } else this.fail(id, new HostAway(this.name, this.state().since));
    }
    if (this.closed) return;
    this.attempt += 1;
    const wait = this.options.redialWait?.(this.attempt) ?? Math.min(MAX_REDIAL_MS, 1000 * 2 ** (this.attempt - 1));
    this.redialTimer = setTimeout(() => this.dial(), wait);
  }

  private fail(id: string, error: Error): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    clearTimeout(pending.waitTimer);
    pending.reject(error);
  }

  private write(id: string, pending: Pending): void {
    clearTimeout(pending.waitTimer);
    const bytes = this.send({ type: "call", id, op: pending.op, args: pending.args });
    pending.sent = bytes > 0;
    if (!pending.sent) return;
    if (this.tally?.counting()) {
      pending.sentAt = Date.now();
      this.tally.sent(bytes);
    }
    if (pending.timeoutMs) {
      pending.timer = setTimeout(() => this.fail(id, new Error(`${this.name} did not answer ${pending.op} in ${pending.timeoutMs / 1000} s`)), pending.timeoutMs);
    }
  }

  /** One call to the box; fails at once with `HostAway` while the link is down. `timeoutMs` 0 waits as long as the link lives. */
  call(op: ServerOp, args: Record<string, unknown> = {}, timeoutMs = COMMAND_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`relay client for ${this.name} is closed; ${op} not sent`));
    if (this.holding()) {
      return new Promise(resolve => {
        const off = this.onLink(() => {
          if (this.holding()) return;
          off();
          resolve(this.call(op, args, timeoutMs));
        });
      });
    }
    if (!this.ready) return Promise.reject(new HostAway(this.name, this.state().since));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const pending: Pending = { op, args, timeoutMs, repeatable: repeatable(op, args), sent: false, resolve, reject };
      this.pending.set(id, pending);
      this.write(id, pending);
      if (pending.sent) return;
      this.closing();
      this.fail(id, new HostAway(this.name, this.state().since));
    });
  }

  /**
   * A socket that got the relay's close frame stays CLOSING, with `ready` still set, until its close event, and a call fails as away there.
   * The link reads away from that call on, so a caller that waits for the link's next up waits. On 11-30 and 12-01 a pi-host restart sent
   * hello and close in one read: the check-in reports retried in a loop of promises while the link read up, the close event never ran, and
   * systemd's watchdog killed the server 70 and 57 s later (~/work/p485-watchdog-kill/causes.md).
   */
  private closing(): void {
    if (!this.ready) return;
    this.ready = false;
    this.setLink("away");
  }

  private async rewatch(): Promise<void> {
    for (const watch of this.watches.values()) {
      if (watch.open || watch.stopped) continue;
      try {
        await this.openWatch(watch);
      } catch (error) {
        this.log(`relay ${this.name}: rewatch ${watch.thread} failed: ${String(error)}`);
      }
    }
  }

  private async openWatch(watch: Watch): Promise<void> {
    await this.call("watch", {
      watch: watch.id, thread: watch.thread,
      ...(watch.conversation === undefined ? {} : { conversation: watch.conversation }), ...(watch.fromEntry === undefined ? {} : { fromEntry: watch.fromEntry }),
    });
    watch.open = true;
  }

  async threads(opts: { archived?: boolean } = {}): Promise<DurableThread[]> {
    return ((await this.call("durable_threads", opts)) as { threads: DurableThread[] }).threads;
  }
  async threadPage(cursor: string | null): Promise<ThreadPage> {
    return threadPageOf(await this.call("durable_threads", { cursor }));
  }
  async create(opts: CreateOptions): Promise<DurableThread> {
    const { box: _box, ...fields } = opts;
    return ((await this.call("durable_create", fields)) as { thread: DurableThread }).thread;
  }
  async submit(thread: string, input: SubmitInput): Promise<Submitted> {
    return (await this.call("durable_submit", { thread, ...input })) as Submitted;
  }
  async complete(request: CompleteRequest): Promise<CompleteAnswer> {
    return (await this.call("durable_complete", { ...request }, completeCallMs(request))) as CompleteAnswer;
  }
  async ticket(thread: string, conversation?: number): Promise<Ticket | null> {
    return ((await this.call("durable_ticket", { thread, ...(conversation === undefined ? {} : { conversation }) })) as { ticket: Ticket | null }).ticket;
  }
  async abort(thread: string, conversation?: number): Promise<void> {
    await this.call("durable_abort", { thread, ...(conversation === undefined ? {} : { conversation }) });
  }
  async wait(thread: string, submission: number): Promise<SubmissionRecord> {
    return ((await this.call("durable_wait", { thread, submission }, 0)) as { settled: SubmissionRecord }).settled;
  }
  async tree(thread: string): Promise<TreeNode[]> {
    return ((await this.call("durable_tree", { thread })) as { conversations: TreeNode[] }).conversations;
  }
  async entries(thread: string, opts: EntriesQuery): Promise<{ entries: EntryRecord[]; more: boolean }> {
    return (await this.call("durable_entries", { thread, ...opts })) as { entries: EntryRecord[]; more: boolean };
  }
  async watch(thread: string, opts: { conversation?: number; fromEntry?: number }, sink: (event: DurableEvent) => void): Promise<() => Promise<void>> {
    const watch: Watch = { id: randomUUID(), thread, ...opts, sink, open: false, stopped: false };
    this.watches.set(watch.id, watch);
    try {
      await this.openWatch(watch);
    } catch (error) {
      this.watches.delete(watch.id);
      throw error;
    }
    return async () => {
      watch.stopped = true;
      this.watches.delete(watch.id);
      if (watch.open && this.ready) await this.call("unwatch", { watch: watch.id }).catch(() => undefined);
    };
  }
  /** The index rows after `cursor`, a page at a time, for the chat's one search index. */
  async indexRead(cursor: string | undefined): Promise<IndexRead> {
    return (await this.call("durable_index_read", cursor === undefined ? {} : { cursor })) as IndexRead;
  }
  async docGet(thread: string, name: string): Promise<unknown> {
    return ((await this.call("durable_doc_get", { thread, name })) as { value: unknown }).value;
  }
  async docPut(thread: string, name: string, value: unknown, opts: { newerOnly?: boolean } = {}): Promise<void> {
    await this.call("durable_doc_put", { thread, name, value, ...(opts.newerOnly ? { newerOnly: true } : {}) });
  }
  async set(thread: string, patch: { name?: string; model?: string; thinkingLevel?: string; archived?: boolean; cwd?: string }): Promise<DurableThread> {
    return ((await this.call("durable_set", { thread, ...patch })) as { thread: DurableThread }).thread;
  }
  async setJob(thread: string, conversation: number, patch: { model?: string; thinkingLevel?: string }): Promise<JobModel> {
    return ((await this.call("durable_job_set", { thread, conversation, ...patch })) as { job: JobModel }).job;
  }
  /** Runs a wake's shell check on the box, tagged with the `session` (a thread id) whose wake it is and the job `tags` of a job's wake. */
  async check(command: string, timeoutMs: number, session?: string, tags: Record<string, string> = {}): Promise<BoxCheck> {
    return (await this.call("check", { command, timeoutMs, ...session ? { session } : {}, tags }, timeoutMs + COMMAND_TIMEOUT_MS)) as BoxCheck;
  }
  async fileGet(path: string): Promise<BoxFile> {
    return (await this.call("file_get", { path })) as BoxFile;
  }
  /** Writes the file on the box, or removes it with `text` null. */
  async filePut(path: string, text: string | null): Promise<void> {
    await this.call("file_put", text === null ? { path, delete: true } : { path, text });
  }
  /** Removes one agent folder on the box with what is in it (prime-relay `folder_remove` op); answers whether it was there. */
  async folderRemove(path: string): Promise<boolean> {
    return ((await this.call("folder_remove", { path })) as { removed: boolean }).removed;
  }
  /** Removes the one ~/scratch folder on the box of this `<thread>-<conversation>` name (prime-relay `folder_remove {scratch}`). */
  async scratchRemove(name: string): Promise<boolean> {
    return ((await this.call("folder_remove", { scratch: name })) as { removed: boolean }).removed;
  }
  /** Removes the egress log file of this agent id on the box (prime-relay `folder_remove {egress}`). */
  async egressLogRemove(agent: string): Promise<boolean> {
    return ((await this.call("folder_remove", { egress: agent })) as { removed: boolean }).removed;
  }
  /** A request on an agent's memory store on the box (prime-relay `memory` op). */
  async memory(dir: string, request: MemoryRequest): Promise<MemoryAnswer> {
    return (await this.call("memory", { dir, request })) as MemoryAnswer;
  }
  /** The instruction files a thread with this cwd loads on the box, read there. */
  async instructions(cwd: string): Promise<InstructionsAnswer> {
    return (await this.call("instructions", { cwd })) as InstructionsAnswer;
  }
  async ping(): Promise<Ping> {
    if (!this.ready) return { ok: false, error: `${this.name} is offline since ${new Date(this.state().since).toISOString()}` };
    const piHost = this.hello?.piHost;
    if (piHost && !piHost.up) return { ok: false, error: `${this.name}'s pi-host is down${piHost.error ? `: ${piHost.error}` : ""}` };
    return { ok: true, version: piHost?.version ?? this.hello?.version ?? "unknown" };
  }
  async close(): Promise<void> {
    if (this.ready && this.contactAt) this.save({ lastContactAt: this.contactAt });
    this.closed = true;
    clearTimeout(this.redialTimer);
    clearInterval(this.livenessTimer);
    for (const id of [...this.pending.keys()]) this.fail(id, new Error(`relay client for ${this.name} is closed`));
    this.socket?.close();
    this.socket = undefined;
    this.ready = false;
  }
}
