/**
 * The chat drops a walk's test agent archived with no change in 6 h for good (spent-tests.ts): its record, aliases, DM room, test rooms,
 * posts, feed marks, read marks, agent refs and host routes. Its threads stay out of the thread list, the agents list and search across a
 * restart, and a test agent archived later and every real agent stay whole. On 11-30 2,363 of the 2,393 agent records were archived test
 * agents, and every start read them all.
 * Run: TMPDIR=/tmp/<short> node apps/chat/scripts/spec-clean.mjs -- node --import tsx --test --test-force-exit --test-isolation=none test/server/spent-tests.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentSummary, Room } from "../../web/src/lib/api/types.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import type { DurableThread } from "../../server/host/types.ts";
import { DROP_TEST_MS } from "../../server/spent-tests.ts";
import { SPENT_TEST_MS } from "../../server/threads.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string };

/** Makes the host answer every thread in `aged` as last changed over 72 h ago, and every thread in `younger` 7 h ago. */
function ageThreads(host: FixtureHost, aged: Set<string>, younger: Set<string>): void {
  const read = host.threads.bind(host);
  const old = Date.now() - DROP_TEST_MS - 60_000;
  const seven = Date.now() - SPENT_TEST_MS - 3_600_000;
  host.threads = async opts => (await read(opts)).map(t => (aged.has(t.id) ? { ...t, updatedAt: old } : younger.has(t.id) ? { ...t, updatedAt: seven } : t));
}

/** Every agent and job id the agents list and the job list name, archived and test ones too. */
function listed(s: Running): Set<string> {
  return new Set([...s.app.threads.agents({ archived: true, test: true }), ...s.app.threads.jobList({ archived: true })].map(a => a.id));
}

test("a spent test agent is dropped with its rooms, posts, marks and refs, stays out of every list after a restart, and the rest stays", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "spent-tests-"));
  const host = new FixtureHost();
  host.wordMs = 0;
  seedFixture(host, dataDir);
  const aged = new Set<string>();
  const younger = new Set<string>();
  ageThreads(host, aged, younger);
  let s = await start({ dataDir, host });
  try {
    const make = async (name: string, testAgent: boolean) =>
      (await s.send<Made>("POST", "/api/agents", { name, ...(testAgent ? { test: true } : {}) })).body;
    const spent = await make("spent probe", true);
    const fresh = await make("fresh probe", true);
    const real = await make("real probe", false);
    const graded = await make("graded probe", true);
    const job = await s.app.threads.create({ name: "spent probe job" });
    s.app.agents.alias(job.id, spent.id);
    const channel = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "spent-probe-room", members: [spent.id], test: true })).body.id;
    const shared = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "spent-probe-shared", members: [spent.id, fresh.id], test: true })).body.id;
    assert.equal((await s.send("POST", `/api/c/${channel}/send`, { text: "a walk's post", requestId: "spent-probe-1" })).status < 300, true);
    const record = s.app.agents.record(spent.id)!;
    s.app.store.state.reads[record.room] = { at: Date.now(), seq: 0 };
    s.app.store.state.reads[channel] = { at: Date.now(), seq: 0 };
    for (const made of [spent, fresh, real, graded]) assert.equal((await s.send("PATCH", `/api/c/${made.thread}`, { archived: true })).status, 200);
    await until(async () => s.app.agents.record(fresh.id)?.archived && s.app.agents.record(spent.id)?.archived, Boolean);
    await s.app.ensureComms();
    for (const id of [spent.thread, job.id, real.thread, ...Object.values(s.app.agents.record(spent.id)!.comm ?? {})]) aged.add(id);
    for (const id of [graded.thread, ...Object.values(s.app.agents.record(graded.id)!.comm ?? {})]) younger.add(id);
    // A read that began before the age change answers the poll it is in, so a second one reads the aged rows.
    await s.app.threads.poll();
    await s.app.threads.poll();
    assert.equal(s.app.threads.spentThreads.has(spent.thread), true, "the list read leaves the spent agent's work thread out");
    assert.equal(s.app.threads.spentThreads.has(graded.thread), true, "a test agent archived 7 h ago leaves the thread list too");
    const refs = (s.app.agents as unknown as { refs: Map<string, unknown> }).refs;
    await until(async () => refs.has(spent.thread), Boolean);

    assert.equal(await s.app.spentTests.run(), 1);
    const store = s.app.agentStore;
    assert.equal(s.app.agents.record(spent.id), undefined, "the record is gone");
    assert.deepEqual(Object.entries(store.agents.aliases).filter(([, id]) => id === spent.id), [], "its aliases are gone");
    const rooms = new Set(store.rooms.rooms.map(r => r.id));
    assert.equal(rooms.has(record.room), false, "its DM room is gone");
    assert.equal(rooms.has(channel), false, "its test room is gone");
    assert.equal(rooms.has(shared), true, "a test room with a member left stays");
    assert.deepEqual(store.postsOf(channel), [], "the test room's posts are gone");
    assert.equal(store.rooms.feed[spent.id], undefined, "its feed cursor is gone");
    assert.equal(s.app.store.state.reads[record.room], undefined, "its DM's read mark is gone");
    assert.equal(s.app.store.state.reads[channel], undefined, "its test room's read mark is gone");
    assert.equal(refs.has(spent.thread) || refs.has(job.id), false, "its agent refs are gone");
    assert.equal((s.app.rooms as unknown as { seen: Map<string, unknown> }).seen.has(spent.id), false, "its feed mark is gone");

    const comm = Object.values(record.comm ?? {});
    assert.ok(comm.length, "the spent agent has comm threads");
    const check = async (label: string) => {
      await s.app.threads.poll();
      await s.app.threads.poll();
      const ids = listed(s);
      for (const id of [spent.id, spent.thread, job.id, ...comm]) assert.equal(ids.has(id), false, `${label}: ${id} shows in no list`);
      for (const id of comm) assert.equal(s.app.threads.thread(id), undefined, `${label}: the thread list leaves the comm thread ${id} out`);
      assert.equal(s.app.threads.thread(spent.thread), undefined, `${label}: the thread list leaves the work thread out`);
      assert.equal(s.app.threads.thread(job.id), undefined, `${label}: the thread list leaves the job thread out`);
      for (const id of [spent.id, spent.thread, `${spent.thread}:2`, job.id, record.room, channel]) assert.equal(s.app.agentStore.isTest(id), true, `${label}: ${id} reads as a test id`);
      const hidden = new Set(s.app.agentStore.hiddenThreads());
      for (const id of [spent.thread, job.id, ...comm]) assert.equal(hidden.has(id), true, `${label}: search leaves ${id} out`);
      assert.ok(s.app.agents.record(fresh.id), `${label}: a test agent archived under 6 h ago stays`);
      assert.ok(s.app.agents.record(graded.id), `${label}: a test agent archived 7 h ago keeps its record and rooms for a blind run's grading`);
      assert.ok(s.app.agentStore.rooms.rooms.some(r => r.id === s.app.agents.record(graded.id)?.room), `${label}: its DM room stays`);
      assert.ok(s.app.agents.record(real.id), `${label}: an archived real agent stays`);
      assert.ok(s.app.threads.thread(real.thread), `${label}: an archived real agent's thread stays listed`);
      assert.ok(ids.has(fresh.id) && ids.has(real.id), `${label}: the agents list keeps the others`);
    };
    await check("after the drop");
    assert.equal(await s.app.spentTests.run(), 0, "a second run finds nothing");

    await s.close();
    s = await start({ dataDir, host });
    await check("after a restart");
    const again = await make("spent probe", true);
    assert.notEqual(again.id, spent.id, "a new agent never gets a dropped agent's id");
  } finally {
    await s.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the host routes forget a dropped thread's route and rows, and a later read leaves it out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spent-routes-"));
  try {
    const fixture = new FixtureHost();
    const kept = await fixture.create({ name: "kept" });
    const gone = await fixture.create({ name: "gone" });
    const multi = new MultiHost("a", [{ box: "a", label: "a", host: fixture }], dir, { box: "a" } as never);
    const ids = (rows: DurableThread[]) => new Set(rows.map(row => row.id));
    assert.equal(ids(await multi.threads()).has(gone.id), true);
    const dropped = new Set([gone.id]);
    multi.dropped = thread => dropped.has(thread);
    multi.forget(dropped);
    const routes = (multi as unknown as { routes: { threads: Record<string, string>; rows: Record<string, { live?: DurableThread[] }> } }).routes;
    assert.equal(gone.id in routes.threads, false, "its route is gone");
    assert.equal(routes.rows.a?.live?.some(row => row.id === gone.id), false, "its kept row is gone");
    const read = ids(await multi.threads());
    assert.equal(read.has(gone.id), false, "a later read leaves it out");
    assert.equal(read.has(kept.id), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
