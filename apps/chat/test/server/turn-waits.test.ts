/**
 * Which turns wait for a model account (server/turn-waits.ts), and what a room's header and its watchers get of it.
 * On 11-30 API portal's comm and work threads slept on pi-pool's account slot from 05:08 KST, the owner's p151 to p163 in
 * #1128-api-portal-v2-dev got no reply for 55 to 75 minutes, and the page said nothing of it.
 * 1. A thread's own turn waits while its listed row sleeps and carries `accountWaitSince`, which the box's pi-host reads from the thread's
 *    file (packages/pi-host/test/durable/account-wait.test.ts covers that read). A server starts with the waits the one before it knew, so
 *    a room keeps its line across a release's hand-over.
 * 2. A DM's and a channel's header name who waits and since when, the room's watchers hear each change, and it ends when the turn starts.
 * 3. A thread on the Mac shows its wait the same way: its rows come through the box's relay (test/server/turn-waits-boxes.test.ts).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/turn-waits.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ConversationHeader, LiveEvent, WaitingAgent } from "../../web/src/lib/api/types.ts";
import type { DurableThread } from "../../server/host/types.ts";
import { waitingPlace } from "../../server/queue.ts";
import { rowWait, TurnWaits, type KeptWaits } from "../../server/turn-waits.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

const SINCE = Date.parse("2026-11-29T20:08:00Z");

describe("a thread's own turn waits while its listed row sleeps with an account wait", () => {
  const row = (id: string, status: DurableThread["status"], accountWaitSince?: number): DurableThread =>
    ({ id, name: id, provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", cwd: "/", createdAt: 0, updatedAt: 1, failed: false, archived: false, preview: "", children: 0, status,
      ...(accountWaitSince === undefined ? {} : { accountWaitSince }) });
  const wait = { for: "account" as const, since: SINCE };

  test("only a sleeping row with accountWaitSince waits: a job's wake, a run and a status event that says running are none", () => {
    assert.deepEqual(rowWait(row("a", "sleeping", SINCE)), wait);
    assert.equal(rowWait(row("wake", "sleeping")), undefined, "a thread that sleeps until a wake does not wait for an account");
    assert.equal(rowWait(row("heard", "running", SINCE)), undefined, "a row whose status event said running since the list read");
    assert.equal(rowWait(row("idle", "idle")), undefined);
  });

  test("follow answers the threads whose wait began, moved or ended, and a thread that left the list ends its wait", () => {
    const waits = new TurnWaits();
    assert.deepEqual(waits.follow([row("a", "sleeping", SINCE), row("wake", "sleeping"), row("busy", "running")]), ["a"]);
    assert.deepEqual(waits.of("a"), wait);
    assert.deepEqual(waits.follow([row("a", "sleeping", SINCE)]), [], "the same wait is no change");
    assert.deepEqual(waits.follow([row("a", "sleeping", SINCE + 60_000)]), ["a"], "a new wait of the same thread moves its start");
    assert.deepEqual(waits.follow([row("a", "running")]), ["a"]);
    assert.equal(waits.of("a"), undefined);
    waits.follow([row("a", "sleeping", SINCE)]);
    assert.deepEqual(waits.follow([]), ["a"]);
    assert.equal(waits.of("a"), undefined);
  });

  test("a server starts with the waits the one before it kept, and its first list read confirms or ends each (hand-over at 19:03:57Z on 11-30)", () => {
    const saved: KeptWaits[] = [];
    const first = new TurnWaits([], waits => saved.push(waits));
    first.follow([row("a", "sleeping", SINCE), row("b", "sleeping", SINCE)]);
    assert.deepEqual(saved, [[["a", wait], ["b", wait]]], "each change is kept");
    const next = new TurnWaits(saved.at(-1)!, waits => saved.push(waits));
    assert.deepEqual(next.of("a"), wait, "known before the first list read");
    assert.deepEqual(next.of("b"), wait);
    // a still sleeps on the slot; b's turn started while no server looked, and its row reads idle by now.
    assert.deepEqual(next.follow([row("a", "sleeping", SINCE), row("b", "idle")]), ["b"]);
    assert.deepEqual(next.of("a"), wait);
    assert.equal(next.of("b"), undefined);
    assert.deepEqual(saved.at(-1), [["a", wait]]);
  });

  test("a thread's status event that says working or idle ends a known wait at once (8.4 s after Stop on live, 11-30)", () => {
    const saved: KeptWaits[] = [];
    const waits = new TurnWaits([], kept => saved.push(kept));
    waits.follow([row("a", "sleeping", SINCE)]);
    assert.equal(waits.ended("other"), false);
    assert.equal(waits.ended("a"), true);
    assert.equal(waits.of("a"), undefined);
    assert.deepEqual(saved.at(-1), []);
    assert.deepEqual(waits.follow([row("a", "idle")]), [], "the list read that follows finds nothing new");
  });
});

test("the server sends a page only a queued place: an owner mark the run has not taken is none (12-01 18:43 KST, a Mac test agent's DM)", () => {
  assert.equal(waitingPlace({ state: "marked" }), undefined);
  assert.deepEqual(waitingPlace({ state: "queued", position: 1, total: 2 }), { state: "queued", position: 1, total: 2 });
  assert.equal(waitingPlace({ state: "working", kind: "owner" }), undefined);
});

describe("a room names who waits for a model account", () => {
  let s: Running;
  let live: LiveClient;
  const waitsOf = async (room: string): Promise<WaitingAgent[]> => (await s.get<ConversationHeader>(`/api/c/${room}`)).waits ?? [];
  const heard = (room: string) => live.events.filter((e): e is Extract<LiveEvent, { type: "waits" }> => e.type === "waits" && e.conversation === room);
  before(async () => {
    s = await start({ wordMs: 5 });
    live = await s.live();
  });
  after(async () => {
    live.close();
    await s.close();
  });

  test("a channel's header and its watchers get the member whose comm turn waits, since when, until the turn starts", async () => {
    const agent = (await s.send("POST", "/api/agents", { kind: "chat", name: "portal waits", test: true })).body as { id: string; room: string };
    const room = (await s.send("POST", "/api/rooms", { kind: "channel", name: "wait-line", members: [agent.id], test: true })).body as { id: string };
    live.watch(room.id);
    await live.waitFor(e => e.type === "waits" && e.conversation === room.id);
    assert.deepEqual(heard(room.id).at(-1)!.waits, [], "a watch starts with who waits now");
    const sentAt = Date.now();
    assert.equal((await s.send("POST", `/api/c/${room.id}/send`, { text: "account wait 12 min done?", requestId: "wait-line-1" })).status, 200);
    const waits = await until(() => waitsOf(room.id), list => list.length > 0, 8_000);
    assert.equal(waits.length, 1);
    assert.equal(waits[0]!.agent, agent.id);
    assert.equal(waits[0]!.name, "portal waits");
    assert.equal(waits[0]!.for, "account");
    assert.ok(Math.abs(sentAt - 12 * 60_000 - waits[0]!.since) < 5_000, `since 12 minutes before the send: ${sentAt - waits[0]!.since} ms`);
    await until(async () => heard(room.id), list => list.at(-1)!.waits.length === 1, 4_000);
    const kept = await until(async () => s.app.store.cache<{ waits: KeptWaits }>("turn-waits", { waits: [] }).waits, list => list.length === 1, 4_000);
    assert.equal(kept[0]![1].since, waits[0]!.since, "the server keeps the wait for the one that starts after it");
    // The fixture's wait ends after 4 s and the turn starts.
    await until(() => waitsOf(room.id), list => list.length === 0, 10_000);
    await until(async () => heard(room.id), list => list.at(-1)!.waits.length === 0, 4_000);
    assert.equal((await s.get<ConversationHeader>(`/api/c/${agent.room}`)).waits, undefined, "the agent's DM turn did not wait");
  });

  test("a DM's header names its agent while the DM's turn waits, and a place in the turn queue is no account wait", async () => {
    const agent = (await s.send("POST", "/api/agents", { kind: "chat", name: "dm waits", test: true })).body as { id: string; room: string };
    assert.equal((await s.send("POST", `/api/c/${agent.room}/send`, { text: "account wait long", requestId: "wait-line-2" })).status, 200);
    const waits = await until(() => waitsOf(agent.room), list => list.length > 0, 8_000);
    assert.deepEqual(waits.map(w => [w.agent, w.for]), [[agent.id, "account"]]);
    assert.equal((await s.send("POST", `/api/c/${agent.room}/abort`)).status, 200);
    await until(() => waitsOf(agent.room), list => list.length === 0, 8_000);

    const queued = (await s.send("POST", "/api/agents", { kind: "chat", name: "dm queued", test: true })).body as { id: string; room: string };
    assert.equal((await s.send("POST", `/api/c/${queued.room}/send`, { text: "queue long", requestId: "wait-line-3" })).status, 200);
    await until(() => s.get<ConversationHeader>(`/api/c/${queued.room}`), header => header.queue?.state === "queued", 8_000);
    await new Promise(resolve => setTimeout(resolve, 2_500));
    assert.equal((await s.get<ConversationHeader>(`/api/c/${queued.room}`)).waits, undefined);
    await s.send("POST", `/api/c/${queued.room}/abort`);
  });
});
