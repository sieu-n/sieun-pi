// Owner 10-10 (c41): "ensure no rogue plugin/bug is breaking the caching". On 12-01 from 18:35Z to 19:35Z the hourly read share fell to 88.8%,
// and three calls that broke inside their 1 h TTL wrote 1.03M of the hour's 2.61M cache tokens (~/work/d5-cache-share-1202/REPORT.md).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cacheBreaks, measureBreaks, parseCalls, SPAN_MS, type CacheCall } from "../scripts/duties/cache-breaks.ts";
import { measureCache, MIN_CALLS } from "../scripts/duties/cache-ratio.ts";
import { withHarness } from "../scripts/duties/skills-and-tools.ts";
import { judge, outputReadings, type DutyMetric, type DutyReading, type DutyRunRecord } from "../src/shared/chat-duties.ts";
import { metricStreaks } from "../src/shared/duty-streak.ts";
import { unreadWindows } from "../scripts/duties/whole-system.ts";
import type { Otel } from "../src/usage/otel.ts";

const duty = JSON.parse(readFileSync(new URL("../scripts/duties/skills-and-tools.duty.json", import.meta.url), "utf8")) as { metrics: DutyMetric[]; readings?: DutyReading[] };
const target = duty.metrics.find(metric => metric.key === "cache_break_share_24h")!.target;
/** ai_usage.model_calls from 12-01 17:35Z to 19:35Z as `callsSql` returns it; the first hour serves only as each session's last call. */
const hour = JSON.parse(readFileSync(new URL("./fixtures/cache-breaks-1201-1835.json", import.meta.url), "utf8")) as Record<string, unknown[]>;
const from = Date.parse("2026-12-01T18:35:00Z");
const end = Date.parse("2026-12-01T19:35:00Z");
const MIN = 60_000;

const call = (start: number, cacheRead: number, cacheWrite: number, long = true): CacheCall =>
  ({ session: "s", name: "job", start, input: 4, cacheRead, cacheWrite, long });

test("the 12-01 18:35Z hour has 1.02M break writes, all from the three calls that broke after the tools prefix", () => {
  const breaks = cacheBreaks(parseCalls(hour), from);
  assert.equal(breaks.writes, 2_607_485);
  assert.equal(breaks.tokens, 1_024_529);
  assert.deepEqual(breaks.sessions.map(row => [row.session.slice(0, 8), row.calls, row.tokens]),
    [["01a189ec", 1, 477_961], ["01a16d23", 1, 285_411], ["01a23286", 1, 261_157]]);
  assert.equal(breaks.share, 39.3);
});

test("a warm call, a first call, an idle gap past the TTL and a compaction write no break tokens", () => {
  const warm = cacheBreaks([call(0, 0, 100_000), call(10_000, 100_000, 2_000)], -1);
  assert.equal(warm.tokens, 0);
  assert.equal(warm.writes, 102_000);
  assert.equal(cacheBreaks([call(0, 0, 100_000), call(64 * MIN, 1_500, 100_000)], -1).tokens, 0, "past the 1 h TTL");
  assert.equal(cacheBreaks([call(0, 0, 100_000), call(10 * MIN, 1_500, 100_000, false)], -1).tokens, 0, "past the 5 min TTL");
  assert.equal(cacheBreaks([call(0, 0, 400_000), call(MIN, 1_500, 60_000)], -1).tokens, 0, "a compaction to 15% of the context");
});

test("a call inside its TTL that rewrites the prompt counts the cached prefix it wrote again", () => {
  const broke = cacheBreaks([call(0, 0, 100_000), call(15 * MIN, 1_500, 100_500)], -1);
  assert.equal(broke.tokens, 100_500 - 2_000);
  assert.equal(cacheBreaks([call(0, 0, 100_000), call(4 * MIN, 1_500, 100_500, false)], -1).tokens, 98_500, "inside the 5 min TTL");
  assert.equal(cacheBreaks([call(0, 0, 100_000), call(15 * MIN, 1_500, 100_500)], 15 * MIN).tokens, 0, "a call before the window only serves as the last call");
});

test("measureBreaks reads 24 h and one more hour from the deduplicated store, and over target names the top 3 sessions", async () => {
  let asked = "";
  const store = () => ({ query: async (sql: string) => { asked = sql; return hour as Record<string, readonly unknown[]>; } });
  const result = await measureBreaks(store, target, end);
  assert.match(asked, /FROM ai_usage\.model_calls FINAL/);
  assert.ok(asked.includes(`toInt64(${end - SPAN_MS - 3_600_000})`) && asked.includes(`toInt64(${end})`));
  assert.equal(result.metrics.cache_writes_from_breaks_24h, cacheBreaks(parseCalls(hour), end - SPAN_MS).tokens);
  assert.ok(result.metrics.cache_break_share_24h! > target);
  assert.equal(result.flagged.length, 3);
  assert.match(result.flagged[0]!.excerpt, /^\d+\.\d% > 10% \(\d\.\d\dM of \d\.\d\dM cache tokens written\); session 01a16d23-809b-7754-8404-135a5460a15d \(staging proof on metal\) wrote 0\.56M of cached prompt again in 2 calls inside its cache TTL$/);
  assert.deepEqual(result.flagged.map(slice => /session (\w{8})/.exec(slice.excerpt)![1]), ["01a16d23", "01a23286", "01a189ec"]);
  const verdict = judge(duty.metrics, withHarness({ metrics: { checks_failed: 0, owner_fixes: 0 }, flagged: [] },
    { metrics: { skills_to_prune: 0, cache_read_ratio_24h: 95, ...result.metrics }, flagged: result.flagged }));
  assert.equal(verdict.verdict, "missed");
  assert.equal(verdict.metrics.cache_break_share_24h!.met, false);
});

test("a store that does not answer leaves the break share unmeasured, never 0", async () => {
  const result = await measureBreaks(() => ({ query: async () => { throw new Error("grafana 502: bad gateway"); } }), target, end);
  assert.deepEqual(result.metrics, {});
  assert.match(result.flagged[0]!.excerpt, /^cache_break_share_24h not measured: ai_usage\.model_calls did not answer: grafana 502/);
});

test("d5 judges the break share and the daily read share, and the hourly read share is a reading with no target", async () => {
  // owner_fixes is a reading since 12-03: it counts sign-ins only the owner's own password passes, which c178 keeps off For you.
  assert.deepEqual(duty.metrics.map(metric => metric.key), ["skills_or_tools_to_fix", "cache_break_share_24h", "cache_read_ratio_24h"]);
  assert.deepEqual(duty.readings?.map(reading => reading.key), ["cache_read_ratio_1h", "owner_fixes"]);
  const low: Otel = { rows: async sql => sql.includes("stop_reason") ? [{ provider: "anthropic", stop_reason: "stop", value: MIN_CALLS }]
    : [{ kind: "input", value: 1_000 }, { kind: "cache_read", value: 50_000 }, { kind: "cache_write", value: 49_000 }].map(row => ({ box: "metal", provider: "anthropic", model: "m", ...row })) };
  const cache = await measureCache(low, { cache_read_ratio_24h: 94 }, end);
  assert.equal(cache.metrics.cache_read_ratio_1h, 50);
  assert.equal(cache.flagged.some(slice => slice.kind === "cache_read_ratio_1h"), false);
  const output = { metrics: { skills_to_prune: 0, cache_break_share_24h: 5, ...cache.metrics }, flagged: cache.flagged };
  assert.deepEqual(outputReadings(duty.readings, output), { cache_read_ratio_1h: 50 });
  assert.equal(judge(duty.metrics, withHarness({ metrics: { checks_failed: 0, owner_fixes: 0 }, flagged: [] }, output)).metrics.cache_read_ratio_1h, undefined);
});

test("lastEventAt names the newest break the 24 h share counts, through withHarness, so d9 reads the red share as live or quiet", async () => {
  const result = await measureBreaks(() => ({ query: async () => hour as Record<string, readonly unknown[]> }), target, end);
  const calls = parseCalls(hour);
  const newest = result.lastEventAt!.cache_break_share_24h!;
  assert.ok(newest > end - SPAN_MS && newest <= end);
  assert.equal(newest, cacheBreaks(calls, end - SPAN_MS).lastAt);
  assert.ok(calls.some(call => call.start === newest));
  assert.equal(cacheBreaks([call(0, 0, 100_000), call(10_000, 100_000, 2_000)], -1).lastAt, undefined, "no break, no event");
  const output = withHarness({ metrics: { checks_failed: 0, owner_fixes: 0 }, flagged: [] },
    { metrics: { skills_to_prune: 0, cache_read_ratio_24h: 95, ...result.metrics }, flagged: result.flagged, lastEventAt: result.lastEventAt! });
  const verdict = judge(duty.metrics, output);
  assert.equal(verdict.metrics.cache_break_share_24h!.lastEventAt, newest);
  assert.deepEqual(unreadWindows(["cache_break_share_24h"], verdict.metrics), []);
  const run = (at: number): DutyRunRecord => ({ duty: "d5", at, trigger: "schedule", ms: 1, verdict: "missed", summary: "", metrics: verdict.metrics });
  assert.equal(metricStreaks([run(newest + 2 * 3_600_000), run(newest + 3_600_000)]).find(streak => streak.key === "cache_break_share_24h")?.quietSince, newest, "quiet: no break since the run before");
  assert.equal(metricStreaks([run(newest + 60_000), run(newest - 60_000)]).find(streak => streak.key === "cache_break_share_24h")?.quietSince, undefined, "live: a break after the run before");
});
