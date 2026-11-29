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
