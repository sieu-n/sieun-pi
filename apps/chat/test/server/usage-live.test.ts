/**
 * api/usage/live: Prime's per-second card (server/usage.ts `usageLive`), the tokens of the minute before the last 10 s tick over 60 and that
 * rate every 10 s over 10 min, read from the 10 s sums. test/server/usage-store.test.ts checks the same rate against a real ClickHouse.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/usage-live.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIVE_REUSE_MS, LIVE_TICK_MS, StoreUsage, type Columns, type UsageRange, type UsageTotal } from "../../server/usage-store.ts";
import { usageLive } from "../../server/usage.ts";

test("api/usage/live sums the minute before each 10 s tick over 60, and its thread and host filters keep only their rows", async () => {
  const now = Date.UTC(2026, 10, 22, 5, 30, 17, 250);
  const calls = Array.from({ length: 300 }, (_, i) => ({ thread: i % 3 ? "t" : "u", host: i % 4 ? "us-metal02" : "mbp", at: now - ((i * 7_919) % 900_000), output: 1 + (i % 17) }));
  const asked: UsageRange[] = [];
  const sums = {
    async usage(range: UsageRange): Promise<UsageTotal[]> {
      asked.push(range);
      return calls.filter(c => c.at >= range.since && c.at < range.until && (!range.threads || range.threads.includes(c.thread))).map(c => ({
        bucket: range.since + Math.floor((c.at - range.since) / range.bucketMs) * range.bucketMs, host: c.host, client: "pi-host", agent: "", thread: c.thread,
        threadName: "", model: "m", series: `${c.host}\u0000pi-host\u0000\u0000${c.thread}\u0000m`, chat: `${c.host}\u0000pi-host\u0000\u0000${c.thread}`, turns: 1, input: 3, output: c.output, cacheRead: 7, cacheWrite: 11, cost: 1, costInput: 0.25, costOutput: 0.25, costCacheRead: 0.25,
        costCacheWrite: 0.25, unpriced: 0,
      }));
    },
  };
  const at = Math.floor(now / LIVE_TICK_MS) * LIVE_TICK_MS;
  const rate = (end: number, keep: (c: (typeof calls)[number]) => boolean = () => true) => {
    const inMinute = calls.filter(c => c.at >= end - 60_000 && c.at < end && keep(c));
    return { output: inMinute.reduce((sum, c) => sum + c.output, 0) / 60, total: inMinute.reduce((sum, c) => sum + 3 + c.output + 7 + 11, 0) / 60 };
  };
  const live = await usageLive(sums, {}, now);
  assert.equal(live.at, at);
  assert.equal(live.spark.total.length, 61);
  assert.deepEqual(live.perSecond, rate(at));
  for (const i of [0, 17, 59]) {
    const end = at - (60 - i) * LIVE_TICK_MS;
    assert.deepEqual({ output: live.spark.output[i], total: live.spark.total[i] }, rate(end), `the spark point ending ${end}`);
  }
  assert.deepEqual(asked.map(r => [r.until, r.bucketMs]), [[at, LIVE_TICK_MS]], "one read of 10 s buckets that ends on the tick");
  assert.deepEqual((await usageLive(sums, { thread: "u" }, now)).perSecond, rate(at, c => c.thread === "u"));
  assert.deepEqual((await usageLive(sums, { host: "mbp" }, now)).perSecond, rate(at, c => c.host === "mbp"));
});

type Call = { at: number; seenAt: number; host: string; client: string; thread: string; input: number; output: number; cacheRead: number; cacheWrite: number };

/**
 * A fake store of `calls`, each seen from its `seenAt` on, as a collector sends it seconds after it ran. It answers the store's two queries
 * the way ClickHouse does: the hour marks (`marksSql`), and the sums of each grain the query names, in that grain's buckets from its start
 * on (`pullSql`).
 */
function fakeCallStore(calls: Call[], clock: () => number) {
  const queries: string[] = [];
  const query = async (sql: string): Promise<Columns> => {
    queries.push(sql);
    await new Promise(resolve => setImmediate(resolve));
    const seen = calls.filter(c => c.seenAt <= clock());
    if (sql.includes("max(collected_at)")) {
      const hours = [...new Set(seen.map(c => c.at - (c.at % 3_600_000)))];
      return { hour: hours, calls: hours.map(h => seen.filter(c => c.at - (c.at % 3_600_000) === h).length), newest: hours.map(() => 1) };
    }
    const grains = [...sql.matchAll(/\('(\w+)', (\d+), (-?\d+)\)/g)].map(m => ({ grain: m[1]!, ms: Number(m[2]), from: Number(m[3]) }));
    const sums = new Map<string, Record<string, string | number>>();
    for (const g of grains) {
      for (const c of seen) {
        if (c.at < g.from) continue;
        const bucket = c.at - (c.at % g.ms);
        const key = [g.grain, bucket, c.host, c.client, c.thread].join("|");
        const row = sums.get(key) ?? { grain: g.grain, bucket, host: c.host, client: c.client, agent: "", thread_or_session: c.thread, thread_name: "", model: "m", turns: 0, input: 0, output: 0,
          cache_read: 0, cache_write: 0, cost_input: 0, cost_output: 0, cost_cache_read: 0, cost_cache_write: 0, unpriced: 0 };
        for (const [field, n] of [["turns", 1], ["input", c.input], ["output", c.output], ["cache_read", c.cacheRead], ["cache_write", c.cacheWrite]] as const) (row[field] as number) += n;
        sums.set(key, row);
      }
    }
    const rows = [...sums.values()];
    const names = ["grain", "bucket", "host", "client", "agent", "thread_or_session", "thread_name", "model", "turns", "input", "output", "cache_read", "cache_write", "cost_input",
      "cost_output", "cost_cache_read", "cost_cache_write", "unpriced"];
    return Object.fromEntries(names.map(name => [name, rows.map(row => row[name])]));
  };
  return { queries, query };
}

test("a live reader polling every 10 s reads only the last 10 s sums at each poll, never the marks or the hours, and gets the rate a read of every grain gives", async () => {
  const start = Date.UTC(2026, 11, 7, 3, 12, 4, 380);
  let now = start;
  let x = 7;
  const rand = () => ((x = (x * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  // 2,400 calls over the 40 min from 30 min before the first poll, each seen 1 to 12 s after it ran.
  const calls: Call[] = Array.from({ length: 2400 }, (_, i) => {
    const at = start - 30 * 60_000 + Math.floor(rand() * 40 * 60_000);
    return { at, seenAt: at + 1_000 + Math.floor(rand() * 11_000), host: i % 3 ? "us-metal02" : "mbp", client: i % 5 ? "pi-host" : "prime", thread: `t${i % 4}`,
      input: 1 + Math.floor(rand() * 900), output: Math.floor(rand() * 400), cacheRead: Math.floor(rand() * 9_000), cacheWrite: Math.floor(rand() * 700) };
  });
  const fake = fakeCallStore(calls, () => now);
  const store = new StoreUsage(fake, "t", () => {}, () => now, 600_000);
  now += 3_600_000;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fake.queries.length, 0, "no reader, no read");
  now = start;

  /** The rate a direct count of the calls seen by now gives for the minute before each tick. */
  const expected = (end: number, keep: (c: Call) => boolean = () => true) => {
    const inMinute = calls.filter(c => c.seenAt <= now && c.at >= end - 60_000 && c.at < end && keep(c));
    return { output: inMinute.reduce((sum, c) => sum + c.output, 0) / 60, total: inMinute.reduce((sum, c) => sum + c.input + c.output + c.cacheRead + c.cacheWrite, 0) / 60 };
  };
  const polls = 61;
  for (let i = 0; i < polls; i++) {
    const live = await usageLive(store, {}, now);
    assert.deepEqual(live.perSecond, expected(live.at), `poll ${i} has a reading of its own, as of the poll`);
    assert.equal(live.staleSince, undefined);
    now += 10_000;
  }
  assert.equal(fake.queries.length, polls, "one read at each 10 s poll, since the reuse window is 5 s");
  assert.ok(10_000 > LIVE_REUSE_MS);
  for (const sql of fake.queries) {
    assert.doesNotMatch(sql, /max\(collected_at\)|'hour'|'minute'|FINAL/, "no marks read, no hour or minute sums");
    assert.match(sql, /\('tick', 10000, \d+\)/);
  }
  const fromOf = (sql: string) => Number(/\('tick', 10000, (\d+)\)/.exec(sql)![1]);
  assert.equal(fromOf(fake.queries[0]!), Math.floor((start - 670_000) / 10_000) * 10_000, "the first read seeds the 11 min of ticks");
  assert.equal(fromOf(fake.queries[1]!), Math.floor((start - 70_000) / 10_000) * 10_000, "a later read starts the live minute and a tick before the last read");

  // A store read of every grain at the same moment gives the same answer, filters included.
  now -= 10_000;
  const full = new StoreUsage(fakeCallStore(calls, () => now), "t", () => {}, () => now, 600_000);
  await full.pull();
  for (const opts of [{}, { thread: "t1" }, { host: "mbp" }, { client: "prime" }]) {
    assert.deepEqual(await usageLive(store, opts, now), await usageLive(full, opts, now), `the same rate and spark as a full read, ${JSON.stringify(opts)}`);
  }
  const reads = fake.queries.length;
  now += 30 * 60_000;
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(fake.queries.length, reads, "no read after the last reader left");
});
