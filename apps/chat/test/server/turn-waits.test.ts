/**
 * Which turns wait for a model account (server/turn-waits.ts), and what a room's header and its watchers get of it.
 * On 11-30 API portal's comm and work threads slept on pi-pool's account slot from 05:08 KST, the owner's p151 to p163 in
 * #1128-api-portal-v2-dev got no reply for 55 to 75 minutes, and the page said nothing of it.
 * 1. A thread's file says its own turn waits while a foreground task of it sleeps on `pi-pool-slot`, since that task's start: no place in
 *    the turn queue, no retry's backoff and no finished task reads as one, and a file that cannot be read is never "no wait".
 * 2. A thread is read only while it sleeps, once per changed row, and a wait holds across the moment the turn asks the pool again. A
 *    server starts with the waits the one before it knew, so a room keeps its line across a release's hand-over.
 * 3. A DM's and a channel's header name who waits and since when, the room's watchers hear each change, and it ends when the turn starts.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/turn-waits.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import type { ConversationHeader, LiveEvent, WaitingAgent } from "../../web/src/lib/api/types.ts";
import type { DurableThread } from "../../server/host/types.ts";
import { threadFileWait, TurnWaits, type KeptWaits, type WaitRead } from "../../server/turn-waits.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

const SINCE = Date.parse("2026-11-29T20:08:00Z");
type Task = { conversation?: number; status?: string; background?: boolean; handle?: string; phase?: string; startedAt?: number };

/** A thread file with pi-durable's tasks table and `tasks` in it, each a generation task as pi-host writes one (read from live files on 11-30). */
function threadFile(dir: string, thread: string, tasks: readonly Task[]): void {
  const db = new DatabaseSync(join(dir, `${thread}.sqlite`));
  db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT, abort_requested INTEGER, background INTEGER, record TEXT)");
  const add = db.prepare("INSERT INTO tasks (conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, 0, ?, ?)");
  for (const task of tasks) {
    const status = task.status ?? "sleeping";
    const handle = task.handle === undefined ? {} : { handle: { provider: "anthropic", id: task.handle, pollAfterMs: 30_000, data: { message: "waiting for an account slot" } } };
    add.run(task.conversation ?? 1, '"pi.generation"', status, task.background ? 1 : 0, JSON.stringify({
      kind: "pi.generation", background: task.background ?? false, state: { status, checkpoint: { phase: task.phase ?? "poll", attempt: 1, ...handle } }, startedAt: task.startedAt ?? SINCE,
    }));
  }
  db.close();
}

describe("a thread file says whether its own turn waits for a model account", () => {
  let dir: string;
  let read: WaitRead;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "turn-waits-"));
    read = threadFileWait(dir);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("a turn asleep on pi-pool's account slot waits since its task started, also in the moment it asks the pool again", () => {
    threadFile(dir, "asleep", [{ handle: "pi-pool-slot" }]);
    threadFile(dir, "asking", [{ handle: "pi-pool-slot", status: "running" }]);
    assert.deepEqual(read("asleep"), { for: "account", since: SINCE });
    assert.deepEqual(read("asking"), { for: "account", since: SINCE });
  });

  test("a place in the turn queue, a retry's backoff, a model call and a finished wait are no account wait", () => {
    threadFile(dir, "queued", [{ handle: "pi-pool-turn" }]);
    threadFile(dir, "retrying", [{ phase: "retry" }]);
    threadFile(dir, "working", [{ phase: "request", status: "running" }]);
    threadFile(dir, "done", [{ handle: "pi-pool-slot", status: "completed" }]);
    threadFile(dir, "idle", []);
    for (const thread of ["queued", "retrying", "working", "done", "idle"]) assert.equal(read(thread), null, thread);
  });

  test("only the thread's own turn counts: a job's wait and a background task's are not the thread's", () => {
    threadFile(dir, "job-waits", [{ handle: "pi-pool-slot", conversation: 14 }, { handle: "pi-pool-slot", background: true }]);
    assert.equal(read("job-waits"), null);
  });

  test("a thread on another box has no file here and reads as no wait; a file that cannot be read is no answer", () => {
    assert.equal(read("on-the-mac"), null);
    writeFileSync(join(dir, "broken.sqlite"), "not a database");
    assert.equal(read("broken"), undefined);
  });
});

describe("a thread is read while it sleeps, once per changed row", () => {
  const row = (id: string, status: DurableThread["status"], updatedAt = 1): DurableThread =>
    ({ id, name: id, provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", cwd: "/", createdAt: 0, updatedAt, failed: false, archived: false, preview: "", children: 0, status });
  const wait = { for: "account" as const, since: SINCE };

  test("an idle or running thread is never read, and a sleeping one is read once until its row changes", () => {
    const reads: string[] = [];
    const waits = new TurnWaits(thread => (reads.push(thread), thread === "a" ? wait : null));
    const a = row("a", "sleeping");
    const wake = row("wake", "sleeping");
    const rows = [a, wake, row("idle", "idle"), row("busy", "running")];
    assert.deepEqual(waits.follow(rows), ["a"]);
    assert.deepEqual(reads, ["a", "wake"]);
    assert.deepEqual(waits.of("a"), wait);
    assert.equal(waits.of("wake"), undefined, "a thread that sleeps until a wake does not wait for an account");
    assert.deepEqual(waits.follow(rows), []);
    assert.deepEqual(reads, ["a", "wake"], "the same rows are not read again");
    assert.deepEqual(waits.follow([row("a", "sleeping", 2), wake]), []);
    assert.deepEqual(reads, ["a", "wake", "a"], "the row pi-host moved at the turn's next ask is read again");
  });

  test("a wait holds while its turn asks the pool again, and ends at the first read after the turn starts", () => {
    let waiting = true;
    const waits = new TurnWaits(() => (waiting ? wait : null));
    assert.deepEqual(waits.follow([row("a", "sleeping")]), ["a"]);
    const asking = row("a", "running", 2);
    assert.deepEqual(waits.follow([asking]), []);
    assert.deepEqual(waits.of("a"), wait);
    waiting = false;
    assert.deepEqual(waits.follow([asking]), ["a"], "the same running row is read again while a wait is known");
    assert.equal(waits.of("a"), undefined);
  });

  test("a read that failed keeps the last answer, and a thread that left the list ends its wait", () => {
    let answer: ReturnType<WaitRead> = wait;
    const waits = new TurnWaits(() => answer);
    waits.follow([row("a", "sleeping")]);
    answer = undefined;
    assert.deepEqual(waits.follow([row("a", "sleeping", 2)]), []);
    assert.deepEqual(waits.of("a"), wait);
    assert.deepEqual(waits.follow([]), ["a"]);
    assert.equal(waits.of("a"), undefined);
  });

  test("a server starts with the waits the one before it kept, and its first list read confirms or ends each (hand-over at 19:03:57Z on 11-30)", () => {
    const saved: KeptWaits[] = [];
    const first = new TurnWaits(() => wait, [], waits => saved.push(waits));
    first.follow([row("a", "sleeping"), row("b", "sleeping")]);
    assert.deepEqual(saved, [[["a", wait], ["b", wait]]], "each change is kept");
    const reads: string[] = [];
    const next = new TurnWaits(thread => (reads.push(thread), thread === "a" ? wait : null), saved.at(-1)!, waits => saved.push(waits));
    assert.deepEqual(next.of("a"), wait, "known before the first list read");
    assert.deepEqual(next.of("b"), wait);
    // a still sleeps on the slot; b's turn started while no server looked, and its row reads idle by now.
    assert.deepEqual(next.follow([row("a", "sleeping"), row("b", "idle")]), ["b"]);
    assert.deepEqual(reads, ["a", "b"]);
    assert.deepEqual(next.of("a"), wait);
    assert.equal(next.of("b"), undefined);
    assert.deepEqual(saved.at(-1), [["a", wait]]);
  });

  test("a thread's status event that says working or idle ends a known wait at once when its file holds none (8.4 s after Stop on live, 11-30)", () => {
    let waiting = true;
    const reads: string[] = [];
    const saved: KeptWaits[] = [];
    const waits = new TurnWaits(thread => (reads.push(thread), waiting ? wait : null), [], kept => saved.push(kept));
    const sleeping = row("a", "sleeping");
    waits.follow([sleeping]);
    assert.equal(waits.recheck("other"), false);
    assert.deepEqual(reads, ["a"], "a thread with no known wait is not read");
    assert.equal(waits.recheck("a"), false, "the status event of the turn's next ask: its file still holds the wait");
    assert.deepEqual(waits.of("a"), wait);
    waiting = false;
    assert.equal(waits.recheck("a"), true);
    assert.equal(waits.of("a"), undefined);
    assert.deepEqual(saved.at(-1), []);
    assert.deepEqual(waits.follow([row("a", "idle", 2)]), [], "the list read that follows finds nothing new");
  });

  test("a wait from before this server started is read at its first thread list read, with its own start", () => {
    const dir = mkdtempSync(join(tmpdir(), "turn-waits-"));
    try {
      threadFile(dir, "portal-comm", [{ handle: "pi-pool-slot" }]);
      const waits = new TurnWaits(threadFileWait(dir));
      assert.deepEqual(waits.follow([row("portal-comm", "sleeping")]), ["portal-comm"]);
      assert.deepEqual(waits.of("portal-comm"), { for: "account", since: SINCE });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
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
