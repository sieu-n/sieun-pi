/**
 * An in-memory `Host` for fixture mode and tests. It keeps threads, conversations, entries and documents the way pi-durable shapes them,
 * and answers each input with a streamed reply, so pages see tool steps, jobs, Stop and status without pi-host.
 * A message that says "spawn" starts a job (a child conversation), "fail" ends the turn with an error, "slow" streams for a minute, and
 * "queue" waits two seconds in a fake turn queue (place 3 of 7, then 1 of 7) before it starts, "account wait" sleeps four seconds on
 * pi-pool's account slot with no place in that queue ("account wait long" 30 s, "account wait 12 min" since 12 minutes before the send),
 * "rich" answers with `richReply`, which uses
 * every format the chat renders, and "broken diagram" answers with a mermaid block that does not parse. "reply to p3" sets the answer's
 * `reply_to` to that post, as an agent that answers an older post than its turn's does. "run 50 tool steps" works through that many
 * tool calls before it answers, each a thought, a bash call and its result, as a work thread's long turn does.
 *
 * The agents answer as pi-host's agents do, through `send_message` (packages/pi-host/src/durable/send-message.ts): each message is one call
 * and its "Sent." result, the plain answer is two calls (one in a channel or Solo room, whose header opens `[#` or `[Solo "`), and a message
 * that says "quiet" writes only a private note and sends nothing.
 * The seeded conversations keep their plain-text answers, and the AI harness VP answers in plain text, as threads from before the tool do.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { TurnPlace, TurnWait } from "../../web/src/lib/api/types.ts";
import type { AboutBox } from "../about.ts";
import { listingCheck } from "../about-listing.ts";
import { DEFAULT_MODEL } from "../config.ts";
import type { IndexRead } from "../../../../packages/pi-host/src/durable/index-db.ts";
import type { EntryRow } from "../search-engine.ts";
import type { ContentBlock, CreateOptions, DurableEvent, DurableThread, EntryRecord, Host, JobModel, Message, SubmissionRecord, Submitted, SubmitInput, Ticket, TreeNode } from "./types.ts";
import type { UsageRange, UsageSums, UsageTotal } from "../usage-store.ts";

interface FakeThread {
  row: DurableThread;
  nodes: TreeNode[];
  entries: EntryRecord[];
  docs: Map<string, unknown>;
  nextId: number;
  submissions: Map<number, SubmissionRecord>;
  byRequest: Map<string, number>;
  running: Map<number, { stop: () => void }>;
  waiters: Map<number, ((record: SubmissionRecord) => void)[]>;
  /** Inputs that wait for the running turn of their conversation, as `whenBusy: followUp`. */
  queued: Map<number, (() => void)[]>;
  /** Each conversation's place in the fake turn queue. */
  places: Map<number, TurnPlace>;
  /** Since when the thread's own turn sleeps on pi-pool's account slot. */
  accountWait?: number;
  /** Answers in plain text, as an agent from before send_message. */
  plain?: boolean;
}

type Sink = { conversation?: number; sink: (event: DurableEvent) => void };

/** An agent message's data as pi-host stores it (packages/pi-host durable/commands.ts): `from` and `via` only. */
const agentMessageData = (data: { from: string; via?: string }): { from: string; via?: string } => ({ from: data.from, ...(data.via !== undefined ? { via: data.via } : {}) });

const revOf = (value: unknown): number =>
  typeof value === "object" && value !== null && typeof (value as { rev?: unknown }).rev === "number" ? (value as { rev: number }).rev : -Infinity;

const USAGE = (output: number) => ({ input: 40, output, cacheRead: 12_000, cacheWrite: 800, cost: { input: 0.00016, output: output * 0.00002, cacheRead: 0.0024, cacheWrite: 0.0064, total: 0.00896 + output * 0.00002 } });

const VENDORED = { version: "0.9.8-daemon-fix.1-mem.4.2-s3int.9-crc.2-load.2.1-upd.3-load.3.9-test.51", sha: "d5d28f65cf82b5d71a41eea1e583a5dc495871be" };

/**
 * The fixture's About page: us-metal02 is up and answers the listing below, cut from what the real one printed on 11-29, the Mac is away,
 * and seed.ts writes the Mac's last listing 3 hours before the seed into about.json. The newest Pi on npm reads as `piLatest`. The metal
 * listing holds one of each state a row shows: up, a passed and a failed timer run, a stopped container, a job with and without a recorded
 * run, a switched-off unit, a unit the catalog lacks, and a repo folder nothing runs.
 */
const unit = (id: string, fields: Record<string, string>): string =>
  ["unit", `Id=${id}`, ...Object.entries({ ActiveState: "active", UnitFileState: "enabled", Result: "success", ...fields }).map(([key, value]) => `${key}=${value}`)].join("\t");
export const FIXTURE_ABOUT = {
  metal: "us-metal02",
  mac: "mac",
  piLatest: "1.6.1",
  metalOutput: [
    "now\t1795971291\t+0000",
    `release\tpi-host\trelease-8ceff51\t{"sha":"8ceff51020b9667bdf0361adeb19a80083ed0f33","builtAt":"2026-11-25T20:31:22.299Z"}`,
    `release\tsieun-pi-apps-chat\trelease-37a7d69\t{"sha":"37a7d69023c2a5e01f17cd6e6938edd791de38a1","builtAt":"2026-11-25T20:34:54.365Z"}`,
    `release\tprime-relay\t\t{"sha":"b98b64a980f6b5a84ca2f1c5c89b2f56beba8177","installedAt":"2026-10-28T18:13:30.124Z"}`,
    `pi\t"version": "1.4.0",`,
    `vendored\t * Prime's harness digest code, copied verbatim from Prime's source at ${VENDORED.sha} * (${VENDORED.version}), the release the daemon ran when this file was made:`,
    `prime\t"version":"${VENDORED.version}","isDefault":true,`,
    "tool\tnode\tv26.12.1",
    unit("pi-host.service", { Description: "pi-host, the Pi session host", ExecMainStartTimestamp: "@1795970434" }),
    unit("sieun-pi-apps-chat.service", { Description: "apps/chat on 127.0.0.1:5184", ExecMainStartTimestamp: "@1795945567" }),
    unit("sieun-pi-apps-chat.socket", { Description: "apps/chat port", ActiveEnterTimestamp: "@1795339858" }),
    unit("prime-relay.service", { Description: "prime-relay", ExecMainStartTimestamp: "@1794137621" }),
    unit("prime-agent-daemon.service", { Description: "Prime Agent daemon", ExecMainStartTimestamp: "@1795361035" }),
    unit("prime-agent-watchdog.timer", { Description: "Run the watchdog every 10 minutes", LastTriggerUSec: "@1795971053" }),
    unit("prime-agent-watchdog.service", { Description: "watchdog, one cycle", ActiveState: "inactive", UnitFileState: "static", ExecMainExitTimestamp: "@1795971144" }),
    unit("box-chat-heal.timer", { Description: "Run box-chat-heal every 30 s", LastTriggerUSec: "@1795971285" }),
    unit("box-chat-heal.service", { Description: "box-chat-heal", ActiveState: "failed", UnitFileState: "static", Result: "exit-code", ExecMainExitTimestamp: "@1795971286" }),
    unit("metal-watch.service", { Description: "Watch the prod box", ActiveState: "inactive", UnitFileState: "disabled" }),
    unit("nightly-scan.service", { Description: "Scans the box each night", ExecMainStartTimestamp: "@1795900000" }),
    "container\tbox-sieun-pi/wiki\trunning\t2026-11-28T23:16:58.911273348Z\t2026-11-28T23:16:58.833122173Z\t0\tvirev-box:1\t/etc/komodo/compose.sieun-pi.yml",
    "container\tbox-sieun-pi/usage-feed\texited\t2026-11-25T14:10:47.935251863Z\t2026-11-29T10:00:00.000000000Z\t1\tvirev-box:1\t/etc/komodo/compose.sieun-pi.yml",
    "container\tobs/alloy\trunning\t2026-11-25T11:50:17.22564136Z\t0001-01-01T00:00:00Z\t0\tgrafana/alloy:v1.20.1\t/etc/komodo/compose.obs.yml",
    "job\tprime-sync\t0 1795971270",
    "job\tsession-archive\t",
    ...["apps/chat", "components/prime-relay", "components/new-thing", "packages/pi-family", "packages/pi-host"].map(folder => `folder\t${folder}`),
    "",
  ].join("\n"),
  macOutput: [
    "now\t1795960000\t+0800",
    `release\tpi-host\trelease-05d8665\t{"sha":"05d8665f1c2a9b8e7d6c5b4a39281706f5e4d3c2","builtAt":"2026-11-25T20:20:11.000Z"}`,
    `pi\t"version": "1.4.0",`,
    `vendored\t * Prime's harness digest code, copied verbatim from Prime's source at ${VENDORED.sha} * (${VENDORED.version}), the release the daemon ran when this file was made:`,
    `prime\t"version":"0.9.8-daemon-fix.1-mem.4.2-s3int.9-crc.2-load.2.1-upd.3-load.3.9-darwin-test.51","isDefault":false`,
    "tool\tnode\tv26.12.1",
    "agent\tcom.sieun.pi-host\t54070\t0\t\tkeep\tMon Nov 30 00:41:58 2026 ",
    "agent\tcom.sieun.prime-sync\t-\t0\ttimer\t\t",
    "agent\tcom.sieun.box-takeover-night-copy\t-\t1\ttimer\t\t",
    "agent\tcom.sieun.usage-collector\t-\t78\t\tkeep\t",
    "app\tsw-factory-app\t0.1.0\tThu Nov 26 04:59:44 2026 ",
    "app\tprime-daemon\t\tSun Nov 29 02:37:55 2026",
    "",
  ].join("\n"),
};

export class FixtureHost implements Host, UsageSums {
  readonly name = "fixture";
  readonly threadsById = new Map<string, FakeThread>();
  private readonly sinks = new Map<string, Set<Sink>>();
  /** Milliseconds between streamed words; tests set 0. */
  wordMs = 40;
  /** Answers go out through send_message calls; false answers in plain text, as an agent from before the tool. */
  sendMessage = true;
  /** Runs before each submit; a test makes pi-host slow (a promise that waits) or away (a throw). */
  beforeSubmit?: (thread: string, input: SubmitInput) => void | Promise<void>;
  /** The image the "rich" answer embeds: a file the seed wrote, or a data URL when nothing was seeded. */
  richImage = `data:image/png;base64,${TINY_PNG}`;
  now = () => Date.now();
  readonly piLatest = async (): Promise<string> => FIXTURE_ABOUT.piLatest;

  aboutBoxes(): AboutBox[] {
    return [
      { box: FIXTURE_ABOUT.metal, up: true, check: listingCheck(FIXTURE_ABOUT.metalOutput) },
      { box: FIXTURE_ABOUT.mac, up: false, check: async () => { throw new Error("mac is away"); } },
    ];
  }

  // Seeding

  addThread(input: { id?: string; name: string; status?: DurableThread["status"]; createdAt: number; model?: string; archived?: boolean }): FakeThread {
    const id = input.id ?? randomUUID();
    const [provider, modelId] = (input.model ?? DEFAULT_MODEL).split("/");
    const thread: FakeThread = {
      row: {
        id, name: input.name, provider: provider!, modelId: modelId!, thinkingLevel: "high", cwd: "/home/sieun", createdAt: input.createdAt, updatedAt: input.createdAt,
        failed: input.status === "failed", archived: input.archived ?? false, preview: "", children: 0, status: input.status ?? "idle",
      },
      nodes: [{ id: 1, parent: null, ownerTask: null, name: input.name, depth: 0, status: "idle", model: input.model ?? DEFAULT_MODEL, createdAt: input.createdAt }],
      entries: [], docs: new Map(), nextId: 2, submissions: new Map(), byRequest: new Map(), running: new Map(), waiters: new Map(), queued: new Map(), places: new Map(),
    };
    this.threadsById.set(id, thread);
    return thread;
  }

  append(thread: FakeThread, conversation: number, draft: Omit<EntryRecord, "id" | "conversationId">): EntryRecord {
    const entry: EntryRecord = { id: thread.nextId++, conversationId: conversation, ...draft };
    thread.entries.push(entry);
    const at = entry.model?.[0]?.timestamp ?? this.now();
    thread.row.updatedAt = Math.max(thread.row.updatedAt, at);
    const message = entry.model?.[0];
    if (conversation === 1 && message?.role === "assistant") {
      // pi-host's preview: a sent message, else the answer's text (packages/pi-host/src/durable/threads.ts `previewText`).
      const sends = Array.isArray(message.content) ? message.content.flatMap(b => (b.type === "toolCall" && b.name === "send_message" && typeof b.arguments.text === "string" ? [b.arguments.text] : [])) : [];
      const text = sends.at(-1) ?? (Array.isArray(message.content) ? message.content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("\n") : message.content);
      if (text) thread.row.preview = text.slice(0, 200);
    }
    this.emit(thread, { type: "events", conversation, events: [{ type: "entry_appended", entry }] });
    return entry;
  }

  addChild(thread: FakeThread, parent: number, name: string, at: number, status: "idle" | "running" = "idle"): TreeNode {
    const id = thread.nextId++;
    const parentNode = thread.nodes.find(n => n.id === parent)!;
    const node: TreeNode = { id, parent, ownerTask: id - 1, name: name.slice(0, 80), depth: parentNode.depth + 1, status, model: parentNode.model, createdAt: at };
    thread.nodes.push(node);
    thread.row.children = thread.nodes.length - 1;
    this.emit(thread, { type: "conversation", node });
    return node;
  }

  private emit(thread: FakeThread, event: DurableEvent): void {
    for (const sink of this.sinks.get(thread.row.id) ?? []) {
      if (event.type === "events" && sink.conversation !== undefined && sink.conversation !== event.conversation) continue;
      sink.sink(event);
    }
  }

  private setStatus(thread: FakeThread, status: DurableThread["status"]): void {
    thread.row.status = status;
    thread.row.failed = status === "failed";
    thread.row.updatedAt = this.now();
    this.emit(thread, { type: "status", status });
  }

  private get(id: string): FakeThread {
    const thread = this.threadsById.get(id);
    if (!thread) throw new Error(`No thread ${id}`);
    return thread;
  }

  // Host

  async threads(opts: { archived?: boolean } = {}): Promise<DurableThread[]> {
    return [...this.threadsById.values()].map(t => ({ ...t.row })).filter(t => opts.archived === undefined || t.archived === opts.archived);
  }

  async create(opts: Omit<CreateOptions, "box">): Promise<DurableThread> {
    // The hand-over rig (scripts/handoff-rig) holds a create as long as a slow pi-host create takes, to put a write in flight across a hand-over.
    const hold = Number(process.env.APPS_CHAT_FIXTURE_CREATE_MS);
    if (hold > 0) await new Promise(resolve => setTimeout(resolve, hold));
    const known = opts.thread === undefined ? undefined : this.threadsById.get(opts.thread);
    if (known) return { ...known.row };
    const thread = this.addThread({ ...(opts.thread ? { id: opts.thread } : {}), name: opts.name ?? "New thread", createdAt: this.now(), ...(opts.model ? { model: opts.model } : {}) });
    if (opts.thinkingLevel) thread.row.thinkingLevel = opts.thinkingLevel;
    if (opts.cwd) thread.row.cwd = opts.cwd;
    return { ...thread.row };
  }

  async submit(id: string, input: SubmitInput): Promise<Submitted> {
    await this.beforeSubmit?.(id, input);
    const thread = this.get(id);
    if (input.requestId && thread.byRequest.has(input.requestId)) return { submission: thread.byRequest.get(input.requestId)!, status: "placed", ticket: this.ticketOf(thread, input.conversation ?? 1) };
    const conversation = input.conversation ?? 1;
    if (!thread.nodes.some(n => n.id === conversation)) throw new Error(`No conversation ${conversation} in ${id}`);
    // pi-durable's `ConversationBusy`: a busy conversation takes no `whenBusy: "reject"` input and writes nothing for it.
    if (input.whenBusy === "reject" && thread.running.has(conversation)) throw new Error(`Conversation ${conversation} is busy`);
    const content: ContentBlock[] = [{ type: "text", text: input.text ?? "" }, ...(input.images ?? []).map(i => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }))];
    const user: Message = { role: "user", content, timestamp: this.now() };
    const entry = this.append(thread, conversation, input.entry ? { kind: "agent.message", model: [user], data: agentMessageData(input.entry.data) } : { kind: "pi.user", model: [user] });
    const submission: SubmissionRecord = { id: thread.nextId++, conversationId: conversation, ...(input.requestId ? { requestId: input.requestId } : {}), type: "input", status: "placed", entry: entry.id };
    thread.submissions.set(submission.id, submission);
    if (input.requestId) thread.byRequest.set(input.requestId, submission.id);
    const begin = () => {
      thread.places.set(conversation, { state: "working", kind: input.ownerTurn ? "owner" : "slot" });
      void this.answer(thread, conversation, submission, input.text ?? "");
    };
    // A run that waits for its slot sleeps in pi-durable until the slot opens, as pi-pool's pool-provider.ts defers its first model request,
    // and `abort` ends the sleep with no model call. "queue long" waits 30 s, long enough for a page to press Stop.
    const waits = /\bqueue\b/i.test(input.text ?? "") && this.wordMs > 0;
    const waitMs = /\bqueue long\b/i.test(input.text ?? "") ? 30_000 : 2000;
    // A run with no model account sleeps the same way and holds no place in the turn queue, so only the thread's file says why it sleeps.
    const account = this.wordMs > 0 ? /\baccount wait( long)?(?: (\d+) min)?/i.exec(input.text ?? "") : null;
    const start = waits
      ? () => {
          const timers = [setTimeout(() => thread.places.set(conversation, { state: "queued", position: 1, total: 7 }), waitMs / 2), setTimeout(begin, waitMs)];
          thread.places.set(conversation, { state: "queued", position: 3, total: 7 });
          if (conversation === 1) this.setStatus(thread, "sleeping");
          thread.running.set(conversation, { stop: () => {
            for (const timer of timers) clearTimeout(timer);
            void this.answer(thread, conversation, submission, "", undefined, true);
          } });
        }
      : account && conversation === 1
      ? () => {
          const end = () => {
            clearTimeout(timer);
            delete thread.accountWait;
          };
          const timer = setTimeout(() => {
            end();
            begin();
          }, account[1] ? 30_000 : 4000);
          thread.accountWait = this.now() - Number(account[2] ?? 0) * 60_000;
          this.setStatus(thread, "sleeping");
          thread.running.set(conversation, { stop: () => {
            end();
            void this.answer(thread, conversation, submission, "", undefined, true);
          } });
        }
      : begin;
    if (!thread.running.has(conversation)) start();
    else thread.queued.set(conversation, [...(thread.queued.get(conversation) ?? []), start]);
    return { submission: submission.id, status: "placed", ticket: this.ticketOf(thread, conversation), ...(input.ownerTurn ? { owner: { state: "off" as const } } : {}) };
  }

  /** The account wait of a thread's own turn, which the chat server reads from a real thread's file (turn-waits.ts `threadFileWait`). */
  turnWait(id: string): TurnWait | null {
    const since = this.threadsById.get(id)?.accountWait;
    return since === undefined ? null : { for: "account", since };
  }

  private ticketOf(thread: FakeThread, conversation: number): Ticket {
    return { session: `${thread.row.id}:${conversation}`, tree: `pi-durable:${thread.row.id}`, place: thread.places.get(conversation) ?? { state: "none" } };
  }

  async ticket(id: string, conversation = 1): Promise<Ticket | null> {
    return this.ticketOf(this.get(id), conversation);
  }

  /**
   * One tool step of a running turn, as pi-host writes it: the model's entry with a thought and a bash call, the call's start, and its
   * result entry with the call's end. The step is about 400 characters in the turn's item, as a step of a live work thread was on 12-01
   * (105 steps in 41.5 KB, ~/work/p466-mac-memory/p466-turn-steps/live-before.txt).
   */
  toolStep(thread: FakeThread, conversation: number, step: number): void {
    const callId = `call_${randomUUID().slice(0, 8)}`;
    const command = `rg -n "relay ${step}" packages/pi-host/src/durable --glob "*.ts" | head -${step}`;
    const thought = `Step ${step}: the relay log names the box that dropped the link, so the next read is the durable inbox of that box, then the send key the canary used, and the unit's last restart.`;
    this.append(thread, conversation, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", thinking: thought }, { type: "toolCall", id: callId, name: "bash", arguments: { command } }], provider: "anthropic", model: "claude-opus-5-5", usage: USAGE(60), stopReason: "toolUse", timestamp: this.now() }] });
    this.emit(thread, { type: "events", conversation, events: [{ type: "tool_execution_start", toolCallId: callId, toolName: "bash", args: { command } }] });
    const result = this.append(thread, conversation, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, toolName: "bash", content: [{ type: "text", text: `relay.ts:${step}: the link to the box closed and opened again` }], isError: false, timestamp: this.now() }] });
    this.emit(thread, { type: "events", conversation, events: [{ type: "tool_execution_end", toolCallId: callId, toolName: "bash", entry: result }] });
  }

  /** Streams an answer word by word as message_update events, then appends it. */
  async answer(thread: FakeThread, conversation: number, submission: SubmissionRecord, text: string, reply?: string, aborted = false): Promise<void> {
    const node = thread.nodes.find(n => n.id === conversation)!;
    let stopped = aborted;
    thread.running.set(conversation, { stop: () => (stopped = true) });
    node.status = "running";
    if (conversation === 1) this.setStatus(thread, "running");
    this.emit(thread, { type: "events", conversation, events: [{ type: "run_start", inputs: [submission.id] }] });
    const sends = this.sendMessage && !thread.plain;
    const quiet = sends && /\bquiet\b/i.test(text);
    // A post from a channel or Solo room gets one message, so two members answering each other grow the room by two posts a hop.
    const group = /^\[(#|Solo ")/.test(text);
    const messages = quiet ? [] : reply !== undefined ? [reply] : sends && !group ? messagesFor(text, this.richImage) : [replyFor(text, this.richImage)];
    const words = (quiet ? QUIET_NOTE : messages.join("\n\n")).split(/(?<= )/);
    const slow = /\bslow\b/i.test(text);
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    if (/\bspawn\b/i.test(text)) {
      const callId = `call_${randomUUID().slice(0, 8)}`;
      const task = `Check the canary relay for the pi-host cutover (from: ${text.slice(0, 40)})`;
      this.append(thread, conversation, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "I'll hand this to a job." }, { type: "toolCall", id: callId, name: "subagent", arguments: { task } }], provider: "anthropic", model: "claude-opus-5-5", usage: USAGE(30), stopReason: "toolUse", timestamp: this.now() }] });
      this.emit(thread, { type: "events", conversation, events: [{ type: "tool_execution_start", toolCallId: callId, toolName: "subagent", args: { task } }] });
      const child = this.addChild(thread, conversation, task, this.now(), "running");
      this.append(thread, child.id, { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: task }], timestamp: this.now() }] });
      await sleep(this.wordMs * 5);
      // The job's answer names the ask it answers, so a spec that searches its own words finds this tool output too.
      const result = `The canary relay answers on :7791 and the send key works (asked: ${text.slice(0, 40)}).`;
      this.append(thread, child.id, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: result }], provider: "anthropic", model: "claude-opus-5-5", usage: USAGE(20), stopReason: "stop", timestamp: this.now() }] });
      child.status = "idle";
      this.append(thread, conversation, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, toolName: "subagent", content: [{ type: "text", text: result }], details: { conversationId: child.id }, isError: false, timestamp: this.now() }] });
      this.emit(thread, { type: "events", conversation, events: [{ type: "tool_execution_end", toolCallId: callId, toolName: "subagent" }] });
    }
    const toolSteps = Number(/\brun (\d+) tool steps\b/i.exec(text)?.[1] ?? 0);
    for (let step = 1; step <= toolSteps && !stopped; step++) {
      this.toolStep(thread, conversation, step);
      if (this.wordMs) await sleep(this.wordMs);
    }
    let sent = "";
    this.emit(thread, { type: "events", conversation, events: [{ type: "message_start", message: { role: "assistant", content: [], timestamp: this.now() } }] });
    for (const word of words) {
      if (stopped) break;
      sent += word;
      this.emit(thread, { type: "events", conversation, events: [{ type: "message_update", changes: [{ type: "text_delta", contentIndex: 0, delta: word }] }] });
      if (this.wordMs) await sleep(slow ? 1000 : this.wordMs);
    }
    const failed = /\bfail\b/i.test(text);
    const speaks = sends && !stopped && !failed && !quiet;
    if (speaks) {
      // Each message is its own call and result, a beat apart, so the page shows the first before the second is sent.
      const replyTo = /\breply to (p\d+)\b/i.exec(text)?.[1];
      for (const [index, said] of messages.entries()) {
        const callId = `call_${randomUUID().slice(0, 8)}`;
        this.append(thread, conversation, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: callId, name: "send_message", arguments: { text: said, ...(replyTo ? { reply_to: replyTo } : {}) } }], provider: "anthropic", model: "claude-opus-5-5", usage: USAGE(said.length / 4), stopReason: "toolUse", timestamp: this.now() }] });
        this.emit(thread, { type: "events", conversation, events: [{ type: "tool_execution_start", toolCallId: callId, toolName: "send_message", args: { text: said } }] });
        const result = this.append(thread, conversation, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: callId, toolName: "send_message", content: [{ type: "text", text: "Sent." }], isError: false, timestamp: this.now() }] });
        this.emit(thread, { type: "events", conversation, events: [{ type: "tool_execution_end", toolCallId: callId, toolName: "send_message", entry: result }] });
        if (index < messages.length - 1 && this.wordMs) await sleep(this.wordMs * 10);
      }
    }
    const message: Message = {
      role: "assistant", content: speaks ? [] : [{ type: "text", text: sent }], provider: "anthropic", model: "claude-opus-5-5", usage: USAGE(words.length * 2),
      stopReason: stopped ? "aborted" : failed ? "error" : "stop", ...(failed ? { errorMessage: "The model call failed: overloaded (fixture)." } : {}), timestamp: this.now(),
    };
    const answer = this.append(thread, conversation, { kind: "pi.assistant", model: [message] });
    this.emit(thread, { type: "events", conversation, events: [{ type: "message_end", entry: answer }, { type: "run_end", inputs: [submission.id] }] });
    thread.running.delete(conversation);
    thread.places.delete(conversation);
    node.status = "idle";
    submission.status = stopped || failed ? "unanswered" : "done";
    submission.answer = answer.id;
    this.emit(thread, { type: "events", conversation, events: [{ type: "submission", record: { ...submission } }] });
    if (conversation === 1) this.setStatus(thread, failed ? "failed" : "idle");
    for (const resolve of thread.waiters.get(submission.id) ?? []) resolve({ ...submission });
    thread.waiters.delete(submission.id);
    thread.queued.get(conversation)?.shift()?.();
  }

  async abort(id: string, conversation = 1): Promise<void> {
    this.get(id).running.get(conversation)?.stop();
  }

  async wait(id: string, submission: number): Promise<SubmissionRecord> {
    const thread = this.get(id);
    const record = thread.submissions.get(submission);
    if (!record) throw new Error(`No submission ${submission}`);
    if (record.status !== "placed") return { ...record };
    return new Promise(resolve => {
      const list = thread.waiters.get(submission) ?? [];
      list.push(resolve);
      thread.waiters.set(submission, list);
    });
  }

  async tree(id: string): Promise<TreeNode[]> {
    return this.get(id).nodes.map(n => ({ ...n }));
  }

  async entries(id: string, opts: { conversation?: number; before?: number; after?: number; limit?: number }): Promise<{ entries: EntryRecord[]; more: boolean }> {
    const conversation = opts.conversation ?? 1;
    const all = this.get(id).entries.filter(e => e.conversationId === conversation);
    const limit = opts.limit ?? 50;
    if (opts.after !== undefined) {
      const rest = all.filter(e => e.id > opts.after!);
      return { entries: rest.slice(0, limit), more: rest.length > limit };
    }
    const rest = all.filter(e => opts.before === undefined || e.id < opts.before).reverse();
    return { entries: rest.slice(0, limit), more: rest.length > limit };
  }

  async watch(id: string, opts: { conversation?: number; fromEntry?: number }, sink: (event: DurableEvent) => void): Promise<() => Promise<void>> {
    const thread = this.get(id);
    const entry: Sink = { ...(opts.conversation === undefined ? {} : { conversation: opts.conversation }), sink };
    const set = this.sinks.get(id) ?? new Set();
    set.add(entry);
    this.sinks.set(id, set);
    queueMicrotask(() => {
      sink({ type: "events", conversation: opts.conversation ?? 1, events: [{ type: "snapshot", tools: [], inbox: [] }] });
      sink({ type: "status", status: thread.row.status });
      const missed = thread.entries.filter(e => e.id > (opts.fromEntry ?? 0) && (opts.conversation === undefined || e.conversationId === opts.conversation));
      for (const e of missed) sink({ type: "events", conversation: e.conversationId, events: [{ type: "entry_appended", entry: e }] });
    });
    return async () => {
      set.delete(entry);
    };
  }

  /** Each thread's entries after the counts in `seen`, as pi-host's index would hold them, and the new counts. */
  indexRows(seen: Readonly<Record<string, number>>): { rows: EntryRow[]; seen: Record<string, number> } {
    const rows: EntryRow[] = [];
    const next: Record<string, number> = {};
    for (const thread of this.threadsById.values()) {
      next[thread.row.id] = thread.entries.length;
      for (const entry of thread.entries.slice(seen[thread.row.id] ?? 0)) {
        const row = fixtureIndexRow(thread.row.id, entry);
        if (row?.text) rows.push(row);
      }
    }
    return { rows, seen: next };
  }

/** `durable_index_read` over the fixture's threads: the cursor is each thread's entry count read so far, as JSON. */
  readIndex(cursor: string | undefined): IndexRead {
    const read = this.indexRows(cursor === undefined ? {} : (JSON.parse(cursor) as Record<string, number>));
    return { rows: read.rows, cursor: JSON.stringify(read.seen), more: false };
  }

  async indexRead(cursor: string | undefined): Promise<IndexRead> {
    return this.readIndex(cursor);
  }

  /** The fixture's own usage sums, from its assistant messages, which the fixture server's Usage page reads in place of the store's. */
  async usage(range: UsageRange): Promise<UsageTotal[]> {
    const rows = new Map<string, UsageTotal>();
    for (const thread of this.threadsById.values()) {
      if (range.threads && !range.threads.includes(thread.row.id)) continue;
      for (const entry of thread.entries) {
        const message = entry.model?.[0];
        if (message?.role !== "assistant" || !message.usage) continue;
        const at = message.timestamp ?? 0;
        if (at < range.since || at >= range.until) continue;
        const model = `${message.provider}/${message.model}`;
        const bucket = range.since + Math.floor((at - range.since) / range.bucketMs) * range.bucketMs;
        const key = `${bucket} ${thread.row.id} ${model}`;
        const row = rows.get(key) ?? { bucket, host: this.name, client: "pi-host", agent: "", thread: thread.row.id, threadName: "", model, unpriced: 0, series: `${this.name}\u0000pi-host\u0000\u0000${thread.row.id}\u0000${model}`, chat: `${this.name}\u0000pi-host\u0000\u0000${thread.row.id}`, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, costInput: 0, costOutput: 0, costCacheRead: 0, costCacheWrite: 0 };
        row.turns += 1;
        row.input += message.usage.input;
        row.output += message.usage.output;
        row.cacheRead += message.usage.cacheRead;
        row.cacheWrite += message.usage.cacheWrite;
        row.cost += message.usage.cost.total;
        row.costInput += message.usage.cost.input;
        row.costOutput += message.usage.cost.output;
        row.costCacheRead += message.usage.cost.cacheRead;
        row.costCacheWrite += message.usage.cost.cacheWrite;
        rows.set(key, row);
      }
    }
    return [...rows.values()];
  }

  async docGet(id: string, name: string): Promise<unknown> {
    const shared = process.env.APPS_CHAT_FIXTURE_DOCS;
    if (shared && existsSync(shared)) {
      const last = readFileSync(shared, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { thread: string; name: string; value: unknown })
        .findLast(put => put.thread === id && put.name === name);
      if (last) return last.value;
    }
    return this.get(id).docs.get(name) ?? null;
  }

  /**
   * With APPS_CHAT_FIXTURE_PUT_MS a put waits that long, as a put behind a busy pi-host does, and with APPS_CHAT_FIXTURE_DOCS each put also
   * lands as a line in that file, which every fixture server on it reads its docs from, so the hand-over rig sees one pi-host across processes.
   */
  async docPut(id: string, name: string, value: unknown, opts: { newerOnly?: boolean } = {}): Promise<void> {
    const hold = Number(process.env.APPS_CHAT_FIXTURE_PUT_MS);
    if (hold > 0) await new Promise(resolve => setTimeout(resolve, hold));
    // As pi-host's `durable_doc_put` with newerOnly: a held doc with a higher rev stays.
    if (opts.newerOnly && revOf(await this.docGet(id, name)) > revOf(value)) return;
    const shared = process.env.APPS_CHAT_FIXTURE_DOCS;
    if (shared) appendFileSync(shared, `${JSON.stringify({ at: Date.now(), pid: process.pid, thread: id, name, value })}\n`);
    const thread = this.get(id);
    thread.docs.set(name, value);
    this.emit(thread, { type: "doc", conversation: 1, name, value });
  }

  async set(id: string, patch: { name?: string; model?: string; thinkingLevel?: string; archived?: boolean; cwd?: string }): Promise<DurableThread> {
    const thread = this.get(id);
    if (patch.name !== undefined) thread.row.name = patch.name;
    if (patch.cwd !== undefined) thread.row.cwd = patch.cwd;
    if (patch.archived !== undefined) thread.row.archived = patch.archived;
    if (patch.thinkingLevel !== undefined) thread.row.thinkingLevel = patch.thinkingLevel;
    if (patch.model) {
      const [provider, ...rest] = patch.model.split("/");
      thread.row.provider = provider!;
      thread.row.modelId = rest.join("/");
    }
    thread.row.updatedAt = this.now();
    return { ...thread.row };
  }

  async setJob(id: string, conversation: number, patch: { model?: string; thinkingLevel?: string }): Promise<JobModel> {
    const node = this.get(id).nodes.find(n => n.id === conversation);
    if (!node || conversation === 1) throw new Error(`thread ${id} has no job conversation ${conversation}`);
    if (patch.model) node.model = patch.model;
    return { model: node.model, thinkingLevel: patch.thinkingLevel ?? null };
  }

  async ping(): Promise<{ ok: true; version: string }> {
    return { ok: true, version: "fixture" };
  }

  async close(): Promise<void> {
    for (const thread of this.threadsById.values()) for (const run of thread.running.values()) run.stop();
  }
}

/** One red 2x2 PNG. */
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mP8z8DwnwEJMDIwMjAwAAANJQEBEtoaJgAAAABJRU5ErkJggg==";

const SPEC_LOG = Array.from({ length: 24 }, (_, i) => `ok ${i + 1} - board panel ${["folds the step list", "keeps the header in view", "draws the dark theme", "opens a step"][i % 4]} (${120 + i * 7} ms)`).join("\n");

/**
 * An agent answer that uses every format the chat renders, after the reply guide in config/AGENTS.md rule 5: the answer first, a callout for
 * the owner's ask, a status table, a mermaid flow, a task list, links to the PR, the commit, a file line, a wiki page, a job thread and a board
 * step, a screenshot, a warning, a folded log and a short code block. `image` is the screenshot's path or URL.
 */
export function richReply(image: string, jobThread = "0f1e0000-0000-4000-8000-000000000001:14", step = "p1"): string {
  return [
    "The board panel redesign is live on staging, and 42 of 42 browser specs pass. Production waits for your ok.",
    "> [!IMPORTANT]\n> Say yes on the For you ask and it goes to production at 10:00 KST tomorrow.",
    "| Surface | State | Evidence |\n| --- | --- | --- |\n| Staging | Live | 42 of 42 specs pass |\n| Production | Waits for your ok | Not started |\n" +
      "| Phone layout | Fixed | 3 of 3 screenshots match |\n| Dark mode | Fixed | Header contrast 7.1 to 1 |",
    "```mermaid\nflowchart TD\n  pr[PR 42 merged] --> stage[Staging build]\n  stage --> specs{Browser specs}\n  specs -- pass --> ok[Your ok on For you]\n" +
      "  specs -- fail --> fix[Fix and rebuild]\n  fix --> stage\n  ok --> prod[Production]\n```",
    "- [x] Fold the step list on phones.\n- [x] Fix the header contrast in dark mode.\n- [ ] Ship to production after your ok.",
    "The change is [Board panel redesign](https://github.com/sieu-n/sieun-pi/pull/42) with [the fold fix](https://github.com/sieu-n/sieun-pi/commit/51e88622a1b2c3d4). " +
      "The panel lives in `apps/chat/web/src/pages/board/BoardPanel.svelte:48`, the notes are on [the board panel page](wiki:sessions/2026/10/28/board-panel.md), " +
      `the spec run is in [the spec job](thread:${jobThread}), and board step ${step} waits on it.`,
    `![Board panel on staging](${image})`,
    "> [!WARNING]\n> The old panel styles stay until production ships, so one hard refresh may show both for a moment.",
    `<details><summary>Spec log, 24 lines</summary>\n\n\`\`\`text\n${SPEC_LOG}\n\`\`\`\n\n</details>`,
    "```ts\nexport function foldSteps(steps: Step[], width: number): Step[] {\n  return width < 640 ? steps.filter(step => step.open) : steps;\n}\n```",
  ].join("\n\n");
}

/** The private note of a turn that sends nothing. */
export const QUIET_NOTE = "Read the relay log and the board. Nothing changed since the last check, so nothing goes to the owner.";

/** What a fixture agent sends for a message: the plain answer as two messages (the answer, then the check), any other answer as one. */
export function messagesFor(text: string, image: string): string[] {
  const reply = replyFor(text, image);
  const split = reply.indexOf(" I checked the canary");
  return split > 0 && reply.startsWith("Got it.") ? [reply.slice(0, split), reply.slice(split + 1)] : [reply];
}

function replyFor(text: string, image: string): string {
  if (/\bbroken diagram\b/i.test(text)) return "This one does not parse:\n\n```mermaid\nflowchart LR\n  a --> [unclosed\n```\n\nThe source shows instead.";
  if (/\bmermaid\b/i.test(text)) return "Here is the flow:\n\n```mermaid\nflowchart LR\n  owner --> chat --> pi-host\n```\n\nThe chat server sits in the middle.";
  if (/\brich\b/i.test(text)) return richReply(image);
  if (/\bslow\b/i.test(text)) return Array.from({ length: 60 }, (_, i) => `word${i + 1}`).join(" ");
  // The quote drops each @, so an echo of "@Crawler VP ..." mentions no one: a quoted mention woke that agent again on every hop in #general.
  const said = (text.split("\n").find(line => line.trim() && !line.startsWith("[")) ?? text).slice(0, 120).replaceAll("@", "");
  return `Got it. You said: "${said}". I checked the canary and the relay, and both answer.`;
}

/** An entry as pi-host indexes it: its text with each tool call as its name and JSON arguments, its author and time; none for a system note. */
export function fixtureIndexRow(thread: string, entry: EntryRecord): EntryRow | undefined {
  const message = entry.model?.[0];
  if (!message || message.role === "system") return undefined;
  const text = typeof message.content === "string" ? message.content : message.content.flatMap(b => (b.type === "text" ? [b.text] : b.type === "toolCall" ? [`${b.name} ${JSON.stringify(b.arguments ?? {})}`] : [])).join("\n");
  const author = entry.kind === "agent.message" ? String((entry.data as { from?: string }).from) : message.role === "user" ? "owner" : message.role === "assistant" ? `${message.provider}/${message.model}` : `tool:${message.toolName}`;
  return { thread, conversation: entry.conversationId, entryId: entry.id, kind: entry.kind, author, at: message.timestamp ?? 0, text };
}
