import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ThreadHave } from "./shared/types.ts";

/**
 * One WebSocket per browser tab carries every live feed the page watches. A tab used to hold an EventSource per feed, and
 * Chromium allows only six HTTP/1.1 connections per host, so three tabs used them all and every later request queued.
 *
 * The upgrade URL may name the first subscriptions (`parseUrlSubscriptions`), so a fresh page's first frames need no subscribe round trip.
 * Client to server: `{ type: "subscribe", sub, feed: "sessions" | "login" | "refresh" | "usage" }` (sessions with `delta: true` for changed rows only, and archived rows only with `archived: true` too), `{ type: "subscribe", sub, feed: "thread", id }` (board changes as deltas with `delta: true`),
 * `{ type: "subscribe", sub, feed: "agents", id }` (the agents of a chat, or of the chat a job belongs to; changed agents only with `delta: true`),
 * `{ type: "subscribe", sub, feed: "rates", id }` (the page shows that chat's Agents card, so its agents get rates; it sends no frames)
 * and `{ type: "unsubscribe", sub }`. `sub` is a number the page picks. Server to client: `{ sub, event, data }` for a feed
 * event, and `{ event: "ping" }` every `pingMs` so proxies keep the socket open and the page can tell a dead socket.
 */
/**
 * A reconnect names what the page already holds, so the server sends only what changed: `have` on the sessions feed is `id:hash` per row
 * (shared/sessions-delta.ts `sessionsHave`), on an agents feed `key:hash` per agent (`agentsHave`), and on a thread feed its newest message
 * key and the board's `rev|updatedAt` (`ThreadHave`).
 */
/** A thread feed with `background: true` comes from a page no person waits on (client/feeds.ts `background`): it wakes no dormant chat. */
export type Feed = { feed: "sessions"; delta?: true; archived?: true; have?: string } | { feed: "login" } | { feed: "refresh" } | { feed: "usage" }
  | { feed: "thread"; id: string; delta?: true; have?: ThreadHave; background?: true } | { feed: "agents"; id: string; delta?: true; have?: string } | { feed: "rates"; id: string };
export type FeedSend = (event: string, data: unknown) => void;
/** Starts one feed. A thread feed opens the thread first, so it may resolve later; the returned function stops it. */
export type FeedSubscriber = (feed: Feed, send: FeedSend) => (() => void) | Promise<() => void>;

const maxSubscriptions = 256;
/** Every socket the server ends or feed it refuses gets a timestamped line in service.log, so a dropped page can be traced. */
const log = (line: string) => { process.stderr.write(`${new Date().toISOString()} feeds: ${line}\n`); };
/** A tab that stops reading (a sleeping phone) gets dropped instead of holding megabytes; it reconnects and gets fresh snapshots. */
const maxBufferedBytes = 32 * 1024 * 1024;

/** `null` for a frame with no usable `sub`, which closes the socket. A subscribe the server cannot serve is a `reject` for that `sub` only. */
function parseMessage(raw: RawData): { type: "subscribe"; sub: number; feed: Feed } | { type: "unsubscribe"; sub: number } | { type: "reject"; sub: number; message: string } | null {
  let value: unknown;
  try { value = JSON.parse(raw.toString()); } catch { return null; }
  return parseValue(value);
}

function parseValue(value: unknown): { type: "subscribe"; sub: number; feed: Feed } | { type: "unsubscribe"; sub: number } | { type: "reject"; sub: number; message: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const message = value as Record<string, unknown>;
  const sub = message.sub;
  if (typeof sub !== "number" || !Number.isSafeInteger(sub) || sub < 0) return null;
  if (message.type === "unsubscribe") return { type: "unsubscribe", sub };
  if (message.type !== "subscribe") return { type: "reject", sub, message: "Unknown message type." };
  if (message.feed === "sessions" && message.delta === true) {
    const have = typeof message.have === "string" ? message.have : undefined;
    return { type: "subscribe", sub, feed: { feed: "sessions", delta: true, ...(message.archived === true ? { archived: true } : {}), ...(have ? { have } : {}) } };
  }
  if (message.feed === "sessions" || message.feed === "login" || message.feed === "refresh" || message.feed === "usage") return { type: "subscribe", sub, feed: { feed: message.feed } };
  if (message.feed === "thread" && typeof message.id === "string" && message.id.length <= 512) {
    const raw = typeof message.have === "object" && message.have !== null ? message.have as Record<string, unknown> : {};
    const have: ThreadHave = { ...(typeof raw.last === "string" && /^m\d{1,16}\.\d{1,6}$/.test(raw.last) ? { last: raw.last } : {}),
      ...(typeof raw.board === "string" && raw.board.length <= 100 ? { board: raw.board } : {}) };
    return { type: "subscribe", sub, feed: { feed: "thread", id: message.id, ...(message.delta === true ? { delta: true } : {}), ...(have.last || have.board ? { have } : {}),
      ...(message.background === true ? { background: true } : {}) } };
  }
  if (message.feed === "agents" && typeof message.id === "string" && message.id.length <= 512) {
    const have = message.delta === true && typeof message.have === "string" ? message.have : undefined;
    return { type: "subscribe", sub, feed: { feed: "agents", id: message.id, ...(message.delta === true ? { delta: true } : {}), ...(have ? { have } : {}) } };
  }
  if (message.feed === "rates" && typeof message.id === "string" && message.id.length <= 512) return { type: "subscribe", sub, feed: { feed: "rates", id: message.id } };
  return { type: "reject", sub, message: `Unknown feed: ${String(message.feed).slice(0, 40)}.` };
}

/**
 * The subscriptions a page names in the socket URL (`?subs=[{sub, feed, ...}]`, client/boot-feed.ts), started on the upgrade as if each
 * came as a subscribe frame. Anything else in the list is dropped, and the page subscribes to it again once it runs.
 */
export function parseUrlSubscriptions(text: string | null): unknown[] {
  if (!text) return [];
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter(item => typeof item === "object" && item !== null).map(item => ({ ...item, type: "subscribe" })) : [];
  } catch { return []; }
}

export class FeedSockets {
  /**
   * Frames of 1 KB and more go compressed. ws applies the threshold only with `serverNoContextTakeover`; without it every frame was compressed
   * on libuv's 4-thread pool, which the service shares with its file reads, so on 10-20 at box load 250 a Mac chat's first reply frame reached
   * a compressing socket 60 to 700 ms after one without compression (test/chat-socket-small-frames.test.ts).
   */
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024,
    perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, zlibDeflateOptions: { level: 1 } } });
  private readonly sockets = new Set<WebSocket>();
  private readonly ping: ReturnType<typeof setInterval>;

  constructor(private readonly subscribe: FeedSubscriber, private readonly pingMs = 25_000) {
    this.ping = setInterval(() => this.heartbeat(), pingMs);
    this.ping.unref();
  }

  get size(): number { return this.sockets.size; }

  /** The caller checks host, path, Origin and token before handing the upgrade over. `initial` are subscribe messages from the URL. */
  accept(req: IncomingMessage, socket: Duplex, head: Buffer, initial: unknown[] = []): void {
    this.server.handleUpgrade(req, socket, head, ws => this.attach(ws, initial));
  }

  close(): void {
    clearInterval(this.ping);
    for (const ws of this.sockets) ws.terminate();
    this.sockets.clear();
    this.server.close();
  }

  private heartbeat(): void {
    for (const ws of this.sockets) {
      const state = ws as WebSocket & { alive?: boolean };
      if (state.alive === false) { log("closed a socket that missed a pong for " + this.pingMs + " ms"); ws.terminate(); continue; }
      state.alive = false;
      ws.ping();
      this.write(ws, '{"event":"ping"}');
    }
  }

  private write(ws: WebSocket, text: string): void {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > maxBufferedBytes) { log(`closed a socket with ${ws.bufferedAmount} bytes unread`); ws.terminate(); return; }
    ws.send(text);
  }

  private attach(ws: WebSocket, initial: unknown[]): void {
    this.sockets.add(ws);
    const state = ws as WebSocket & { alive?: boolean };
    state.alive = true;
    /** null while the feed is still starting. */
    const subscriptions = new Map<number, (() => void) | null>();
    const stop = (sub: number) => {
      const unsubscribe = subscriptions.get(sub);
      subscriptions.delete(sub);
      unsubscribe?.();
    };
    ws.on("pong", () => { state.alive = true; });
    /** Resolves once the first frame of every thread feed started so far went out, or it failed. */
    let threadFirst: Promise<void> = Promise.resolve();
    const startThread = (message: NonNullable<ReturnType<typeof parseMessage>>) => {
      let done!: () => void;
      threadFirst = Promise.all([threadFirst, new Promise<void>(resolve => { done = resolve; })]).then(() => {});
      handle(message, Promise.resolve(), done);
    };
    const handle = (message: NonNullable<ReturnType<typeof parseMessage>>, after: Promise<void> = Promise.resolve(), first?: () => void) => {
      if (message.type === "unsubscribe") { stop(message.sub); return; }
      const reject = message.type === "reject" ? message.message
        : subscriptions.has(message.sub) ? `Feed ${message.sub} is already subscribed.`
        : subscriptions.size >= maxSubscriptions ? "Too many feeds." : null;
      if (message.type === "reject" || reject !== null) {
        log(`rejected feed ${message.sub}: ${reject}`);
        this.write(ws, JSON.stringify({ sub: message.sub, event: "error", data: { message: reject } }));
        return;
      }
      const { sub } = message;
      subscriptions.set(sub, null);
      const send: FeedSend = (event, data) => { if (subscriptions.has(sub)) { this.write(ws, JSON.stringify({ sub, event, data })); if (event === "thread") first?.(); } };
      void after.then(() => subscriptions.has(sub) ? this.subscribe(message.feed, send) : () => {}).then(unsubscribe => {
        if (subscriptions.has(sub) && subscriptions.get(sub) === null) subscriptions.set(sub, unsubscribe);
        else unsubscribe();
      }, (error: unknown) => {
        send("error", { message: error instanceof Error ? error.message : String(error) });
        subscriptions.delete(sub);
      }).finally(() => first?.());
    };
    // The URL's thread feed goes first: on 10-18 the sessions list was 268 KB on the wire and the thread snapshot 217 KB, and at 370 KB/s
    // a list sent first held the snapshot back by about 0.7 s. Every later URL feed starts once the thread's first `thread` frame is out.
    for (const value of initial) {
      const message = parseValue(value);
      if (!message) continue;
      if (message.type === "subscribe" && message.feed.feed === "thread") startThread(message);
      else handle(message, threadFirst);
    }
    // An agents feed starts once every thread feed asked for before it has sent its first frame, so a reconnect's thread lines go out ahead
    // of the agents lists on the same socket.
    ws.on("message", raw => {
      state.alive = true;
      const message = parseMessage(raw);
      if (!message) { log("closed a socket that sent a malformed frame"); ws.close(1008, "Unexpected message."); return; }
      if (message.type === "subscribe" && message.feed.feed === "thread") startThread(message);
      else handle(message, message.type === "subscribe" && message.feed.feed === "agents" ? threadFirst : Promise.resolve());
    });
    ws.on("close", () => {
      this.sockets.delete(ws);
      for (const sub of [...subscriptions.keys()]) stop(sub);
    });
    ws.on("error", () => { ws.terminate(); });
  }
}
