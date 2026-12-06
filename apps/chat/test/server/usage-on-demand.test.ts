/**
 * The usage store is read only for a reader (server/usage-store.ts `StoreUsage.fresh`). With no reader no query goes out, a first reader gets
 * the store as it is now, readers within 10 s of the last read take the kept sums, the live rate reads only the 10 s sums
 * (`StoreUsage.freshLive`), and the reads stop when the last reader leaves, the kept
 * answers' rebuild included. The first two tests use a fake store and a fake clock. The last reads a real ClickHouse at USAGE_STORE_TEST_URL
 * as usage-store.test.ts does, and skips with none there.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Threads } from "../../server/threads.ts";
import { usageLive } from "../../server/usage.ts";
import { UsageAnswers } from "../../server/usage-answers.ts";
import { clickhouseReader, StoreUsage, type Columns } from "../../server/usage-store.ts";
import { fromColumns } from "../../web/src/lib/api/shared/usage-columns.ts";
import type { UsageReport } from "../../web/src/lib/api/types.ts";

const threads = { thread: () => undefined, threadsList: () => [] } as unknown as Threads;
const SEC = 1_000, MIN = 60_000, HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 5, 22, 37, 41, 512);
const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A fake store whose every sum is one call of `cost` in the hour that holds the read's time; the marks query gets that hour's mark. */
function fakeStore(clock: () => number) {
  const state = { cost: 3, queries: [] as string[] };
  const query = async (sql: string): Promise<Columns> => {
    state.queries.push(sql);
    // The answer comes a turn of the loop later, as a store's does, so a read that goes out with a call lands after that call's answer.
    await new Promise(resolve => setImmediate(resolve));
    const hour = clock() - (clock() % HOUR);
    if (sql.includes("max(collected_at)")) return { hour: [hour], calls: [1], newest: [state.cost] };
    return {
      grain: ["hour"], bucket: [hour], host: ["us-metal02"], client: ["prime"], agent: [""], thread_or_session: ["t1"], thread_name: [""], model: ["m"],
      turns: [1], input: [10], output: [20], cache_read: [0], cache_write: [0], cost_input: [state.cost], cost_output: [0], cost_cache_read: [0], cost_cache_write: [0], unpriced: [0],
    };
  };
  return Object.assign(state, { query });
}
const reportCost = async (answers: UsageAnswers) => fromColumns(await answers.report({ range: "24h" })).rows.reduce((sum, row) => sum + row.cost.total, 0);

test("with no reader the store gets no query, an open page reads every grain once a minute and the 10 s sums at its live polls, and the reads stop when the page leaves", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = NOW;
  const fake = fakeStore(() => now);
  const store = new StoreUsage(fake, "t", () => {}, () => now, 10 * MIN);
  const answers = new UsageAnswers(store, threads, () => now);
  answers.start();
  const pass = async (ms: number) => {
    for (let at = 0; at < ms; at += SEC) {
      now += SEC;
      t.mock.timers.tick(SEC);
    }
    await settle();
  };
  await store.prepare();
  await pass(HOUR);
  assert.equal(fake.queries.length, 0, "an hour with no reader asks the store nothing");

  // The Usage page: its report once a minute and its live rate every 5 s (pages/usage/UsagePage.svelte, LiveRate.svelte), for 2 min.
  for (let at = 0; at < 2 * MIN; at += 5 * SEC) {
    if (at % MIN === 0) await answers.report({ range: "1h", bucket: "minute" });
    await usageLive(store, {}, now);
    await pass(5 * SEC);
  }
  const live = fake.queries.filter(sql => !sql.includes("('hour'"));
  assert.equal(fake.queries.length - live.length, (2 * MIN) / MIN, "one read of every grain for each report");
  assert.equal(live.length, (2 * MIN) / (5 * SEC) - 2, "and one read of only the 10 s sums at each other live poll");

  const open = fake.queries.length;
  await pass(30 * MIN);
  assert.equal(fake.queries.length, open, "no read after the last reader left, while the kept answers are built again for 3 min");
  answers.stop();
});

test("a first reader waits for a read of the store as it is now, and a reader within two reads' span gets the kept sums at once", async () => {
  let now = NOW;
  const fake = fakeStore(() => now);
  const store = new StoreUsage(fake, "t", () => {}, () => now, 10 * MIN);
  const answers = new UsageAnswers(store, threads, () => now);
  assert.equal(await reportCost(answers), 3);
  assert.equal(fake.queries.length, 1, "the first reader's one full read");

  fake.cost = 5;
  now += HOUR;
  assert.equal(await reportCost(answers), 5, "after an hour with no reader the reader waits for the read and sees the store now");
  const reads = fake.queries.length;

  fake.cost = 7;
  now += 5 * SEC;
  assert.equal(await reportCost(answers), 5, "5 s on, the kept sums");
  assert.equal(fake.queries.length, reads, "and no read");
  now += 10 * SEC;
  assert.equal(await reportCost(answers), 5, "15 s on, the kept sums answer while a read goes out");
  await settle();
  assert.ok(fake.queries.length > reads, "the read went out");
  assert.equal(await reportCost(answers), 7, "and the next call has it");
});

const URL_ = process.env.USAGE_STORE_TEST_URL ?? "http://127.0.0.1:18123/";
const DB = `usage_demand_test_${process.pid}`;
const TABLE = `${DB}.model_calls`;
async function ch(sql: string, body?: string): Promise<string> {
  const response = await fetch(`${URL_}?query=${encodeURIComponent(sql)}`, { method: "POST", ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.status} ${text}`);
  return text;
}
const reachable = await fetch(`${URL_}ping`).then(r => r.ok, () => false);
const skip = reachable ? false : `no ClickHouse at ${URL_}`;

before(async () => {
  if (!reachable) return;
  const schemaPath = [join(import.meta.dirname, "../../../../components/usage-collector/schema.sql"), join(homedir(), "src/sieun-pi/components/usage-collector/schema.sql")].find(existsSync)!;
  const text = readFileSync(schemaPath, "utf8");
  const database = /CREATE DATABASE IF NOT EXISTS (\w+)/.exec(text)![1]!;
  const schema = text.replaceAll(`${database}.`, `${DB}.`).replace(/^CREATE DATABASE.*$/m, "");
  await ch(`CREATE DATABASE ${DB}`);
  for (const statement of schema.replace(/--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await ch(statement);
});
after(async () => {
  if (reachable) await ch(`DROP DATABASE IF EXISTS ${DB}`);
});

/** `count` calls with call_at spread over `span` before `end`, from a seeded random. */
function calls(count: number, seed: number, end: number, span: number) {
  let x = seed;
  const rand = () => ((x = (x * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  return Array.from({ length: count }, (_, i) => ({
    source_key: `prime:${seed}:${i}`, call_at: new Date(Math.floor(end - rand() * span)).toISOString().replace("T", " ").replace("Z", ""), host: i % 2 ? "mbp" : "us-metal02",
    client: "prime", agent: "", thread: `t${i % 7}`, thread_name: "", session: `s${i % 11}`, provider: "anthropic", model: "anthropic/claude-opus-5-5",
    input_tokens: 1 + Math.floor(rand() * 5000), output_tokens: Math.floor(rand() * 900), cache_read_tokens: Math.floor(rand() * 90_000), cache_write_tokens: Math.floor(rand() * 9000),
    cost_input_usd: (rand() * 0.02).toFixed(9), cost_output_usd: (rand() * 0.05).toFixed(9), cost_cache_read_usd: (rand() * 0.03).toFixed(9), cost_cache_write_usd: (rand() * 0.04).toFixed(9),
    cost_source: "reported",
  }));
}
const insert = (rows: ReturnType<typeof calls>) =>
  ch(`INSERT INTO ${TABLE} (source_key, call_at, host, client, agent, thread, thread_name, session, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_input_usd, cost_output_usd, cost_cache_read_usd, cost_cache_write_usd, cost_source) FORMAT JSONEachRow`,
    rows.map(row => JSON.stringify(row)).join("\n"));
const round = (n: number) => Math.round(n * 1e6) / 1e6;
const ms = (at: number) => `fromUnixTimestamp64Milli(toInt64(${at}))`;
/** The store's own turns, tokens and cost over the report's range, read directly with FINAL. */
async function direct(since: number, until: number) {
  const text = await ch(`SELECT toFloat64(count()) AS turns, toFloat64(sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)) AS tokens,
    toFloat64(sum(cost_usd)) AS cost FROM ${TABLE} FINAL WHERE call_at >= ${ms(since)} AND call_at < ${ms(until)} FORMAT JSONEachRow`);
  const row = JSON.parse(text) as { turns: number; tokens: number; cost: number };
  return { turns: row.turns, tokens: row.tokens, cost: round(row.cost) };
}
const shown = (report: UsageReport) => ({
  turns: report.rows.reduce((sum, row) => sum + row.turns, 0),
  tokens: report.rows.reduce((sum, row) => sum + row.tokens.input + row.tokens.output + row.tokens.cacheRead + row.tokens.cacheWrite, 0),
  cost: round(report.rows.reduce((sum, row) => sum + row.cost.total, 0)),
});

test("a reader after hours with no reader sees what a direct query of the store sees, late and repriced calls included", { skip }, async () => {
  await insert(calls(3000, 21, NOW, 3 * 24 * HOUR));
  let now = NOW;
  let queries = 0;
  const lines: string[] = [];
  const reader = clickhouseReader({ transport: "clickhouse", url: URL_, table: TABLE });
  const store = new StoreUsage({ query: sql => (queries++, reader.query(sql)) }, TABLE, line => lines.push(line), () => now, 10 * MIN);
  const answers = new UsageAnswers(store, threads, () => now);
  const check = async (what: string) => {
    for (const [range, bucket] of [["1h", "minute"], ["24h", "hour"], ["7d", "day"]] as const) {
      const report = fromColumns(await answers.report({ range, bucket }));
      assert.deepEqual(shown(report), await direct(report.since, report.until), `${what}: ${range} by ${bucket}`);
    }
    const at = Math.floor(now / 10_000) * 10_000;
    const live = await usageLive(store, {}, now);
    const minute = await direct(at - MIN, at);
    assert.equal(round(live.perSecond.total), round(minute.tokens / 60), `${what}: the live rate`);
  };
  await check("the first reader");
  now += 10 * MIN;
  await check("a reader 10 min on, whose read takes the marks");

  // Two hours with no reader, while calls come, one call comes 2 days late and one old call is priced again.
  const old = calls(3000, 21, NOW, 3 * 24 * HOUR)[0]!;
  await insert([...calls(400, 22, NOW + 2 * HOUR, 2 * HOUR), { ...calls(1, 23, NOW - 2 * 24 * HOUR, HOUR)[0]! }, { ...old, cost_output_usd: "9.000000000" }]);
  const before = queries;
  now += 2 * HOUR;
  await settle();
  assert.equal(queries, before, "no query in the two hours with no reader");
  await check("the reader after two hours");
  assert.equal(lines.filter(line => line.includes("full read")).length, 2, "the first read and the one that took the marks");
  assert.match(lines.find(line => line.includes("changed hours read")) ?? "", /: [1-9]\d* of \d+ hours moved/, "the read after the gap read only the hours that moved");
});
