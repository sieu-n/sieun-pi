/**
 * The prompt-sample duty helper (scripts/duties/prompt-sample.ts): a seeded run draws one agent per thread kind and no agent of the last
 * 7 days while others are left, an agent with no thread of the kind hands it to the next, the newest request that answers an input is
 * found in a thread file, a request splits into rows that sum to its real tokens, and the lights judge nothing. The rebuild of a request
 * with pi-host's code runs on real thread files only, in the helper's own run.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/prompt-sample.test.ts
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  AGAIN_MS, FACTORS, IDLE_MS, KINDS, agentOrder, idleMiss, layoutMiss, agentRow, imageSize, imageTokens, lights, newestRequest, nextState, sample, seeded, split, userText, withoutHistory,
  type AgentRow, type Body, type Kind, type State, type Tokens, type Try, type Usage,
} from "../../scripts/duties/prompt-sample.ts";
import { parseLights } from "../../web/src/lib/api/shared/duty.ts";

const DAY = 24 * 3600_000;
const NOW = Date.parse("2026-11-30T07:21:00+09:00");
const agent = (n: number): AgentRow => ({ id: `ag_${n}`, slug: `a${n}`, name: `agent ${n}` });
const agents = (count: number): AgentRow[] => Array.from({ length: count }, (_, index) => agent(index + 1));
const always = async (one: AgentRow, kind: Kind): Promise<Try<string>> => ({ capture: `${one.id} ${kind}` });
const pairs = (picks: { agent: AgentRow; kind: Kind }[]): string[] => picks.map(pick => `${pick.agent.id} ${pick.kind}`);

test("an agent the server lists becomes a row with its work thread and one comm thread per room", () => {
  // GET /api/agents on 2026-12-01, cut to the fields the helper reads: agents.json left the data folder on 11-30, so the list comes from the server.
  const listed = { id: "ag_devops-guy", kind: "chat", name: "devops guy", host: "us-metal02", thread: "76b58e4d", archived: false,
    comm: [{ room: "dm_devops-guy", thread: "c84054ba", status: "idle" }, { room: "ch_f8e6fd63", thread: "62de8932", status: "idle" }] };
  assert.deepEqual(agentRow(listed), { id: "ag_devops-guy", slug: "devops-guy", name: "devops guy", host: "us-metal02", workThread: "76b58e4d",
    comm: { "dm_devops-guy": "c84054ba", ch_f8e6fd63: "62de8932" } });
  assert.deepEqual(agentRow({ id: "ag_walk", name: "walk", test: true }), { id: "ag_walk", slug: "walk", name: "walk", comm: {}, test: true });
});

test("one seed gives one draw: five agents, one per thread kind", async () => {
  const first = await sample(agents(18), { picks: [] }, NOW, seeded(7), always);
  const again = await sample(agents(18), { picks: [] }, NOW, seeded(7), always);
  assert.deepEqual(pairs(first.picks), pairs(again.picks));
  assert.deepEqual(pairs(first.picks), ["ag_10 job", "ag_4 room-comm", "ag_9 duty-job", "ag_18 dm-comm", "ag_14 work"]);
  assert.deepEqual([...first.picks.map(pick => pick.kind)].sort(), [...KINDS].sort());
  assert.equal(new Set(first.picks.map(pick => pick.agent.id)).size, 5);
  assert.deepEqual([first.skipped, first.failed, first.repeats], [[], [], 0]);
  assert.notDeepEqual(pairs((await sample(agents(18), { picks: [] }, NOW, seeded(8), always)).picks), pairs(first.picks));
});

test("an agent picked within 7 days waits while others are left, and the run says how many it took again", async () => {
  const state: State = { picks: [
    { at: NOW - DAY, agent: "ag_1", kind: "work", tokens: 1 }, { at: NOW - 3 * DAY, agent: "ag_2", kind: "job", tokens: 1 },
    { at: NOW - 6 * DAY, agent: "ag_3", kind: "job", tokens: 1 }, { at: NOW - 8 * DAY, agent: "ag_4", kind: "job", tokens: 1 },
  ] };
  for (const seed of [1, 2, 3]) {
    const run = await sample(agents(8), state, NOW, seeded(seed), always);
    assert.deepEqual(run.picks.map(pick => pick.agent.id).sort(), ["ag_4", "ag_5", "ag_6", "ag_7", "ag_8"], "ag_4's pick is 8 days old");
    assert.equal(run.repeats, 0);
  }
  // Six agents, three of them picked this week: the run takes the three others and then the two picked longest ago.
  const { order, fresh } = agentOrder(agents(6), state, NOW, seeded(1));
  assert.equal(fresh, 3);
  assert.deepEqual(order.slice(3).map(row => row.id), ["ag_3", "ag_2", "ag_1"]);
  const short = await sample(agents(6), state, NOW, seeded(1), always);
  assert.deepEqual(short.picks.map(pick => pick.agent.id).sort(), ["ag_2", "ag_3", "ag_4", "ag_5", "ag_6"]);
  assert.equal(short.repeats, 2);
});

test("an agent with no thread of the kind here hands the kind to the next agent, and a capture that throws leaves the kind not measured", async () => {
  // ag_1 runs on another box, ag_2 has no room, and the job capture of any agent breaks.
  const tryOne = async (one: AgentRow, kind: Kind): Promise<Try<string>> => {
    if (one.id === "ag_1") return { miss: "its thread file is not on this box" };
    if (one.id === "ag_2" && kind === "room-comm") return { miss: "it has no room comm thread" };
    if (kind === "job") throw new Error("pi-host release-x exports no leanHistory");
    return { capture: "read" };
  };
  const run = await sample(agents(7), { picks: [] }, NOW, seeded(4), tryOne);
  assert.deepEqual(pairs(run.picks), ["ag_3 duty-job", "ag_5 work", "ag_4 dm-comm", "ag_7 room-comm"]);
  assert.deepEqual(run.skipped, [
    { agent: "ag_1", kind: "job", why: "its thread file is not on this box" }, { agent: "ag_1", kind: "room-comm", why: "its thread file is not on this box" },
    { agent: "ag_2", kind: "room-comm", why: "it has no room comm thread" },
  ]);
  assert.deepEqual(run.failed, [{ kind: "job", agent: "ag_6", error: "pi-host release-x exports no leanHistory" }], "the agent whose capture broke is drawn for no other kind");

  const nobody = await sample([agent(1)], { picks: [] }, NOW, seeded(3), async () => ({ miss: "its thread file is not on this box" }));
  assert.deepEqual(nobody.picks, []);
  assert.deepEqual(nobody.failed.map(fail => fail.kind).sort(), [...KINDS].sort());
  assert.match(nobody.failed.find(fail => fail.kind === "work")!.error, /^no agent has a work thread with a request on this box$/);
  assert.equal(nobody.skipped.length, 5);
});

test("a thread whose newest input is over 7 days old is too old to read, so its kind goes to the next agent", () => {
  // 12-04: VP of GTM's DM comm thread got its newest input 8.0 days before the d10 run and showed a layout comm threads lost on 11-30.
  assert.equal(IDLE_MS, 7 * DAY);
  assert.equal(idleMiss("dm-comm", NOW - 6.9 * DAY, NOW), undefined);
  assert.equal(idleMiss("dm-comm", NOW - IDLE_MS, NOW), undefined);
  assert.equal(idleMiss("dm-comm", NOW - 8 * DAY, NOW), "its DM comm thread got no input in 7 days, so its next request has a newer layout than a capture would show");
  assert.match(idleMiss("duty-job", NOW - 12.8 * DAY, NOW)!, /^its duty job got no input in 7 days/);
});

test("a request with the layout from before 11-30 and a cold cache is not what the next request reads, so its kind goes to the next agent", () => {
  // 12-05: fable auditor's DM comm thread, idle 4.5 days, showed 13 global rules and 26 skills that its next, cold request moves away from.
  const COLD = 65 * 60_000;
  const old = ["preamble", "delegation", "mcp", "context", "skills", "corrections", "writing"];
  assert.equal(layoutMiss("dm-comm", old, NOW - 4.5 * DAY, NOW, COLD), "its DM comm thread's newest request still has the layout from before 11-30, and its next request gets the layout pi-host builds now");
  assert.equal(layoutMiss("dm-comm", old, NOW - 30 * 60_000, NOW, COLD), undefined, "a warm context keeps its layout on the next request");
  assert.equal(layoutMiss("dm-comm", [...old, "thread"], NOW - 4.5 * DAY, NOW, COLD), undefined);
});

const USAGE: Usage = { input: 4, output: 60, cacheRead: 900, cacheWrite: 96 };

/** A thread file with the columns the scan reads. */
function threadDb(entries: [id: number, conversation: number, record: object][]): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("create table entries (id integer primary key, conversation_id integer not null, head integer, commit_seq integer not null, record text not null)");
  const insert = db.prepare("insert into entries (id, conversation_id, commit_seq, record) values (?, ?, 0, ?)");
  for (const [id, conversation, record] of entries) insert.run(id, conversation, JSON.stringify(record));
  return db;
}
const input = (kind = "pi.user") => ({ kind, model: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 5 }] });
const system = { kind: "pi.system", model: [{ role: "system", sections: { working: "w" } }] };
const reply = (at: number, usage: Usage | undefined = USAGE, stopReason = "stop") => ({ kind: "pi.assistant", model: [{ role: "assistant", content: [], api: "anthropic-messages", model: "claude-opus-5-5", usage, stopReason, timestamp: at }] });
const result = { kind: "pi.tool-result", model: [{ role: "toolResult", content: [] }] };

test("the newest request is the first answer to the newest answered input, past system updates, failed tries and tool rounds", () => {
  const db = threadDb([
    [10, 1, input()], [11, 1, system], [12, 1, reply(100)], [13, 1, result], [14, 1, reply(101)],
    [20, 1, input("agent.message")], [21, 1, system], [22, 1, reply(0, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "error")], [23, 1, reply(200)], [24, 1, result], [25, 1, reply(201)],
    [30, 7, input("agent.message")], [31, 7, system], [32, 7, reply(300)], [33, 7, result], [34, 7, reply(301)],
    [40, 1, input()],
  ]);
  assert.deepEqual(newestRequest(db, "root"), { conversation: 1, input: 20, tail: 22, request: 23, at: 200, model: "claude-opus-5-5", api: "anthropic-messages", usage: USAGE },
    "entry 40 has no answer yet, and the failed try 22 is no request");
  assert.deepEqual(newestRequest(db, "children"), { conversation: 7, input: 30, tail: 31, request: 32, at: 300, model: "claude-opus-5-5", api: "anthropic-messages", usage: USAGE });
  assert.equal(newestRequest(threadDb([[1, 1, input()], [2, 1, system]]), "root"), undefined);
  assert.equal(newestRequest(threadDb([[1, 1, input()], [2, 1, reply(1)]]), "children"), undefined);
});

test("the scan reads on past pages of tool rounds, and two jobs' entries that interleave stay apart", () => {
  const rounds: [number, number, object][] = [];
  for (let id = 100; id < 1100; id += 2) rounds.push([id, id % 4 === 0 ? 7 : 9, result], [id + 1, id % 4 === 0 ? 7 : 9, reply(id)]);
  const db = threadDb([[10, 7, input("agent.message")], [11, 9, input("agent.message")], [12, 9, reply(50)], [13, 7, system], [14, 7, reply(60)], ...rounds]);
  // Job 9's input 11 is newer than job 7's input 10, so its first answer is the one, though job 7 got its answer later.
  assert.deepEqual(newestRequest(db, "children"), { conversation: 9, input: 11, tail: 11, request: 12, at: 50, model: "claude-opus-5-5", api: "anthropic-messages", usage: USAGE });
  assert.equal(newestRequest(db, "root"), undefined);
});

test("a user text block is named by how it starts", () => {
  assert.deepEqual([
    "[harness-digest update]\n\nThe continual harness changed", "[harness-digest]\n\nThe persistent memories", "[not from the owner: send no tell_owner for it]", "[message id: mx27djt1]",
    "[agent-message from child:p467-work]\n\nDone.", "[agent-message from sibling:agent factory]\n\nFrom agent factory's work thread", "[task from parent]\n\nOwner's words",
    "[#sw-factory-build · post 273 from You (owner) · hops 0]\n\nbutton", "[wake]", "# The Files duty of agent factory", "why so fat",
  ].map(userText), ["harness digest update", "harness digest", "not from the owner wrapper", "message id note", "job report", "agent message", "task from parent", "room post", "wake note", "duty brief", "input text"]);
});

const CONTEXT = "# Project Context\n\nRules:\n\n## /home/x/AGENTS.md\n\n1. A rule.\n\n## /home/x/brief.md\n\n# agent";
const SKILLS = "The following skills:\n\n<available_skills>\n  <skill>\n    <name>unslop</name>\n  </skill>\n  <skill>\n    <name>board</name>\n  </skill>\n</available_skills>";
const SECTIONS: [string, string][] = [["preamble", "You are a general purpose agent."], ["context", CONTEXT], ["skills", SKILLS], ["instructions", "<instructions>\nYou are the comm thread.\n</instructions>"], ["working", "# Working memory\n\nNow."]];
const body = (): Body => ({
  tools: [{ name: "Read", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } } } }, { name: "ipython", description: "Run Python.", input_schema: { type: "object" } }],
  system: [{ text: "You are Claude Code." }, { text: SECTIONS.slice(0, 4).map(([, text]) => text).join("\n\n") }, { text: SECTIONS[4]![1] }],
  messages: [
    { role: "user", content: [{ type: "text", text: "[harness-digest]\n\n<harness_state>memories</harness_state>" }, { type: "text", text: "[#room · post 1 from You (owner) · hops 0]\n\nfirst ask" }] },
    { role: "system", content: [] },
    { role: "assistant", content: [{ type: "thinking", thinking: "He asks." }, { type: "text", text: "On it." }, { type: "tool_use", name: "ipython", input: { code: "print(1)\nprint(2)" } }] },
    { role: "user", content: [{ type: "tool_result", content: [{ type: "text", text: "1\n2" }, { type: "image", source: { data: "<9 base64 characters>", width: 300, height: 250 } }] }] },
    { role: "system", content: [{ type: "text", text: 'Updated system prompt section "skills":\n\nThe following skills: one more' }] },
    { role: "assistant", content: [{ type: "text", text: "Done." }] },
    { role: "user", content: [{ type: "text", text: "[harness-digest update]\n\nOne memory changed." }] },
    { role: "user", content: [{ type: "text", text: "[#room · post 2 from You (owner) · hops 0]\n\nis there any slop?" }, { type: "text", text: "[message id: mx2771n7]" }] },
  ],
});

test("a request splits into rows in the model's order that sum to its real tokens, each with its line in the text", () => {
  const usage: Usage = { input: 4, output: 9, cacheRead: 600, cacheWrite: 96 };
  const { text, rows, tokens, images } = split(body(), SECTIONS, usage, ["The prompt of agent 1."]);
  assert.deepEqual(rows.map(row => `${row.when}: ${row.section}${row.sub ? `, ${row.sub}` : ""}${row.n > 1 ? ` x${row.n}` : ""}`), [
    "every request: tools, Read", "every request: tools, ipython", "every request: identity line", "every request: preamble",
    "every request: context, intro", "every request: context, /home/x/AGENTS.md", "every request: context, /home/x/brief.md",
    "every request: skills, intro", "every request: skills, unslop", "every request: skills, board", "every request: role text", "every request: working",
    "earlier turns: harness digest", "earlier turns: room post", "earlier turns: system message with no text", "earlier turns: assistant thinking", "earlier turns: assistant text x2",
    "earlier turns: assistant tool calls", "earlier turns: images", "earlier turns: tool results", "earlier turns: resent section: skills",
    "this message: harness digest update", "this message: room post", "this message: message id note",
  ]);
  assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), 700, "the rows sum to input + cacheRead + cacheWrite");
  assert.deepEqual(tokens, { total: 700, everyRequest: tokens.everyRequest, thisMessage: tokens.thisMessage, earlierTurns: 700 - tokens.everyRequest - tokens.thisMessage } satisfies Tokens);
  assert.equal(withoutHistory(tokens), tokens.everyRequest + tokens.thisMessage);
  assert.equal(images, 1);

  // The tools and the system text keep their factor: the context section's three rows hold its characters and no more.
  const context = rows.filter(row => row.section === "context");
  assert.equal(context.reduce((sum, row) => sum + row.chars, 0), CONTEXT.length);
  assert.ok(Math.abs(context.reduce((sum, row) => sum + row.tokens, 0) - CONTEXT.length * FACTORS.system) <= context.length);
  const read = rows.find(row => row.sub === "Read")!;
  assert.equal(read.chars, JSON.stringify(body().tools[0]).length);
  assert.equal(read.token_method, `${read.chars} characters x ${FACTORS.tools}`);
  // The 300x250 image keeps its 100 tokens, and the message text takes what is left of the 700.
  const image = rows.find(row => row.section === "images")!;
  assert.deepEqual([image.tokens, image.token_method, image.n, image.chars], [100, "width x height / 750 per image", 1, 0]);
  assert.equal(rows.filter(row => row.when !== "every request").reduce((sum, row) => sum + row.tokens, 0), 700 - tokens.everyRequest);
  assert.match(rows.find(row => row.section === "tool results")!.token_method, new RegExp(`^3 characters x ${FACTORS.user} x \\d+\\.\\d{4}$`));

  const lines = text.split("\n");
  assert.equal(lines[0], "The prompt of agent 1.");
  for (const row of rows.filter(one => one.when === "every request")) {
    assert.equal(lines[row.line - 1], row.section === "tools" ? `----- tool: ${row.sub} -----` : row.section === "identity line" ? "----- identity line -----" : `----- section: ${row.section}${row.sub ? `, ${row.sub}` : ""} -----`);
  }
  assert.equal(lines[rows.find(row => row.section === "message id note")!.line - 1], "[message id: mx2771n7]");
  assert.equal(lines[rows.find(row => row.section === "assistant tool calls")!.line - 1], "[tool call: ipython]");
  assert.equal(lines[rows.find(row => row.section === "assistant tool calls")!.line], "code: print(1)");
  const order = ["===== tools (2) =====", "===== system =====", "===== messages (8) =====", "----- message 8, user, this message -----"].map(line => lines.indexOf(line));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every(at => at > 0));
  assert.ok(!text.includes("message 2, system"), "a system message with no text has no part in the text");
});

test("without images the messages take the scale that fills the real total, and a section missing from the system text stops the split", () => {
  const plain = body();
  plain.messages[3] = { role: "user", content: [{ type: "tool_result", content: "1\n2" }] };
  const every = split(plain, SECTIONS, USAGE).tokens.everyRequest;
  for (const total of [1000, 5000]) {
    const { rows, tokens, scale } = split(plain, SECTIONS, { input: 0, output: 1, cacheRead: total, cacheWrite: 0 });
    assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), total);
    assert.ok(Math.abs(tokens.everyRequest - every) <= 1, "what every request carries reads the same in a short thread and a long one");
    assert.ok(scale > 1);
    assert.match(rows.find(row => row.section === "tool results")!.token_method, new RegExp(`^3 characters x ${FACTORS.user} x ${scale.toFixed(4)}$`));
  }
  // A total below the tools and system text's own estimate scales every row, so the rows still sum to it.
  const small = split(plain, SECTIONS, { input: 0, output: 1, cacheRead: 100, cacheWrite: 0 });
  assert.equal(small.rows.reduce((sum, row) => sum + row.tokens, 0), 100);
  assert.ok(small.tokens.everyRequest < every);
  assert.throws(() => split(plain, [...SECTIONS, ["rules", "A rule the request never carried."]], USAGE), /^Error: section rules of the leading system message is not in the request's system text$/);
});

test("an image's size is read from its first bytes, and its tokens are width x height / 750", () => {
  const png = Buffer.alloc(24);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(1200, 16);
  png.writeUInt32BE(750, 20);
  assert.deepEqual(imageSize(png.toString("base64")), { width: 1200, height: 750 });
  // A JPEG: start of image, an APP0 segment of 16 bytes, then the start-of-frame segment with height 900 and width 1440.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...new Array<number>(14).fill(0), 0xff, 0xc0, 0, 17, 8, 0x03, 0x84, 0x05, 0xa0, 3]);
  assert.deepEqual(imageSize(jpeg.toString("base64")), { width: 1440, height: 900 });
  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x90, 0x01, 0x2c, 0x01]);
  assert.deepEqual(imageSize(gif.toString("base64")), { width: 400, height: 300 });
  assert.equal(imageSize(Buffer.from("RIFF0000WEBPVP8 ").toString("base64")), undefined);
  assert.equal(imageSize("<9 base64 characters>"), undefined);
  assert.equal(imageTokens({ width: 1200, height: 750 }), 1200);
  assert.equal(imageTokens(undefined), 1222, "an image of unknown size takes the measured median");
});

const tokens = (everyRequest: number, thisMessage = 1000, earlierTurns = 50_000): Tokens => ({ total: everyRequest + thisMessage + earlierTurns, everyRequest, thisMessage, earlierTurns });

test("the lights are a headline and three more, green when read and amber when not, with each kind's last reading beside it", () => {
  const state: State = { picks: [
    { at: NOW - DAY, agent: "ag_1", kind: "work", tokens: 50_000 }, { at: NOW - DAY, agent: "ag_2", kind: "job", tokens: 44_000 }, { at: NOW - DAY, agent: "ag_3", kind: "room-comm", tokens: 51_000 },
    { at: NOW - DAY, agent: "ag_4", kind: "dm-comm", tokens: 48_000 }, { at: NOW - DAY, agent: "ag_5", kind: "duty-job", tokens: 70_000 }, { at: NOW - 2 * DAY, agent: "ag_6", kind: "work", tokens: 10 },
  ] };
  const all = lights([
    { kind: "work", agent: "ag_7", tokens: tokens(53_000) }, { kind: "job", agent: "ag_8", tokens: tokens(43_100) }, { kind: "room-comm", agent: "ag_9", tokens: tokens(50_000) },
    { kind: "dm-comm", agent: "ag_10", tokens: tokens(40_000) }, { kind: "duty-job", agent: "ag_11", tokens: tokens(69_000, 3_000) },
  ], state, NOW);
  assert.deepEqual(all, [
    { label: "tokens of a new message, earlier turns left out, mean of 5 of 5 thread kinds", value: "52,420, last 52,600", color: "green" },
    { label: "DM comm thread: tokens of a new message, earlier turns left out", value: "41,000, last 48,000 (11-29)", color: "green" },
    { label: "work thread: tokens of a new message, earlier turns left out", value: "54,000, last 50,000 (11-29)", color: "green" },
    { label: "duty job: tokens of a new message, earlier turns left out", value: "72,000, last 70,000 (11-29)", color: "green" },
  ]);
  assert.deepEqual(parseLights({ lights: all }), all);

  const partly = lights([{ kind: "work", agent: "ag_7", tokens: tokens(53_000) }, { kind: "job", agent: "ag_8", error: "pi-host release-x exports no leanHistory" }, { kind: "room-comm", error: "no agent has a room comm thread with a request on this box" }], { picks: [] }, NOW);
  assert.deepEqual(partly.map(one => [one.color, one.value]), [["green", "54,000"], ["amber", "not measured"], ["amber", "not measured"], ["green", "54,000, first reading"]]);
  assert.equal(partly[0]!.label, "tokens of a new message, earlier turns left out, mean of 1 of 5 thread kinds");
  assert.deepEqual(lights([{ kind: "job", error: "broke" }], state, NOW).map(one => [one.color, one.value]), [["amber", "not measured"], ["amber", "not measured"]]);
  assert.ok(!JSON.stringify([all, partly]).includes('"red"'), "no light judges a number");
});

test("the state keeps the picks of 7 days and adds the run's", () => {
  const old: State = { picks: [{ at: NOW - AGAIN_MS, agent: "ag_1", kind: "work", tokens: 1 }, { at: NOW - AGAIN_MS + 1, agent: "ag_2", kind: "job", tokens: 2 }] };
  assert.deepEqual(nextState(old, NOW, [{ at: NOW, agent: "ag_3", kind: "work", tokens: 3 }]).picks.map(pick => pick.agent), ["ag_2", "ag_3"]);
});
