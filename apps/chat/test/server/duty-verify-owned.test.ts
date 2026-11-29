/**
 * A verify run, which a closed fix step starts, measures the land and starts a job only for a miss nobody holds or moves, by the push
 * run's rule (`unheldMisses` in server/duty-run.ts). A miss with no fix step, or with one nobody moves, still starts its job.
 * The replay is API portal's d4 "Customer API failures" on 11-29: its 00:33:10Z scheduled run missed org_operation_jumps 2 and started a job,
 * which ended at 00:33:42Z. The chat's own wake for 12-01 named that miss's fix step p120. At 00:33:59Z the chat closed p94
 * (d4/slow_route_over_target_s, on target in that run), and the verify run of 00:34:00Z started a second job on the same reading.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-verify-owned.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Duty, DutyRunRecord, MetricResult } from "../../web/src/lib/api/shared/chat-duties.ts";
import type { DutyFile } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";

const DAY = 86_400_000;
const SUMMARY = "customer_5xx_share_pct 0.4% (on target), org_operation_jumps 2 (target at most 0)";
const fileOf = (s: Running): DutyFile => s.app.boards.dutyFile(agents.vent);
const reading = (value: number, target: number, met: boolean): MetricResult => ({ value, target, op: "<=", met });

/** d4 as its 00:33:10Z run of 11-29 left it, read 50 s later: the run's job has ended and has its after-job measure. `slow` is what the precheck reads next. */
async function seedD4(s: Running, work: string, slow = -2.03): Promise<void> {
  const now = Date.now();
  const output = { n: { customer_5xx_share_pct: 1050, slow_route_over_target_s: 60, org_operation_jumps: 532 }, metrics: { customer_5xx_share_pct: 0.38, slow_route_over_target_s: slow, org_operation_jumps: 2 } };
  const duty = {
    id: "d4", name: "Customer API failures", ownerWords: "failures", goal: "customers get answers", status: "active",
    metrics: [{ key: "customer_5xx_share_pct", label: "Customer 5xx share", op: "<=", target: 1, unit: "%", headline: true },
      { key: "slow_route_over_target_s", label: "Slowest route over its target", op: "<=", target: 0 }, { key: "org_operation_jumps", label: "Jumps", op: "<=", target: 0 }],
    schedule: { kind: "every", minutes: 7 * 24 * 60 }, onMiss: "fix it", createdAt: now - 10 * DAY, updatedAt: now, lastRunAt: now - 50_000, runCount: 15,
    precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, ${JSON.stringify(JSON.stringify(output))})`], cwd: work, timeoutMs: 30_000 },
  } as Duty;
  const metrics = { customer_5xx_share_pct: reading(0.38, 1, true), slow_route_over_target_s: reading(-2.03, 0, true), org_operation_jumps: reading(2, 0, false) };
  const red: DutyRunRecord = {
    duty: "d4", at: now - 50_000, trigger: "schedule", ms: 6_627, verdict: "missed", metrics, summary: SUMMARY, fixes: { org_operation_jumps: { step: "p120", live: false } },
    job: { id: "f8d4eeaa-d7a1-4045-9459-f776d9880f1f", name: "Customer API failures duty 261129-093310" },
    after: { at: now - 18_000, verdict: "missed", metrics, summary: SUMMARY },
  };
  await s.app.boards.saveDuties(agents.vent, { duties: [duty], runs: { d4: [red] } } as DutyFile);
  await s.app.boards.apply(agents.vent, [{ op: "plan_set", items: [
    { id: "p94", text: "Make Bing searches answer within the daily failure check's speed target", status: "doing", duty: "d4/slow_route_over_target_s" },
    { id: "p120", text: "Clear the new jump flags left by CRM's one-URL-per-job burst", status: "blocked", duty: "d4/org_operation_jumps", waitFor: "d4's run of 10:00 KST 12-01" },
  ] }], "agent");
}
const P120_WAKE = "p120: read d4's run of 10:00 KST 12-01, which reads 11-30. Close p120 if org_operation_jumps reads 0; if not, list the pairs that stay.";
const closeP94 = (s: Running) => s.app.boards.apply(agents.vent, [{ op: "plan_update", id: "p94", status: "done" }], "agent");
const verifyRun = async (s: Running): Promise<DutyRunRecord> => (await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d4?.length ?? 0) === 2)).runs.d4![0]!;

async function withServer(body: (s: Running, work: string) => Promise<void>): Promise<void> {
  const s = await start();
  const work = mkdtempSync(join(tmpdir(), "duty-verify-owned-"));
  try {
    await body(s, work);
  } finally {
    await s.close();
    rmSync(work, { recursive: true, force: true });
  }
}

test("API portal's d4 on 11-29: a verify run whose only miss has a fix step the chat's own wake names measures and starts no job", () => withServer(async (s, work) => {
  await seedD4(s, work);
  await s.app.boards.addWake(agents.vent, { on: { kind: "time", at: Date.now() + 2 * DAY }, note: P120_WAKE });
  await closeP94(s);
  const run = await verifyRun(s);
  assert.equal(run.trigger, "verify");
  assert.equal(run.verdict, "missed");
  assert.equal(run.metrics.slow_route_over_target_s!.met, true, "the run still measures the land of the closed step");
  assert.equal(run.job, undefined);
  assert.equal(run.summary, `${SUMMARY}; somebody already holds or moves fix step p120, so this verify run started no job`);
  assert.equal(fileOf(s).starts?.d4, undefined);
}));

test("the same verify run starts its job when nobody moves the fix step of the miss", () => withServer(async (s, work) => {
  await seedD4(s, work);
  await closeP94(s);
  const run = await verifyRun(s);
  assert.equal(run.trigger, "verify");
  assert.match(run.job?.name ?? "", /^Customer API failures duty /);
  assert.equal(run.summary, SUMMARY);
}));

test("a verify run that still misses the metric of the step that closed starts its job, while a wake holds the other miss", () => withServer(async (s, work) => {
  await seedD4(s, work, 3.1);
  await s.app.boards.addWake(agents.vent, { on: { kind: "time", at: Date.now() + 2 * DAY }, note: P120_WAKE });
  await closeP94(s);
  const run = await verifyRun(s);
  assert.equal(run.metrics.slow_route_over_target_s!.met, false);
  assert.match(run.job?.name ?? "", /^Customer API failures duty /);
  assert.doesNotMatch(run.summary, /started no job/);
}));
