/**
 * A precheck number is a part of a counted metric only when the output lists it in `parts` (`metricParts`), so its name alone never sets the
 * 15 min push pace of a duty with parts (`PART_READ_MS`). The replay is API portal's d6 on 11-28: its output held the detail number
 * vercel_hours_flags_day_h 7.944, the runner read it as a part of vercel_hours_flags off its target 0, and d6 got a push run with a job every
 * 15 min from 18:57Z to 19:56Z, where its check-in interval is 3 h.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-parts.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, type DutyMetric, type DutyRunRecord, type PrecheckOutput } from "../../web/src/lib/api/shared/chat-duties.ts";
import { pushMisses } from "../../../../legacy/prime/user-history/src/duty-push.ts";

const MIN = 60_000;
const D6_METRICS: DutyMetric[] = [
  { key: "slow_endpoints_24h", label: "Slow endpoints", op: "<=", target: 0, headline: true },
  { key: "failing_endpoints_24h", label: "Failing endpoints", op: "<=", target: 0 },
  { key: "broken_panels_24h", label: "Broken panels", op: "<=", target: 0 },
  { key: "vercel_hours_flags", label: "Vercel hour flags", op: "<=", target: 0 },
];
/** d6's output of 19:41Z on 11-28. */
const D6_OUTPUT: PrecheckOutput = {
  n: 4, metrics: { slow_endpoints_24h: 0, failing_endpoints_24h: 0, broken_panels_24h: 0, vercel_hours_flags: 1, vercel_hours_flags_day_h: 7.944 },
  windowMs: { slow_endpoints_24h: 86_400_000, failing_endpoints_24h: 86_400_000, vercel_hours_flags: 86_400_000 },
};
const counted = new Set(D6_METRICS.map(metric => metric.key));

/** The duty's one run, `age` old, as the runner records what `judge` read from `output`. */
function runOf(output: PrecheckOutput, now: number, age: number): DutyRunRecord {
  const judged = judge(D6_METRICS, output);
  return { duty: "d6", at: now - age, trigger: "push", ms: 16_331, ...judged } as DutyRunRecord;
}

test("d6's vercel_hours_flags_day_h is no part by its name, and the red duty gets its push a check-in interval after its newest run", () => {
  const now = Date.UTC(2026, 10, 28, 19, 57);
  const judged = judge(D6_METRICS, D6_OUTPUT);
  assert.equal(judged.verdict, "missed");
  assert.equal(judged.parts, undefined);
  assert.equal(pushMisses([runOf(D6_OUTPUT, now, 16 * MIN)], counted, 180 * MIN, now), null, "16 min after its newest run, no push is due");
  assert.deepEqual(pushMisses([runOf(D6_OUTPUT, now, 181 * MIN)], counted, 180 * MIN, now), ["vercel_hours_flags"]);
});

test("a number the output lists in parts is a part, read against its metric's target, and sets the 15 min pace", () => {
  const now = Date.UTC(2026, 10, 28, 19, 57);
  const output: PrecheckOutput = { ...D6_OUTPUT, parts: ["vercel_hours_flags_day_h"] };
  assert.deepEqual(judge(D6_METRICS, output).parts, { vercel_hours_flags_day_h: { value: 7.944, target: 0, op: "<=", met: false } });
  assert.deepEqual(pushMisses([runOf(output, now, 16 * MIN)], counted, 180 * MIN, now), ["vercel_hours_flags"]);
});

test("a listed part that names no counted metric, a counted metric itself, or no number of the output is left out", () => {
  const output = { ...D6_OUTPUT, metrics: { ...D6_OUTPUT.metrics, day_h: 7.944 }, parts: ["day_h", "vercel_hours_flags", "vercel_hours_flags_week_h"] };
  assert.equal(judge(D6_METRICS, output).parts, undefined);
  assert.equal(judge(D6_METRICS, { ...D6_OUTPUT, parts: "vercel_hours_flags_day_h" } as unknown as PrecheckOutput).parts, undefined, "parts is a list");
});
