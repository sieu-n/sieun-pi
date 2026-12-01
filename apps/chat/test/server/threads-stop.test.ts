/**
 * A server's stop sends every watched conversation's unwatch at once and waits for none (threads.ts `stop`). Before, it awaited each
 * unwatch in turn, one host round trip per watched conversation, and on 11-29 at 14:37Z a hand-over's old server stopped in 5,867 ms
 * while calls waited in the socket's queue.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/threads-stop.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drained } from "../../server/disk.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { Store } from "../../server/store.ts";
import { Threads, type ThreadEvents } from "../../server/threads.ts";

test("a stop with 20 watched conversations sends 20 unwatches and waits for none of them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-stop-"));
  const events = new Proxy({}, { get: () => () => {} }) as ThreadEvents;
  try {
    const host = new FixtureHost();
    const watch = host.watch.bind(host);
    let unwatches = 0;
    // Each unwatch answers after 300 ms, as a host round trip at box load; a stop that awaited them in turn took 20 of those.
    host.watch = async (id, opts, sink) => {
      await watch(id, opts, sink);
      return () => {
        unwatches += 1;
        return new Promise(resolve => setTimeout(resolve, 300));
      };
    };
    const threads = new Threads(host, new Store(dir), events, "test-box");
    await threads.start(60_000);
    for (let i = 0; i < 20; i += 1) {
      const made = await threads.create({ name: `watched ${i}` });
      threads.put(made);
      await threads.watch(made.id);
    }
    const began = performance.now();
    const watched = await threads.stop();
    const ms = performance.now() - began;
    assert.equal(watched, 20);
    assert.equal(unwatches, 20);
    assert.ok(ms < 250, `the stop took ${Math.round(ms)} ms`);
    await drained();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a burst of first-send scan saves writes the cache once, and a stop writes a save still pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-scans-"));
  const events = new Proxy({}, { get: () => () => {} }) as ThreadEvents;
  try {
    const store = new Store(dir);
    let saves = 0;
    const save = store.saveCache.bind(store);
    store.saveCache = (name, value) => {
      if (name === "first-sends") saves += 1;
      save(name, value);
    };
    const threads = new Threads(new FixtureHost(), store, events, "test-box");
    const saveScans = () => (threads as unknown as { saveScans(): void }).saveScans();
    // One save per watched conversation after a release: 90 of them in a hand-over on 11-29, about 50 ms of the loop each.
    for (let i = 0; i < 90; i += 1) saveScans();
    assert.equal(saves, 0, "the burst waits for one save");
    await new Promise(resolve => setTimeout(resolve, 2300));
    assert.equal(saves, 1);
    saveScans();
    threads.stop();
    assert.equal(saves, 2, "the stop writes the pending save");
    await drained();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a start on a saved thread list builds its summaries under the boxes' links, so its first list read finds no box moved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "first-links-"));
  const events = new Proxy({}, { get: () => () => {} }) as ThreadEvents;
  try {
    const host = new FixtureHost();
    const made = await host.create({ name: "kept" });
    const store = new Store(dir);
    store.saveCache("threads", { threads: [made], trees: [] });
    const agentStore = new Proxy({ droppedThreads: new Set<string>(), droppedIds: new Set<string>() }, {
      get: (target, name) => (name in target ? target[name as keyof typeof target] : () => undefined),
    });
    const records = new Proxy({ store: agentStore }, {
      get: (target, name) => name === "store" ? target.store
        : name === "list" ? () => [{ id: "ag_mac", host: "mac", workThread: "t-mac", room: "dm_mac", comm: {} }]
        : name === "link" ? (box: string) => (box === "mac" ? { state: "away", since: 0 } : { state: "up", since: 0 })
        : name === "dropUntitled" ? () => []
        : name === "fileSpawned" ? async () => []
        : () => undefined,
    }) as unknown as Threads["agentRecords"];
    const threads = new Threads(host, store, events, "test-box");
    threads.agentRecords = records;
    await threads.start(60_000);
    await threads.poll();
    assert.equal(threads.summaryWork.hosts, 0, "a box away at the start is no box gone away");
    threads.stop();
    await drained();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
