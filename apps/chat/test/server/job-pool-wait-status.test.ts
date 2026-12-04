/**
 * A job whose run waits for pi-pool reads sleeping, which every screen shows as Waiting, in GET /api/jobs and in its conversation's status
 * (threads.ts `nodeStatus`). pi-host marks such a tree node with `poolWaitSince`. On 12-04 at 19:03Z 135 jobs on us-metal02 waited in
 * pi-pool's turn queue and each read working (p574).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/job-pool-wait-status.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

test("a running job whose run waits for pi-pool reads sleeping, and working again once its request goes out", async () => {
  const host = s.host as FixtureHost;
  const thread = host.threadsById.get(ids.vent)!;
  const child = host.addChild(thread, 1, "waits for a slot", Date.now(), "running");
  thread.row.status = "running";
  thread.row.updatedAt = Date.now() + 1;
  await s.app.threads.refresh();
  const id = `${ids.vent}:${child.id}`;
  const statusIn = async () => ((await s.get<AgentSummary[]>("/api/jobs")).find(j => j.id === id))?.status;
  assert.equal(await statusIn(), "working");

  child.poolWaitSince = Date.now() - 60_000;
  thread.row.updatedAt = Date.now() + 2;
  await s.app.threads.refresh();
  assert.equal(await statusIn(), "sleeping");
  assert.equal(s.app.threads.statusOfConversation(ids.vent, child.id), "sleeping");

  delete child.poolWaitSince;
  thread.row.updatedAt = Date.now() + 3;
  await s.app.threads.refresh();
  assert.equal(await statusIn(), "working", "the slot opened and the request went out");
});
