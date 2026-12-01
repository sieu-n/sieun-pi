/**
 * A job whose run ended with a board.wake pending is sleeping, in its list row (threads.ts `jobStatus`) and in the `status` event its run's
 * end sends. Until 12-01 the event said idle: a page took it after the row's `job` event said sleeping, so its row read idle where the
 * server's read sleeping, and every hello after held that row's bucket as changed. Five pages that kept their socket 90 to 102 min on
 * live got 1.01 MB of hello each, 56 jobs buckets of it (p486, ~/work/p486-hello/long.jsonl).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/wake-status-event.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

type Status = Extract<LiveEvent, { type: "status" }>;
let s: Running;
let live: LiveClient;
before(async () => {
  s = await start({ wordMs: 0 });
  live = await s.live();
});
after(async () => {
  live.close();
  await s.close();
});

test("a job's run that ends with a board.wake pending sends sleeping, as its job and conversation rows say", async () => {
  const job = ids.cutover;
  live.watch(job);
  await live.waitFor(e => e.type === "status" && e.conversation === job);
  const made = await s.app.boards.addWake(job, { on: { kind: "time", at: Date.now() + 3_600_000 }, note: "waits on CI" });
  try {
    await s.app.threads.refresh();
    const from = live.events.length;
    const statuses = () => live.events.slice(from).filter((e): e is Status => e.type === "status" && e.conversation === job).map(e => e.status);
    assert.equal((await s.send("POST", `/api/c/${job}/send`, { text: "check the canary", requestId: "wake-status-1" })).status, 200);
    await until(async () => statuses(), list => list.includes("working"), 5_000);
    const ended = await until(async () => statuses(), list => list.lastIndexOf("working") < list.length - 1, 5_000);
    await s.app.threads.refresh();
    const row = (await s.get<{ id: string; status: string }[]>("/api/jobs")).find(j => j.id === job);
    assert.equal(row?.status, "sleeping", "the list row reads the wake");
    assert.equal(statuses().at(-1), row?.status, `the run's end sent ${JSON.stringify(ended)}`);
    // Its conversation row reads it too, or a page that took the event holds a row the hello sends again at each reconnect.
    const conversation = (await s.get<{ id: string; status: string }[]>("/api/conversations")).find(c => c.id === job);
    assert.equal(conversation?.status, "sleeping", "the conversation row reads the wake");
    // And a page that starts to watch it gets sleeping in the watch's answer.
    const fresh = await s.live("?times=ids&hosts=boxes");
    try {
      fresh.watch(job);
      const answer = await fresh.waitFor((e): e is Status => e.type === "status" && e.conversation === job);
      assert.equal(answer.status, "sleeping", "the watch's answer reads the wake");
    } finally {
      fresh.close();
    }
  } finally {
    for (const kept of s.app.boards.db.wakes.list()) if (kept.wake.session === made.wake.session && kept.wake.note === made.wake.note) await s.app.boards.db.wakes.remove(kept.id);
  }
});
