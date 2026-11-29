/**
 * A full read of the usage store (server/usage-store.ts `takeFull`) builds its rows and day sums a chunk per turn of the loop and swaps
 * them in one step. Until 11-29 it was one hold of the loop: on live a handler began 553 to 849 ms late every 10 min behind it.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/usage-full-read.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { framesOf, grafanaReader, StoreUsage, type Columns } from "../../server/usage-store.ts";

const HOUR = 3_600_000, DAY = 86_400_000, SEOUL = 9 * HOUR;
/** 2026-11-29 03:00 KST, so the Seoul day began 3 h before. */
const NOW = Date.UTC(2026, 10, 28, 18, 0, 0);
const dayOf = (at: number): number => Math.floor((at + SEOUL) / DAY) * DAY - SEOUL;

/** An answer of `days` days of hour sums for `threads` threads, each call costing `cost`, plus one minute sum and one 10 s sum. */
function answer(days: number, threads: number, cost: number): Columns {
  const names = ["grain", "bucket", "host", "client", "agent", "thread_or_session", "thread_name", "model", "turns", "input", "output", "cache_read", "cache_write",
    "cost_input", "cost_output", "cost_cache_read", "cost_cache_write", "unpriced"] as const;
  const columns = Object.fromEntries(names.map(name => [name, [] as unknown[]])) as Record<typeof names[number], unknown[]>;
  const row = (grain: string, bucket: number, thread: string) => {
    const values = [grain, bucket, "us-metal02", "prime", "", thread, "", "m", 1, 10, 20, 0, 0, cost, 0, 0, 0, 0];
    names.forEach((name, at) => columns[name].push(values[at]));
  };
  const lastHour = NOW - (NOW % HOUR);
  for (let hour = lastHour - days * DAY; hour <= lastHour; hour += HOUR) for (let thread = 0; thread < threads; thread++) row("hour", hour, `t${thread}`);
  row("minute", NOW - (NOW % 60_000), "t0");
  row("tick", NOW - (NOW % 10_000), "t0");
  return columns;
}

/** The loop's turns from now until `stop()`, counted by a chain of immediates. */
function turns(): () => number {
  let count = 0, going = true;
  const next = () => { count++; if (going) setImmediate(next); };
  setImmediate(next);
  return () => { going = false; return count; };
}

test("a full read gives the loop a turn per chunk of rows, and a call in the middle of it reads the sums of the read before, whole", async () => {
  let now = NOW;
  let cost = 1;
  let answered: () => void = () => {};
  const store = new StoreUsage({ query: async () => { answered(); return answer(40, 60, cost); } }, "t", () => {}, () => now, 600_000);
  await store.pull();
  const today = dayOf(NOW);
  const days = { since: today - 30 * DAY, until: today, bucketMs: 30 * DAY };
  const hours = { since: today - 30 * DAY, until: today, bucketMs: HOUR };
  const total = (rows: readonly { cost: number }[]): number => rows.reduce((sum, row) => sum + row.cost, 0);
  // 30 whole Seoul days of 24 hours for 60 threads at 1 a call, from the day sums and from the hour sums.
  assert.equal(total(await store.usage(days)), 30 * 24 * 60);
  assert.equal(total(await store.usage(hours)), 30 * 24 * 60);

  // The next full read, 10 min later, answers with every call repriced to 2.
  now += 600_000;
  cost = 2;
  const queried = new Promise<void>(resolve => (answered = resolve));
  const counted = turns();
  const pull = store.pull();
  await queried;
  // A turn into the take, the rows of the new read are being built: a call reads the old sums from both the days and the hours.
  await new Promise(resolve => setImmediate(resolve));
  const [midDays, midHours] = [total(await store.usage(days)), total(await store.usage(hours))];
  await pull;
  const took = counted();
  assert.deepEqual([midDays, midHours], [30 * 24 * 60, 30 * 24 * 60], "a call inside a full read never reads new hours beside old days");
  // 57,662 rows at 2,000 a turn are 29 turns for the rows, and the day sums of 41 days of 60 series take one more.
  assert.ok(took >= 25, `the loop took ${took} turns in a full read of 57,662 rows`);
  assert.equal(total(await store.usage(days)), 2 * 30 * 24 * 60);
  assert.equal(total(await store.usage(hours)), 2 * 30 * 24 * 60);
  // The day sums hold what the hour sums hold, day by day.
  for (let day = today - 30 * DAY; day < today; day += DAY) {
    const byDay = total(await store.usage({ since: day, until: day + DAY, bucketMs: DAY }));
    const byHour = total(await store.usage({ since: day, until: day + DAY, bucketMs: HOUR }));
    assert.equal(byDay, byHour, `the day of ${new Date(day).toISOString()}`);
    assert.equal(byDay, 2 * 24 * 60);
  }
});

/** Grafana's answer for `columns`, as the prod Grafana wrote one on 11-29: the schema with the query in it, then the columns. */
function grafanaText(columns: Record<string, readonly unknown[]>, sql = "SELECT [1, 2] AS \"data\" FROM t"): string {
  const names = Object.keys(columns);
  return JSON.stringify({ results: { A: { status: 200, frames: [{
    schema: { name: "A", refId: "A", meta: { typeVersion: [0, 0], executedQueryString: sql }, fields: names.map(name => ({ name, type: "string" })) },
    data: { values: names.map(name => columns[name]) },
  }] } } });
}

test("a long Grafana answer parsed a column per turn equals one JSON.parse of it, with any text in its strings", async () => {
  // Thread names with every character the column cut reads: brackets, quotes, backslashes before a quote, commas and the cut's own marker.
  const odd = ["plain", "a ] b", "a [ b", 'say "hi"', "ends in a backslash \\", 'a backslash and a quote \\"', "\\\\", "", "],[", '"data":{"values":[', "한글 · 🙂", "tab\tline\nfeed", "]"];
  const rows = 60_000;
  const columns = {
    grain: Array.from({ length: rows }, () => "hour"), bucket: Array.from({ length: rows }, (_, at) => at * 3_600_000),
    thread_name: Array.from({ length: rows }, (_, at) => `${odd[at % odd.length]} ${at}`), empty: Array.from({ length: rows }, () => null),
    cost: Array.from({ length: rows }, (_, at) => at / 7), exp: Array.from({ length: rows }, (_, at) => at * 1e21),
  };
  const text = grafanaText(columns);
  assert.ok(text.length > 1 << 20);
  const counted = turns();
  const parsed = await framesOf(Buffer.from(text));
  const took = counted();
  assert.deepEqual(parsed, JSON.parse(text));
  assert.ok(took >= 2 * Object.keys(columns).length, `the loop took ${took} turns in the parse of ${Object.keys(columns).length} columns`);
  // The marker inside a string of the columns, an answer with two frames, a nested column and a short answer are parsed in one call, to the same value.
  const twice = JSON.stringify({ results: { A: { frames: [JSON.parse(text).results.A.frames[0], JSON.parse(text).results.A.frames[0]] } } });
  const nested = grafanaText({ ...columns, pairs: Array.from({ length: rows }, (_, at) => [at, "x]"]) });
  for (const other of [twice, nested, grafanaText({ grain: ["hour"], thread_name: ["a ] b"] }), grafanaText({ ...columns, thread_name: columns.thread_name.map(() => '"data":{"values":[') }),
    grafanaText({}).padEnd((1 << 20) + 10, " "), `{"message":"${"x".repeat(1 << 20)}"}`]) {
    assert.deepEqual(await framesOf(Buffer.from(other)), JSON.parse(other));
  }
  await assert.rejects(framesOf(Buffer.from(text.slice(0, -40))), SyntaxError);
});

test("the Grafana transport reads a long answer's columns through the column parse", async () => {
  const columns = answer(30, 60, 1);
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    // In pieces, as a long body arrives; the cut falls inside a multi-byte character.
    const body = Buffer.from(grafanaText({ ...columns, thread_name: columns.thread_name!.map(() => "스레드 ] 이름") }));
    for (let at = 0; at < body.length; at += 65_537) res.write(body.subarray(at, at + 65_537));
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-usage-full-"));
  try {
    writeFileSync(join(dir, "token"), "t");
    const reader = grafanaReader({ transport: "grafana", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, table: "t", datasource: "d", tokenFile: join(dir, "token") });
    const read = await reader.query("SELECT 1");
    assert.deepEqual(Object.keys(read), Object.keys(columns));
    assert.deepEqual(read.bucket, columns.bucket);
    assert.equal(read.thread_name!.length, columns.grain!.length);
    assert.ok(read.thread_name!.every(name => name === "스레드 ] 이름"));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
