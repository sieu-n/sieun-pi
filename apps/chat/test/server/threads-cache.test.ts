/**
 * The next server starts on the thread list this one saved (threads.ts `start`), so that list holds every thread this server knew when it
 * stopped, one made since its last list read too. On 11-22 a hand-over came 3 s after the Agent memory duty made 12 test agents, the new
 * server served a saved list without them, and the duty's 12 sends got 404 "No thread".
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/threads-cache.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { drained } from "../../server/disk.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { Store } from "../../server/store.ts";
import { Threads, type ThreadEvents } from "../../server/threads.ts";

test("a thread made after the last list read is in the list the next server starts on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-cache-"));
  const events = new Proxy({}, { get: () => () => {} }) as ThreadEvents;
  try {
    const host = new FixtureHost();
    const before = new Threads(host, new Store(dir), events, "test-box");
    await before.start(60_000);
    // No list read of this server ends before it stops, as when the stop comes within the 2 s between two reads.
    host.threads = () => new Promise(() => {});
    const made = await before.create({ name: "made just before the stop" });
    before.put(made);
    await before.stop();
    await drained();
    // The next server's host has not listed the thread yet, as a pi-host read that has not ended.
    const after = new Threads(new FixtureHost(), new Store(dir), events, "test-box");
    assert.equal(after.thread(made.id)?.id, made.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// On 11-29 each release hand-over sent the owner's page one `job` event for each of its jobs and one `conversation` event for each
// conversation, 5,573 and 5,724 in the new server's first 15 s (~/work/d2-reload-open/handover/ws-capture-1.log). A page takes each one
// by building its whole list again, so a post in its open room showed up to 40 s late (handover/live-1.json).
test("a server that starts on a saved thread list sends at its first list read only the rows that changed since", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-cache-"));
  const quiet = new Proxy({}, { get: () => () => {} }) as ThreadEvents;
  try {
    const host = new FixtureHost();
    seedFixture(host, dir);
    const before = new Threads(host, new Store(dir), quiet, "test-box");
    await before.start(60_000);
    const listed = before.conversations().map(row => row.id);
    assert.ok(listed.length > 5, `the fixture lists ${listed.length} conversations`);
    await before.stop();
    await drained();

    const made = host.addThread({ name: "made while the server restarted", createdAt: Date.now() });
    const sent: string[] = [];
    const events = new Proxy({}, { get: (_target, name) => (name === "conversations" ? (changed: { id: string }[]) => sent.push(...changed.map(row => row.id)) : () => {}) }) as ThreadEvents;
    const after = new Threads(host, new Store(dir), events, "test-box");
    // A page that joins now gets the saved list's rows in its hello, before the server's first list read ends.
    assert.deepEqual(after.conversations().map(row => row.id).sort(), [...listed].sort());
    await after.start(60_000);
    await after.poll();
    assert.deepEqual(sent, [made.row.id], "only the new thread's row is sent");
    await after.stop();
    await drained();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A job's time is its thread's time when the job last changed (`jobTime`). A server that starts with no memory of it gives each job its
// thread's time now, so every such row differs from the row the page holds, and a reconnect after a hand-over brought the whole lists.
test("a job that did not run keeps its time on the next server, so a page that reconnects holds the same rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-cache-"));
  const events = new Proxy({}, { get: () => () => {} }) as ThreadEvents;
  try {
    const host = new FixtureHost();
    const work = host.addThread({ name: "a work thread", createdAt: Date.now() - 3_600_000 });
    const jobs = [host.addChild(work, 1, "a job that ended", work.row.createdAt), host.addChild(work, 1, "another job that ended", work.row.createdAt)].map(node => `${work.row.id}:${node.id}`);
    const before = new Threads(host, new Store(dir), events, "test-box");
    await before.start(60_000);
    const times = (threads: Threads) => jobs.map(id => threads.conversations().find(row => row.id === id)!.lastActivityAt);
    const first = times(before);
    // The work thread moves on while its finished jobs stay as they are.
    work.row.updatedAt += 60_000;
    await before.poll();
    assert.deepEqual(times(before), first, "the jobs keep their times on the first server");
    const held = before.conversations();
    await before.stop();
    await drained();

    const after = new Threads(host, new Store(dir), events, "test-box");
    assert.deepEqual(times(after), first, "and on the next one");
    assert.deepEqual(after.conversations(), held);
    await after.stop();
    await drained();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
