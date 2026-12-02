import type { FlaggedSlice } from "../../src/shared/chat-duties.ts";
import type { StoreReader } from "../../src/usage/store-sums.ts";

/**
 * The prompt cache writes that a break caused, for the Skills and tools duty (owner c41: "no rogue plugin/bug is breaking the caching"). The
 * read share mixes three things: the first call of a new session, a session idle past its cache TTL and a real break. On 12-01 18:35Z to
 * 19:35Z the hour read 88.8%, and three calls that broke inside their 1 h TTL wrote 1.03M of the hour's 2.61M cache tokens
 * (~/work/d5-cache-share-1202/REPORT.md). A break is a call inside its TTL that writes again what its session's last call had cached, beyond
 * the context added since, so this count moves only with a fix or a regression.
 */

const HOUR = 3_600_000;
export const SPAN_MS = 24 * HOUR;
/** A session's last call more than an hour back, the longest TTL, left no cache to break, so the read looks back one hour more. */
const LOOKBACK_MS = HOUR;
const TOP = 3;
/**
 * A call whose context is under half of its session's last one is a compaction, which starts a new prompt. From 11-24 to 12-01, 45 calls
 * inside their TTL shrank to 0.1 to 0.3 of the last context, and every other shrink kept 0.7 or more.
 */
export const COMPACTION = 0.5;
/**
 * A cache write's TTL shows in its price: Prime prices a 1 h write at 2x the input rate and a 5 min write at 1.25x (claude-opus-5-5: $8 and
 * $5 per million against $4). Prime sends 5 min breakpoints in duty trees and 2 or more levels under a chat (src/cache-ttl.ts).
 */
const LONG_PRICE = 1.6;
const TTL_MS = { long: HOUR, short: 5 * 60_000 } as const;

/** One Prime Claude call: its session, its root's name, when it started, and its prompt tokens; `long` is a 1 h cache write. */
export interface CacheCall { session: string; name: string; start: number; input: number; cacheRead: number; cacheWrite: number; long: boolean }

export const callsSql = (from: number, to: number): string => `SELECT session, thread_name AS name, toUnixTimestamp64Milli(call_at) - duration_ms AS start,
  input_tokens AS input, cache_read_tokens AS cache_read, cache_write_tokens AS cache_write,
  cache_write_tokens > 0 AND (input_tokens = 0 OR toFloat64(cost_cache_write_usd) * input_tokens >= ${LONG_PRICE} * toFloat64(cost_input_usd) * cache_write_tokens) AS long
  FROM ai_usage.model_calls FINAL
  WHERE client = 'prime' AND provider = 'anthropic' AND session != ''
    AND call_at > fromUnixTimestamp64Milli(toInt64(${from})) AND call_at <= fromUnixTimestamp64Milli(toInt64(${to}))`;

export interface BreakSession { session: string; name: string; tokens: number; calls: number }
/** `lastAt`: the start of the newest call that broke, in ms; absent with no break. */
export interface Breaks { tokens: number; writes: number; share: number; sessions: BreakSession[]; lastAt?: number }

/**
 * The cache tokens written by breaks among the calls that started after `from`, and every such call's writes. A call breaks when it starts
 * within its TTL of its session's last call, holds at least COMPACTION of that call's context, and reads less than that call left cached;
 * it counts the cached prefix it wrote again. `calls` may hold calls before `from`, which serve only as a session's last call.
 */
export function cacheBreaks(calls: readonly CacheCall[], from: number): Breaks {
  const bySession = new Map<string, CacheCall[]>();
  for (const call of calls) {
    if (call.input + call.cacheRead + call.cacheWrite === 0) continue;
    const list = bySession.get(call.session) ?? [];
    list.push(call);
    bySession.set(call.session, list);
  }
  let tokens = 0, writes = 0, lastAt: number | undefined;
  const sessions = new Map<string, BreakSession>();
  for (const list of bySession.values()) {
    list.sort((a, b) => a.start - b.start);
    list.forEach((call, i) => {
      if (call.start <= from) return;
      writes += call.cacheWrite;
      const last = list[i - 1];
      if (!last || call.start - last.start > TTL_MS[call.long ? "long" : "short"]) return;
      const context = call.input + call.cacheRead + call.cacheWrite, lastContext = last.input + last.cacheRead + last.cacheWrite;
      if (context < COMPACTION * lastContext) return;
      // The prefix the last call left cached that this call did not read: it wrote it again. The last call's own 2 to 4 uncached input
      // tokens are new context here, so a warm call counts 0.
      const broke = Math.min(call.cacheWrite, last.cacheRead + last.cacheWrite - call.cacheRead);
      if (broke <= 0) return;
      tokens += broke;
      lastAt = Math.max(lastAt ?? call.start, call.start);
      const row = sessions.get(call.session) ?? { session: call.session, name: call.name, tokens: 0, calls: 0 };
      row.tokens += broke;
      row.calls += 1;
      sessions.set(call.session, row);
    });
  }
  return { tokens, writes, share: writes ? Math.round(1000 * tokens / writes) / 10 : 0, sessions: [...sessions.values()].sort((a, b) => b.tokens - a.tokens), ...lastAt === undefined ? {} : { lastAt } };
}

const num = (value: unknown): number => Number(value ?? 0);
/** The columns of `callsSql` as calls. */
export function parseCalls(columns: Record<string, readonly unknown[]>): CacheCall[] {
  const sessions = columns.session ?? [];
  return sessions.map((session, i) => ({ session: String(session), name: String(columns.name?.[i] ?? ""), start: num(columns.start?.[i]),
    input: num(columns.input?.[i]), cacheRead: num(columns.cache_read?.[i]), cacheWrite: num(columns.cache_write?.[i]), long: Boolean(num(columns.long?.[i])) }));
}

const millions = (tokens: number) => `${(tokens / 1e6).toFixed(2)}M`;

/**
 * `cache_break_share_24h`, the break writes' share of all cache writes over the 24 h before `now`, and `cache_writes_from_breaks_24h` in tokens.
 * Over the target, the top 3 sessions behind it are flagged. A store that does not answer is one `source_error` item and no value.
 * `lastEventAt` holds the start of the newest break the 24 h count includes, so d9 tells a new break from old ones that wait to leave the
 * window; until 12-03 it had none, and d9 read the red share as a lagging window.
 */
export async function measureBreaks(store: () => StoreReader, target: number, now = Date.now()):
  Promise<{ metrics: Record<string, number>; flagged: FlaggedSlice[]; lastEventAt?: Record<string, number> }> {
  const from = now - SPAN_MS;
  let calls: CacheCall[];
  try { calls = parseCalls(await store().query(callsSql(from - LOOKBACK_MS, now))); }
  catch (error) {
    return { metrics: {}, flagged: [{ kind: "source_error", excerpt: `cache_break_share_24h not measured: ai_usage.model_calls did not answer: ${error instanceof Error ? error.message : String(error)}` }] };
  }
  const breaks = cacheBreaks(calls, from);
  const metrics = { cache_break_share_24h: breaks.share, cache_writes_from_breaks_24h: breaks.tokens };
  const events = breaks.lastAt === undefined ? {} : { lastEventAt: { cache_break_share_24h: breaks.lastAt } };
  if (breaks.share <= target) return { metrics, flagged: [], ...events };
  return { metrics, ...events, flagged: breaks.sessions.slice(0, TOP).map(row => ({ kind: "cache_break_share_24h",
    excerpt: `${breaks.share}% > ${target}% (${millions(breaks.tokens)} of ${millions(breaks.writes)} cache tokens written); session ${row.session}${row.name ? ` (${row.name})` : ""} wrote ${millions(row.tokens)} of cached prompt again in ${row.calls} ${row.calls === 1 ? "call" : "calls"} inside its cache TTL` })) };
}
