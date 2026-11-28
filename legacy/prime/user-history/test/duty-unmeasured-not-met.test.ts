// On 2026-11-02 at 09:55Z d2's prod rows read hit the statement_timeout, the precheck wrote the placeholder for owner_green_pct,
// prod_read_error_pct and watchlist_risks, and the runner recorded the run met on staging_green_pct alone. A run that leaves a counted metric
// unmeasured and measures no miss reads error, so its job fixes the read; a measured miss still reads missed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLACEHOLDER, judge } from "../src/shared/chat-duties.ts";

const metrics = [
  { key: "owner_green_pct", label: "owner", op: ">=", target: 100, headline: true },
  { key: "staging_green_pct", label: "staging", op: ">=", target: 100 },
  { key: "prod_read_error_pct", label: "errors", op: "<=", target: 5 },
] as never;
const flagged = [{ at: 0, kind: "source_error", excerpt: "prod rows: Grafana HTTP 400: canceling statement due to statement timeout" }];

test("a run with an unmeasured metric and no measured miss reads error, never met", () => {
  const judged = judge(metrics, { metrics: { owner_green_pct: -PLACEHOLDER, staging_green_pct: 100, prod_read_error_pct: PLACEHOLDER }, flagged });
  assert.equal(judged.verdict, "error");
  assert.equal(judged.metrics.staging_green_pct?.met, true);
  assert.match(judged.summary, /not measured: the precheck wrote the placeholder 999999 for owner_green_pct, prod_read_error_pct \(prod rows: .*statement timeout\)/);
});

test("a metric the precheck leaves out counts the same as the placeholder", () => {
  assert.equal(judge(metrics, { metrics: { owner_green_pct: 100, staging_green_pct: 100 } }).verdict, "error");
});

test("a measured miss beside an unmeasured metric still reads missed", () => {
  const judged = judge(metrics, { metrics: { owner_green_pct: -PLACEHOLDER, staging_green_pct: 99, prod_read_error_pct: 3 }, flagged });
  assert.equal(judged.verdict, "missed");
});

test("every metric measured and on target reads met", () => {
  assert.equal(judge(metrics, { metrics: { owner_green_pct: 100, staging_green_pct: 100, prod_read_error_pct: 3 } }).verdict, "met");
});

// On 11-28 mcp's d1 read failed_sign_ins_24h 0 and met on n = 0 in 6 of 6 runs, and API portal's d3 and CRM developer VP's d2 read a count
// of failures met from no send (fable auditor, ~/work/fable-waste-look-261129/alerts.md row 6). 0 failed of 0 tried is no pass.
test("a metric on target whose own n is 0 is not measured, so the run reads error; with samples it reads met", () => {
  const values = { owner_green_pct: 100, staging_green_pct: 100, prod_read_error_pct: 0 };
  const judged = judge(metrics, { metrics: values, n: { owner_green_pct: 12, staging_green_pct: 9, prod_read_error_pct: 0 } });
  assert.equal(judged.verdict, "error");
  assert.deepEqual(Object.keys(judged.metrics), ["owner_green_pct", "staging_green_pct"], "the metric with no sample gets no result");
  assert.match(judged.summary, /not measured: the precheck read prod_read_error_pct on n = 0, so no sample measured it/);
  assert.equal(judge(metrics, { metrics: values, n: { owner_green_pct: 12, staging_green_pct: 9, prod_read_error_pct: 50 } }).verdict, "met");
  assert.equal(judge(metrics, { metrics: values, n: 0 }).verdict, "met", "one number for n names no metric, which d7's met_on_zero flags");
  assert.equal(judge(metrics, { metrics: values, n: { rows: 0 } }).verdict, "met", "a count under another key is no metric's own n");
});

test("a value off target on n = 0 stays a miss, and a miss beside a zero-sample metric reads missed", () => {
  const off = judge(metrics, { metrics: { owner_green_pct: 0, staging_green_pct: 100, prod_read_error_pct: 0 }, n: { owner_green_pct: 0, staging_green_pct: 9, prod_read_error_pct: 4 } });
  assert.equal(off.verdict, "missed");
  assert.equal(off.metrics.owner_green_pct?.met, false);
  const beside = judge(metrics, { metrics: { owner_green_pct: 100, staging_green_pct: 99, prod_read_error_pct: 0 }, n: { owner_green_pct: 3, staging_green_pct: 9, prod_read_error_pct: 0 } });
  assert.equal(beside.verdict, "missed");
  assert.match(beside.summary, /not measured: the precheck read prod_read_error_pct on n = 0/);
});
