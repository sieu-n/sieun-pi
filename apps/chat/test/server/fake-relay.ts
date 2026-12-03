/**
 * A fake agent relay for the specs: a `/v2/agents` WebSocket server that speaks components/prime-relay/agents/protocol.ts and answers each
 * call from a `FixtureHost`, which plays the box's pi-host. `down` refuses every link as an offline box does, and `onCall` lets a spec drop
 * the link in the middle of a call.
 */
import { execFile } from "node:child_process";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { AGENT_RELAY_PATH, AGENT_RELAY_PROTOCOL, parseFrame, type BoxInfo, type FeedRow, type RelayFrame, type ServerFrame } from "../../../../components/prime-relay/agents/protocol.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableEvent } from "../../server/host/types.ts";

type Call = Extract<ServerFrame, { type: "call" }>;

export class FakeRelay {
  readonly host = new FixtureHost();
  readonly wss: WebSocketServer;
  readonly calls: Call[] = [];
  readonly welcomes: number[] = [];
  readonly acks: number[] = [];
  readonly files = new Map<string, string>();
  /** The memory stores the `memory` op keeps, by harness folder. */
  readonly memories = new Map<string, Map<string, { id: string; updated_at: string }>>();
  /** While true the relay answers the `memory` op as one older than it does, as the Mac's release-8ceff51 did on 11-26. */
  noMemoryOp = false;
  /** While true the relay answers `folder_remove` as one from before p521 does. */
  noFolderRemove = false;
  /** While set, `check` runs its command with sh in this folder as the box's home, as prime-relay ops.ts `runCheck` runs it from the box's home. */
  checkHome?: string;
  /** The box's ~/scratch folders by name, which `folder_remove {scratch}` removes, and each name it was asked for. */
  readonly scratch = new Set<string>();
  readonly scratchRemoved: string[] = [];
  /** The agent ids whose egress log the box holds, which `folder_remove {egress}` removes. */
  readonly egress = new Set<string>();
  readonly info: BoxInfo;
  /** While true every link is closed as soon as it opens, as when the box is offline. */
  down = false;
  /** While true no ping gets its pong, as a Mac whose pong waits behind the frames it sent before it on a slow path. */
  holdPongs = false;
  /** While true the next link gets its hello and the relay's close frame in one write, as a relay whose pi-host restarts sent them on 12-01. */
  closeAfterHello = false;
  /**
   * While set, each link gets a hello that says pi-host is down with this error and then the relay's close, as the relay does while its
   * pi-host restarts (components/prime-relay/agents/link.ts); `downHellos` counts them.
   */
  piHostDown?: string;
  downHellos = 0;
  /** Runs before a call is answered; "drop" applies the call and then closes the link without an answer. */
  onCall?: (call: Call) => "drop" | void;
  /** Resolves once the server listens, so `url` has its port. */
  readonly listening: Promise<void>;
  private readonly sockets = new Set<WebSocket>();
  private readonly watches = new Map<string, () => Promise<void>>();

  constructor(readonly box: string, readonly token: string) {
    this.host.wordMs = 0;
    this.info = { box, platform: "darwin", home: "/Users/test", projects: ["/Users/test/src/sieun-pi"], agentsDir: "/Users/test/.pi/agent/agents" };
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1", path: AGENT_RELAY_PATH, autoPong: false });
    this.listening = new Promise(resolve => this.wss.once("listening", () => resolve()));
    this.wss.on("connection", (socket, req) => {
      if (this.down || req.headers.authorization !== `Bearer ${this.token}`) {
        socket.terminate();
        return;
      }
      if (this.piHostDown !== undefined) {
        this.downHellos += 1;
        this.send(socket, { type: "hello", protocol: AGENT_RELAY_PROTOCOL, box, version: "fake", piHost: { up: false, error: this.piHostDown }, info: this.info });
        socket.close(1011, `pi-host is down: ${this.piHostDown}`);
        return;
      }
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("ping", data => { if (!this.holdPongs) socket.pong(data); });
      socket.on("message", data => void this.onFrame(socket, String(data)));
      const raw = (socket as unknown as { _socket: { cork(): void; uncork(): void } })._socket;
      const closing = this.closeAfterHello;
      this.closeAfterHello = false;
      if (closing) raw.cork();
      this.send(socket, { type: "hello", protocol: AGENT_RELAY_PROTOCOL, box, version: "fake", piHost: { up: true, version: "fake-pi-host" }, info: this.info });
      if (!closing) return;
      socket.close(1011, "pi-host restarts");
      process.nextTick(() => raw.uncork());
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}${AGENT_RELAY_PATH}`;
  }

  get connected(): number {
    return this.sockets.size;
  }

  /** Closes every live link; with `down`, the box stays offline until `down` is false again. */
  drop(down = this.down): void {
    this.down = down;
    for (const socket of this.sockets) socket.terminate();
  }

  /** Stops reading every live link without closing it, as a Mac that went to sleep: no frame and no pong comes back. */
  freeze(): void {
    for (const socket of this.sockets) (socket as unknown as { _socket: { pause(): void } })._socket.pause();
  }

  /** Sends a pong up every live link without a ping, for a spec that reads the link's last pong: RelayHost's first ping leaves 15 s after the link opens. */
  pong(): void {
    for (const socket of this.sockets) socket.pong();
  }

  /** Sends a feed row up every live link. */
  feed(row: FeedRow): void {
    for (const socket of this.sockets) this.send(socket, { type: "event", kind: "message", row });
  }

  private send(socket: WebSocket, frame: RelayFrame): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
  }

  private async onFrame(socket: WebSocket, text: string): Promise<void> {
    const frame = parseFrame<ServerFrame>(text);
    if (!frame) return;
    if (frame.type === "welcome") this.welcomes.push(frame.feedAfter);
    if (frame.type === "ack") this.acks.push(frame.seq);
    if (frame.type !== "call") return;
    this.calls.push(frame);
    const verdict = this.onCall?.(frame);
    let answer: RelayFrame;
    try {
      answer = { type: "result", id: frame.id, ok: true, data: await this.answer(socket, frame) };
    } catch (error) {
      answer = { type: "result", id: frame.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (verdict === "drop") {
      socket.terminate();
      return;
    }
    this.send(socket, answer);
  }

  private async answer(socket: WebSocket, call: Call): Promise<unknown> {
    const { thread, ...rest } = call.args as { thread: string } & Record<string, unknown>;
    const h = this.host;
    switch (call.op) {
      case "durable_threads": return { threads: await h.threads(call.args) };
      case "durable_create": return { thread: await h.create(call.args) };
      case "durable_submit": return h.submit(thread, rest);
      case "durable_entries": return h.entries(thread, rest);
      case "durable_tree": return { conversations: await h.tree(thread) };
      case "durable_ticket": return { ticket: await h.ticket(thread, rest.conversation as number | undefined) };
      case "durable_abort": await h.abort(thread, rest.conversation as number | undefined); return {};
      case "durable_wait": return { settled: await h.wait(thread, rest.submission as number) };
      case "durable_doc_get": return { value: await h.docGet(thread, rest.name as string) };
      case "durable_doc_put": await h.docPut(thread, rest.name as string, rest.value, { newerOnly: rest.newerOnly === true }); return {};
      case "durable_set": return { thread: await h.set(thread, rest) };
      case "durable_index_read": return h.indexRead((call.args as { cursor?: string }).cursor);
      case "watch": {
        const id = rest.watch as string;
        const stop = await h.watch(thread, rest as { conversation?: number; fromEntry?: number }, (event: DurableEvent) => this.send(socket, { type: "watch_event", watch: id, event }));
        this.watches.set(id, stop);
        socket.once("close", () => void stop());
        return {};
      }
      case "unwatch": await this.watches.get(rest.watch as string)?.(); return {};
      case "check": {
        if (!this.checkHome) return { ok: true, output: `ran ${String(rest.command)}`, code: 0 };
        const home = this.checkHome;
        return new Promise(resolve => execFile("sh", ["-c", String(rest.command)], { cwd: home, env: { ...process.env, HOME: home } }, (error, stdout, stderr) =>
          resolve({ ok: !error, code: error ? (typeof error.code === "number" ? error.code : null) : 0, output: `${stdout}${stderr}` })));
      }
      case "box_info": return this.info;
      case "file_get": {
        const text = this.files.get(rest.path as string);
        return text === undefined ? { exists: false } : { exists: true, text, size: text.length, modifiedAt: 1 };
      }
      case "file_put": {
        if (rest.delete) this.files.delete(rest.path as string);
        else this.files.set(rest.path as string, rest.text as string);
        return {};
      }
      case "folder_remove": {
        if (this.noFolderRemove) throw new Error("unknown op folder_remove");
        if (rest.scratch !== undefined) {
          // prime-relay ops.ts folderRemove {scratch}: one ~/scratch folder of the box by its exact name.
          this.scratchRemoved.push(rest.scratch as string);
          return { removed: this.scratch.delete(rest.scratch as string) };
        }
        // prime-relay ops.ts folderRemove {egress}: the agent's egress log file.
        if (rest.egress !== undefined) return { removed: this.egress.delete(rest.egress as string) };
        // prime-relay ops.ts folderRemove: one agent folder with every file and memory store in it.
        const dir = `${rest.path as string}/`;
        const inside = (path: string) => path.startsWith(dir);
        const there = [...this.files.keys(), ...this.memories.keys()].some(inside);
        for (const path of [...this.files.keys()].filter(inside)) this.files.delete(path);
        for (const path of [...this.memories.keys()].filter(inside)) this.memories.delete(path);
        return { removed: there };
      }
      case "memory": {
        if (this.noMemoryOp) throw new Error("unknown op memory");
        // The relay's memory op on a box (prime-relay ops.ts memoryOp): one map of entries per harness folder, newest first.
        const dir = rest.dir as string;
        const request = rest.request as { action: string; limit?: number; offset?: number; query?: string; id?: string; entries?: { id: string; updated_at: string }[]; ids?: string[] };
        const store = this.memories.get(dir) ?? new Map<string, { id: string; updated_at: string }>();
        this.memories.set(dir, store);
        if (request.action === "put") for (const entry of request.entries ?? []) store.set(entry.id, entry);
        if (request.action === "delete") for (const id of request.ids ?? []) store.delete(id);
        const all = [...store.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
        const entries = request.action === "page" ? all.slice(request.offset ?? 0, (request.offset ?? 0) + (request.limit ?? 50))
          : request.action === "search" ? all.filter(entry => JSON.stringify(entry).toLowerCase().includes((request.query ?? "").toLowerCase())).slice(0, request.limit)
          : request.action === "get" ? all.filter(entry => entry.id === request.id) : [];
        return { count: store.size, entries };
      }
      case "instructions": {
        const cwd = rest.cwd as string;
        const files = [...this.files].filter(([path]) => /\/(AGENTS|CLAUDE)\.md$/.test(path) && cwd.startsWith(path.slice(0, path.lastIndexOf("/"))));
        return {
          cwdExists: this.info.projects.includes(cwd),
          files: files.map(([path, text]) => ({ label: "AGENTS.md in its cwd", path, exists: true, size: text.length, modifiedAt: 1, preview: text, loaded: true })),
        };
      }
      default: throw new Error(`unknown op ${call.op}`);
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    await new Promise(resolve => this.wss.close(resolve));
  }
}
