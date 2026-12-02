import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { FlaggedSlice } from "../../src/shared/chat-duties.ts";
import { type DsQuery, sqlRows } from "./estate-reads.ts";

/**
 * Two checks of d1 ("Portal stays up") on our own house tools that call api.virev.ai with a key, folded into probes_down_now.
 * From 19:30Z 11-22 to 20:26Z 11-25 the agents' websearch skill got 397 HTTP 503 answers on GET /v1/search/google (otel.otel_logs,
 * user agent python-httpx), because Vent switched its key's staff workspace org_3Ez44ZRW3ZQrMW6a8PHoM9Oa0uY off (crawl_paused), and no
 * alert or duty named it for 72 h (fable auditor, ~/work/fable-waste-look-261129/alerts.md row 2). A crawl_paused refusal writes no
 * product.usage_events row, so only a call that tries the skill's own path names that refusal:
 * 1. websearchProbe runs one search the way the websearch skill does (skills/websearch: the same key, GET /v1/search/google with mode=job,
 *    then its status and results) and passes only on a ready job whose results answer 200. org_virev_websearch pays $0 a call.
 * 2. refusalsSql counts the refusals product.usage_events holds for keyed calls of every house org over the 24 h before the run. The house
 *    orgs are the ids and prefixes of prod ClickHouse product.house_orgs, which holds the stored house setting, because owner rule c281
 *    (12-02) bans a typed list of orgs. Until 12-02 it read only org_virev_websearch and org_virev_d2_monitoring: over the 31 days to 11-29
 *    those two read 0 on every day but 11-23 to 11-26, so the target is 0. Every house org's refusals over the same 31 days add
 *    org_virev_gtm_outreach's 433 HTTP 429 on 11-27 and the websearch parity run's 1,829 on 11-25, and none after 11-28.
 *    It leaves out PLATFORM_ANSWERS, the answers a platform gave about one read or one Instagram account, because the portal answered them
 *    as designed: on 11-29 d3's probe reruns got 3 HTTP 409 sender_paused after Instagram challenged the probe's sender mana51318, and on
 *    11-30 Crawler guy's ig-resolve lab got 2 HTTP 403 scrape_blocked from Instagram under org_virev_websearch, and d1 read 1 failing check
 *    each time.
 */

export const PORTAL = "https://api.virev.ai";
/** The answers that are a refusal of the call, not a platform's answer: auth, credit, access, the crawl gate and the rate limit. */
export const REFUSAL_STATUSES = [401, 402, 403, 409, 429] as const;
/**
 * The answers a platform gave, never the portal refusing the call. The 409 DM answers are about one Instagram account: the thread's sender
 * is paused (the crawler's sender_paused, which the portal answers as account_paused) or the person has not accepted the first message
 * (recipient_request_pending, answered as recipient_pending), and d3's daily probe meets both and moves on to the next recipient.
 * scrape_blocked is the platform blocking one read, which the crawler logs with the platform's own status, such as Instagram's 403.
 * timeline_hidden is a page whose posts the platform hides from logged-out readers, and login_required is a platform's login wall on one
 * read: on 12-01 2 Facebook profile_reels reads under org_virev_websearch got 403 timeline_hidden and d1 read 1 failing check for 24 h.
 */
export const PLATFORM_ANSWERS = ["sender_paused", "account_paused", "recipient_request_pending", "recipient_pending", "scrape_blocked", "timeline_hidden", "login_required"] as const;
/** Vent's per-workspace crawl switch answers 503 with this code (apps/api-portal crawl-paused.ts), the 11-22 to 11-25 refusal. */
export const CRAWL_PAUSED = "crawl_paused";
const CLICKHOUSE = "estate_ch_prod";
const DAY_MS = 86_400_000;
/** measured: a websearch job on prod went from 202 to ready in 3 to 9 s on 11-29; 60 s leaves room for a slow Google read. */
export const SEARCH_DEADLINE_MS = 60_000;

/** The websearch skill's key: VIREV_API_KEY, else the "virev" api_key entry of the agent dir's auth.json, as skills/websearch reads it. */
export async function websearchKey(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const fromEnv = env.VIREV_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const dir = env.PRIME_AGENT_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR || join(homedir(), ".prime", "agent");
  const auth = JSON.parse(await readFile(join(dir, "auth.json"), "utf8")) as Record<string, { type?: string; key?: string } | undefined>;
  const key = auth.virev?.type === "api_key" ? String(auth.virev.key ?? "").trim() : "";
  if (!key || key.startsWith("!")) throw new Error("no websearch key: neither VIREV_API_KEY nor a virev api_key entry in auth.json");
  return (env[key] ?? key).trim();
}

/** What the web search probe saw: the step that ended it, its HTTP status and error code, or a ready job with results. */
export interface SearchProbe { ok: boolean; step: "submit" | "status" | "job" | "results"; status: number; code?: string; ms: number; error?: string }

const codeOf = async (response: Response): Promise<{ code?: string }> => {
  const body = await response.json().catch(() => null) as { error?: { code?: string } } | null;
  return body?.error?.code ? { code: body.error.code } : {};
};

/** One web search through the skill's path. Throws only when the key cannot be read, which is a source error, not a refusal. */
export async function websearchProbe(key: string, send: typeof fetch = fetch, sleep = (ms: number) => new Promise(done => setTimeout(done, ms))): Promise<SearchProbe> {
  const start = Date.now();
  const headers = { authorization: `Bearer ${key}` };
  const end = (step: SearchProbe["step"], status: number, extra: Partial<SearchProbe> = {}): SearchProbe => ({ ok: false, step, status, ms: Date.now() - start, ...extra });
  try {
    const submitted = await send(`${PORTAL}/v1/search/google?${new URLSearchParams({ q: "virev.ai", depth: "1", mode: "job" })}`, { headers, signal: AbortSignal.timeout(SEARCH_DEADLINE_MS) });
    if (submitted.status !== 202) return end("submit", submitted.status, await codeOf(submitted));
    let job = (await submitted.json() as { data: { status: string; status_url: string; results_url: string; error?: unknown } }).data;
    while (job.status === "queued" || job.status === "running") {
      if (Date.now() - start > SEARCH_DEADLINE_MS) return end("status", 202, { error: `the job was still ${job.status} after ${SEARCH_DEADLINE_MS / 1000} s` });
      await sleep(2_000);
      const read = await send(`${PORTAL}${job.status_url}`, { headers, signal: AbortSignal.timeout(SEARCH_DEADLINE_MS) });
      if (read.status !== 200) return end("status", read.status, await codeOf(read));
      job = (await read.json() as { data: typeof job }).data;
    }
    if (job.status !== "ready") return end("job", 200, { code: job.status, error: JSON.stringify(job.error ?? null).slice(0, 120) });
    const results = await send(`${PORTAL}${job.results_url}`, { headers, signal: AbortSignal.timeout(SEARCH_DEADLINE_MS) });
    if (results.status !== 200) return end("results", results.status, await codeOf(results));
    await results.arrayBuffer();
    return { ok: true, step: "results", status: 200, ms: Date.now() - start };
  } catch (error) {
    return end("submit", 0, { error: error instanceof Error ? error.message.slice(0, 160) : String(error) });
  }
}

/** What the probe adds to probes_down_now: 1 with a websearch_refused item when agents' web search fails now, else 0. */
export function searchVerdict(probe: SearchProbe, at: number): { down: number; flag?: FlaggedSlice } {
  if (probe.ok) return { down: 0 };
  const got = probe.error && !probe.status ? probe.error : `HTTP ${probe.status}${probe.code ? ` ${probe.code}` : ""}${probe.error ? ` (${probe.error})` : ""}`;
  return { down: 1, flag: { at, kind: "websearch_refused", excerpt: `websearch: the agents' web search key got ${got} at its ${probe.step} step after ${probe.ms} ms ` +
    `(GET ${PORTAL}/v1/search/google, mode=job), so every agent's web search fails now.` } };
}

/** One (org, status, code) group of house tool refusals in the window, with its count and first time in epoch ms. */
export interface Refusal { org: string; status: number; code: string; calls: number; firstAt: number }

const at = (ms: number) => `toDateTime64('${new Date(ms).toISOString().slice(0, 23).replace("T", " ")}', 3, 'UTC')`;
/** The refusals of keyed calls by house orgs in the 24 h before `now`, one row per (org, status, code), oldest first. */
export const refusalsSql = (now: number): string => `SELECT org_id AS org, http_status AS status, error_code AS code, count() AS calls,
 toUnixTimestamp64Milli(min(ts)) AS first_ms FROM product.usage_events
WHERE ts >= ${at(now - DAY_MS)} AND ts < ${at(now)} AND api_key_id != ''
 AND (org_id IN (SELECT value FROM product.house_orgs WHERE kind = 'id')
  OR arrayExists(prefix -> startsWith(org_id, prefix), (SELECT groupArray(value) FROM product.house_orgs WHERE kind = 'prefix')))
 AND (http_status IN (${REFUSAL_STATUSES.join(", ")}) OR error_code = '${CRAWL_PAUSED}')
 AND error_code NOT IN (${PLATFORM_ANSWERS.map(code => `'${code}'`).join(", ")})
GROUP BY org, status, code ORDER BY first_ms`;

export async function readRefusals(query: DsQuery, now: number): Promise<Refusal[]> {
  const rows = await sqlRows(query, CLICKHOUSE, refusalsSql(now));
  return rows.map(row => ({ org: String(row.org), status: Number(row.status), code: String(row.code ?? ""), calls: Number(row.calls), firstAt: Number(row.first_ms) }));
}

/** What the 24 h refusals add to probes_down_now: 1 when any house tool call was refused, with one house_tool_refused item per group. */
export function refusalVerdict(refusals: readonly Refusal[], at: number): { down: number; flags: FlaggedSlice[] } {
  return { down: refusals.length ? 1 : 0, flags: refusals.map(row => ({ at, kind: "house_tool_refused",
    excerpt: `house_tool_refused: ${row.org} got ${row.calls} HTTP ${row.status}${row.code ? ` ${row.code}` : ""} answers in the last 24 h, first at ${new Date(row.firstAt).toISOString().slice(0, 16)}Z.` })) };
}
