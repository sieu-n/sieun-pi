/**
 * A run that measured no miss but left a counted metric unmeasured reads error, never met. When an `outside_wait` item names the wait, the
 * run keeps waitsOn and starts no job. On 11-26 VP of GTM's d1 read met on mailboxes_over_stop_line alone while its headline reply_rate_7d_pct
 * waited on the owner's For you todos, and agent factory's d7 counted it met on n = 0.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-unmeasured.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { measure, zeroNLine } from "../../server/duty-run.ts";
import { judge, type Duty, type DutyMetric } from "../../web/src/lib/api/shared/chat-duties.ts";

delete process.env.INVOCATION_ID;

const metrics: DutyMetric[] = [
  { key: "reply_rate_7d_pct", label: "Reply rate", op: ">=", target: 0.5, unit: "%", headline: true },
  { key: "mailboxes_over_stop_line", label: "Mailboxes over the line", op: "<=", target: 0 },
];
const wait = { kind: "outside_wait", excerpt: "No campaign is sending yet: batch 1 waits on the owner's For you todos t2, t3 and t4." };

test("judge reads a run with an unmeasured metric and no miss as error, and a measured miss as missed", () => {
  const partial = judge(metrics, { metrics: { mailboxes_over_stop_line: 0 }, flagged: [wait] });
  assert.equal(partial.verdict, "error");
  assert.deepEqual(Object.keys(partial.metrics), ["mailboxes_over_stop_line"], "the measured metric keeps its result");
  assert.match(partial.summary, /not measured: the precheck gave no value for reply_rate_7d_pct/);
  assert.equal(judge(metrics, { metrics: { mailboxes_over_stop_line: 2 } }).verdict, "missed");
  assert.equal(judge(metrics, { metrics: { mailboxes_over_stop_line: 0, reply_rate_7d_pct: 1 } }).verdict, "met");
});

test("a run whose headline waits outside the precheck records error with waitsOn and starts no job; without the wait it starts one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-unmeasured-"));
  try {
    const duty = (flagged: unknown[]) => ({
      id: "d1", name: "Outreach campaigns", ownerWords: "w", goal: "g", onMiss: "m", metrics, schedule: { kind: "daily", at: "07:18" },
      precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, ${JSON.stringify(JSON.stringify({ metrics: { mailboxes_over_stop_line: 0 }, n: 0, flagged }))})`], cwd: dir, timeoutMs: 30_000 },
    }) as unknown as Duty;
    let at = Date.now();
    const run = (d: Duty) => measure({ duty: d, chat: { id: "ag_x", name: "X" }, dir, trigger: "schedule", previous: [], board: null, liveJob: () => false, boardApi: "http://x", now: at++ });
    const waiting = await run(duty([wait]));
    assert.equal(waiting.record.verdict, "error");
    assert.equal(waiting.record.waitsOn, wait.excerpt);
    assert.equal(waiting.brief, null, "a wait on the owner gives a job nothing to do");
    const broken = await run(duty([]));
    assert.equal(broken.record.verdict, "error");
    assert.equal(broken.record.waitsOn, undefined);
    assert.notEqual(broken.brief, null, "an unexplained gap starts a job");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 0 failed of 0 tried is no pass. On 11-28 mcp's d1 read failed_sign_ins_24h 0 and met on n = 0 in 6 of 6 runs, API portal's d3 read
// failed_sends_24h met on no send while its own no_sends item said it measured nothing, and CRM developer VP's d2 read stuck_sends met on
// no send (fable auditor, ~/work/fable-waste-look-261129/alerts.md row 6).
const mcp: DutyMetric[] = [
  { key: "mcp_call_success_pct", label: "Call success", op: ">=", target: 99, unit: "%", headline: true },
  { key: "failed_sign_ins_24h", label: "Failed sign-ins", op: "<=", target: 0 },
];

test("judge reads a metric on target whose own n is 0 as not measured, never met; a value off target on n = 0 stays a miss", () => {
  const values = { mcp_call_success_pct: 100, failed_sign_ins_24h: 0 };
  const quiet = judge(mcp, { metrics: values, n: { mcp_call_success_pct: 16, failed_sign_ins_24h: 0 } });
  assert.equal(quiet.verdict, "error");
  assert.deepEqual(Object.keys(quiet.metrics), ["mcp_call_success_pct"], "the metric with no sample gets no result");
  assert.match(quiet.summary, /mcp_call_success_pct 100% \(on target\); all 1 measured on target; not measured: the precheck read failed_sign_ins_24h on n = 0, so no sample measured it/);
  assert.equal(judge(mcp, { metrics: values, n: { mcp_call_success_pct: 16, failed_sign_ins_24h: 4 } }).verdict, "met", "0 failed of 4 tried is a pass");
  const none = judge(mcp, { metrics: values, n: { mcp_call_success_pct: 0, failed_sign_ins_24h: 0 } });
  assert.equal(none.verdict, "error", "the headline's 100% from 0 calls is no reading either");
  assert.deepEqual(none.metrics, {});
  assert.match(none.summary, /on n = 0, so no sample measured them/);
  const off = judge(mcp, { metrics: { mcp_call_success_pct: 0, failed_sign_ins_24h: 0 }, n: { mcp_call_success_pct: 0, failed_sign_ins_24h: 3 } });
  assert.equal(off.verdict, "missed");
  assert.equal(off.metrics.mcp_call_success_pct?.met, false);
  assert.equal(judge(mcp, { metrics: values, n: 0 }).verdict, "met", "one number for n names no metric; d7's met_on_zero flags that run");
  assert.equal(judge(mcp, { metrics: values, n: { posts: 0, agents: 18 } }).verdict, "met", "a count under another key is no metric's own n");
});

test("a run with a metric on n = 0 records error and tells its job to make it measured; a named outside wait starts none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-zero-n-"));
  try {
    const duty = (n: Record<string, number>, flagged: unknown[] = []) => ({
      id: "d1", name: "Prod MCP", ownerWords: "w", goal: "g", onMiss: "m", metrics: mcp, schedule: { kind: "daily", at: "06:16" },
      precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, ${JSON.stringify(JSON.stringify({ metrics: { mcp_call_success_pct: 100, failed_sign_ins_24h: 0 }, n, flagged }))})`], cwd: dir, timeoutMs: 30_000 },
    }) as unknown as Duty;
    let at = Date.now();
    const run = (d: Duty) => measure({ duty: d, chat: { id: "ag_x", name: "X" }, dir, trigger: "schedule", previous: [], board: null, liveJob: () => false, boardApi: "http://x", now: at++ });
    const quiet = await run(duty({ mcp_call_success_pct: 16, failed_sign_ins_24h: 0 }));
    assert.equal(quiet.record.verdict, "error");
    assert.deepEqual(Object.keys(quiet.record.metrics), ["mcp_call_success_pct"]);
    assert.ok(quiet.brief?.includes(zeroNLine(["failed_sign_ins_24h"])), "the job is told which metric had no sample and what to do");
    const waiting = await run(duty({ mcp_call_success_pct: 16, failed_sign_ins_24h: 0 }, [wait]));
    assert.equal(waiting.record.verdict, "error");
    assert.equal(waiting.record.waitsOn, wait.excerpt);
    assert.equal(waiting.brief, null, "a wait outside the code gives a job nothing to do");
    const sampled = await run(duty({ mcp_call_success_pct: 16, failed_sign_ins_24h: 2 }));
    assert.equal(sampled.record.verdict, "met");
    assert.equal(sampled.brief, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
