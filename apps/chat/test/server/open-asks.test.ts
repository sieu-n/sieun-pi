/**
 * The count of the owner's asks with no answer in their thread (`scripts/duties/open-asks.ts`, read by the duty helper `relay-posts.ts`),
 * on a data dir of its own that holds #vent-dev as it stood on the morning of 11-04: his p35 asked for an audit of every `.env` on 11-03, and the only
 * agent post in its thread, p36, was about the crawler's Scalar page. He asked "hello?" 26 days later.
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { AgentStore } from "../../server/agent-store.ts";
import { answeredElsewhere, ASK_AGE_MS, askLight, askPrompt, asksOf, ELSEWHERE_WINDOW_MS, judgeAsks, parseAsk, readAskFile, type AskJudge, type AskRow } from "../../scripts/duties/open-asks.ts";

const dir = mkdtempSync(join(tmpdir(), "apps-chat-open-asks-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const HOUR = 3600_000;
const ASKED = Date.UTC(2026, 10, 3, 9, 26);
const NOW = ASKED + ASK_AGE_MS + HOUR;

const delivered = (target: string) => ({ target, state: "delivered", attempts: 1, at: ASKED, requestId: `d:${target}`, submission: 1, thread: `c-${target}` });
const post = (roomId: string, seq: number, author: string, text: string, at: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ t: "post", post: { room: roomId, id: `p${seq}`, seq, author, text, images: [], mentions: [], at, hops: author === "owner" ? 0 : 1, requestId: `r-${roomId}-${seq}`, deliveries: author === "owner" ? [delivered("ag_vent")] : [], ...extra } })}\n`;
const room = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "channel", name: id.slice(3), purpose: "", createdAt: 0, archived: false, members: [{ agent: "ag_vent", wakeOn: "all", addedAt: 0 }], ...extra });

mkdirSync(join(dir, "rooms"));
writeFileSync(join(dir, "agents.json"), JSON.stringify({ v: 1, aliases: {}, agents: [
  { id: "ag_vent", slug: "vent", name: "vent", room: "dm_vent", workThread: "w-vent", host: "us-metal02", home: "/tmp", createdAt: 0, archived: false },
  { id: "ag_walk", slug: "walk", name: "walk", room: "dm_walk", workThread: "w-walk", host: "us-metal02", home: "/tmp", createdAt: 0, archived: false, test: true },
] }));
writeFileSync(join(dir, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [
  room("ch_vent-dev"), room("ch_walk", { test: true }), room("ch_old", { archived: true }),
  { id: "dm_vent", kind: "dm", agent: "ag_vent", createdAt: 0, archived: false },
] }));
const AUDIT = "audit every single `.env` whether they are free of secrets and all use vent as intended.";
const SCALAR = "Crawler's Scalar page is off on prod and staging since about 23:57 KST, while the API and its health check still answer normally.";
writeFileSync(join(dir, "rooms", "ch_vent-dev.jsonl"), [
  post("ch_vent-dev", 1, "owner", "is Vent up?", ASKED - 5 * HOUR),
  post("ch_vent-dev", 2, "ag_vent", "Yes, Vent answers on prod and staging.", ASKED - 5 * HOUR + 60_000, { threadRoot: "p1", answers: "p1" }),
  post("ch_vent-dev", 3, "owner", AUDIT, ASKED, { reactions: [{ emoji: "👀", by: "ag_vent", at: ASKED + 30_000 }] }),
  post("ch_vent-dev", 4, "ag_vent", SCALAR, ASKED + 6 * HOUR, { threadRoot: "p3" }),
  post("ch_vent-dev", 5, "owner", "thanks", ASKED + HOUR, { threadRoot: "p1" }),
  post("ch_vent-dev", 6, "owner", "too young to count", NOW - HOUR),
  post("ch_vent-dev", 7, "owner", "nobody got this one", ASKED, { deliveries: [] }),
  post("ch_vent-dev", 8, "owner", "a job typed this", ASKED, { testSend: { by: "job", reason: "walk" } }),
  post("ch_vent-dev", 9, "owner", "list the panels", ASKED - HOUR, { done: { done: true, at: ASKED } }),
  post("ch_vent-dev", 10, "ag_vent", "The 11-03 audit found no plaintext secret in any committed .env.", NOW + 25 * 24 * HOUR, { threadRoot: "p3", answers: "p3" }),
].join(""));
writeFileSync(join(dir, "rooms", "ch_walk.jsonl"), post("ch_walk", 1, "owner", AUDIT, ASKED));
writeFileSync(join(dir, "rooms", "ch_old.jsonl"), post("ch_old", 1, "owner", AUDIT, ASKED));
writeFileSync(join(dir, "rooms", "dm_vent.jsonl"), [
  `${JSON.stringify({ t: "post", post: { room: "dm_vent", id: "p1", seq: 1, author: "owner", text: "what runs on the box?", images: [], at: ASKED, requestId: "r-dm-1", delivery: delivered("ag_vent") } })}\n`,
  `${JSON.stringify({ t: "post", post: { room: "dm_vent", id: "p2", seq: 2, author: "ag_vent", text: "Vent, its console and Langfuse.", images: [], at: ASKED + 60_000, requestId: "r-dm-2" } })}\n`,
].join(""));

/** A model that calls an ask answered only when a later post names the audit's finding, as a careful reader would. */
const reader = (calls: string[]): AskJudge => async ({ prompt }) => {
  calls.push(/The post you judge, \[(p\d+)\]/.exec(prompt)![1]!);
  if (/The post you judge, \[p\d+\][^\n]*\nthanks/.test(prompt)) return "Nothing, he says thanks.\nNothing.\n-\nno_ask";
  if (prompt.includes(AUDIT)) return prompt.includes("audit found") ? "An .env audit.\nIts finding.\np10\nanswered" : "An .env audit.\nNothing: p4 is about the Scalar page.\n-\nopen";
  return "A question.\nIts answer.\np2\nanswered";
};

test("his posts past the age line that a real agent got are read with their thread, a thread he marked done included, and a young, undelivered, test or archived one is not", () => {
  const asks = asksOf(new AgentStore(dir), NOW);
  assert.deepEqual(asks.map(a => a.key), ["ch_vent-dev:p1", "ch_vent-dev:p9", "ch_vent-dev:p3", "dm_vent:p1", "ch_vent-dev:p5"]);
  const audit = asks.find(a => a.key === "ch_vent-dev:p3")!;
  assert.deepEqual(audit.after.map(p => p.id), ["p4"], "a post after now is left out, so a replay reads the room as it stood");
  assert.equal(audit.eyes, true);
  assert.deepEqual(asks.find(a => a.key === "ch_vent-dev:p1")!.elsewhere.map(p => p.id), ["p4"], "its agent's next posts in other threads are read too");
  assert.match(askPrompt(asks.find(a => a.key === "ch_vent-dev:p1")!), /in other threads of the room[^\n]*\n\n\[p4\] agent ag_vent/);
  assert.deepEqual(audit.to, ["ag_vent"]);
  assert.equal(audit.roomName, "#vent-dev");
  const prompt = askPrompt(audit, id => (id === "ag_vent" ? "vent" : id));
  assert.match(prompt, /Room: #vent-dev\. His post went to: vent\./);
  assert.match(prompt, /\[p4\] agent vent, 2026-11-03 15:26Z:\nCrawler's Scalar page is off/);
  assert.deepEqual(asks.find(a => a.key === "dm_vent:p1")!.after.map(p => p.id), ["p2"], "in a DM the next posts are its thread");
  assert.deepEqual(asksOf(new AgentStore(dir), NOW + 26 * 24 * HOUR).find(a => a.key === "ch_vent-dev:p3")!.after.map(p => p.id), ["p4", "p10"]);
  assert.deepEqual(asksOf(new AgentStore(dir), NOW, { rooms: ["dm_vent"] }).map(a => a.key), ["dm_vent:p1"]);
});

test("a model reply reads as a verdict only when its last line is one of the four words", () => {
  assert.deepEqual(parseAsk("An .env audit.\nNothing on it.\n-\nopen"), { verdict: "open", why: "An .env audit. Nothing on it." });
  assert.deepEqual(parseAsk("Line 1: Whether Vent is up.\nLine 2: p3 says yes.\nLine 3: p3\nLine 4: Answered."), { verdict: "answered", by: "p3", why: "Whether Vent is up. p3 says yes." });
  assert.equal(parseAsk("open\nI think it is open, he asked for an audit"), null);
});

test("p35 reads open on the 11-04 state, each ask costs one call, and a later run calls the model only for an open ask whose thread changed", async () => {
  const file = join(dir, "verdicts.json");
  const calls: string[] = [];
  const store = new AgentStore(dir);
  const first = await judgeAsks(asksOf(store, NOW), file, reader(calls), { deadline: Date.now() + 60_000 });
  assert.equal(first.called, 6, "one call per ask, and a second for the one that read open");
  assert.equal(first.rows["ch_vent-dev:p3"]!.verdict, "open");
  assert.equal(first.rows["ch_vent-dev:p5"]!.verdict, "no_ask");
  assert.equal(first.rows["ch_vent-dev:p1"]!.verdict, "answered");
  assert.deepEqual(first.unsorted, []);

  calls.length = 0;
  const second = await judgeAsks(asksOf(store, NOW + HOUR), file, reader(calls), { deadline: Date.now() + 60_000 });
  assert.deepEqual(calls, [], "the same thread text is read once");
  assert.equal(second.rows["ch_vent-dev:p3"]!.verdict, "open");

  const third = await judgeAsks(asksOf(store, NOW + 26 * 24 * HOUR), file, reader(calls), { deadline: Date.now() + 60_000 });
  assert.deepEqual(calls.sort(), ["p3", "p6"], "the answer in its thread has the open ask read again, and p6 crossed the age line");
  assert.deepEqual([third.rows["ch_vent-dev:p3"]!.verdict, third.rows["ch_vent-dev:p3"]!.by], ["answered", "p10"]);
});

test("an open verdict that a second read does not repeat is not open", async () => {
  let reads = 0;
  const wavering: AskJudge = async ({ prompt }) => (prompt.includes(AUDIT) && reads++ === 0 ? "An audit.\nNothing.\n-\nopen" : "An audit.\nIts finding.\np4\nanswered");
  const run = await judgeAsks(asksOf(new AgentStore(dir), NOW, { rooms: ["ch_vent-dev"] }).filter(a => a.post.id === "p3"), join(dir, "waver.json"), wavering, { deadline: Date.now() + 60_000 });
  assert.deepEqual([run.called, run.rows["ch_vent-dev:p3"]!.verdict], [2, "answered"]);
});

test("an ask whose answering post sits in another thread of the room counts as answered elsewhere, inside the window", () => {
  const asks = asksOf(new AgentStore(dir), NOW);
  const row = (by: string): AskRow => ({ verdict: "answered", by, why: "", seen: "", at: NOW });
  const inThread = answeredElsewhere(asks, { "ch_vent-dev:p1": row("p2"), "dm_vent:p1": row("p2") }, NOW);
  assert.deepEqual([inThread.found.length, inThread.read], [0, 2], "an answer in the ask's own thread, and any answer in a DM, is in place");
  const other = answeredElsewhere(asks, { "ch_vent-dev:p1": row("p4"), "ch_vent-dev:p3": { ...row("p4"), verdict: "open" } }, NOW);
  assert.deepEqual(other.found.map(f => [f.ask.key, f.by.id, f.by.threadRoot]), [["ch_vent-dev:p1", "p4", "p3"]]);
  assert.equal(other.read, 1);
  assert.deepEqual(answeredElsewhere(asks, { "ch_vent-dev:p1": row("p4") }, NOW + ELSEWHERE_WINDOW_MS), { found: [], read: 0 }, "an ask older than the window is not read again");
});

test("a hand row is never overwritten, a failed call and a passed deadline leave an ask unsorted, and a wrong file shape fails", async () => {
  const file = join(dir, "hand.json");
  const store = new AgentStore(dir);
  writeFileSync(file, JSON.stringify({ v: 1, asks: { "ch_vent-dev:p3": { verdict: "withdrawn", why: "He moved the audit to another room.", seen: "", at: 1, hand: true } } }));
  const calls: string[] = [];
  const failing: AskJudge = async input => { if (input.prompt.includes("what runs on the box")) throw new Error("no account"); return reader(calls)(input, 0); };
  const run = await judgeAsks(asksOf(store, NOW), file, failing, { deadline: Date.now() + 60_000 });
  assert.equal(run.rows["ch_vent-dev:p3"]!.verdict, "withdrawn");
  assert.ok(!calls.includes("p3"));
  assert.deepEqual(run.unsorted.map(a => a.key), ["dm_vent:p1"]);
  assert.match(run.errors[0]!, /dm_vent:p1: no account/);
  assert.equal(readAskFile(file).asks["ch_vent-dev:p3"]!.hand, true);

  const late = await judgeAsks(asksOf(store, NOW), join(dir, "late.json"), reader(calls), { deadline: Date.now() - 1 });
  assert.equal(late.called, 0);
  assert.equal(late.unsorted.length, 5);

  writeFileSync(join(dir, "bad.json"), JSON.stringify({ asks: [] }));
  assert.throws(() => readAskFile(join(dir, "bad.json")), /is no ask verdict file/);
});

test("the helper counts the open asks as asks_unanswered_30d, names room, post and agent, and reads the count not measured with no verdict", async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      void reader(seen)(JSON.parse(body) as { system: string; prompt: string }, 0).then(text => response.end(JSON.stringify({ text })));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  after(() => server.close());
  const script = join(import.meta.dirname, "../../scripts/duties/relay-posts.ts");
  const run = async (name: string, flags: string[]) => {
    const out = join(dir, `${name}.json`);
    await promisify(execFile)(process.execPath, ["--import", "tsx", script, "--data-dir", dir, "--now", new Date(NOW).toISOString(), ...flags], { env: { ...process.env, OUTPUT_FILE: out } });
    return JSON.parse(readFileSync(out, "utf8")) as { n: Record<string, number>; metrics: Record<string, number>; lights: { label: string; value: number | string; target: string; color: string }[]; flagged: { kind: string; sig: string; room?: string; post?: string; agents?: string[]; excerpt: string }[] };
  };

  assert.deepEqual([askLight(1, 4, 0).color, askLight(0, 4, 0).color, askLight(0, 4, 2).color, askLight(0, 0, 4).value], ["red", "green", "amber", "not measured"]);
  const blind = await run("blind", ["--verdicts", join(dir, "blind-verdicts.json")]);
  assert.equal(blind.n.asks_unanswered_30d, 0, "a data dir of its own has no model server, so no ask has a verdict and the count is not measured");
  assert.equal(blind.metrics.asks_unsorted, 5);
  assert.ok(blind.flagged.some(f => f.kind === "ask_unsorted" && /5 of his 5 posts got no verdict/.test(f.excerpt)));

  const output = await run("judged", ["--verdicts", join(dir, "run-verdicts.json"), "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`]);
  assert.equal(output.metrics.asks_unanswered_30d, 1);
  assert.deepEqual(output.lights.map(l => [l.value, l.target, l.color]), [
    [0, "at most 0", "green"], ["4: 4 silent, account waits not measured, 0 no agent heard in 14 days", "at most 0", "red"], [1, "at most 0", "red"], [0, "at most 0", "green"],
  ]);
  assert.equal(output.lights[3]!.label, "his asks answered in another thread, 48 h");
  assert.equal(output.n.answers_elsewhere_48h, 3, "the asks of the window that name their answering post");
  assert.deepEqual(blind.lights[3]!.value, "not measured");
  assert.deepEqual(blind.lights[2], { label: "His asks of 30 days, over 12 h old, with no answer in their room", value: "not measured", target: "at most 0", color: "amber" });
  assert.equal(output.n.asks_unanswered_30d, 5);
  assert.equal(output.metrics.asks_unsorted, 0);
  const mine = output.flagged.filter(f => f.kind === "ask_unanswered");
  assert.deepEqual(mine.map(f => [f.sig, f.room, f.post, f.agents]), [["ch_vent-dev:p3:ask", "ch_vent-dev", "p3", ["ag_vent"]]]);
  assert.match(mine[0]!.excerpt, /^#vent-dev p3 to vent, 0\.5 days old, still 👀: audit every single `\.env`/);
});
