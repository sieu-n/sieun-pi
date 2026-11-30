/**
 * The thread list leaves out the threads of an archived walk's test agent with no change in 6 h (threads.ts `spent`, `SPENT_TEST_MS`). On
 * 11-30 4,414 of the list's 5,998 threads were such threads, and every start read, diffed and summarized them while calls waited for the port.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/threads-spent.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drained } from "../../server/disk.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { Store } from "../../server/store.ts";
import { SPENT_TEST_MS, Threads, type ThreadEvents } from "../../server/threads.ts";

const events = new Proxy({}, { get: () => () => {} }) as ThreadEvents;

/** Agent records whose only answer is which threads belong to an archived test agent; every other call answers an empty list or nothing. */
function records(spent: Set<string>): Threads["agentRecords"] {
  const store = new Proxy({ spentTest: (thread: string) => spent.has(thread), droppedThreads: new Set<string>() }, {
    get: (target, name) => (name in target ? target[name as keyof typeof target] : () => undefined),
  });
  return new Proxy({ store }, { get: (target, name) => (name === "store" ? target.store : () => []) }) as unknown as Threads["agentRecords"];
}

test("an archived test agent's thread with no change in 6 h leaves the list at a start and at a read, and a newer one stays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-spent-"));
  try {
    const host = new FixtureHost();
    const old = await host.create({ name: "blind replies old" });
    const fresh = await host.create({ name: "blind replies fresh" });
    const real = await host.create({ name: "vent" });
    const read = host.threads.bind(host);
    const aged = (id: string) => id === old.id || id === real.id;
    host.threads = async opts => (await read(opts)).map(t => (aged(t.id) ? { ...t, updatedAt: Date.now() - SPENT_TEST_MS - 60_000 } : t));
    const spent = new Set([old.id, fresh.id]);

    const first = new Threads(host, new Store(dir), events, "test-box");
    first.agentRecords = records(spent);
    await first.start(60_000);
    const listOf = (threads: Threads) => (threads as unknown as { list: Map<string, unknown> }).list;
    const listed = (threads: Threads) => new Set(listOf(threads).keys());
    assert.deepEqual(listed(first), new Set([fresh.id, real.id]), "the read leaves the old test thread out");
    first.stop();
    await drained();

    // A cache saved before the change holds the old thread; the next server drops it before its first list read.
    const store = new Store(dir);
    store.saveCache("threads", { threads: [{ ...old, updatedAt: Date.now() - SPENT_TEST_MS - 60_000 }, fresh, real], trees: [[old.id, { updatedAt: 0, nodes: [] }]] });
    const next = new Threads(host, store, events, "test-box");
    next.agentRecords = records(spent);
    const start = next.start(60_000);
    assert.equal(listOf(next).has(old.id), false, "the start drops the cached old test thread before it lists anything");
    await start;
    next.stop();
    await drained();
    const saved = new Store(dir).cache<{ threads: { id: string }[]; trees: [string, unknown][] }>("threads", { threads: [], trees: [] });
    assert.deepEqual(saved.threads.map(t => t.id).sort(), [fresh.id, real.id].sort());
    assert.equal(saved.trees.some(([id]) => id === old.id), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
