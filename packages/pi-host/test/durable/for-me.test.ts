/**
 * The For list tools (`for-me.ts`) in the room-tools extension of a durable thread's root conversation, against a fake chat server on loopback: `list_for_me_messages`
 * reads `GET /api/agents/<thread>/for-me` as the thread and writes each item as the agent reads it, `mark_message` posts the mark and answers
 * one line, and an error answer becomes the call's error.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTool, Harness, ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ForMeItem, ForMeList, Principal } from "../../../../apps/chat/web/src/lib/api/types.ts";
import { AGENT_REF_DOC, commInstructions } from "../../src/durable/agent-profile.ts";
import { ChatApp } from "../../src/durable/chat-app.ts";
import { itemText, LIST_FOR_ME_TOOL, listText, MARK_MESSAGE_TOOL } from "../../src/durable/for-me.ts";
import { ChatDoc } from "../../src/durable/chat-doc.ts";
import { roomTools } from "../../src/durable/room-tools.ts";
import { MODEL, textOf } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-for-me-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const owner: Principal = { id: "owner", kind: "owner", name: "Sieun", avatar: { initials: "SP", hue: 1 } };
const factory: Principal = { id: "ag_factory" as Principal["id"], kind: "chat", name: "agent factory", avatar: { initials: "AF", hue: 2 } };
const vent: Principal = { id: "ag_vent" as Principal["id"], kind: "chat", name: "vent", avatar: { initials: "VE", hue: 3 } };
const T = Date.UTC(2026, 10, 3, 5, 12);

const items: ForMeItem[] = [
  {
    id: "ch_1a2b3c4d/p12", room: "ch_1a2b3c4d" as ForMeItem["room"], roomKind: "channel", roomName: "#sw-factory-build", post: "p12", threadRoot: "p9",
    author: factory, text: "@vent can you check the panel list?", at: T, activityAt: T + 60_000, reasons: ["mention", "thread"],
    reactions: [{ emoji: "👀", by: [vent, factory] }, { emoji: "👍", by: [owner] }], status: "pending",
  },
  {
    id: "dm_vent/p41", room: "dm_vent" as ForMeItem["room"], roomKind: "dm", roomName: "DM", post: "p41",
    author: owner, text: "Ship it.", at: T - 3_600_000, activityAt: T - 3_600_000, reasons: ["dm"], status: "completed", completedAt: T - 1_800_000,
  },
];

interface Call { method: string; path: string; body: unknown }
/** Each run's closing assistant text, by thread; a run that ended on a tool round has none. */
const finalTexts = new Map<string, string>();
const calls: Call[] = [];
let server: Server;
let app: ChatApp;
const readBody = async (req: IncomingMessage): Promise<unknown> => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
};
before(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    calls.push({ method: req.method!, path: req.url!, body });
    const answer = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    const url = new URL(req.url!, "http://x");
    if (url.pathname.endsWith("/reactions")) {
      const { emoji, on } = body as { emoji: string; on: boolean };
      return answer(200, { text: `${emoji} is ${on ? "on" : "off"} p12 in ch_1a2b3c4d.` });
    }
    if (!url.pathname.endsWith("/for-me")) return answer(404, { error: "No such route." });
    if (req.method === "GET") {
      const status = url.searchParams.get("status");
      const list: ForMeList = { agent: "ag_vent" as ForMeList["agent"], items: items.filter(item => status === "all" || item.status === status), pending: 1, completed: 1 };
      return answer(200, list);
    }
    const { messageId, messageIds, completed } = body as { messageId: string; messageIds?: string[]; completed: boolean };
    if (messageIds) {
      const known = messageIds.filter(id => items.some(i => i.id === id));
      return answer(200, { changed: known.filter(id => id !== "dm_vent/p41"), missing: messageIds.filter(id => !known.includes(id)), pending: 0 });
    }
    const item = items.find(i => i.id === messageId);
    if (!item) return answer(404, { error: `${messageId} is not on vent's For list. Pass an id from list_for_me_messages, such as dm_vent/p41.` });
    return answer(200, { item: { ...item, status: completed ? "completed" : "pending" }, pending: completed ? 0 : 1 });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  app = new ChatApp(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
});
after(() => new Promise<void>(resolve => server.close(() => resolve())));

async function run(thread: string, plan: { name: string; args: Record<string, string | boolean> }[], ref?: Record<string, string>) {
  const file = join(dir, `${thread}.sqlite`);
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  let made = 0;
  faux.setResponses(Array.from({ length: plan.length + 1 }, () => () => {
    const call = plan[made++];
    return call ? fauxAssistantMessage([fauxToolCall(call.name, call.args)], { stopReason: "toolUse" }) : fauxAssistantMessage("done");
  }));
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(roomTools(app, thread));
  registry.install(defineExtension({ name: "fake-tell-owner", tools: [defineTool({
    name: "tell_owner", description: "Post to the room.", parameters: Type.Object({ text: Type.String() }),
    execute: async () => ({ output: [{ type: "text", text: "told the owner" }] }),
  })] }));
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off" } });
  if (ref) await harness.commit(async tx => { (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = ref; }, context);
  await (await root.submit({ type: "input", content: "Work your list." }, context)).wait(context);
  const entries: EntryRecord[] = [...(await root.entries({ order: "ascending" }, 1000, undefined, context)).items];
  await harness.close(context);
  const last = entries.map(entry => entry.model?.[0] as Message | undefined).findLast(message => message?.role === "assistant");
  const said = last?.role === "assistant" ? textOf(last.content.filter(part => part.type === "text")) : "";
  if (said) finalTexts.set(thread, said);
  return entries.flatMap(entry => {
    const message = entry.model?.[0] as Message | undefined;
    return message?.role === "toolResult" ? [{ name: message.toolName, text: textOf(message.content), isError: message.isError }] : [];
  });
}

test("an item reads as one header line, its reactions in the shared form, then the post's text", () => {
  assert.equal(itemText(items[0]!), [
    "ch_1a2b3c4d/p12 in #sw-factory-build, thread p9 · from agent factory · 2026-11-03 05:12Z, active 2026-11-03 05:13Z · mention, thread · pending",
    "[reactions: 👀 vent, agent factory · 👍 Sieun (owner)]",
    "@vent can you check the panel list?",
  ].join("\n"));
  assert.equal(itemText(items[1]!), "dm_vent/p41 in DM · from Sieun (owner) · 2026-11-03 04:12Z · dm · completed 2026-11-03 04:42Z\nShip it.");
  assert.equal(listText({ agent: "ag_vent" as ForMeList["agent"], items: [], pending: 0, completed: 4 }, "pending"), "0 pending, 4 completed. No pending messages.");
});

test("list_for_me_messages reads the thread's list with its status, pending by default, and returns the count line and each item", async () => {
  const out = await run("th_comm", [{ name: LIST_FOR_ME_TOOL, args: {} }, { name: LIST_FOR_ME_TOOL, args: { status: "all" } }]);
  const reads = calls.filter(call => call.method === "GET" && call.path.startsWith("/api/agents/th_comm/")).map(call => call.path);
  assert.deepEqual(reads, ["/api/agents/th_comm/for-me?status=pending", "/api/agents/th_comm/for-me?status=all"]);
  assert.deepEqual(out.map(r => [r.name, r.isError]), [[LIST_FOR_ME_TOOL, false], [LIST_FOR_ME_TOOL, false]]);
  assert.equal(out[0]!.text, `1 pending, 1 completed. Showing the 1 pending.\n\n${itemText(items[0]!)}`);
  assert.equal(out[1]!.text, `1 pending, 1 completed. Showing all 2.\n\n${itemText(items[0]!)}\n\n${itemText(items[1]!)}`);
});

test("mark_message posts the mark as the thread and answers one line, and an error answer becomes the call's error", async () => {
  const out = await run("th_mark", [
    { name: MARK_MESSAGE_TOOL, args: { message_id: "ch_1a2b3c4d/p12", completed: true } },
    { name: MARK_MESSAGE_TOOL, args: { message_id: "ch_1a2b3c4d/p12", completed: false } },
    { name: MARK_MESSAGE_TOOL, args: { message_id: "dm_vent/p404", completed: true } },
  ]);
  const posts = calls.filter(call => call.method === "POST" && call.path === "/api/agents/th_mark/for-me").map(call => call.body);
  assert.deepEqual(posts, [
    { messageId: "ch_1a2b3c4d/p12", completed: true }, { messageId: "ch_1a2b3c4d/p12", completed: false }, { messageId: "dm_vent/p404", completed: true },
  ]);
  assert.deepEqual(out.map(r => [r.text, r.isError]), [
    ["Marked ch_1a2b3c4d/p12 completed. 0 pending.", false],
    ["Marked ch_1a2b3c4d/p12 pending. 1 pending.", false],
    ["dm_vent/p404 is not on vent's For list. Pass an id from list_for_me_messages, such as dm_vent/p41.", true],
  ]);
});

test("mark_message with message_ids marks several items in one call and answers what changed, and no id at all is the call's error", async () => {
  const out = await run("th_many", [
    { name: MARK_MESSAGE_TOOL, args: { message_ids: ["ch_1a2b3c4d/p12", "dm_vent/p41", "p404"], completed: true } as unknown as Record<string, boolean> },
    { name: MARK_MESSAGE_TOOL, args: { completed: true } },
  ]);
  const posts = calls.filter(call => call.method === "POST" && call.path === "/api/agents/th_many/for-me").map(call => call.body);
  assert.deepEqual(posts, [{ messageIds: ["ch_1a2b3c4d/p12", "dm_vent/p41", "p404"], completed: true }], "one POST carries every id");
  assert.deepEqual(out.map(r => [r.text, r.isError]), [
    ["Marked ch_1a2b3c4d/p12 completed. Not on your For list: p404. 0 pending.", false],
    ["Pass message_id for one item or message_ids for several.", true],
  ]);
});

test("set_emoji with message_ids changes the reaction on each post in one call, one line per post, and no id at all is the call's error", async () => {
  const out = await run("th_emoji_many", [
    { name: "set_emoji", args: { message_ids: ["ch_1a2b3c4d/p12", "dm_vent/p41"], emoji: "eyes", on: false } as unknown as Record<string, boolean> },
    { name: "set_emoji", args: { emoji: "eyes", on: false } },
  ]);
  const posts = calls.filter(call => call.method === "POST" && call.path === "/api/threads/th_emoji_many/reactions").map(call => call.body);
  assert.deepEqual(posts, [{ message: "ch_1a2b3c4d/p12", emoji: "eyes", on: false }, { message: "dm_vent/p41", emoji: "eyes", on: false }]);
  assert.deepEqual(out.map(r => [r.text, r.isError]), [
    ["eyes is off p12 in ch_1a2b3c4d.\neyes is off p12 in ch_1a2b3c4d.", false],
    ["Pass message_id for one message or message_ids for several.", true],
  ]);
});

test("in a comm thread, a closing call after the turn's post ends the turn with no further model request, and elsewhere the turn runs on", async () => {
  const comm = { agent: "ag_vent", dir: dir, role: "comm", room: "ch_1a2b3c4d", work: "w1" };
  const post = { name: "tell_owner", args: { text: "yes, it works" } };
  const mark = { name: MARK_MESSAGE_TOOL, args: { message_id: "ch_1a2b3c4d/p12", completed: true } };
  const eyesOff = { name: "set_emoji", args: { message_id: "ch_1a2b3c4d/p12", emoji: "eyes", on: false } };
  const closing = await run("th_close", [post, mark], comm);
  assert.deepEqual(closing.map(r => r.name), ["tell_owner", MARK_MESSAGE_TOOL]);
  assert.equal(finalTexts.get("th_close"), undefined, "the turn ended after the mark, with no closing text");
  await run("th_eyes_close", [post, eyesOff], comm);
  assert.equal(finalTexts.get("th_eyes_close"), undefined, "taking 👀 off after the post ends the turn too");

  const eyesFirst = await run("th_eyes_first", [eyesOff, post, mark], comm);
  assert.deepEqual(eyesFirst.map(r => r.name), ["set_emoji", "tell_owner", MARK_MESSAGE_TOOL], "👀 off before the reply leaves the turn running, so the reply still goes out");
  assert.equal(finalTexts.get("th_eyes_first"), undefined, "the mark after that reply ends the turn");
  await run("th_mark_first", [mark, post], comm);
  assert.equal(finalTexts.get("th_mark_first"), "done", "a mark before any post runs on");
  await run("th_open", [post, { ...mark, args: { ...mark.args, completed: false } }], comm);
  assert.equal(finalTexts.get("th_open"), "done", "a mark that leaves an item pending runs on");
  await run("th_plain", [post, mark]);
  assert.equal(finalTexts.get("th_plain"), "done", "a thread that is not a comm thread runs on");
});

test("both comm texts ask the thread to read its pending list at a turn's start, handle its own room's items and mark each one handled", () => {
  for (const room of ["dm_vent", "ch_1a2b3c4d", "so_plan"]) {
    const lines = commInstructions({ agent: "ag_vent", room, work: "vent" }, PLATFORM).split("\n");
    const line = lines.find(l => l.includes("list_for_me_messages"))!;
    assert.match(line, /^\d+\. When a turn starts, read your pending For list with `list_for_me_messages\(\)`\./, "a numbered step of its own, wherever role text edits put it");
    assert.ok(line.includes(`Handle the items of room ${room},`), line);
    assert.match(line, /Mark an item completed with `mark_message\(message_id, true\)` once you answered or handled it/);
    assert.match(line, /Leave an item pending while its work still runs/);
    // The numbers stay in order after the inserted line.
    const numbers = lines.flatMap(l => /^(\d+)\. /.exec(l)?.[1] ?? []).map(Number);
    assert.deepEqual(numbers, numbers.map((_, i) => i + 1), room);
  }
});
