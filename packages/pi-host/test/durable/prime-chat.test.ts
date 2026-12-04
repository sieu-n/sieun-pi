/**
 * Prime's chat extension in a durable thread (`prime-chat.ts` through `pi-extensions.ts`): the root conversation offers `tell_owner`,
 * `chat_board`, `correction_add`, `search_history` and `poteto_mode` with the definitions the user-history extension itself registers,
 * an owner input reaches the model with its `[message id: ...]` and another sender's with a one-line `[not from the owner: ...]` only where
 * the thread's tool list has tell_owner, an input from before the cut-over keeps Prime's note byte for byte, while the
 * stored entries keep the raw text, tell_owner's guard holds a message on a turn the owner did not start, chat_board reads and writes the
 * new chat's board through its HTTP API, correction_add writes the shared ledger, and a job's child conversation gets only the read-only
 * history tools of `thread-reads.ts` (`search_history`, `read_post`, `search_messages`), with the root's definitions. In a
 * comm thread, tell_owner refuses a post after the turn's hand-over and a relay line (`comm-guard.ts`) before Prime's guard reads it.
 * A DM comm thread's answer left as text on the owner's turn queues one note that asks it to post (`comm-reply.ts`), also when his next post waits.
 * `set_emoji` (`room-tools.ts`) posts the thread's reaction to the chat server and passes its answer or its error through, and `edit_message`
 * posts the agent's edit of its own post the same way.
 */
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { Harness, ROOT_CONVERSATION_ID, type ContextView, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { TELL_OWNER_DESCRIPTION, TELL_OWNER_PARAMETERS, WAKE_NOTE } from "../../../../legacy/prime/user-history/src/chat-guard.ts";
import { messageIdNote, TELL_OWNER_HELD } from "../../../../legacy/prime/user-history/src/shared/chat-feed.ts";
import type { ThreadMessage } from "../../../../legacy/prime/user-history/src/shared/types.ts";
import { AGENT_REF_DOC, applyAgentRole } from "../../src/durable/agent-profile.ts";
import { ChatApp } from "../../src/durable/chat-app.ts";
import { CommHandedDoc } from "../../src/durable/comm.ts";
import { UNPOSTED_REPLY, unpostedReply, unpostedReplyNote, unpostedReplyRequest } from "../../src/durable/comm-reply.ts";
import type { RoomPost } from "../../../../apps/chat/server/agent-store.ts";
import { deleteNotice } from "../../../../apps/chat/server/post-edits.ts";
import { testSendNotice } from "../../../../apps/chat/server/rooms.ts";
import { LIST_FOR_ME_TOOL, MARK_MESSAGE_TOOL } from "../../src/durable/for-me.ts";
import { LIST_SAVED_TOOL, REMIND_ME_TOOL, SAVE_MESSAGE_TOOL } from "../../src/durable/later.ts";
import { READ_POST_TOOL } from "../../src/durable/read-post.ts";
import { SEARCH_MESSAGES_TOOL } from "../../src/durable/search-messages.ts";
import { COLD_MS } from "../../src/durable/cache-shape.ts";
import { lapsedSince, loadPrimeChat, PRIME_CHAT_TOOLS, ROOM_WAKE_NOTE, ROOM_WAKE_NOTE_FROM, withTurnWrappers, type ChatThread, type PrimeChat } from "../../src/durable/prime-chat.ts";
import { guidelines, WRITING_SKILL } from "../../src/durable/prime-prompt.ts";
import { ChatDoc } from "../../src/durable/chat-doc.ts";
import { threadRegistry } from "../../src/durable/registry.ts";
import { THREAD_READ_TOOLS } from "../../src/durable/thread-reads.ts";
import { ROOM_TELL_OWNER_DESCRIPTION, ROOM_TELL_OWNER_PARAMETERS, roomIdNote } from "../../src/durable/room-post.ts";
import { EDIT_MESSAGE_DESCRIPTION, EDIT_MESSAGE_TOOL, SET_EMOJI_TOOL } from "../../src/durable/room-tools.ts";
import { SEND_MESSAGE_TOOL } from "../../src/durable/send-message.ts";
import { SET_ROOM_MEMBER_TOOL } from "../../src/durable/room-members.ts";
import { MODEL, textOf } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-prime-chat-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
// No hosts registry, so the extension finds no remote chat host and writes this box's ledger, as on the chat host itself.
process.env.SIEUN_PI_HOSTS = join(dir, "no-hosts.json");
delete process.env.AGENT_CHAT_SHARED_DIR;
const agentDir = join(dir, "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
// The extension resolves pi-coding-agent to prime-agent (legacy/prime/user-history/node_modules), whose agent dir variable this is.
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
const ledgerDir = join(dir, "shared-chat");
mkdirSync(ledgerDir);

/** apps/chat's board, check-in, agents and For you routes, as the tools call them. */
interface Call { method: string; path: string; body: unknown }
const calls: Call[] = [];
let board: Record<string, unknown> | null = null;
let forYou: { chatId: string; todo: Record<string, unknown> }[] = [];
let server: Server;
let chat: PrimeChat;
const readBody = async (req: IncomingMessage): Promise<unknown> => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
};
before(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    calls.push({ method: req.method!, path: req.url!, body });
    const send = (value: unknown) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url!.endsWith("/board") && req.method === "POST") {
      const ops = (body as { ops: { op: string; text?: string }[] }).ops;
      board = { v: 2, rev: 1, plan: [{ id: "p1", text: ops[0]!.text, status: "todo", children: [] }], todos: [], updatedAt: new Date().toISOString() };
      return send({ board, awaitingGo: [], summaries: [`Added p1: ${ops[0]!.text}`] });
    }
    if (req.url!.endsWith("/board")) return send({ board, awaitingGo: [] });
    if (req.url!.endsWith("/check-in")) return send({ everyMs: 120 * 60_000, paused: false, pausedUntil: null, nextAt: null, lastAt: null });
    if (req.url!.endsWith("/agents")) return send({ agents: [] });
    if (req.url === "/api/for-you") return send({ items: forYou });
    if (req.url!.endsWith("/reactions")) {
      const { message, emoji, on } = body as { message: string; emoji: string; on: boolean };
      if (message === "p404") { res.writeHead(404, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "No post p404 in dm_vent. Pass a post id such as p12." })); }
      return send({ room: "dm_vent", post: message, reactions: on ? [{ emoji: "👀", by: ["vent"] }] : [], text: `${emoji === "eyes" ? "👀" : emoji} is ${on ? "on" : "off"} ${message} in dm_vent.` });
    }
    if (req.url!.includes("/post?message=")) return send({ room: "dm_vent", post: "p12", text: "dm_vent/p12 in DM with vent · from Sieun (owner)\nthe cap went from 80 to 120 words" });
    if (req.url!.startsWith("/api/search?")) return send({ hits: [], total: 0 });
    if (req.url!.endsWith("/edits")) {
      const { message } = body as { message: string; text: string };
      if (message === "p3") { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "You edit only your own posts; p3 in dm_vent is the owner's post." })); }
      return send({ room: "dm_vent", post: "p14", text: "Edited p14 in dm_vent; the room shows the new text with (edited)." });
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  chat = await loadPrimeChat({ agentDir, dataDir: ledgerDir, app: new ChatApp(`http://127.0.0.1:${address.port}`) });
});
after(() => new Promise<void>(resolve => server.close(() => resolve())));

const offered = (messages: readonly Message[]) => getCurrentTools(messages as never).map(tool => toToolDeclaration(tool));
const lastUser = (messages: readonly Message[]) => [...messages].reverse().find(m => m.role === "user");

async function open(name: string, respond: FauxResponseFactory) {
  const file = join(dir, `${name}.sqlite`);
  let harness: Harness | undefined;
  let rootOf: Awaited<ReturnType<Harness["root"]>> | undefined;
  const thread: ChatThread = {
    id: name, name: () => name, file, cwd: dir, harness: () => harness,
    submit: (text, requestId) => rootOf!.submit({ type: "input", content: text, requestId, whenBusy: "followUp" }, context),
  };
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 32 }, () => respond));
  models.setProvider(faux.provider);
  harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry: threadRegistry(undefined, { chat, thread }) }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off" } });
  rootOf = root;
  return { harness, root };
}

async function entriesOf(root: Awaited<ReturnType<typeof open>>["root"]): Promise<EntryRecord[]> {
  return [...(await root.entries({ order: "ascending" }, 1000, undefined, context)).items];
}
const results = (entries: readonly EntryRecord[]) => entries.flatMap(entry => {
  const message = entry.model?.[0] as Message | undefined;
  return message?.role === "toolResult" ? [{ name: message.toolName, text: textOf(message.content), isError: message.isError }] : [];
});

test("the extension registers a Prime chat's tools, and their guidelines are the guidance prime-prompt builds", () => {
  assert.deepEqual(chat.tools.map(tool => tool.name), [...PRIME_CHAT_TOOLS]);
  const tell = chat.loaded.tools.get("tell_owner")!;
  assert.equal(tell.description, TELL_OWNER_DESCRIPTION);
  assert.deepEqual(tell.parameters, TELL_OWNER_PARAMETERS);
  // The brief rides on chat_board and the persona line on poteto_mode, as Prime's base prompt reads them; prime-prompt renders the same lines.
  // poteto_mode's last line, the unslop skill's text, goes in prime-prompt's own `writing` section instead, so a thread holds it once.
  const lines = chat.tools.flatMap(tool => tool.promptGuidelines ?? []);
  assert.ok(lines.at(-1)!.startsWith(`The ${WRITING_SKILL} skill (`));
  assert.deepEqual(lines.slice(0, -1), guidelines({ agentDir, depth: 0 }));
  assert.ok(chat.loaded.skipped.has("registerCommand"));
});

test("a durable chat thread offers the extension's tools with its exact definitions, tell_owner with the room's, after the coding tools, subagent and send_message", async () => {
  let tools: ReturnType<typeof offered> = [];
  const { harness, root } = await open("offers", ({ messages }) => {
    tools = offered(messages);
    return fauxAssistantMessage("ok");
  });
  await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
  await harness.close(context);
  assert.deepEqual(tools.map(tool => tool.name), ["read", "write", "edit", "bash", "subagent", SEND_MESSAGE_TOOL, ...PRIME_CHAT_TOOLS, SET_EMOJI_TOOL, EDIT_MESSAGE_TOOL, SET_ROOM_MEMBER_TOOL, LIST_FOR_ME_TOOL, MARK_MESSAGE_TOOL, SAVE_MESSAGE_TOOL, REMIND_ME_TOOL, LIST_SAVED_TOOL, READ_POST_TOOL, SEARCH_MESSAGES_TOOL]);
  for (const name of PRIME_CHAT_TOOLS) {
    const registered = name === "tell_owner" ? { description: ROOM_TELL_OWNER_DESCRIPTION, parameters: ROOM_TELL_OWNER_PARAMETERS } : chat.loaded.tools.get(name)!;
    assert.deepEqual(tools.find(tool => tool.name === name), toToolDeclaration({ name, description: registered.description, parameters: registered.parameters as never }), name);
  }
});

test("an owner input reaches the model with its message id, another sender's with a note where the thread has tell_owner, and the entries keep the raw text", async () => {
  const seen: Message[] = [];
  const { harness, root } = await open("wrappers", ({ messages }) => {
    seen.push(lastUser(messages)!);
    return fauxAssistantMessage("ok");
  });
  await (await root.submit({ type: "input", content: "How is the relay?" }, context)).wait(context);
  await (await root.submit({ type: "input", content: "Check-in: read the board.", entry: { kind: "agent.message", data: { from: "board", via: "check-in" } } }, context)).wait(context);
  const entries = await entriesOf(root);
  await harness.close(context);
  const owner = entries.find(entry => entry.kind === "pi.user")!.model![0] as Message & { timestamp: number };
  assert.equal(textOf(owner.content), "How is the relay?");
  assert.deepEqual((seen[0]!.content as { text: string }[]).map(part => part.text), ["How is the relay?", roomIdNote(messageIdNote(owner.timestamp))]);
  assert.match(roomIdNote(messageIdNote(owner.timestamp)), /^\[message id: [0-9a-z]+\]$/, "a room's id note is the id alone, with no rule on when to reply_to it");
  // This thread's tool list has tell_owner. The input is stamped by the clock, so it reads Prime's note until the cut-over and the room's after.
  const stamped = (seen[1] as Message & { timestamp: number }).timestamp;
  assert.deepEqual((seen[1]!.content as { text: string }[]).map(part => part.text), ["Check-in: read the board.", stamped < ROOM_WAKE_NOTE_FROM ? WAKE_NOTE : ROOM_WAKE_NOTE]);
  assert.equal(seen[1]!.role, "user");
  const stored = entries.find(entry => entry.kind === "agent.message")!.model![0] as Message;
  assert.equal(textOf(stored.content), "Check-in: read the board.");
});

test("an imported Prime message keeps its custom type, so only Prime's wake types get the note, Prime's own before the cut-over, and a summary gets no message id", () => {
  const user = (text: string, at: number) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: at });
  const rows: [string, unknown, ReturnType<typeof user>][] = [
    ["prime.custom", { customType: "heartbeat_prompt", display: true }, user("Heartbeat: check the relay.", 1)],
    ["prime.custom", { customType: "rlm_task_brief", display: false }, user("Your task: count to three.", 2)],
    ["pi.compaction", { reason: "threshold" }, user("The conversation history before this point was compacted.", 3)],
    ["pi.user", undefined, user("And now?", 4)],
  ];
  const view = { head: undefined, entries: rows.map(([kind, data], index) => ({ id: index + 1, conversationId: 1, kind, data })), contributions: rows.map(([, , message]) => [message]),
    messages: rows.map(([, , message]) => message) } as unknown as ContextView;
  const out = withTurnWrappers(view.messages, view).map(message => (message.content as { text: string }[]).map(part => part.text));
  assert.deepEqual(out, [["Heartbeat: check the relay.", WAKE_NOTE], ["Your task: count to three."], ["The conversation history before this point was compacted."], ["And now?", roomIdNote(messageIdNote(4))]]);
});

type Row = readonly [kind: string, data: unknown, message: Message];
const userAt = (text: string, at: number): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: at });
const withPart = (message: Message, text: string): Message => ({ ...message, content: [...message.content as { type: "text"; text: string }[], { type: "text", text }] } as Message);
/** A context view over hand-made rows, as `withTurnWrappers` reads one. */
const viewOf = (rows: readonly Row[]): ContextView => ({ head: undefined, entries: rows.map(([kind, data], index) => ({ id: index + 1, conversationId: 1, kind, data })),
  contributions: rows.map(([, , message]) => [message]), messages: rows.map(([, , message]) => message) }) as unknown as ContextView;
const partsOf = (messages: readonly Message[]) => messages.filter(message => message.role === "user").map(message => (message.content as { text: string }[]).map(part => part.text));
/** A leading system message that lists `names` as the thread's tools. */
const toolList = (...names: string[]): Message => ({ role: "system", content: "", timestamp: 0,
  toolsAdded: names.map(name => ({ name, description: name, parameters: { type: "object", properties: {} } })) }) as unknown as Message;

test("the room's note is one line that names tell_owner's four why values and holds neither of the two lines that were wrong in a room", () => {
  assert.ok(ROOM_WAKE_NOTE.startsWith("[not from the owner: ") && ROOM_WAKE_NOTE.endsWith("]") && !ROOM_WAKE_NOTE.includes("\n"));
  assert.match(ROOM_WAKE_NOTE, /tell_owner only with why done, answer, decision or blocker, and about set\. End the turn with no text\./);
  // Prime's note allowed "a few words on what you changed", where the role text ends every turn with no text, and described the Prime chat page.
  assert.match(WAKE_NOTE, /or a few words on what you changed[\s\S]*His page shows only your first sentence/);
  assert.doesNotMatch(ROOM_WAKE_NOTE, /a few words|His page|first sentence|base prompt/);
  const words = (text: string) => text.split(/\s+/).length;
  assert.equal(words(WAKE_NOTE), 119);
  assert.equal(words(ROOM_WAKE_NOTE), 23);
});

test("after the cut-over, another sender's input gets no note in a thread with no tell_owner, a work thread's root, and the one-line note in a thread with it", async () => {
  // The system messages of a real request carry the thread's tool list: a work thread's role takes tell_owner away, a comm thread's and a plain thread's keep it.
  const systemOf = async (name: string, ref?: Parameters<typeof applyAgentRole>[1]) => {
    let system: Message[] = [];
    const { harness, root } = await open(name, ({ messages }) => {
      system = messages.filter(message => message.role === "system");
      return fauxAssistantMessage("ok");
    });
    if (ref) await harness.commit(tx => applyAgentRole(tx, ref, PLATFORM), context);
    await (await root.submit({ type: "input", content: "hi" }, context)).wait(context);
    await harness.close(context);
    return system;
  };
  const work = await systemOf("note-work", { agent: "ag_vent", dir: agentDir, role: "work" });
  const comm = await systemOf("note-comm", { agent: "ag_vent", dir: agentDir, role: "comm", room: "ch_1a2b3c4d", work: "w-1" });
  const plain = await systemOf("note-plain");
  assert.deepEqual([work, comm, plain].map(system => offered(system).some(tool => tool.name === "tell_owner")), [false, true, true]);

  const at = ROOM_WAKE_NOTE_FROM;
  const report = "[agent-message from child:fix the relay]\n\nThe relay is up again, and its test passes.";
  const rows: Row[] = [
    ["agent.message", { from: "w-1", via: "agent_message" }, userAt(report, at)],
    ["prime.custom", { customType: "heartbeat_prompt", display: true }, userAt("Heartbeat: check the relay.", at + 1)],
    ["pi.user", undefined, userAt("And now?", at + 2)],
  ];
  const wrapped = (system: readonly Message[]) => partsOf(withTurnWrappers([...system, ...viewOf(rows).messages], viewOf(rows)));
  const id = roomIdNote(messageIdNote(at + 2));
  assert.deepEqual(wrapped(work), [[report], ["Heartbeat: check the relay."], ["And now?", id]]);
  for (const system of [comm, plain]) assert.deepEqual(wrapped(system), [[report, ROOM_WAKE_NOTE], ["Heartbeat: check the relay.", ROOM_WAKE_NOTE], ["And now?", id]]);
  // The tool decides, whatever the thread is called: the same inputs with a hand-made list.
  assert.deepEqual(wrapped([toolList("read", "chat_board")]), wrapped(work));
  assert.deepEqual(wrapped([toolList("read", "tell_owner")]), wrapped(comm));
  assert.deepEqual(wrapped([toolList("tell_owner"), { role: "system", content: "", timestamp: 1, toolsRemoved: [{ name: "tell_owner" }] } as unknown as Message]), wrapped(work), "a tool taken away later counts as absent");
});

test("an input from before the cut-over keeps Prime's note byte for byte with or without tell_owner, so a context sent before it keeps its cached prefix (c41)", () => {
  const old = ROOM_WAKE_NOTE_FROM - 3 * 60_000;
  const rows: Row[] = [
    ["pi.user", undefined, userAt("Is the relay up?", old)],
    ["agent.message", { from: "w-1", via: "agent_message" }, userAt("[agent-message from child:fix the relay]\n\nThe relay is up again.", old + 1)],
    ["prime.custom", { customType: "heartbeat_prompt", display: true }, userAt("Heartbeat: check the relay.", old + 2)],
    ["agent.message", { from: "board", via: "check-in" }, userAt("Check-in: read the board.", ROOM_WAKE_NOTE_FROM - 1)],
  ];
  // What the code before the cut-over sent for these inputs, built from Prime's own texts.
  const sent = [withPart(rows[0]![2], roomIdNote(messageIdNote(old))), ...rows.slice(1).map(([, , message]) => withPart(message, WAKE_NOTE))];
  const later: Row[] = [
    ["agent.message", { from: "w-1", via: "agent_message" }, userAt("[agent-message from child:fix the relay]\n\nIts test passes too.", ROOM_WAKE_NOTE_FROM)],
    ["agent.message", { from: "board", via: "check-in" }, userAt("Check-in: read the board.", ROOM_WAKE_NOTE_FROM + 60_000)],
  ];
  for (const system of [toolList("read", "chat_board"), toolList("read", "tell_owner")]) {
    const speaks = offered([system]).some(tool => tool.name === "tell_owner");
    const request = (count: number) => {
      const view = viewOf([...rows, ...later.slice(0, count)]);
      return withTurnWrappers([system, ...view.messages], view);
    };
    const first = request(0);
    assert.equal(JSON.stringify(first), JSON.stringify([system, ...sent]), `tell_owner ${speaks}: the old context's bytes`);
    // Each later request holds the earlier one as its prefix, so the cache reads all of it.
    const second = request(1);
    const third = request(2);
    assert.equal(JSON.stringify(second.slice(0, first.length)), JSON.stringify(first), `tell_owner ${speaks}: the first input after the cut-over changes nothing before it`);
    assert.equal(JSON.stringify(third.slice(0, second.length)), JSON.stringify(second), `tell_owner ${speaks}: nor does the next`);
    assert.deepEqual(partsOf(third.slice(first.length)).map(parts => parts.slice(1)), speaks ? [[ROOM_WAKE_NOTE], [ROOM_WAKE_NOTE]] : [[], []]);
  }
});

test("an input from before the cut-over gets the room's note from the thread's first cold request on, and every later warm request keeps that prefix (d10, 12-04)", () => {
  const old = ROOM_WAKE_NOTE_FROM - 3 * 60_000;
  const at = (message: Message, timestamp: number): Message => ({ ...message, timestamp });
  const wake = userAt("[agent-message from child:fix the relay]\n\nThe relay is up again.", old);
  const rows: Row[] = [
    ["agent.message", { from: "w-1", via: "agent_message" }, wake],
    ["pi.assistant", undefined, at(fauxAssistantMessage("ok"), old + 1)],
    ["agent.message", { from: "board", via: "check-in" }, userAt("Check-in: read the board.", ROOM_WAKE_NOTE_FROM + 60_000)],
  ];
  const system = toolList("read", "tell_owner");
  const request = (list: readonly Row[], now: number) => {
    const view = viewOf(list);
    return withTurnWrappers([system, ...view.messages], view, now);
  };
  const firstNote = (messages: readonly Message[]) => partsOf(messages)[0]!.slice(1);
  // Warm: the newest assistant message is under COLD_MS old, so the old input keeps Prime's note and the cached bytes.
  const warmAt = old + 1 + COLD_MS - 1;
  assert.deepEqual(firstNote(request(rows, warmAt)), [WAKE_NOTE]);
  assert.equal(lapsedSince(viewOf(rows).messages, warmAt, ROOM_WAKE_NOTE_FROM), false);
  // Cold: this request writes its whole prefix anyway, so the old input moves to the room's note.
  const coldNow = old + 1 + COLD_MS;
  const cold = request(rows, coldNow);
  assert.deepEqual(firstNote(cold), [ROOM_WAKE_NOTE]);
  // The next request is warm again and finds the cold request's answer, so it keeps the room's note and the cold request's bytes as its prefix.
  const after: Row[] = [...rows, ["pi.assistant", undefined, at(fauxAssistantMessage("done"), coldNow)], ["pi.user", undefined, userAt("And now?", coldNow + 60_000)]];
  const warm = request(after, coldNow + 2 * 60_000);
  assert.equal(JSON.stringify(warm.slice(0, cold.length)), JSON.stringify(cold));
  // A gap of COLD_MS that ended before the cut-over was a lapse under the old code, so it moves nothing.
  const early: Row[] = [["pi.assistant", undefined, at(fauxAssistantMessage("hi"), old - COLD_MS - 10)], ...rows];
  assert.equal(lapsedSince(viewOf(early).messages, warmAt, ROOM_WAKE_NOTE_FROM), false);
  assert.deepEqual(firstNote(request(early, warmAt)), [WAKE_NOTE]);
});

test("tell_owner sends on the owner's turn, refuses a call with no why on a check-in and holds an update there, as Prime's guard does", async () => {
  const plan: Record<string, string>[] = [{ text: "The relay is up again." }, { text: "The relay is up again." }, { text: "The relay is up again.", why: "update", about: "relay" }];
  let made = 0;
  const { harness, root } = await open("tell", ({ messages }) => {
    const last = messages.at(-1)!;
    // One call per owner turn; the check-in turn calls again after its first answer.
    if (last.role === "toolResult" && (made === 1 || made === 3)) return fauxAssistantMessage("");
    return fauxAssistantMessage([fauxToolCall("tell_owner", plan[made++]!)], { stopReason: "toolUse" });
  });
  await (await root.submit({ type: "input", content: "Is the relay up?" }, context)).wait(context);
  await (await root.submit({ type: "input", content: "Check-in: read the board.", entry: { kind: "agent.message", data: { from: "board", via: "check-in" } } }, context)).wait(context);
  const told = results(await entriesOf(root)).filter(result => result.name === "tell_owner");
  await harness.close(context);
  assert.equal(told[0]!.text, "told the owner");
  assert.equal(told[1]!.isError, true);
  assert.match(told[1]!.text, /^why is required on a turn the owner did not start/);
  assert.ok(told[2]!.text.startsWith(TELL_OWNER_HELD), told[2]!.text);
  assert.ok(calls.some(call => call.method === "GET" && call.path === "/api/threads/tell/board"), "the check read the thread's board");
});

test("an ask on a turn the owner did not start goes out past the open todo of the thread's own agent, and another agent's todo on it still refuses it", async () => {
  // vent's DM comm thread on 10-30: the ask and its todo t19 went out in one step, and the ask was refused as "another chat" asking, as t19 of chat ag_vent.
  const ask = { text: "Zernio paused our account for nonpayment, so Inbox DMs have been down on virev.ai and staging since 10:17 KST. Please pay at https://zernio.com/dashboard/billing to bring them back (p113).", why: "blocker", about: "Zernio account paused for payment, p113" };
  const todo = (chatId: string) => ({ chatId, todo: { id: "t19", text: "Pay Zernio at https://zernio.com/dashboard/billing so Inbox DMs work again", done: false, from: "agent", at: new Date().toISOString() } });
  let made = 0;
  const { harness, root } = await open("own-todo", () => made++ % 2 ? fauxAssistantMessage("") : fauxAssistantMessage([fauxToolCall("tell_owner", ask)], { stopReason: "toolUse" }));
  await harness.commit(async tx => {
    (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = { agent: "ag_vent", dir: agentDir, role: "comm", room: "dm_vent", work: "w-1" };
  }, context);
  const handOver = () => root.submit({ type: "input", content: "[agent-message from sibling:vent]\n\nZernio answers 402, only the owner can pay.", entry: { kind: "agent.message", data: { from: "w-1", via: "agent_message" } } }, context);
  after(() => { forYou = []; });
  forYou = [todo("ag_vent")];
  await (await handOver()).wait(context);
  forYou = [todo("ag_seo")];
  await (await handOver()).wait(context);
  const told = results(await entriesOf(root)).filter(result => result.name === "tell_owner");
  await harness.close(context);
  assert.equal(told.length, 2);
  assert.equal(told[0]!.text, "told the owner", "the agent's own todo holds no ask of its threads");
  assert.equal(told[1]!.isError, true);
  assert.match(told[1]!.text, /^Not sent, another chat already asks him this on For you, as t19 of chat ag_seo/);
});

test("in a comm thread, a relay of the turn's hand-over is refused, and a question and a result go out", async () => {
  const steps: (Record<string, string> | null)[] = [
    { text: "Got it, the vent thread is now listing every panel." },
    { tool: SEND_MESSAGE_TOOL, text: "Got it, the vent thread is now listing every panel." },
    { text: "Which repo should the panel list cover, auto-sns-agent only or every repo?" },
    null,
    { text: "The work thread is reading threads.ts now, the last of the 20 files." },
    { text: "I'll post the wiki link here once the list is done." },
    null,
    { text: "The work thread is reading threads.ts now, the last of the 20 files.", why: "update", about: "summaries" },
    { text: "summaries.md is done, with one line for each of the 20 files.", why: "done", about: "summaries" },
    null,
  ];
  let made = 0;
  const { harness, root } = await open("comm-guard", () => {
    const step = steps[made++];
    if (!step) return fauxAssistantMessage("");
    const { tool = "tell_owner", ...args } = step;
    return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
  });
  const handAt = (at: number) => harness.commit(async tx => {
    (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = { agent: "ag_vent", dir: agentDir, role: "comm", room: "ch_1a2b3c4d", work: "w-1" };
    (await tx.doc(CommHandedDoc, ROOT_CONVERSATION_ID)).at = at;
  }, context);
  // The hand-over is noted after the owner's post arrives, as threads.ts notes it while the turn runs.
  await handAt(Date.now() + 3_600_000);
  await (await root.submit({ type: "input", content: "@vent list every management panel" }, context)).wait(context);
  await handAt(1);
  await (await root.submit({ type: "input", content: "@vent how far is the list?" }, context)).wait(context);
  await (await root.submit({ type: "input", content: "[agent-message from sibling:vent]\n\nreading threads.ts", entry: { kind: "agent.message", data: { from: "w-1", via: "agent_message" } } }, context)).wait(context);
  const all = results(await entriesOf(root));
  const told = all.filter(result => result.name === "tell_owner");
  await harness.close(context);
  const sent = all.find(result => result.name === SEND_MESSAGE_TOOL)!;
  assert.equal(sent.isError, true);
  assert.match(sent.text, /reports the hand-over you made in this turn/, "send_message gets the same check");
  assert.equal(told.length, 6);
  assert.equal(told[0]!.isError, true);
  assert.match(told[0]!.text, /reports the hand-over you made in this turn/);
  assert.equal(told[1]!.text, "told the owner", "a question goes out after the hand-over");
  assert.equal(told[2]!.text, "told the owner", "progress answers the owner's own status question");
  assert.match(told[3]!.text, /Not sent: "I'll post the wiki link here once" announces a hand-over/);
  assert.match(told[4]!.text, /Not sent: "The work thread is reading" is progress on work still going/);
  assert.doesNotMatch(told[5]!.text, /Not sent/, "the result passes the comm check");
});

test("in a comm thread, a post with a table nobody asked for is held once, the same text again goes out, and a table he asked for goes out", async () => {
  const table = "5 pieces.\n\n| Piece | Where |\n|---|---|\n| skill | skills/x |";
  const steps = [{ text: table }, { text: table }, null, { text: table }, null];
  let made = 0;
  const { harness, root } = await open("comm-table", () => {
    const step = steps[made++];
    return step ? fauxAssistantMessage([fauxToolCall("tell_owner", step)], { stopReason: "toolUse" }) : fauxAssistantMessage("");
  });
  await harness.commit(async tx => {
    (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = { agent: "ag_vent", dir: agentDir, role: "comm", room: "ch_1a2b3c4d", work: "w-1" };
  }, context);
  await (await root.submit({ type: "input", content: "[#dev · post 14 from You (owner) · hops 0]\n\nwhich skills does it have now?" }, context)).wait(context);
  await (await root.submit({ type: "input", content: "[#dev · post 15 from You (owner) · hops 0]\n\nput it in a table" }, context)).wait(context);
  const told = results(await entriesOf(root)).filter(result => result.name === "tell_owner");
  await harness.close(context);
  assert.equal(told.length, 3);
  assert.equal(told[0]!.isError, true);
  assert.match(told[0]!.text, /Not sent, it holds a table nobody asked for[\s\S]*wiki\.write/);
  assert.equal(told[1]!.text, "told the owner", "the very same text again goes out");
  assert.equal(told[2]!.text, "told the owner", "a table he asked for goes out");
});

test("in a DM comm thread, an answer left as text on the owner's turn queues one note and then posts, also past his next post, and a handed, posted, notice or group turn gets none", async () => {
  const markdown = "The dashboards are on [Grafana dashboards](wiki:apps/infra/grafana-boards.html).";
  let steer: Promise<unknown> | undefined;
  const { harness, root } = await open("comm-reply", async ({ messages }) => {
    // The inputs since the last settled answer, as one turn: the model answers each of them once.
    const settled = messages.findLastIndex(m => m.role === "assistant" && m.stopReason !== "toolUse");
    const turn = messages.slice(settled + 1);
    if (turn.some(m => m.role === "toolResult")) return fauxAssistantMessage("");
    const texts = turn.filter(m => m.role === "user").map(m => textOf(m.content));
    const posts: string[] = [];
    for (const text of texts) {
      if (text.startsWith(UNPOSTED_REPLY)) {
        if (text.includes("ALPHA")) posts.push("ALPHA");
        else if (!text.includes("thanks")) posts.push(markdown);
      } else if (text.includes("17 times 23")) posts.push("391.");
      else if (text.includes("post first")) posts.push("Here it is.");
    }
    if (posts.length) return fauxAssistantMessage(posts.map(text => fauxToolCall("tell_owner", { text })), { stopReason: "toolUse" });
    const text = texts.at(-1) ?? "";
    if (text.includes("ALPHA")) {
      // His next post arrives while this turn runs, so it waits at the run's end.
      steer = root.submit({ type: "input", content: "What is 17 times 23?", whenBusy: "steer" }, context);
      await steer;
      return fauxAssistantMessage("ALPHA");
    }
    if (text.includes("thanks")) return fauxAssistantMessage("I put 🙏 on your thanks.");
    if (text.includes("hand this")) return fauxAssistantMessage("I handed it to the work thread.");
    if (text.startsWith(UNPOSTED_REPLY) || text.includes("post first")) return fauxAssistantMessage("");
    return fauxAssistantMessage(markdown);
  });
  const refIn = (room: string, handedAt: number) => harness.commit(async tx => {
    (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = { agent: "ag_vent", dir: agentDir, role: "comm", room, work: "w-1" };
    (await tx.doc(CommHandedDoc, ROOT_CONVERSATION_ID)).at = handedAt;
  }, context);
  const idle = () => harness.waitForIdle(context);
  const ask = async (content: string, entry?: { kind: string; data: { from: string; via: string } }) => {
    await (await root.submit({ type: "input", content, ...(entry ? { entry } : {}) }, context)).wait(context);
    await idle();
  };
  await refIn("dm_vent", 0);
  await ask("Reply with exactly the markdown and nothing else, no tools.");
  await ask("nice, thanks!");
  await ask("Reply with exactly the word ALPHA and nothing else, no tools.");
  await steer;
  await idle();
  // The hand-over is noted after the owner's post arrives, as threads.ts notes it while the turn runs.
  await refIn("dm_vent", Date.now() + 3_600_000);
  await ask("hand this to the work thread");
  await refIn("dm_vent", 1);
  await ask("post first, then say so");
  await ask("[work-done: no-reply agent:vent]\n\nLast assistant text: page built", { kind: "agent.message", data: { from: "w-1", via: "work.done" } });
  await refIn("ch_1a2b3c4d", 0);
  await ask("[#vent-dev · post 3 from You (owner) · hops 0]\n\nReply with the markdown in the channel.");
  const entries = await entriesOf(root);
  await harness.close(context);
  const notes = entries.filter(entry => entry.kind === "pi.user").map(entry => textOf((entry.model![0] as Message).content)).filter(text => text.startsWith(UNPOSTED_REPLY));
  assert.deepEqual(notes, [
    unpostedReplyNote("Reply with exactly the markdown and nothing else, no tools."), unpostedReplyNote("nice, thanks!"),
    unpostedReplyNote("Reply with exactly the word ALPHA and nothing else, no tools."),
  ]);
  assert.match(notes[0]!, /The owner's message is still unanswered: "Reply with exactly the markdown/);
  const posts = entries.flatMap(entry => (entry.model?.[0] as Message | undefined)?.role === "assistant" ? ((entry.model![0] as Message).content as { type: string; name?: string; arguments?: { text?: string } }[]).filter(part => part.type === "toolCall" && part.name === "tell_owner").map(part => part.arguments!.text) : []);
  assert.deepEqual(posts.sort(), [markdown, "391.", "ALPHA", "Here it is."].sort());
  const told = results(entries).filter(result => result.name === "tell_owner");
  assert.deepEqual(told.map(result => result.text), ["told the owner", "told the owner", "told the owner", "told the owner"], "the note's turn is the owner's, so each post goes out");
});

test("the unposted reply check reads only the turn since the last settled answer, and a turn its note started gets no second note", () => {
  const speaking = new Set(["tell_owner", "send_message"]);
  const user = (text: string, timestamp = 10) => ({ role: "user", content: [{ type: "text", text }], timestamp }) as unknown as ThreadMessage;
  const said = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: 11 }) as unknown as ThreadMessage;
  const answer = { content: [{ type: "text", text: "the answer" }] };
  const note = (messages: ThreadMessage[], handedAt = 0, reply = answer) => unpostedReply(messages, reply, handedAt, speaking)?.note;
  assert.deepEqual(unpostedReply([user("what is up?")], answer, 0, speaking), { note: unpostedReplyNote("what is up?"), ownerAt: 10 });
  assert.equal(note([user("what is up?")], 0, { content: [{ type: "text", text: "  " }] }), undefined, "an empty answer needs no post");
  assert.equal(note([user("what is up?"), said("old answer"), user(unpostedReplyNote("what is up?"), 12)]), undefined);
  assert.equal(note([user("what is up?"), said("", "error")]), unpostedReplyNote("what is up?"), "a failed request the pool retries ends no turn");
  assert.equal(note([user("what is up?", 10)], 10), undefined, "a hand-over in the turn waits for the work-done notice");
  assert.equal(note([user("what is up?", 10)], 9), unpostedReplyNote("what is up?"), "a hand-over of an earlier turn does not count");
  const held = { role: "toolResult", toolName: "tell_owner", content: [{ type: "text", text: `${TELL_OWNER_HELD}. why` }], isError: false, timestamp: 11 } as unknown as ThreadMessage;
  assert.equal(note([user("what is up?"), held]), unpostedReplyNote("what is up?"), "a held post reached nobody");
  assert.equal(note([user("[check-in] Re-check the board.")]), undefined, "a server note is no owner post");
  const relayed = { id: "p149", text: `From mac-management, posted for it by the legacy dm-extension chat. This is not the owner.\n\n${'Thanks for the "staging" findings. '.repeat(12)}` } as RoomPost;
  const testSend = { role: "custom", customType: "agent_message", content: [{ type: "text", text: testSendNotice(relayed, { by: "01a15427", reason: "A relayed reply; not an owner message.", at: 11 }, "01a15427") }], timestamp: 12 } as unknown as ThreadMessage;
  assert.equal(note([user(relayed.text), testSend]), undefined, "vent's DM on 11-03: p149 was marked a test send in its own turn, and the note still asked for an answer to it");
  assert.equal(note([user("what is up?"), user(relayed.text, 11), testSend]), unpostedReplyNote("what is up?"), "his own post in that turn still gets its note");
  const bravo = { id: "p1", text: "Walk test: reply with the single word BRAVO and nothing else." } as RoomPost;
  const deleted = user(deleteNotice(bravo, "your DM", bravo.text), 12);
  assert.equal(note([deleted]), undefined, "his delete notice asks for no answer");
  assert.equal(note([user(bravo.text), deleted]), undefined, "and neither does the post he deleted");
  assert.equal(note([user("what is up?"), deleted]), unpostedReplyNote("what is up?"));
  assert.equal(unpostedReplyRequest("t1", 10), "unposted:t1:10");
  assert.ok(unpostedReplyNote("x".repeat(400)).length < 600);
});

test("chat_board writes through the chat server as the agent and reads the open plan back in Prime's words", async () => {
  let step = 0;
  const { harness, root } = await open("board", () => {
    step++;
    if (step === 1) return fauxAssistantMessage([fauxToolCall("chat_board", { ops: [{ op: "plan_add", text: "Ship the relay fix" }] })], { stopReason: "toolUse" });
    if (step === 2) return fauxAssistantMessage([fauxToolCall("chat_board", {})], { stopReason: "toolUse" });
    return fauxAssistantMessage("done");
  });
  await (await root.submit({ type: "input", content: "Plan the relay fix." }, context)).wait(context);
  const out = results(await entriesOf(root)).filter(result => result.name === "chat_board");
  await harness.close(context);
  const write = calls.find(call => call.method === "POST" && call.path === "/api/threads/board/board")!;
  assert.deepEqual(write.body, { ops: [{ op: "plan_add", text: "Ship the relay fix" }], actor: "agent" });
  assert.equal(out[0]!.isError, false);
  assert.match(out[0]!.text, /^Added p1: Ship the relay fix\nBoard rev 1: 1 open steps, 0 open todos\.$/);
  assert.match(out[1]!.text, /^This chat: thread:board\nCheck-in: every 120 min\nBoard rev 1\. Open plan/);
  assert.match(out[1]!.text, /p1/);
});

test("set_emoji posts the reaction to the chat server as the thread, returns its line, and an error answer becomes the call's error", async () => {
  const plan = [{ message_id: "dm_vent/p7", emoji: "eyes", on: true }, { message_id: "dm_vent/p7", emoji: "eyes", on: false }, { message_id: "p404", emoji: "eyes", on: true }];
  let made = 0;
  const { harness, root } = await open("react", () => {
    const args = plan[made++];
    return args ? fauxAssistantMessage([fauxToolCall(SET_EMOJI_TOOL, args)], { stopReason: "toolUse" }) : fauxAssistantMessage("done");
  });
  await (await root.submit({ type: "input", content: "Look at p7." }, context)).wait(context);
  const out = results(await entriesOf(root)).filter(result => result.name === SET_EMOJI_TOOL);
  await harness.close(context);
  const posts = calls.filter(call => call.method === "POST" && call.path === "/api/threads/react/reactions").map(call => call.body);
  assert.deepEqual(posts, [{ message: "dm_vent/p7", emoji: "eyes", on: true }, { message: "dm_vent/p7", emoji: "eyes", on: false }, { message: "p404", emoji: "eyes", on: true }]);
  assert.deepEqual(out.map(result => [result.text, result.isError]), [
    ["👀 is on dm_vent/p7 in dm_vent.", false], ["👀 is off dm_vent/p7 in dm_vent.", false], ["No post p404 in dm_vent. Pass a post id such as p12.", true],
  ]);
});

test("edit_message posts the agent's edit of its own post as the thread, returns the server's line, and a refusal becomes the call's error", async () => {
  const plan = [{ message_id: "reply:dm_vent/p12", text: "checking\n- [x] relay up\n- [ ] Mac" }, { message_id: "p3", text: "not mine" }];
  let made = 0;
  const { harness, root } = await open("edits", () => {
    const args = plan[made++];
    return args ? fauxAssistantMessage([fauxToolCall(EDIT_MESSAGE_TOOL, args)], { stopReason: "toolUse" }) : fauxAssistantMessage("done");
  });
  await (await root.submit({ type: "input", content: "Tick the relay item." }, context)).wait(context);
  const out = results(await entriesOf(root)).filter(result => result.name === EDIT_MESSAGE_TOOL);
  await harness.close(context);
  const posts = calls.filter(call => call.method === "POST" && call.path === "/api/threads/edits/edits").map(call => call.body);
  assert.deepEqual(posts, [{ message: "reply:dm_vent/p12", text: "checking\n- [x] relay up\n- [ ] Mac" }, { message: "p3", text: "not mine" }]);
  assert.deepEqual(out.map(result => [result.text, result.isError]), [
    ["Edited p14 in dm_vent; the room shows the new text with (edited).", false], ["You edit only your own posts; p3 in dm_vent is the owner's post.", true],
  ]);
});

test("edit_message's own text says to correct or complete a post with results, never a status of jobs or plans (c234)", () => {
  assert.match(EDIT_MESSAGE_DESCRIPTION, /Use it to correct or complete a post instead of posting again, such as filling in each result on a list of findings he asked for/);
  assert.match(EDIT_MESSAGE_DESCRIPTION, /so the last edit carries the answer\. An edit adds results and the answer, never a status of jobs or plans/);
  assert.match(EDIT_MESSAGE_DESCRIPTION, /You can edit only your own posts/);
});

test("correction_add runs the extension's own execute and writes the shared ledger with the thread as the chat", async () => {
  const { harness, root } = await open("corrections", ({ messages }) => {
    if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("");
    return fauxAssistantMessage([fauxToolCall("correction_add", { words: "always say the time in KST", rule: "Give times in KST.", theme: "time zone kst", ref: "chat brief" })], { stopReason: "toolUse" });
  });
  await (await root.submit({ type: "input", content: "always say the time in KST" }, context)).wait(context);
  const out = results(await entriesOf(root)).find(result => result.name === "correction_add")!;
  await harness.close(context);
  assert.equal(out.isError, false, out.text);
  assert.match(out.text, /^Recorded c1: Give times in KST\./);
  assert.ok(existsSync(join(ledgerDir, "corrections.json")));
  const ledger = JSON.parse(readFileSync(join(ledgerDir, "corrections.json"), "utf8")) as { corrections: { chat: { id: string; name: string } }[] };
  assert.deepEqual(ledger.corrections[0]!.chat, { id: "corrections", name: "corrections" });
});

test("a job's child conversation is offered the read-only history tools as the root has them, no tool that posts, and gets no turn wrappers", async () => {
  const childTools: ReturnType<typeof offered>[] = [];
  const childUsers: Message[] = [];
  let rootTools: ReturnType<typeof offered> = [];
  const { harness, root } = await open("child", ({ messages }) => {
    const user = lastUser(messages)!;
    if (textOf(user.content).startsWith("When")) {
      childTools.push(offered(messages));
      childUsers.push(user);
      const reads = messages.filter(m => m.role === "toolResult").length;
      if (reads === 0) return fauxAssistantMessage([fauxToolCall(READ_POST_TOOL, { message_id: "dm_vent/p12" })], { stopReason: "toolUse" });
      if (reads === 1) return fauxAssistantMessage([fauxToolCall(SEARCH_MESSAGES_TOOL, { query: "cap", place: ["threads"] })], { stopReason: "toolUse" });
      return fauxAssistantMessage("on 11-21");
    }
    rootTools = offered(messages);
    if (messages.at(-1)?.role === "toolResult" || !textOf(user.content).startsWith("Ask")) return fauxAssistantMessage("done");
    return fauxAssistantMessage([fauxToolCall("subagent", { task: "When did the cap change?" })], { stopReason: "toolUse" });
  });
  const from = calls.length;
  await (await root.submit({ type: "input", content: "Ask a job when the cap changed." }, context)).wait(context);
  for (let waited = 0; childTools.length < 3 && waited < 100; waited++) await new Promise(resolve => setTimeout(resolve, 100));
  const started = (await entriesOf(root)).flatMap(entry => (entry.model?.[0] as { details?: { conversationId?: number } } | undefined)?.details?.conversationId ?? []);
  const child = await harness.conversation(started[0] as never, context);
  const read = results([...(await child!.entries({ order: "ascending" }, 1000, undefined, context)).items]);
  await harness.close(context);
  // The subagent tool and rlm.spawn drop the same extensions (`CHILD_DROPS`), so this list is an rlm.spawn job's too, with ipython after it.
  assert.deepEqual(childTools[0]!.map(tool => tool.name), ["read", "write", "edit", "bash", ...THREAD_READ_TOOLS]);
  assert.deepEqual([...THREAD_READ_TOOLS], ["search_history", "read_post", "search_messages"]);
  for (const name of ["tell_owner", SEND_MESSAGE_TOOL, EDIT_MESSAGE_TOOL, SET_EMOJI_TOOL, "chat_board", "subagent"]) assert.ok(!childTools[0]!.some(tool => tool.name === name), `a job gets no ${name}`);
  for (const name of THREAD_READ_TOOLS) assert.deepEqual(childTools[0]!.find(tool => tool.name === name), rootTools.find(tool => tool.name === name), `${name} reads the same in a job as in the root`);
  assert.deepEqual(read.map(result => [result.name, result.isError]), [[READ_POST_TOOL, false], [SEARCH_MESSAGES_TOOL, false]]);
  assert.match(read[0]!.text, /the cap went from 80 to 120 words/);
  assert.match(read[1]!.text, /^0 of 0 hits\./);
  assert.deepEqual(calls.slice(from).map(call => call.path).filter(path => path.includes("/post?") || path.startsWith("/api/search")),
    ["/api/threads/child/post?message=dm_vent%2Fp12", "/api/search?q=cap&brief=1&as=child&place=threads"]);
  assert.equal(textOf(childUsers[0]!.content), "When did the cap change?");
  assert.equal(ROOT_CONVERSATION_ID, 1);
});
