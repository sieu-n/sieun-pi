/**
 * One pass of the board clock (`Boards.tick`) and one GET /api/agents/:id/steps do work that does not grow with the number of duties:
 * 1. A tick lists the box's summaries the same number of times for 2 duties an agent as for 6, and copies no duties file while nothing is due.
 * 2. GET /steps lists the summaries once, for the agent it reads and every agent it compares it with.
 * On 11-29 a tick that copied a chat's whole duties file per duty and listed all 7,328 summaries per duty held the server's loop 2.6 to
 * 3.3 s about once a minute, and GET /steps listed them 34 times a call (~/work/p155-sweep/rig-split.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/tick-one-list.test.ts
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import type { Duty, DutyRun } from "../../web/src/lib/api/shared/duty.ts";
import type { DutyFile } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

const HOUR = 3_600_000;

/** `count` weekly duties that are not due, each with a newest run that names a job whose report went out, and a check-in that is not due. */
function dutyFile(count: number, now: number): DutyFile {
  const ids = Array.from({ length: count }, (_, i) => `d${i + 1}`);
  const duty = (id: string): Duty => ({
    id, name: `Duty ${id}`, text: "Keep it up.", schedule: { kind: "every", minutes: 7 * 24 * 60 }, helper: "true", status: "active",
    createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now - HOUR, runCount: 1,
  });
  const run = (id: string): DutyRun => ({
    at: now - HOUR, trigger: "schedule", ms: 1, lights: [{ label: "up pct", value: 100, target: "at least 99", color: "green" }],
    job: { id: `job-of-${id}`, name: `duty ${id} job`, submission: 1, reported: true },
  });
  // The check-in ran just now, so the tick finds nothing due.
  return { duties: ids.map(duty), runs: Object.fromEntries(ids.map(id => [id, [run(id)]])), checkIn: { everyMs: 2 * HOUR, pausedUntil: null, lastAt: now } };
}

/**
 * Counts the summary lists and the duties file copies that `body` makes, and the work it starts. The server's own timers, such as the
 * rooms' status poll, list the summaries too: at box load 480 to 850 on 12-05 one of them landed while `body` ran in 4 of 6 runs.
 */
async function counted(s: Running, body: () => Promise<unknown>): Promise<{ lists: number; copies: number }> {
  const store = (s.app.boards as unknown as { db: { duties: { get(path: string): DutyFile } } }).db.duties;
  const [list, get] = [s.app.threads.allSummaries, store.get];
  const seen = { lists: 0, copies: 0 };
  const mine = new AsyncLocalStorage<true>();
  s.app.threads.allSummaries = function (...args) { if (mine.getStore()) seen.lists += 1; return list.apply(this, args); };
  store.get = function (path) { if (mine.getStore()) seen.copies += 1; return get.call(this, path); };
  try {
    await mine.run(true, body);
    await new Promise(resolve => setTimeout(resolve, 100));
  } finally {
    s.app.threads.allSummaries = list;
    store.get = get;
  }
  return seen;
}

async function tickWith(duties: number): Promise<{ lists: number; copies: number }> {
  const s = await start();
  try {
    const now = Date.now();
    for (const agent of Object.values(agents)) await s.app.boards.saveDuties(agent, dutyFile(duties, now));
    return await counted(s, () => s.app.boards.tick(now));
  } finally {
    await s.close();
  }
}

test("a tick lists the summaries as often for six duties an agent as for two, and copies no duties file while nothing is due", async () => {
  const [few, many] = [await tickWith(2), await tickWith(6)];
  assert.ok(few.lists >= 1, "the owners pass reads each chat's jobs");
  assert.equal(many.lists, few.lists, `2 duties an agent took ${few.lists} lists and 6 took ${many.lists}`);
  assert.equal(many.copies, 0);
});

test("GET /steps lists the summaries once for the agent and every agent it is compared with", async () => {
  const s = await start();
  try {
    const now = Date.now();
    for (const agent of Object.values(agents)) await s.app.boards.saveDuties(agent, dutyFile(3, now));
    const seen = await counted(s, () => s.app.boards.steps(agents.vent));
    assert.deepEqual(seen, { lists: 1, copies: 0 });
  } finally {
    await s.close();
  }
});
