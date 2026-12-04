/**
 * A hello's conversation list holds every DM, channel, Solo room and root chat, and of the job rows only those the job window keeps: a run
 * that is not idle, an idle job changed in the last 72 h, or a row he starred or that reads unread (server/hello-lists.ts
 * `helloConversations`). On 12-05 the live list held 13,786 rows in 4.9 MB of JSON, and 7,420 of its 13,676 job rows had not changed in
 * 72 h. A page reads an older row by id (`GET /api/conversations?id=`), and a job that changes comes back as a `conversation` event.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/hello-conversation-window.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { helloConversations, JOB_HELLO_WINDOW_MS } from "../../server/hello-lists.ts";
import { untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, ConversationSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
});
after(async () => {
  await s.close();
});

/** The conversations of a socket's first hello, once its `list_part` messages came. */
async function helloConversationsOf(socket: LiveClient): Promise<ConversationSummary[]> {
  const hello = await socket.waitFor((event): event is Extract<LiveEvent, { type: "hello" }> => event.type === "hello");
  if (hello.parts) await until(async () => socket.events.filter(event => event.type === "list_part").length, n => n >= hello.parts!);
  const parts = socket.events.filter((event): event is Extract<LiveEvent, { type: "list_part" }> => event.type === "list_part");
  return untimed("conversations", [...hello.conversations, ...parts.flatMap(part => part.conversations)], hello.times);
}

test("the window keeps every room and root chat, and of the job rows the runs, the recent ones and the starred or unread ones", () => {
  const now = 1_800_000_000_000;
  const old = JOB_HELLO_WINDOW_MS + 1;
  const row = (id: string, kind: ConversationSummary["kind"], status: ConversationSummary["status"], age: number, more: Partial<ConversationSummary> = {}) =>
    ({ id, kind, status, lastActivityAt: now - age, unread: 0, hasNew: false, ...more } as ConversationSummary);
  const kept = helloConversations([
    row("dm", "dm", "idle", 9 * old), row("channel", "channel", "idle", 9 * old), row("solo", "solo", "idle", 9 * old),
    row("new job", "job", "idle", 1000), row("old job", "job", "idle", old), row("old run", "job", "working", 9 * old),
    row("old wait", "job", "sleeping", 9 * old), row("old fail", "job", "failed", 9 * old),
    row("old unread", "job", "idle", old, { unread: 1 }), row("old new", "job", "idle", old, { hasNew: true }), row("old star", "job", "idle", old, { starred: true }),
  ], JOB_HELLO_WINDOW_MS, now);
  assert.deepEqual(kept.map(c => c.id), ["dm", "channel", "solo", "new job", "old run", "old wait", "old fail", "old unread", "old new", "old star"]);
});

test("a hello leaves idle job rows past the window out and keeps every other row, and the page reads a left-out row by id", async () => {
  s.app.helloJobWindowMs = 1;
  try {
    const all = await s.get<ConversationSummary[]>("/api/conversations?archived=1");
    const idle = all.find(c => c.kind === "job" && c.status === "idle" && !c.archived);
    assert.ok(idle, "the fixture has an idle job row");
    assert.ok(all.some(c => c.kind !== "job"), "the fixture has rooms");
    const socket = await s.live();
    const listed = await helloConversationsOf(socket);
    socket.close();
    const want = all.filter(c => c.kind !== "job" || c.status !== "idle" || c.unread > 0 || c.hasNew || c.starred).map(c => c.id).sort();
    assert.deepEqual(listed.map(c => c.id).sort(), want, "the hello lists the rooms and the job rows that run");
    assert.ok(!listed.some(c => c.id === idle.id), "the idle job row is left out");

    assert.deepEqual(await s.get(`/api/conversations?id=${encodeURIComponent(idle.id)}`), [idle]);
    assert.deepEqual(await s.get("/api/conversations?id=no-such-thread"), []);
    const room = all.find(c => c.kind === "channel" && !c.archived)!;
    assert.deepEqual(await s.get(`/api/conversations?id=${encodeURIComponent(room.id)}`), [room]);
  } finally {
    s.app.helloJobWindowMs = JOB_HELLO_WINDOW_MS;
  }
});

test("an older job row that changes comes back as a conversation event and stays in the next hello", async () => {
  const vent = (await s.get<AgentSummary[]>("/api/agents")).find(agent => agent.name === "Vent")!;
  const made = await s.send<AgentSummary>("POST", "/api/agents", { kind: "job", parent: vent.id, name: "older conversation" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const job = made.body;
  s.app.helloJobWindowMs = 1;
  try {
    const socket = await s.live();
    assert.ok(!(await helloConversationsOf(socket)).some(row => row.id === job.id), "the hello leaves the older job's row out");
    assert.equal((await s.get<ConversationSummary[]>(`/api/conversations?id=${encodeURIComponent(job.id)}`))[0]?.name, "older conversation");

    const sent = await s.send("POST", `/api/c/${encodeURIComponent(job.id)}/send`, { text: "check the relay", requestId: crypto.randomUUID() });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const back = await socket.waitFor((event): event is Extract<LiveEvent, { type: "conversation" }> => event.type === "conversation" && event.conversation.id === job.id);
    assert.equal(back.conversation.name, "older conversation");
    socket.close();
    await until(async () => (await s.get<ConversationSummary[]>(`/api/conversations?id=${encodeURIComponent(job.id)}`))[0]?.status, status => status === "idle");
    s.app.helloJobWindowMs = 600_000;
    const again = await s.live();
    const listed = await helloConversationsOf(again);
    again.close();
    assert.ok(listed.some(row => row.id === job.id), "the next hello lists the job row that changed");
  } finally {
    s.app.helloJobWindowMs = JOB_HELLO_WINDOW_MS;
    await s.send("PATCH", `/api/c/${encodeURIComponent(job.id)}`, { archived: true });
  }
});
