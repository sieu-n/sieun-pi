/**
 * A red duty gets no push run while every metric it misses has a fix step that somebody moves, by the rule d9 reads a red duty's fix with
 * (`movedFix` in legacy/prime/user-history/src/apps-step-owners.ts); its next scheduled run reads it. A miss with no such step still gets
 * its push. The replay is API portal's d6 on 11-28: it got push runs at 18:57Z, 19:25Z, 19:41Z and 19:56Z, each with a job, on
 * vercel_hours_flags 1 from a Vercel billing day that closed at 08:00Z on 11-29, while the chat's own wake for 22:00Z on 11-29 named its fix
 * step p121, which named no job.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-push-held-step.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Duty, DutyRunRecord, MetricResult } from "../../web/src/lib/api/shared/chat-duties.ts";
import type { ChatBoard, PlanItem } from "../../web/src/lib/api/types.ts";
import type { DutyFile } from "../../server/boards.ts";
import { fixesOn, unheldMisses } from "../../server/duty-run.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";

const MIN = 60_000;
const fileOf = (s: Running): DutyFile => s.app.boards.dutyFile(agents.vent);
const reading = (value: number, met: boolean): MetricResult => ({ value, target: 0, op: "<=", met, windowMs: 86_400_000 });

/**
 * API portal's d6 as its 19:41Z run of 11-28 left it, read 16 min later: a daily duty that is not due, red on vercel_hours_flags with the
 * part vercel_hours_flags_day_h off target, so its push is due 15 min after its newest run (`PART_READ_MS`), and its last job has ended with
 * its after-job measure. `also` adds a second missed metric.
 */
async function seedD6(s: Running, work: string, also?: string): Promise<void> {
  const now = Date.now();
  const metrics: Record<string, MetricResult> = { slow_endpoints_24h: reading(0, true), vercel_hours_flags: reading(1, false), ...(also ? { [also]: reading(2, false) } : {}) };
  const parts = { vercel_hours_flags_day_h: { value: 7.944, target: 0, op: "<=", met: false } as MetricResult };
  const summary = "slow_endpoints_24h 0 (on target), vercel_hours_flags 1 (target at most 0)";
  const duty = {
    id: "d6", name: "API status board", ownerWords: "status", goal: "the board answers at a glance", status: "active",
    metrics: [{ key: "slow_endpoints_24h", label: "Slow endpoints", op: "<=", target: 0, headline: true }, { key: "vercel_hours_flags", label: "Vercel hour flags", op: "<=", target: 0 },
      ...(also ? [{ key: also, label: also, op: "<=", target: 0 }] : [])],
    schedule: { kind: "every", minutes: 7 * 24 * 60 }, onMiss: "fix it", createdAt: now - 10 * 86_400_000, updatedAt: now, lastRunAt: now - 20 * 60 * MIN, runCount: 2,
    precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ n: 1, metrics: ${JSON.stringify(
      { slow_endpoints_24h: 0, vercel_hours_flags: 1, vercel_hours_flags_day_h: 7.944, ...(also ? { [also]: 2 } : {}) })} }))`], cwd: work, timeoutMs: 30_000 },
  } as Duty;
  const red: DutyRunRecord = {
    duty: "d6", at: now - 16 * MIN, trigger: "push", ms: 16_331, verdict: "missed", metrics, parts, summary,
    job: { id: "5bef2c63-968d-4c6e-b777-efec3ff733d3", name: "API status board duty 261129-044103" },
    after: { at: now - 15 * MIN, verdict: "missed", metrics, parts, summary },
  };
  await s.app.boards.saveDuties(agents.vent, { duties: [duty], runs: { d6: [red] } } as DutyFile);
}

/** p121 as API portal's board held it: blocked, linked to the metric, with no job and no waitUntil. */
const P121 = { id: "p121", text: "Clear the Vercel hours jump flag left by CRM's burst", status: "blocked" as const, duty: "d6/vercel_hours_flags",
  waitFor: "11-29 UTC billing day, the first full day after CRM batched URLs at 04:33Z 11-28" };
const P121_WAKE = "p121: read d6's 07:21 KST 11-30 run, the first after the 08Z 11-28 to 08Z 11-29 billing day ends. Close p121 if the Vercel jump flag reads 0.";

async function withServer(body: (s: Running, work: string) => Promise<void>): Promise<void> {
  const s = await start();
  const work = mkdtempSync(join(tmpdir(), "duty-push-held-"));
  try {
    await body(s, work);
  } finally {
    await s.close();
    rmSync(work, { recursive: true, force: true });
  }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 300));

test("API portal's d6 on 11-28: a miss whose fix step a wake of the chat's own thread names gets no push run", () => withServer(async (s, work) => {
  await seedD6(s, work);
  await s.app.boards.apply(agents.vent, [{ op: "plan_set", items: [P121] }], "agent");
  await s.app.boards.addWake(agents.vent, { on: { kind: "time", at: Date.now() + 26 * 60 * MIN }, note: P121_WAKE });
  await s.app.boards.tick();
  await settle();
  assert.equal(fileOf(s).runs.d6!.length, 1, "the wake names p121, so the next scheduled run reads the duty");
}));

test("the same duty with no wake on its fix step gets its push run, with a job", () => withServer(async (s, work) => {
  await seedD6(s, work);
  await s.app.boards.apply(agents.vent, [{ op: "plan_set", items: [P121] }], "agent");
  await s.app.boards.tick();
  const file = await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d6?.length ?? 0) === 2 && !!f.runs.d6![0]!.job);
  assert.equal(file.runs.d6![0]!.trigger, "push");
}));

test("a second missed metric that no step owns still gets the push run while a wake holds the first one's fix step", () => withServer(async (s, work) => {
  await seedD6(s, work, "broken_panels_24h");
  await s.app.boards.apply(agents.vent, [{ op: "plan_set", items: [P121] }], "agent");
  await s.app.boards.addWake(agents.vent, { on: { kind: "time", at: Date.now() + 26 * 60 * MIN }, note: P121_WAKE });
  await s.app.boards.tick();
  const file = await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d6?.length ?? 0) === 2);
  assert.equal(file.runs.d6![0]!.trigger, "push");
}));

test("a miss whose fix step names a job and waits on a time still ahead gets no push run", () => withServer(async (s, work) => {
  await seedD6(s, work);
  await s.app.boards.apply(agents.vent, [{ op: "plan_set", items: [{ ...P121, job: "vercel hours drain", waitUntil: new Date(Date.now() + 26 * 60 * MIN).toISOString() }] }], "agent");
  await s.app.boards.tick();
  await settle();
  assert.equal(fileOf(s).runs.d6!.length, 1);
}));

const step = (id: string, duty: string, extra: Partial<PlanItem> = {}): PlanItem => ({ id, text: id, status: "doing", children: [], duty, ...extra } as PlanItem);
const board = (plan: PlanItem[], todos: ChatBoard["todos"] = []): ChatBoard => ({ plan, todos } as ChatBoard);

test("unheldMisses: a miss is held by an open For you todo or a moved fix step, and a metric that counts items needs each item's step moved", () => {
  const plain = board([step("p1", "d1/up"), step("p2", "d1/up"), step("p3", "d1/slow")]);
  const found = fixesOn(plain, "d1", ["up", "slow", "errors"], () => false);
  assert.deepEqual(unheldMisses(plain, "d1", ["up", "slow", "errors"], found, () => false), ["up", "slow", "errors"]);
  assert.deepEqual(unheldMisses(plain, "d1", ["up", "slow", "errors"], found, item => item.id === "p2"), ["slow", "errors"], "any moved step linked to the metric holds it");
  assert.deepEqual(unheldMisses(plain, "d1", ["up", "slow"], found, () => true), []);

  const asked = board([step("p1", "d1/up")], [{ id: "t1", text: "Pick the host", done: false, step: "p1" }] as ChatBoard["todos"]);
  assert.deepEqual(unheldMisses(asked, "d1", ["up"], fixesOn(asked, "d1", ["up"], () => false), () => false), []);

  const lines = board([step("p46", "d17/lines_over_pace", { text: "vercel spend cut" }), step("p57", "d17/lines_over_pace", { text: "posthog sync off" })]);
  const items = { lines_over_pace: ["vercel", "posthog"] };
  const owned = fixesOn(lines, "d17", ["lines_over_pace"], () => false, items);
  assert.deepEqual(unheldMisses(lines, "d17", ["lines_over_pace"], owned, item => item.id === "p46"), ["lines_over_pace"], "posthog's step is not moved");
  assert.deepEqual(unheldMisses(lines, "d17", ["lines_over_pace"], owned, () => true), []);
  const unowned = fixesOn(lines, "d17", ["lines_over_pace"], () => false, { lines_over_pace: ["vercel", "posthog", "geonode"] });
  assert.deepEqual(unheldMisses(lines, "d17", ["lines_over_pace"], unowned, () => true), ["lines_over_pace"], "no step names geonode");
});
