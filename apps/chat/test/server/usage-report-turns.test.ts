/**
 * A usage report gives the loop a turn per chunk of the rows it merges and folds (server/usage.ts `usageReport`, usage-store.ts
 * `StoreUsage.usage`, `rowTurns`), and its chart and its table are of one moment whatever a read of the store replaces meanwhile.
 * Until 11-29 a report was one hold of the loop, up to 430 ms on live while the Usage page's panels asked several at once.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/usage-report-turns.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Threads } from "../../server/threads.ts";
import { StoreUsage, usageSlice, type Columns } from "../../server/usage-store.ts";
import { usageReport } from "../../server/usage.ts";

const HOUR = 3_600_000, DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 28, 18, 20, 0);
const threads = { thread: () => undefined, threadsList: () => [] } as unknown as Threads;

/** `days` days of hour sums for `count` threads at `cost` a call. */
function answer(days: number, count: number, cost: number): Columns {
  const names = ["grain", "bucket", "host", "client", "agent", "thread_or_session", "thread_name", "model", "turns", "input", "output", "cache_read", "cache_write",
    "cost_input", "cost_output", "cost_cache_read", "cost_cache_write", "unpriced"] as const;
  const columns = Object.fromEntries(names.map(name => [name, [] as unknown[]])) as Record<typeof names[number], unknown[]>;
  const lastHour = NOW - (NOW % HOUR);
  for (let hour = lastHour - days * DAY; hour <= lastHour; hour += HOUR) {
    for (let thread = 0; thread < count; thread++) {
      const values = ["hour", hour, "us-metal02", "prime", "", `t${thread}`, "", `m${thread % 2}`, 1, 10, 20, 0, 0, cost, 0, 0, 0, 0];
      names.forEach((name, at) => columns[name].push(values[at]));
    }
  }
  return columns;
}

test("a 30-day report takes the loop a chunk of rows at a time, and a full read that lands inside it changes neither its chart nor its table", async () => {
  let now = NOW;
  let cost = 1;
  const store = new StoreUsage({ query: async () => answer(40, 40, cost) }, "t", () => {}, () => now, 600_000);
  await store.pull();

  // With no slice a report takes a turn at each check of its rows, so the count below does not hang on the box's speed.
  usageSlice.ms = 0;
  // A report by itself: 30 days by hour are 720 buckets of 40 threads, 28,800 rows folded 2,000 a turn, and the day sums merged for the table.
  let turns = 0, going = true;
  const count = () => { turns += 1; if (going) setImmediate(count); };
  setImmediate(count);
  const alone = await usageReport(store, threads, { range: "30d", bucket: "hour" }, now);
  going = false;
  assert.ok(turns >= 12, `the loop took ${turns} turns in the report`);

  const asked = usageReport(store, threads, { range: "30d", bucket: "hour" }, now);
  // A turn into the report, a full read of repriced calls replaces every sum.
  await new Promise(resolve => setImmediate(resolve));
  now += 600_000;
  cost = 3;
  await store.pull();
  const report = await asked;
  assert.deepEqual(report, alone);

  // With the slice the server runs with, a read as short as an agent page's 7 days waits for no turn of the loop.
  usageSlice.ms = 20;
  let passes = 0;
  going = true;
  const pass = () => { passes += 1; if (going) setImmediate(pass); };
  setImmediate(pass);
  const today = now - (now % DAY) - 9 * HOUR;
  const week = await store.usage({ since: today - 2 * DAY, until: today, bucketMs: 2 * DAY, threads: ["t1"] });
  going = false;
  assert.equal(week.length, 1);
  assert.ok(passes <= 1, `a 2-day read of one thread waited ${passes} turns`);

  assert.equal(report.buckets.length, 720);
  const chart = report.buckets.reduce((sum, bucket) => sum + bucket.cost.total, 0);
  const table = report.rows.reduce((sum, row) => sum + row.cost.total, 0);
  assert.equal(chart, 720 * 40, "the chart holds the sums of the moment the report was asked");
  assert.equal(table, chart, "and the table holds the same moment's");
  assert.deepEqual(report.series.map(line => [line.key, line.cost.reduce((a, b) => a + b, 0)]).sort(), [["m0", 720 * 20], ["m1", 720 * 20]]);
  // The next report reads the repriced sums.
  const after = await usageReport(store, threads, { range: "30d", bucket: "hour" }, now);
  assert.equal(after.buckets.reduce((sum, bucket) => sum + bucket.cost.total, 0), 3 * 720 * 40);
  assert.equal(after.rows.reduce((sum, row) => sum + row.cost.total, 0), 3 * 720 * 40);
});
