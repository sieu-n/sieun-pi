/**
 * Usage from the one store of model calls, the ClickHouse table `ai_usage.model_calls` that a collector on each host fills from every chat client
 * (components/usage-collector). The chat keeps its sums by hour, minute and 10 s in memory, so api/usage answers with no call to the store.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { open, readFile, rename } from "node:fs/promises";
import { BUCKET_MS, RANGE_BUCKETS, RANGE_MS, USAGE_RANGES } from "../web/src/lib/api/shared/usage-range.ts";

/**
 * Where the store is and how to read it, from the JSON file `APPS_CHAT_USAGE_STORE` names (the live unit names
 * ~/.config/sieun-pi/usage-store.json). `clickhouse` posts SQL to a ClickHouse HTTP port;
 * `grafana` sends it through Grafana's `/api/ds/query` to the ClickHouse datasource `datasource`, which is how prod reads it, since prod
 * ClickHouse binds only 127.0.0.1 on us-metal01. A secret is read from a file: the whole file, or the JSON key `tokenKey` or `passwordKey`.
 */
export type UsageStoreConfig =
  | { transport: "clickhouse"; url: string; table: string; user?: string; passwordFile?: string; passwordKey?: string }
  | { transport: "grafana"; url: string; table: string; datasource: string; tokenFile: string; tokenKey?: string };

/**
 * A range of the kept sums, in buckets of `bucketMs` from `since`, of every thread or only `threads`, and with `agent` also the pi-host sums
 * the collector booked under that agent name on other threads, such as the test agents its jobs made (apps/chat `POST /api/usage/agents`).
 */
export type UsageRange = { since: number; until: number; bucketMs: number; threads?: string[]; agent?: string };
/**
 * One bucket's sums for one host, client, agent, thread and model; `bucket` is the bucket's first epoch ms. `client` is the chat client
 * (pi-host, prime, claude-code, codex, aside, vent and more), `agent` the agent when the client knows it, else "", and a client with no
 * threads names its session as the thread. `threadName` is the name the collector saw, else "".
 */
export interface UsageTotal {
  bucket: number; host: string; client: string; agent: string; thread: string; threadName: string; model: string;
  /** host, client, agent, thread and model as one key, made once per read so a fold keys each row with no new string. */
  series: string;
  /** host, client, agent and thread as one key, made with `series`, so the chat table keys each row with no new string. */
  chat: string; turns: number;
  input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; costInput: number; costOutput: number; costCacheRead: number; costCacheWrite: number;
  /** The calls with no recorded cost and no price (cost_source "unpriced:..."), which count in the tokens and not in the cost. */
  unpriced: number;
}
/** What api/usage and an agent's config read: the kept sums of `StoreUsage`, or the fixture's own. */
export interface UsageSums {
  usage(range: UsageRange): Promise<UsageTotal[]>;
  /** When the sums were last read, while the store has not answered since; else undefined. */
  staleSince?(): number | undefined;
  /** False until the first read or a fresh snapshot gives sums, while a `usage` call waits for them. */
  ready?(): boolean;
  /** A count that moves each time the sums or `staleSince` change, so an answer built from them stays good until it moves. */
  version?(): number;
  /**
   * Called by each reader of the sums before it reads them: a route that answers the user, never a loop. With no reader the store is not
   * read. `usage` alone reads the kept sums as they are, as the kept answers' rebuild does.
   */
  fresh?(): Promise<void>;
  /**
   * `fresh` for the live rate: brings only the 10 s sums up to date (`StoreUsage.freshLive`), so a readout that polls all day reads no hours,
   * minutes or marks.
   */
  freshLive?(): Promise<void>;
  /** When the 10 s sums were last read, while every read of them since failed; else undefined. */
  liveStaleSince?(): number | undefined;
}

/** One answer column by column, as ClickHouse's JSONColumns and Grafana's data frames both give it. */
export type Columns = Record<string, readonly unknown[]>;

export interface StoreReader {
  query(sql: string): Promise<Columns>;
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !value) throw new Error(`usage store config: ${what} must be a non-empty string`);
  return value;
};

/** Parses the config file's JSON at the edge, so the rest trusts its shape. */
export function parseUsageStoreConfig(raw: unknown): UsageStoreConfig {
  if (!raw || typeof raw !== "object") throw new Error("usage store config: not an object");
  const o = raw as Record<string, unknown>;
  const opt = (key: string) => (o[key] === undefined ? {} : { [key]: str(o[key], key) });
  if (o.transport === "clickhouse") return { transport: "clickhouse", url: str(o.url, "url"), table: str(o.table, "table"), ...opt("user"), ...opt("passwordFile"), ...opt("passwordKey") };
  if (o.transport === "grafana") {
    return { transport: "grafana", url: str(o.url, "url"), table: str(o.table, "table"), datasource: str(o.datasource, "datasource"), tokenFile: str(o.tokenFile, "tokenFile"), ...opt("tokenKey") };
  }
  throw new Error(`usage store config: transport must be "clickhouse" or "grafana", got ${JSON.stringify(o.transport)}`);
}

function secret(file: string, key?: string): string {
  const text = readFileSync(file, "utf8");
  return key ? str((JSON.parse(text) as Record<string, unknown>)[key], `${key} in ${file}`) : text.trim();
}

export function clickhouseReader(config: Extract<UsageStoreConfig, { transport: "clickhouse" }>): StoreReader {
  const headers: Record<string, string> = { "content-type": "text/plain; charset=utf-8" };
  if (config.user) headers["x-clickhouse-user"] = config.user;
  if (config.passwordFile) headers["x-clickhouse-key"] = secret(config.passwordFile, config.passwordKey);
  return {
    async query(sql) {
      const response = await fetch(config.url, { method: "POST", headers, body: `${sql}\nFORMAT JSONColumns` });
      if (!response.ok) throw new Error(`clickhouse ${response.status}: ${(await response.text()).slice(0, 400)}`);
      return (await response.json()) as Columns;
    },
  };
}

type Frame = { schema?: { fields?: { name: string }[] }; data?: { values?: unknown[][] } };
type DsAnswer = { results?: Record<string, { error?: string; frames?: Frame[] }> };

/** Gives the loop a turn; this file loads under node's type stripping in pi-host-relay, so it imports no server helper for it. */
export const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * Counts rows and, each ROWS_A_TURN of them, gives the loop a turn if this pass's usage reads have had their slice (`sliceTurn`), for a
 * loop over the store's sums in a call (`StoreUsage.usage`,
 * usage.ts `usageReport`). A report merged and folded its 20,000 to 60,000 rows in one hold of the loop: in a sweep of 01:11Z to 02:03Z
 * on 11-29, 108 of the 165 seconds in which a handler began over 100 ms late named `usageReport`, `usage`, `fold` or `foldChats`, up to
 * 430 ms (~/work/p155-sweep/rig-split.md).
 */
/**
 * How long the usage reads of one pass of the loop work before they give it a turn. With a turn after every 2,000 rows, a read waited
 * for a pass of everybody else's work each time: in the sweep of 02:10Z on 11-29, GET /api/agents/:id/config, which sums 7 days for the
 * agent's threads, went from p90 27 ms and 98 ms at most to p90 120 ms and 1,986 ms. `LoopStalls` counts a stall from 50 ms on. A test
 * sets it to 0 for a turn at each check.
 */
export const usageSlice = { ms: 20 };
let sliceStart = 0;
let sliceOpen = false;

/** A turn of the loop when the usage reads of this pass of it have worked `usageSlice.ms` or more, else nothing. */
export function sliceTurn(): Promise<void> | undefined {
  const now = performance.now();
  if (!sliceOpen) {
    // The first check of a pass starts its clock; the pass's own end closes it, before any read that waits for a turn goes on.
    sliceOpen = true;
    sliceStart = now;
    setImmediate(() => { sliceOpen = false; });
    if (usageSlice.ms > 0) return undefined;
  }
  return now - sliceStart < usageSlice.ms ? undefined : turn();
}

export function rowTurns(): (rows: number) => Promise<void> | undefined {
  let since = 0;
  return rows => {
    if ((since += rows) < ROWS_A_TURN) return undefined;
    since = 0;
    return sliceTurn();
  };
}

/** An answer shorter than this is parsed in one call: a tail read's is a few KB to a few hundred KB, and 1 MB parsed in about 7 ms on 11-29. */
const WHOLE_PARSE_BYTES = 1 << 20;
/** Where a frame's columns start in Grafana's answer; read on 11-29 from the prod Grafana, which writes its JSON with no spaces. */
const VALUES_AT = '"data":{"values":[';

/** A response's body as bytes, with a turn of the loop after each MB that arrives. */
async function bodyBytes(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.from(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let since = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    if ((since += chunk.length) >= WHOLE_PARSE_BYTES) {
      since = 0;
      await turn();
    }
  }
  return Buffer.concat(chunks);
}

const QUOTE = 34, OPEN = 91, CLOSE = 93, BACKSLASH = 92, COMMA = 44;

/**
 * The index of the `]` that closes the array of strings, numbers and nulls opening at `open`, or -1 when it holds anything else or never
 * closes. It reads the bytes, in which a quote, bracket or backslash byte is never part of another character (UTF-8). The same scan over
 * the answer as a string took 7 to 13 s for one column past the text's first 8 MB on Node v26.12.1 on 11-29, and 20 to 32 ms over the bytes.
 */
function columnEnd(bytes: Buffer, open: number): number {
  let pos = open + 1;
  let close = bytes.indexOf(CLOSE, pos);
  let nested = bytes.indexOf(OPEN, pos);
  for (;;) {
    if (close < 0) return -1;
    const quote = bytes.indexOf(QUOTE, pos);
    if (quote < 0 || quote > close) return nested >= 0 && nested < close ? -1 : close;
    if (nested >= 0 && nested < quote) return -1;
    // Skips the string: its end is the next quote with an even count of backslashes before it.
    let end = quote;
    for (;;) {
      end = bytes.indexOf(QUOTE, end + 1);
      if (end < 0) return -1;
      let slashes = 0;
      while (bytes[end - 1 - slashes] === BACKSLASH) slashes++;
      if (slashes % 2 === 0) break;
    }
    pos = end + 1;
    if (close < pos) close = bytes.indexOf(CLOSE, pos);
    if (nested >= 0 && nested < pos) nested = bytes.indexOf(OPEN, pos);
  }
}

/**
 * Grafana's answer parsed. A long answer with one frame is parsed a column per turn of the loop: the full read's answer of 11-29 was 16 MB
 * for 102,943 sums, and its one JSON.parse held the loop 121 to 141 ms every 10 min (`lateBy` on the request lines of 00:07:25Z and
 * 00:17:25Z). The columns are cut out of the bytes, the rest is parsed as it is, and each column is parsed by itself and put back. Any
 * answer this does not read as one frame of plain columns is parsed in one call, as before.
 */
export async function framesOf(bytes: Buffer): Promise<unknown> {
  const whole = (): unknown => JSON.parse(bytes.toString());
  const at = bytes.length < WHOLE_PARSE_BYTES ? -1 : bytes.indexOf(VALUES_AT);
  if (at < 0 || bytes.indexOf(VALUES_AT, at + 1) >= 0) return whole();
  const first = at + VALUES_AT.length;
  const spans: [number, number][] = [];
  let pos = first;
  while (bytes[pos] === OPEN) {
    const end = columnEnd(bytes, pos);
    if (end < 0) return whole();
    spans.push([pos, end + 1]);
    pos = bytes[end + 1] === COMMA ? end + 2 : end + 1;
    await turn();
  }
  if (bytes[pos] !== CLOSE || bytes[pos - 1] === COMMA) return whole();
  const answer = JSON.parse(bytes.toString("utf8", 0, first) + bytes.toString("utf8", pos)) as DsAnswer;
  const frames = Object.values(answer.results ?? {}).flatMap(result => result.frames ?? []);
  const values = frames.length === 1 ? frames[0]!.data?.values : undefined;
  if (!Array.isArray(values) || values.length) return whole();
  for (const [from, to] of spans) {
    values.push(JSON.parse(bytes.toString("utf8", from, to)) as unknown[]);
    await turn();
  }
  return answer;
}

export function grafanaReader(config: Extract<UsageStoreConfig, { transport: "grafana" }>): StoreReader {
  const token = secret(config.tokenFile, config.tokenKey);
  const url = `${config.url.replace(/\/+$/, "")}/api/ds/query`;
  return {
    async query(sql) {
      const response = await fetch(url, {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        // The SQL names its own time bounds, so from and to only satisfy the API.
        body: JSON.stringify({ queries: [{ refId: "A", datasource: { uid: config.datasource }, rawSql: sql, format: 1 }], from: "now-1h", to: "now" }),
      });
      const answer = (await bodyBytes(response).then(framesOf).catch(() => ({}))) as DsAnswer;
      const result = answer.results?.A;
      if (!response.ok || result?.error) throw new Error(`grafana ${response.status}: ${(result?.error ?? JSON.stringify(answer)).slice(0, 400)}`);
      const frame = result?.frames?.[0];
      const fields = frame?.schema?.fields ?? [];
      return Object.fromEntries(fields.map((field, i) => [field.name, frame?.data?.values?.[i] ?? []]));
    },
  };
}

export const storeReader = (config: UsageStoreConfig): StoreReader => (config.transport === "clickhouse" ? clickhouseReader(config) : grafanaReader(config));

/** How far back the kept sums go: the longest range and one more bucket, since a range ends with the bucket that holds now. */
export const HOURS_KEPT_MS = Math.max(...USAGE_RANGES.map(range => RANGE_MS[range] + Math.max(...RANGE_BUCKETS[range].map(bucket => BUCKET_MS[bucket]))));
export const MINUTES_KEPT_MS = Math.max(...USAGE_RANGES.filter(range => RANGE_BUCKETS[range].includes("minute")).map(range => RANGE_MS[range])) + BUCKET_MS.minute;
/** The live rate's grain: Prime's OTLP exporter and usage-feed send Prime's counters every 10 s, the interval Prime's per-second card read. */
export const LIVE_TICK_MS = 10_000;
/** The live spark's span, 10 min as Prime's card draws it; its first point looks back one more minute. */
export const LIVE_SPAN_MS = 600_000;
export const TICKS_KEPT_MS = LIVE_SPAN_MS + BUCKET_MS.minute + LIVE_TICK_MS;
/**
 * A reader's call reads the store again once the last read is this old, the 10 s the collectors take between sends, and no read goes out
 * with no reader. Until 12-06 a 2 s loop read the last minutes all day with no page open: 42,787 reads, 255.8 GB read on prod ClickHouse
 * and 0.55 CPU-hours in the 24 h to 12-05 22:20Z (query_log, hash 18417062830569094892; ~/work/fable-waste-look-261206).
 */
export const USAGE_REUSE_MS = LIVE_TICK_MS;
/**
 * A live reader's call reads the 10 s sums again once the last live read is this old, and waits for that read: half the collectors' 10 s
 * between sends, so a readout that polls every 10 s, as the top bar does, gets a reading of its own at each poll, at most 5 s old. With
 * `USAGE_REUSE_MS` a 10 s poll landed before the 10 s mark about half the time and showed a new number every 15 s on average.
 */
export const LIVE_REUSE_MS = 5_000;
/**
 * How far before the last read of the 10 s sums a live read starts: the live minute and the tick that holds now, so a call the collectors
 * send within a minute of the last read lands in its tick. On prod on 12-06 this read 0.14 to 0.20 MB, against 2.8 MB for the tail read of
 * every grain and 231 to 244 MB for the hour marks (~/work/p618-top-usage/swarm-read-cost/findings.md).
 */
export const LIVE_BACK_MS = BUCKET_MS.minute + LIVE_TICK_MS;

type GrainName = "hour" | "minute" | "tick";
const GRAIN_MS: Readonly<Record<GrainName, number>> = { hour: 3_600_000, minute: 60_000, tick: LIVE_TICK_MS };
const KEPT_MS: Readonly<Record<GrainName, number>> = { hour: HOURS_KEPT_MS, minute: MINUTES_KEPT_MS, tick: TICKS_KEPT_MS };
/** Coarsest first: a range reads the coarsest grain its bounds and buckets fall on. */
const GRAIN_NAMES: readonly GrainName[] = ["hour", "minute", "tick"];
/** A snapshot this young answers calls before the tail read after it lands: a stopping server's, written seconds before. */
const FRESH_SNAPSHOT_MS = 10_000;
/** Sums per line of the snapshot file, and so per turn of the event loop when it is written or read. */
const SNAPSHOT_CHUNK = 2_000;
const DAY_MS = 86_400_000;
/** The page's days are the owner's, Asia/Seoul, which has no daylight saving: a day starts at 15:00 UTC. */
const SEOUL_MS = 9 * 3_600_000;
const dayOf = (at: number): number => Math.floor((at + SEOUL_MS) / DAY_MS) * DAY_MS - SEOUL_MS;

/** One bucket's sums for one host, client, agent, thread and model; `bucket` is the bucket's first epoch ms. */
type Grain = { sums: Map<number, UsageTotal[]>; covered: number };

/** Adds one sum's counts into another, field by field, which keeps the fold's property reads monomorphic. */
export function addSums(into: UsageTotal, from: UsageTotal): void {
  into.turns += from.turns;
  into.input += from.input;
  into.output += from.output;
  into.cacheRead += from.cacheRead;
  into.cacheWrite += from.cacheWrite;
  into.cost += from.cost;
  into.costInput += from.costInput;
  into.costOutput += from.costOutput;
  into.costCacheRead += from.costCacheRead;
  into.costCacheWrite += from.costCacheWrite;
  into.unpriced += from.unpriced;
}

const CALL_COLUMNS = `call_at, host, client, agent, thread, thread_name, session, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  cost_input_usd, cost_output_usd, cost_cache_read_usd, cost_cache_write_usd, cost_source`;

/**
 * The store's calls from `from` on, each call once. A full read takes FINAL. A tail read and a read of the hours that moved keep each
 * row_id's latest copy instead, since the table's sort key (host, client, row_id) leaves call_at out, so FINAL widens a tail read to most of
 * the table: on the rig with 5.0 M rows a tail read took 2.6 s with FINAL and 0.24 s this way
 * (~/work/usage-one-source/usage-read-path/report.md). A key's call_at never changes (store.md section 5, point 2), so every copy of a call falls on the same side of `from` and of each span's bounds.
 */
function callsFrom(table: string, from: number, full: boolean, spans?: readonly (readonly [number, number])[]): string {
  const at = (ms: number) => `fromUnixTimestamp64Milli(toInt64(${ms}))`;
  const since = `call_at >= ${at(from)}${spans ? ` AND (${spans.map(([start, end]) => `(call_at >= ${at(start)} AND call_at < ${at(end)})`).join(" OR ")})` : ""}`;
  return full
    ? `(SELECT ${CALL_COLUMNS} FROM ${table} FINAL WHERE ${since})`
    : `(SELECT ${CALL_COLUMNS} FROM ${table} WHERE ${since} ORDER BY collected_at DESC LIMIT 1 BY row_id)`;
}

/**
 * Each hour's calls and newest `collected_at` from `from` on, read with FINAL. The table keeps the copy of a call with the newest
 * `collected_at` (ReplacingMergeTree(collected_at), components/usage-collector/schema.sql), so a call that comes, is sent again, is priced
 * again or is deleted moves its hour's pair, and an hour whose pair stayed holds the same calls.
 */
export function marksSql(table: string, from: number): string {
  return `SELECT toFloat64(intDiv(toUnixTimestamp64Milli(call_at), ${GRAIN_MS.hour}) * ${GRAIN_MS.hour}) AS hour, toFloat64(count()) AS calls,
  toFloat64(toUnixTimestamp64Milli(max(collected_at))) AS newest
FROM ${table} FINAL WHERE call_at >= fromUnixTimestamp64Milli(toInt64(${from}))
GROUP BY hour`;
}

/** Each hour's mark of `marksSql`'s answer, as "<calls>:<newest>". */
export function marksOf(columns: Columns): Map<number, string> {
  const hours = columns.hour ?? [];
  const calls = columns.calls ?? [];
  const newest = columns.newest ?? [];
  if (calls.length !== hours.length || newest.length !== hours.length) throw new Error(`usage store: the marks answer has ${hours.length} hours, ${calls.length} counts and ${newest.length} times`);
  const out = new Map<number, string>();
  for (let i = 0; i < hours.length; i++) out.set(Number(hours[i]), `${Number(calls[i])}:${Number(newest[i])}`);
  return out;
}

/** The hours as spans of whole hours, next hours joined. */
function spansOf(hours: readonly number[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const hour of [...hours].sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last && last[1] === hour) last[1] = hour + GRAIN_MS.hour;
    else spans.push([hour, hour + GRAIN_MS.hour]);
  }
  return spans;
}

/**
 * The store's sums of every grain from that grain's `from` on, in buckets of the grain's length, from one scan of the calls: three scans, one
 * per grain, took 3.0 to 7.3 s for a full read on the rig, and one took 1.8 to 2.8 s. A client with no threads names its session as the thread.
 */
export function pullSql(table: string, from: Readonly<Record<GrainName, number>>, full: boolean, spans?: readonly (readonly [number, number])[],
  names: readonly GrainName[] = GRAIN_NAMES): string {
  const grains = names.map(grain => `('${grain}', ${GRAIN_MS[grain]}, ${from[grain]})`).join(", ");
  return `SELECT g.1 AS grain, toFloat64(intDiv(toUnixTimestamp64Milli(call_at), g.2) * g.2) AS bucket, host, client, agent,
  if(thread = '', session, thread) AS thread_or_session, argMax(thread_name, call_at) AS thread_name, model, toFloat64(count()) AS turns,
  toFloat64(sum(input_tokens)) AS input, toFloat64(sum(output_tokens)) AS output, toFloat64(sum(cache_read_tokens)) AS cache_read,
  toFloat64(sum(cache_write_tokens)) AS cache_write, toFloat64(sum(cost_input_usd)) AS cost_input, toFloat64(sum(cost_output_usd)) AS cost_output,
  toFloat64(sum(cost_cache_read_usd)) AS cost_cache_read, toFloat64(sum(cost_cache_write_usd)) AS cost_cache_write,
  toFloat64(countIf(startsWith(cost_source, 'unpriced'))) AS unpriced
FROM ${callsFrom(table, Math.min(...names.map(grain => from[grain])), full, spans)} ARRAY JOIN [${grains}] AS g
WHERE toUnixTimestamp64Milli(call_at) >= g.3
GROUP BY grain, bucket, host, client, agent, thread_or_session, model`;
}

/** Rows built or summed per turn of the loop in a full read or a report (`rowsInTurns`, `takeFull`, `rowTurns`): 2,000 rows took 3 to 5 ms on us-metal02 on 11-29. */
const ROWS_A_TURN = 2_000;

/** `rowsOf` for a full read's answer, a chunk per turn of the loop, since its 102,943 rows of 11-29 are one hold of the loop when built at once. */
async function rowsInTurns(columns: Columns): Promise<{ grain: GrainName; sum: UsageTotal }[]> {
  const count = columns.grain?.length ?? 0;
  const out: { grain: GrainName; sum: UsageTotal }[] = [];
  for (let from = 0; from < count; from += ROWS_A_TURN) {
    for (const row of rowsOf(columns, from, Math.min(count, from + ROWS_A_TURN))) out.push(row);
    await turn();
  }
  return out;
}

function rowsOf(columns: Columns, from = 0, to = columns.grain?.length ?? 0): { grain: GrainName; sum: UsageTotal }[] {
  const grains = columns.grain ?? [];
  if (!grains.length) return [];
  const col = (name: string): readonly unknown[] => {
    const values = columns[name];
    if (!values || values.length !== grains.length) throw new Error(`usage store: the answer has no column ${name} of ${grains.length} values`);
    return values;
  };
  const [bucket, host, client, agent, thread, threadName, model, turns, input, output, cacheRead, cacheWrite, costInput, costOutput, costCacheRead, costCacheWrite, unpriced] =
    ["bucket", "host", "client", "agent", "thread_or_session", "thread_name", "model", "turns", "input", "output", "cache_read", "cache_write", "cost_input", "cost_output",
      "cost_cache_read", "cost_cache_write", "unpriced"].map(col);
  return grains.slice(from, to).map((grain, at) => {
    const i = from + at;
    if (grain !== "hour" && grain !== "minute" && grain !== "tick") throw new Error(`usage store: unknown grain ${String(grain)}`);
    const n = (values: readonly unknown[] | undefined) => Number(values![i]);
    const sum: UsageTotal = {
      bucket: n(bucket), host: String(host![i]), client: String(client![i]), agent: String(agent![i]), thread: String(thread![i]), threadName: String(threadName![i]), model: String(model![i]),
      turns: n(turns), input: n(input), output: n(output), cacheRead: n(cacheRead), cacheWrite: n(cacheWrite), costInput: n(costInput), costOutput: n(costOutput),
      costCacheRead: n(costCacheRead), costCacheWrite: n(costCacheWrite), unpriced: n(unpriced), cost: 0, series: "", chat: "",
    };
    sum.cost = sum.costInput + sum.costOutput + sum.costCacheRead + sum.costCacheWrite;
    sum.chat = `${sum.host}\u0000${sum.client}\u0000${sum.agent}\u0000${sum.thread}`;
    sum.series = `${sum.chat}\u0000${sum.model}`;
    return { grain, sum };
  });
}

/** The Seoul day's sums per series, from the hour sums of the day that starts at `start`. */
function daySum(hours: ReadonlyMap<number, readonly UsageTotal[]>, start: number): UsageTotal[] {
  const merged = new Map<string, UsageTotal>();
  for (let hour = start; hour < start + DAY_MS; hour += GRAIN_MS.hour) {
    for (const sum of hours.get(hour) ?? []) {
      const row = merged.get(sum.series);
      if (!row) merged.set(sum.series, { ...sum, bucket: start });
      else addSums(row, sum);
    }
  }
  return [...merged.values()];
}

/**
 * How often a reader's read also checks all 90 days of hours for ones that moved (`pullChanged`). A call a collector sends more than the
 * tail's 11 min after it ran (a Mac that slept, a backfill, a repricing) shows up within this long while a page reads.
 */
export const STORE_FULL_PULL_MS = 600_000;

/**
 * Every host's and client's model calls, summed by hour (90 days), minute (24 h) and 10 s (11 min) in memory from the store. A read of the
 * store replaces every bucket it covers, so a row a collector resends or reprices never counts twice: the store keeps one row per call
 * (ReplacingMergeTree read with FINAL), and each bucket here is that bucket's sum in the last read. A read goes out only for a reader
 * (`fresh`). The first read reads every grain over its whole kept span; a later one reads only the buckets since the hour, minute and 10 s
 * tick that held now minus 11 min, after the hours whose marks moved when `STORE_FULL_PULL_MS` passed or the reads stopped for longer than
 * the tail read covers.
 */
export class StoreUsage implements UsageSums {
  private readonly grains: Record<GrainName, Grain> = { hour: { sums: new Map(), covered: Infinity }, minute: { sums: new Map(), covered: Infinity }, tick: { sums: new Map(), covered: Infinity } };
  /**
   * Seoul-day sums, summed here from the hour sums after each read, since the tail's 11 min cannot replace a whole day. On the rig's 5.0 M
   * calls a 90-day report merged 61k hour sums in each call, and api/usage took 244 ms at p50 on the box.
   */
  private readonly days: Grain = { sums: new Map(), covered: Infinity };
  private pulling?: Promise<void>;
  /**
   * Each kept hour's mark (`marksSql`) as of the last full or changed-hours read. With marks, the read every `fullEvery` reads the marks and
   * then only the hours whose mark moved (`pullChanged`). A full read built all 110,000 sums again every 10 min: on live :5184 at 21:44Z on
   * 12-04 it made 542 MB in 120 s, and its sums went to the old space and died there (~/work/p583-gc).
   */
  private marks?: Map<number, string>;
  private fullAt = -Infinity;
  private read = false;
  private lastError?: string;
  private goodAt?: number;
  /** When a reader last started a read (`fresh`). */
  private askedAt = -Infinity;
  /** When the 10 s sums were last read, by a live read, a tail read, a full read or the snapshot's time; undefined before any. */
  private ticksAt?: number;
  private livePulling?: Promise<void>;
  /** The error of the last read that should have brought the 10 s sums, until one brings them. */
  private liveError?: string;

  private readonly reader: StoreReader;
  private readonly table: string;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly fullEvery: number;
  private readonly snapshot: string | undefined;
  private saving = false;
  private restoredAt: number | undefined;
  private restoring: Promise<void> | undefined;
  private changes = 0;

  // Plain fields, not parameter properties: pi-host-relay loads this file through config.ts with node's type stripping, which refuses them.
  /** `snapshot` is a file the sums are written to after each full read and at stop, and read back by the next server (`restore`). */
  constructor(reader: StoreReader, table: string, log: (line: string) => void = () => {}, now: () => number = Date.now, fullEvery: number = STORE_FULL_PULL_MS,
    snapshot?: string) {
    this.reader = reader;
    this.table = table;
    this.log = log;
    this.now = now;
    this.fullEvery = fullEvery;
    this.snapshot = snapshot;
  }

  version(): number {
    return this.changes;
  }

  /**
   * Brings the sums up to date for a reader: a reader's call within `USAGE_REUSE_MS` of the last read takes the kept sums, a later one
   * starts a read. Sums older than two such spans, as after a time with no reader, wait for that read, so a page that opens shows the
   * store as it is now; younger ones answer at once while the read runs, so an open page's polls never wait for one.
   */
  fresh(): Promise<void> {
    const now = this.now();
    if (now - this.askedAt >= USAGE_REUSE_MS) {
      this.askedAt = now;
      void this.pull();
    }
    return this.read && now - this.goodAt! < 2 * USAGE_REUSE_MS ? Promise.resolve() : (this.pulling ?? Promise.resolve());
  }

  /**
   * `fresh` for the live rate, which reads only the 10 s sums: a call reads the store's last ticks once they are `LIVE_REUSE_MS` old and
   * waits for that read, and the hour and minute sums, their marks and the changed hours' read stay as the last `fresh` left them. A read
   * that `fresh` runs brings the ticks too, so no live read goes out beside it.
   */
  freshLive(): Promise<void> {
    if (this.ticksAt !== undefined && this.now() - this.ticksAt < LIVE_REUSE_MS) return Promise.resolve();
    return this.pulling ?? this.pullLive();
  }

  private pullLive(): Promise<void> {
    this.livePulling ??= this.pullLiveOnce().finally(() => { this.livePulling = undefined; });
    return this.livePulling;
  }

  /**
   * Reads only the 10 s sums, from `LIVE_BACK_MS` before the last read of them, or all 11 min when that read is older, and replaces those
   * ticks. Until 12-07 the live rate took `fresh`, whose tail read reads every grain and whose read every 10 min reads the marks of 90 days:
   * 2.1 to 3.3 GB an hour on prod ClickHouse while one page polled it (~/work/p618-top-usage/swarm-read-cost/findings.md).
   */
  private async pullLiveOnce(): Promise<void> {
    if (this.snapshot) await (this.restoring ??= this.restore());
    const now = this.now();
    const tick = GRAIN_MS.tick;
    const oldest = Math.floor((now - TICKS_KEPT_MS) / tick) * tick;
    const from = this.ticksAt === undefined ? oldest : Math.max(oldest, Math.floor((this.ticksAt - LIVE_BACK_MS) / tick) * tick);
    let rows: { grain: GrainName; sum: UsageTotal }[];
    try {
      rows = rowsOf(await this.reader.query(pullSql(this.table, { hour: from, minute: from, tick: from }, false, undefined, ["tick"])));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.liveError === undefined) this.log(`usage: the store stopped answering the live read: ${message}`);
      this.liveError = message;
      return;
    }
    const grain = this.grains.tick;
    for (const start of grain.sums.keys()) if (start >= from || start < oldest) grain.sums.delete(start);
    for (const { sum } of rows) {
      const list = grain.sums.get(sum.bucket);
      if (list) list.push(sum);
      else grain.sums.set(sum.bucket, [sum]);
    }
    grain.covered = grain.covered === Infinity ? oldest : Math.max(grain.covered, oldest);
    this.ticksRead(now);
  }

  /** Marks the 10 s sums as read at `now`, by whichever read brought them. */
  private ticksRead(now: number): void {
    this.ticksAt = Math.max(this.ticksAt ?? -Infinity, now);
    this.liveError = undefined;
  }

  liveStaleSince(): number | undefined {
    return this.liveError === undefined ? undefined : this.ticksAt;
  }

  /**
   * `save` false is a hand-over's stop, which writes no snapshot: the successor read the one the last full read wrote while this server still
   * answered (`prepare`), and this stop's sync write of every sum held the port closed 0.6 to 0.9 s of each hand-over on 11-24.
   */
  stop(save = true): void {
    if (save && this.read && this.lastError === undefined) this.saveNow(this.goodAt!);
  }

  /**
   * Reads the snapshot without a store read, for a successor while the server it follows still answers. Its first pull is then a tail read
   * from the snapshot's time, and no call after the port is taken pays the snapshot's parse, about 540 ms of a new server's first 3 s on 11-24.
   */
  prepare(): Promise<void> {
    return this.snapshot ? (this.restoring ??= this.restore()) : Promise.resolve();
  }

  /**
   * The snapshot's lines as of `at`: a header, then each grain's sums in chunks of `SNAPSHOT_CHUNK`, without the keys `rowsOf` makes again.
   * A full read of prod through Grafana took 7.4 s at the 11-24 release, and every call to api/usage after a server start waited for it,
   * so the next server starts from this file instead.
   */
  private *snapshotLines(at: number): Generator<string> {
    yield JSON.stringify({ at, fullAt: this.fullAt, covered: Object.fromEntries(GRAIN_NAMES.map(name => [name, this.grains[name].covered])), ...(this.marks ? { marks: [...this.marks] } : {}) });
    for (const name of GRAIN_NAMES) {
      const sums = [...this.grains[name].sums.values()].flat();
      for (let i = 0; i < sums.length; i += SNAPSHOT_CHUNK) {
        yield JSON.stringify([name, sums.slice(i, i + SNAPSHOT_CHUNK).map(({ series: _series, chat: _chat, ...sum }) => sum)]);
      }
    }
  }

  /**
   * Writes the snapshot after a full read, a chunk per turn of the event loop: one JSON.stringify of all 74,155 sums held a copy server's
   * loop 2.2 s at box load 100 on 11-24.
   */
  private async save(at: number): Promise<void> {
    if (!this.snapshot || this.saving) return;
    this.saving = true;
    const started = performance.now();
    try {
      // A write per chunk: the one join of every line and its write as one string held the loop 135 to 167 ms after each full read
      // in the sweep of 02:10Z on 11-29 (`save` 60 to 81 ms and the string's copy as much).
      const file = await open(`${this.snapshot}.tmp`, "w");
      try {
        let first = true;
        for (const line of this.snapshotLines(at)) {
          await file.write(first ? line : `\n${line}`);
          first = false;
          await new Promise(resolve => setImmediate(resolve));
        }
      } finally {
        await file.close();
      }
      await rename(`${this.snapshot}.tmp`, this.snapshot);
      this.log(`usage: wrote the kept sums of ${new Date(at).toISOString()} to ${this.snapshot} in ${Math.round(performance.now() - started)} ms`);
    } catch (error) {
      this.log(`usage: writing ${this.snapshot} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.saving = false;
    }
  }

  /** The same file at stop, written at once, since the process ends next and its successor reads it. */
  private saveNow(at: number): void {
    if (!this.snapshot) return;
    try {
      writeFileSync(`${this.snapshot}.tmp`, [...this.snapshotLines(at)].join("\n"));
      renameSync(`${this.snapshot}.tmp`, this.snapshot);
    } catch (error) {
      this.log(`usage: writing ${this.snapshot} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Reads the snapshot a server before this one wrote, when it is younger than the tail read's span, a chunk per turn of the event loop:
   * the first pull is then a tail read, which replaces every bucket from the snapshot's time on, so the sums are exact after it and no call
   * waits for a full read.
   */
  private async restore(): Promise<void> {
    if (!this.snapshot || !existsSync(this.snapshot)) return;
    const started = performance.now();
    try {
      // Each line is decoded on its own turn: decoding the whole file and splitting it held the loop 95 to 108 ms in one turn for the
      // 31 MB snapshot of 11-24 (~/work/p279-search/restore-bench.mts).
      const data = await readFile(this.snapshot);
      const lineAt = (from: number): { text: string; next: number } => {
        const end = data.indexOf(10, from);
        const stop = end < 0 ? data.length : end;
        return { text: data.toString("utf8", from, stop), next: stop + 1 };
      };
      const head = lineAt(0);
      const kept = JSON.parse(head.text) as { at: number; fullAt: number; covered: Record<GrainName, number>; marks?: [number, string][] };
      // A snapshot with marks is kept at any age, since the marks read after it finds each hour that moved since; one with none only while
      // the tail read covers the time since it.
      if (!kept.covered || (!Array.isArray(kept.marks) && this.now() - kept.at >= TICKS_KEPT_MS - USAGE_REUSE_MS)) return;
      const fresh = Object.fromEntries(GRAIN_NAMES.map(grain => [grain, new Map<number, UsageTotal[]>()])) as Record<GrainName, Map<number, UsageTotal[]>>;
      let count = 0;
      for (let at = head.next; at < data.length;) {
        const line = lineAt(at);
        at = line.next;
        const [name, sums] = JSON.parse(line.text) as [GrainName, UsageTotal[]];
        for (const sum of sums) {
          sum.chat = `${sum.host}\u0000${sum.client}\u0000${sum.agent}\u0000${sum.thread}`;
          sum.series = `${sum.chat}\u0000${sum.model}`;
          const list = fresh[name].get(sum.bucket);
          if (list) list.push(sum);
          else fresh[name].set(sum.bucket, [sum]);
        }
        count += sums.length;
        await new Promise(resolve => setImmediate(resolve));
      }
      for (const name of GRAIN_NAMES) {
        this.grains[name].sums = fresh[name];
        this.grains[name].covered = kept.covered[name];
      }
      this.fullAt = kept.fullAt;
      this.marks = Array.isArray(kept.marks) ? new Map(kept.marks) : undefined;
      this.restoredAt = kept.at;
      this.ticksAt = kept.at;
      this.sumDays(-Infinity);
      // A server at its stop writes the sums of its last pull, seconds before its successor reads them: those answer at once, and
      // the tail read brings them up to now behind the calls. On 11-24 the first call after a release waited 3.1 s for it.
      if (this.now() - kept.at < FRESH_SNAPSHOT_MS) {
        this.read = true;
        this.goodAt = kept.at;
        this.changes++;
      }
      this.log(`usage: read the kept sums of ${new Date(kept.at).toISOString()}, ${count} sums, from ${this.snapshot} in ${Math.round(performance.now() - started)} ms`);
    } catch (error) {
      this.log(`usage: the snapshot ${this.snapshot} did not read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Reads the store; a pull while one runs waits for that one. */
  pull(): Promise<void> {
    this.pulling ??= this.pullOnce().finally(() => { this.pulling = undefined; });
    return this.pulling;
  }

  private async pullOnce(): Promise<void> {
    if (this.snapshot) await (this.restoring ??= this.restore());
    const now = this.now();
    // The time the kept sums are of: the last good read's, or before the first read the snapshot's. With no reader for a while it is older
    // than the tail read's span, and the marks then find every hour that moved since (`pullChanged`).
    const held = this.read ? this.goodAt : this.restoredAt;
    const tailCovers = held !== undefined && now - held < TICKS_KEPT_MS - USAGE_REUSE_MS;
    // Before the first read, a snapshot the tail read still covers needs only the tail; the full read, if due, follows at a later pull.
    const due = !tailCovers || (this.read && now - this.fullAt >= this.fullEvery);
    if (due && this.marks && held !== undefined && !(await this.pullChanged(now))) return;
    const full = due && !(this.marks && held !== undefined);
    const from = Object.fromEntries(GRAIN_NAMES.map(grain => {
      const ms = GRAIN_MS[grain];
      return [grain, Math.floor((now - (full ? KEPT_MS[grain] : TICKS_KEPT_MS)) / ms) * ms];
    })) as Record<GrainName, number>;
    const started = performance.now();
    let rows: { grain: GrainName; sum: UsageTotal }[];
    let marks: Map<number, string> | undefined;
    try {
      // The marks are read before the sums, so a call that lands between the two moves its hour's mark at the next read. The first read
      // takes none: calls wait for it, and the marks query would come first. The next read every `fullEvery` takes them.
      if (full && this.read) marks = marksOf(await this.reader.query(marksSql(this.table, from.hour)));
      const columns = await this.reader.query(pullSql(this.table, from, full));
      rows = full ? await rowsInTurns(columns) : rowsOf(columns);
    } catch (error) {
      this.failed(error);
      return;
    }
    if (this.lastError !== undefined) this.log("usage: the store answers again");
    let changed = !this.read || this.lastError !== undefined;
    if (full) this.log(`usage: the full read of the store took ${Math.round(performance.now() - started)} ms for ${rows.length} sums`);
    const fresh = Object.fromEntries(GRAIN_NAMES.map(grain => [grain, new Map<number, UsageTotal[]>()])) as Record<GrainName, Map<number, UsageTotal[]>>;
    for (const { grain, sum } of rows) {
      const list = fresh[grain].get(sum.bucket);
      if (list) list.push(sum);
      else fresh[grain].set(sum.bucket, [sum]);
    }
    if (full) {
      this.marks = marks;
      return this.takeFull(now, from, fresh);
    }
    // Most tail reads bring no new call: 41 of 300 had one in 10 min on 11-24. Each call adds to every grain, so the hour sums from the
    // tail's first hour say whether anything changed.
    if (!changed) {
      const tally = (lists: Iterable<[number, UsageTotal[]]>) => {
        let all = 0;
        for (const [start, sums] of lists) if (start >= from.hour) for (const sum of sums) all += sum.turns + sum.input + sum.output + sum.cacheRead + sum.cacheWrite + sum.cost;
        return all;
      };
      changed = tally(this.grains.hour.sums) !== tally(fresh.hour);
    }
    for (const name of GRAIN_NAMES) {
      const grain = this.grains[name];
      const oldest = now - KEPT_MS[name];
      for (const start of grain.sums.keys()) if (start >= from[name] || start < oldest) grain.sums.delete(start);
      for (const [start, sums] of fresh[name]) grain.sums.set(start, sums);
      grain.covered = Math.max(grain.covered, Math.floor(oldest / GRAIN_MS[name]) * GRAIN_MS[name]);
    }
    this.sumDays(from.hour);
    this.read = true;
    this.lastError = undefined;
    this.goodAt = now;
    this.ticksRead(now);
    if (changed) this.changes++;
  }

  /** Logged once as the store stops answering, not at each read. The kept sums stay, and a report says how old they are. */
  private failed(error: unknown): void {
    // A store that fails the first tail read after a restore leaves the snapshot's sums, shown as of their time.
    if (!this.read && this.restoredAt !== undefined) {
      this.read = true;
      this.goodAt = this.restoredAt;
    }
    if (this.lastError === undefined) {
      this.changes++;
      const message = error instanceof Error ? error.message : String(error);
      this.log(this.read ? `usage: the store stopped answering, so reports carry the sums of ${new Date(this.goodAt!).toISOString()}: ${message}` : `usage: the store is not reachable: ${message}`);
    }
    this.lastError = error instanceof Error ? error.message : String(error);
    // The read that failed would have brought the 10 s sums too.
    this.liveError = this.lastError;
  }

  /**
   * The read every `fullEvery` once marks are kept: each hour's mark, then the hour and minute sums of only the hours whose mark moved, which
   * replace those hours' buckets, and the Seoul days that hold them summed again. A late call, a call sent again or priced again and a deleted
   * call each move their hour's mark, so the kept sums stay those a full read gives. The 10 s sums are the tail read's alone. The hours are
   * read as the tail read reads, each row_id's latest copy: with FINAL each read of one hour read the whole month's 9.0 M calls, 1.45 GB, on
   * prod on 12-05, and on prod's last 3 hours of 12-05 both ways gave the same 37,908 calls and $777.151883. False when the store failed.
   */
  private async pullChanged(now: number): Promise<boolean> {
    const from = Object.fromEntries(GRAIN_NAMES.map(grain => [grain, Math.floor((now - KEPT_MS[grain]) / GRAIN_MS[grain]) * GRAIN_MS[grain]])) as Record<GrainName, number>;
    const started = performance.now();
    const before = this.marks!;
    let marks: Map<number, string>;
    let hours: number[];
    let rows: { grain: GrainName; sum: UsageTotal }[];
    try {
      marks = marksOf(await this.reader.query(marksSql(this.table, from.hour)));
      hours = [...new Set([...marks.keys(), ...before.keys()])].filter(hour => hour >= from.hour && marks.get(hour) !== before.get(hour));
      rows = hours.length ? await rowsInTurns(await this.reader.query(pullSql(this.table, from, false, spansOf(hours), ["hour", "minute"]))) : [];
    } catch (error) {
      this.failed(error);
      return false;
    }
    const recovered = this.lastError !== undefined;
    if (recovered) this.log("usage: the store answers again");
    const moved = new Set(hours);
    for (const name of ["hour", "minute"] as const) {
      const grain = this.grains[name];
      const oldest = now - KEPT_MS[name];
      for (const start of grain.sums.keys()) {
        if (start < oldest || moved.has(Math.floor(start / GRAIN_MS.hour) * GRAIN_MS.hour)) grain.sums.delete(start);
      }
      grain.covered = Math.max(grain.covered, Math.floor(oldest / GRAIN_MS[name]) * GRAIN_MS[name]);
    }
    for (const { grain, sum } of rows) {
      const sums = this.grains[grain].sums;
      const list = sums.get(sum.bucket);
      if (list) list.push(sum);
      else sums.set(sum.bucket, [sum]);
    }
    this.sumDaysOf(new Set(hours.map(dayOf)));
    this.marks = marks;
    this.fullAt = now;
    this.lastError = undefined;
    this.goodAt = now;
    if (hours.length || recovered) this.changes++;
    if (hours.length) void this.save(now);
    this.log(`usage: the changed hours read of the store took ${Math.round(performance.now() - started)} ms: ${hours.length} of ${marks.size} hours moved, ${rows.length} sums`);
    return true;
  }

  /** Sums again the Seoul days `days`, and drops the days the hour sums no longer cover. */
  private sumDaysOf(days: ReadonlySet<number>): void {
    const hours = this.grains.hour;
    const covered = hours.covered === Infinity ? Infinity : dayOf(hours.covered + DAY_MS - 1);
    for (const start of this.days.sums.keys()) if (start < covered) this.days.sums.delete(start);
    this.days.covered = covered;
    for (const start of days) {
      if (start < covered) continue;
      const merged = daySum(hours.sums, start);
      if (merged.length) this.days.sums.set(start, merged);
      else this.days.sums.delete(start);
    }
  }

  /**
   * Takes a full read's sums. A full read replaces every bucket of every grain, so its day sums are summed aside from its own hours, a few
   * days per turn of the loop, and the grains and days are then swapped in one step: a call in between reads the sums of the read before,
   * whole. Until 11-29 the full read built its rows, replaced the buckets and summed the days in one hold of the loop: on 11-28 and 11-29
   * a handler began 553 to 849 ms late every 10 min (23:47:24Z, 23:57:27Z, 00:07:25Z, 00:17:25Z; request lines' `late` and `lateBy`),
   * 161 to 180 ms of it in `sumDays` and 60 to 281 ms in GC.
   */
  private async takeFull(now: number, from: Readonly<Record<GrainName, number>>, fresh: Record<GrainName, Map<number, UsageTotal[]>>): Promise<void> {
    const covered = dayOf(from.hour + DAY_MS - 1);
    const days = new Map<number, UsageTotal[]>();
    let rows = 0;
    for (let start = covered, last = dayOf(this.now()); start <= last; start += DAY_MS) {
      const merged = daySum(fresh.hour, start);
      if (merged.length) days.set(start, merged);
      rows += merged.length;
      if (rows >= ROWS_A_TURN) {
        rows = 0;
        await turn();
      }
    }
    for (const name of GRAIN_NAMES) {
      this.grains[name].sums = fresh[name];
      this.grains[name].covered = from[name];
    }
    this.days.sums = days;
    this.days.covered = covered;
    this.fullAt = now;
    this.read = true;
    this.lastError = undefined;
    this.goodAt = now;
    this.ticksRead(now);
    this.changes++;
    void this.save(now);
  }

  ready(): boolean {
    return this.read;
  }

  /** When the kept sums were last read, while the store has failed every read since; else undefined. */
  staleSince(): number | undefined {
    return this.read && this.lastError !== undefined ? this.goodAt : undefined;
  }

  /** Sums again each whole Seoul day that holds an hour from `changed` on, and drops the days the hour sums no longer cover. */
  private sumDays(changed: number): void {
    const hours = this.grains.hour;
    const covered = hours.covered === Infinity ? Infinity : dayOf(hours.covered + DAY_MS - 1);
    for (const start of this.days.sums.keys()) if (start < covered || start >= dayOf(changed)) this.days.sums.delete(start);
    this.days.covered = covered;
    const last = dayOf(this.now());
    for (let start = Math.max(covered, dayOf(changed)); start <= last; start += DAY_MS) {
      const merged = daySum(hours.sums, start);
      if (merged.length) this.days.sums.set(start, merged);
    }
  }

  /**
   * The range's sums per bucket, host, client, agent, thread and model, from the coarsest kept grain whose steps the range's bounds and
   * buckets fall on. Before the first read lands a call waits for it, and a store that never answered fails the call with its error.
   */
  async usage(range: UsageRange): Promise<UsageTotal[]> {
    const { since, until, bucketMs } = range;
    // A range of 10 s buckets reads only the 10 s sums, which have reads of their own (`freshLive`), so it never waits for a read of every grain.
    const live = bucketMs % GRAIN_MS.minute !== 0;
    const has = (): boolean => (live ? this.ticksAt !== undefined : this.read);
    // A fresh snapshot answers once it is read, before the tail read behind it (`restore`).
    if (!has() && this.restoring) await this.restoring;
    if (!has()) await (live ? this.pullLive() : this.pull());
    if (!has()) throw new Error(`usage: the store is not reachable: ${(live ? this.liveError : this.lastError) ?? "no read yet"}`);
    const byDay = bucketMs % DAY_MS === 0 && dayOf(since) === since && dayOf(until) === until && since >= this.days.covered;
    const name = byDay ? "day" : GRAIN_NAMES.find(g => since % GRAIN_MS[g] === 0 && until % GRAIN_MS[g] === 0 && bucketMs % GRAIN_MS[g] === 0);
    if (!name) throw new RangeError(`usage: ${since} to ${until} by ${bucketMs} ms falls on no kept grain`);
    const grain = name === "day" ? this.days : this.grains[name];
    const step = name === "day" ? DAY_MS : GRAIN_MS[name];
    if (since < grain.covered) throw new RangeError(`usage: ${since} is older than the kept ${name} sums, which start at ${grain.covered}`);
    const threads = range.threads?.length ? new Set(range.threads) : undefined;
    const only = threads && { has: (sum: UsageTotal) => threads.has(sum.thread) || (sum.client === "pi-host" && sum.agent !== "" && sum.agent === range.agent) };
    const out: UsageTotal[] = [];
    // A bucket of the grain's own length is the kept sums as they are: no copy, which on 61k hour sums was most of a 30-day read.
    if (bucketMs === step) {
      for (let start = since; start < until; start += bucketMs) for (const sum of grain.sums.get(start) ?? []) if (!only || only.has(sum)) out.push(sum);
      return out;
    }
    // One bucket over a range of hours takes its whole Seoul days from the day sums and only the edge hours from the hour sums: the chat table
    // of a 30-day report by hour merged 39k hour sums per call on the rig, and 12k day sums cover the same days.
    const firstDay = Math.max(dayOf(since + DAY_MS - 1), this.days.covered);
    const lastDay = dayOf(until);
    if (name === "hour" && bucketMs === until - since && firstDay < lastDay) {
      // The buckets are picked now, before the first turn of the loop, so the answer is the sums of one moment whatever a read of the
      // store replaces while it is merged.
      const picked: UsageTotal[][] = [];
      const pick = (sums: Map<number, UsageTotal[]>, from: number, to: number, by: number) => {
        for (let start = from; start < to; start += by) picked.push(sums.get(start) ?? []);
      };
      pick(grain.sums, since, firstDay, step);
      pick(this.days.sums, firstDay, lastDay, DAY_MS);
      pick(grain.sums, lastDay, until, step);
      const open = new Map<string, UsageTotal>();
      const turns = rowTurns();
      for (const sums of picked) {
        for (const sum of sums) {
          if (only && !only.has(sum)) continue;
          const row = open.get(sum.series);
          if (!row) open.set(sum.series, { ...sum, bucket: since });
          else addSums(row, sum);
        }
        const waited = turns(sums.length);
        if (waited) await waited;
      }
      return [...open.values()];
    }
    let bucket = since;
    let open = new Map<string, UsageTotal>();
    const close = () => { for (const row of open.values()) out.push(row); };
    // Picked before the first turn of the loop, as above.
    const picked: (readonly UsageTotal[])[] = [];
    for (let start = since; start < until; start += step) picked.push(grain.sums.get(start) ?? []);
    const turns = rowTurns();
    for (let place = 0; place < picked.length; place++) {
      const at = since + Math.floor((place * step) / bucketMs) * bucketMs;
      if (at !== bucket) {
        close();
        open = new Map();
        bucket = at;
      }
      for (const sum of picked[place]!) {
        if (only && !only.has(sum)) continue;
        const row = open.get(sum.series);
        if (!row) open.set(sum.series, { ...sum, bucket });
        else addSums(row, sum);
      }
      const waited = turns(picked[place]!.length);
      if (waited) await waited;
    }
    close();
    return out;
  }
}
