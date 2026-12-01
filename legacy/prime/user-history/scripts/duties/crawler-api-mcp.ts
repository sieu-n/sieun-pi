// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../../utils/http1-fetch/http1-fetch.mjs";
import { execFile } from "node:child_process";
import { isMain } from "./main-module.ts";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";

/**
 * The Crawler API and MCP duty's helper for Crawler guy (`node --import tsx scripts/duties/crawler-api-mcp.ts`, d5 since 11-24). Reads only.
 * It writes `{ lights, metrics, n, flagged }` to OUTPUT_FILE: the duty runner reads `lights`, and the duty's job reads the rest.
 * The owner merged the Crawler API and Query MCP duties on 10-22 (msg mvj491h5): "merge Crawler API & Query MCP".
 * The headline counts what fails on prod for a customer: the documented crawler API routes that fail for a crawler reason, read by
 * auto-sns-agent scripts/duties/crawler/crawler-api.mjs from the API portal chat's d2 detail file, plus each Query MCP call that fails on
 * prod https://virev.ai/mcp (standard tier) or https://virev.ai/mcp/insight (full tier). The 3 supporting counts come from the same crawler-api.mjs run: minutes the API and its health
 * snapshots were down in 24 h (prod Prometheus through obs.virev.ai), and the share of sampled prod Instagram profile docs with 1 to 4
 * posts that show an engagement rate and a views median where counts_stand holds (t89, p1168). The onboarding renders that keep p1076
 * (3 shop page renders at once under onboarding's 60 s limit) are a detail line since 11-03, as p1076 is met. A duty holds one headline and at most 3
 * supporting metrics (c75, c133), so the Instagram posts behind the prod OpenSearch alias crawler_v3_posts, which keep p689 (closed on 10-24
 * at 1,411.8M against 1,007M), are a detail line of each run, and a low count from crawler-api.mjs shows as a detail line too.
 * A fifth light, web_profile_info_5xx_24h, keeps board step p183 (hidden or gone Instagram accounts answer at once) since 12-01: the
 * headline scores each documented route by one d2 probe call, so it never saw the 32 502 and 25 503 answers campaign screening got on
 * null-root handles that day. This one light goes past the shape of one headline and 3 more (c75), because no other light counts
 * real answers.
 * The MCP half calls prod the way a customer's agent does (JSON-RPC over Streamable HTTP, a bearer token): describe, a sql count, a search
 * count and the owner's follower-bucket sql (10-15 23:58Z: "팔로워 구간별로 좋아요 수 비율 분석해줘" as one group-by sql call), per tier.
 * The identity is the prod test user mcp-duty-checker with orgs org_mcp_duty_standard and org_mcp_duty_full (dataApi allow), made on 10-20
 * for this check, whose connections duty-query-mcp-<tier> live on prod Convex. Each run mints a fresh `vrev_mcp_` access token and stores
 * its hash as the connection's token row (auto-sns-agent search/mcp:issueAccessToken, called as admin through
 * scripts/repo/convex/call.mjs), which revokes the last run's token, so no token is stored. Until prod serves the tokens table
 * (auto-sns-agent unified token scheme, 11-08), call.mjs refuses that function with exit 3, and the run signs the old access token with
 * the search app's MCP_TOKEN_SIGNING_SECRET from apps/search/.env at the commit prod serves (https://virev.ai/health names it). On 10-22
 * the incident QH8L8B3E rotation changed the secret on sieun/dev at 10:02Z while prod still served main 6cdb32f, and a token signed with
 * the checkout's secret read invalid_token on all 8 calls.
 * Each number, how it is measured and where its line comes from:
 * - prod_routes_and_mcp_tools_failing: A failing documented route or MCP call is what a customer hits. It is prod_routes_crawler from the newest d2
 *   detail file of chat 01a1301d-18de-7129-a559-cfb92f9b5fb1 plus each of the 8 MCP calls (describe, sql, search, follower-bucket sql on 2 tiers)
 *   that fails on prod. Before the merge, d6 read 2 failing routes on 10-21 00:43Z and d10 read 3 of 3 tools and 2 of 2 follower-bucket tiers on
 *   10-21 14:33Z.
 * - api_down_minutes_24h: sum_over_time((1 - up{job="crawler-v3",instance="crawler-api:8787"})[24h:1m]) on estate_prometheus, where a minute with
 *   no up sample counts as down too. It read 4 min at 15:36Z and 5 min at 16:50Z on 10-19, both from deploys.
 * - health_snapshot_down_minutes_24h: sum_over_time(((count(crawler_v3_health_snapshot_up{world="prod"}==0)>bool 0) or vector(0))[24h:1m]). It read
 *   1,323 of 1,440 min at 15:36Z on 10-19, and at 16:50Z tiktok_shop_frontier (1,143 min), instagram_census (805) and watch_targets (762) were down
 *   the longest.
 * - web_profile_info_5xx_24h: prod crawler-v3 answers with status 500 to 599 on /api/live/instagram/web_profile_info and
 *   /v1/instagram/web_profile_info in the last 24 h, from otel.http_server_spans through auto-sns-agent ops/bin/ch-ro (Grafana's
 *   agent_ch_prod off us-metal01). n is all answers on those routes. On 12-01 at 17:08Z it read 57 of 5,189 (32 502 from 04:47Z to
 *   08:01Z and 25 503 to 09:57Z), and 0 of 218 after 7dd7dfe6a served at 12:54Z.
 * - ig_few_post_stats_pct: A daily sample of 500 prod crawler_v3_profiles docs with total_content_count 1 to 4 (30 seeded three-character username
 *   prefixes, through Grafana ds/query on Main Org's estate_os_prod_profiles), and each one's counted and hidden like counts over its 240-post
 *   stats window from estate_pg_prod. A doc counts only where content_stats.counts_stand holds (more posts with a like count than posts whose
 *   author hides it), because a doc whose likes are mostly hidden shows no rate on purpose; the detail line names how many it leaves out. It shows
 *   both when it has engagement_ratio and either median_views or no reel. The owner chose "Always show it" for creators under 5 counted posts on
 *   t89 (2026-11-03). At 21:45Z on 11-03 it read 51.9% (214 of 412, 88 of 500 left out) before the prod profile_pass refill under
 *   PROFILE_STATS_VERSION 3.
 */

const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
const HEALTH_URL = "https://virev.ai/health";
const USER = "mcp-duty-checker";
/**
 * The MCP endpoint per tier, used as the fetch URL and as the token's resource and aud. Since auto-sns-agent 91baebb9b8 (10-22) the
 * search app picks the tier from the endpoint (apps/search/src/lib/server/mcp/crawler.ts queryTierFor), so only /mcp/insight answers
 * tier full, and the full org's calls to /mcp answered tier standard from 10-22 to 11-04.
 */
export const MCP_URLS = { standard: "https://virev.ai/mcp", full: "https://virev.ai/mcp/insight" } as const;
type Tier = keyof typeof MCP_URLS;
const TIERS = Object.keys(MCP_URLS) as Tier[];
/** The "could not measure" value, the same one auto-sns-agent scripts/duties/ci/duty-sources.mjs gives a metric it could not read. */
export const UNMEASURED = 999999;
export const HEADLINE = "prod_routes_and_mcp_tools_failing";
const POSTS = "ig_posts_searchable";
const RENDERS = "onboarding_renders_3x_under_60s";
export const WPI_5XX = "web_profile_info_5xx_24h";
/** The prod web_profile_info answers of the last 24 h, both routes, read from the crawler's own server spans. */
const WPI_SQL = "SELECT count() AS calls, countIf(status BETWEEN 500 AND 599) AS failed, countIf(status = 502) AS s502, countIf(status = 503) AS s503, " +
  "toUnixTimestamp64Milli(maxIf(Timestamp, status BETWEEN 500 AND 599)) AS last_ms FROM otel.http_server_spans WHERE env = 'production' " +
  "AND ServiceName = 'crawler-v3' AND route LIKE '%/instagram/web_profile_info' AND Timestamp >= now() - INTERVAL 24 HOUR";
export interface WpiRead { calls: number; failed: number; s502: number; s503: number; last_ms: number }
/** crawler-api.mjs counts that this duty shows as detail lines only: the posts count (p689 met) and the onboarding renders (p1076 met). */
const DETAIL_KINDS = new Set([POSTS, RENDERS]);
/** Token lifetime: one run. The whole MCP check took 26 to 38 s on prod (10-19 17:30Z and 23:22Z), so an hour covers it with room. */
const TOKEN_TTL_S = 3600;
/**
 * One MCP call, as long as a customer's client waits for it: the MCP TypeScript SDK's DEFAULT_REQUEST_TIMEOUT_MSEC.
 * measured: on 11-07 at 18:19Z all 6 sql, search and follower-bucket calls answered 200 after 34 to 40 s under a us-metal01
 * load spike, and the old 30 s abort counted each of them as a failure.
 */
const CALL_TIMEOUT_MS = 60_000;
export const FOLLOWER_BUCKET_SQL =
  "SELECT multiIf(followers < 1000, '0-1K', followers < 10000, '1K-10K', followers < 100000, '10K-100K', followers < 1000000, '100K-1M', '1M+') " +
  "AS follower_bucket, sum(posts) AS posts, round(sum(likes_sum) / sum(likes_posts)) AS avg_likes, " +
  "round(sum(likes_per_follower_sum) / sum(likes_posts) * 100, 3) AS likes_per_follower_pct " +
  "FROM q.instagram_follower_counts WHERE followers > 0 GROUP BY follower_bucket ORDER BY min(followers)";
const CALLS: { name: string; tool: "describe" | "sql" | "search"; args: Record<string, unknown> }[] = [
  { name: "describe", tool: "describe", args: {} },
  { name: "sql", tool: "sql", args: { sql: "SELECT sum(posts) AS posts FROM q.instagram_account_post_counts" } },
  { name: "search", tool: "search", args: { index: "crawler_v3_profiles", op: "_count", body: { query: { match_all: {} } } } },
  { name: "follower_bucket", tool: "sql", args: { sql: FOLLOWER_BUCKET_SQL } },
];

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");
export function mintToken(secret: string, tier: Tier, now: number): string {
  const url = MCP_URLS[tier];
  const payload = { userId: USER, clientId: `duty-query-mcp-${tier}`, clientName: `Query MCP duty check, ${tier} tier (keep)`, connectorSurface: "custom",
    resource: url, aud: url, scope: "openid profile email", orgId: `org_mcp_duty_${tier}`, type: "access", iat: now, exp: now + TOKEN_TTL_S,
    jti: randomBytes(16).toString("hex") };
  const enc = b64u(JSON.stringify(payload));
  return `vrev_mcp_access.${enc}.${b64u(createHmac("sha256", secret).update(enc).digest())}`;
}

/** The JSON-RPC result of one Streamable HTTP POST, answered as JSON or as an SSE stream. */
export function rpcResult(text: string): { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message?: string } } {
  const body = text.trimStart().startsWith("{") ? text : text.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("");
  return JSON.parse(body);
}

export interface CallResult { name: string; ok: boolean; ms: number; note: string }
async function callTool(url: string, token: string, call: (typeof CALLS)[number], id: number): Promise<CallResult> {
  const t0 = Date.now();
  const done = (ok: boolean, note: string): CallResult => ({ name: call.name, ok, ms: Date.now() - t0, note });
  try {
    const res = await fetch(url, { method: "POST", signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: call.tool, arguments: call.args } }) });
    const text = await res.text();
    if (!res.ok) return done(false, `HTTP ${res.status}: ${text.slice(0, 200)}`);
    const rpc = rpcResult(text);
    const out = (rpc.result?.content ?? []).map(c => c.text ?? "").join("");
    if (rpc.error || rpc.result?.isError) return done(false, (rpc.error?.message ?? out).slice(0, 300));
    let meta: { tier?: string; ms?: number; readRows?: number; readBytes?: number } | undefined;
    try { meta = (JSON.parse(out) as { data?: { meta?: typeof meta } }).data?.meta; } catch { /* a text answer */ }
    const parts = meta ? [meta.tier ? `tier ${meta.tier}` : "", `server ${meta.ms} ms`, meta.readRows !== undefined ? `${meta.readRows} projection rows` : "",
      meta.readBytes !== undefined ? `${meta.readBytes} bytes read` : ""] : [];
    return done(true, parts.filter(Boolean).join(", "));
  } catch (error) {
    return done(false, error instanceof Error ? error.message : String(error));
  }
}

/** The prod search app's MCP_TOKEN_SIGNING_SECRET: apps/search/.env at the revision https://virev.ai/health reports. */
async function prodSigningSecret(): Promise<string> {
  const run = promisify(execFile);
  const health = (await (await fetch(HEALTH_URL, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) })).json()) as { revision?: string | null };
  const rev = health.revision;
  if (!rev || !/^[0-9a-f]{40}$/.test(rev)) throw new Error(`${HEALTH_URL} named no revision (${JSON.stringify(health)})`);
  await run("git", ["cat-file", "-e", `${rev}^{commit}`], { cwd: REPO }).catch(() => run("git", ["fetch", "-q", "origin", rev], { cwd: REPO }));
  const dir = await mkdtemp(join(tmpdir(), "crawler-api-mcp-env-"));
  try {
    const envFile = join(dir, ".env");
    await writeFile(envFile, (await run("git", ["show", `${rev}:apps/search/.env`], { cwd: REPO, maxBuffer: 16 << 20 })).stdout, { mode: 0o600 });
    const { stdout } = await run("npx", ["--no-install", "dotenvx", "get", "MCP_TOKEN_SIGNING_SECRET", "-f", envFile, "-fk", join(REPO, "apps/search/.env.keys")],
      { cwd: join(REPO, "apps/search") });
    const secret = stdout.trim();
    if (!secret || secret.startsWith("encrypted:")) throw new Error(`MCP_TOKEN_SIGNING_SECRET did not decrypt in apps/search/.env at prod revision ${rev.slice(0, 10)}`);
    return secret;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The tier's connection endpoint as prod Convex keys its token: /mcp is 'standard', /mcp/insight is 'db'. */
const ENDPOINT: Record<Tier, "standard" | "db"> = { standard: "standard", full: "db" };

/** A fresh token-table access token for the tier's duty connection, or null while prod does not serve issueAccessToken yet. */
export async function issuedToken(tier: Tier): Promise<string | null> {
  const token = `vrev_mcp_${randomBytes(32).toString("base64url")}`;
  const hash = createHash("sha256").update(token).digest("hex");
  const args = JSON.stringify({ userId: USER, clientId: `duty-query-mcp-${tier}`, endpoint: ENDPOINT[tier], hash });
  try {
    await promisify(execFile)("node", ["scripts/repo/convex/call.mjs", "prod", "mutation", "search/mcp:issueAccessToken", args], { cwd: REPO });
    return token;
  } catch (error) {
    // Exit 3 is call.mjs refusing before any call: prod does not list the function yet.
    if ((error as { code?: number }).code === 3) return null;
    throw error;
  }
}

async function readMcp(): Promise<Record<string, CallResult[]>> {
  const issued = await Promise.all(TIERS.map(issuedToken));
  const secret = issued.some(token => token === null) ? await prodSigningSecret() : "";
  const now = Math.floor(Date.now() / 1000);
  const tiers = await Promise.all(TIERS.map(async (tier, i) => {
    const token = issued[i] ?? mintToken(secret, tier, now);
    // The calls go out at once, so a run waits for its slowest call and stays inside the precheck's timeoutMs even when
    // each call takes most of CALL_TIMEOUT_MS; one after another, 4 calls of 34 to 40 s ran past it on 11-07 at 18:19Z.
    const calls = await Promise.all(CALLS.map((call, i) => callTool(MCP_URLS[tier], token, call, i + 1)));
    return [tier, calls] as const;
  }));
  return Object.fromEntries(tiers);
}

/** WPI_SQL's one row, through ops/bin/ch-ro prod. */
async function readWebProfileInfo(): Promise<WpiRead> {
  const { stdout } = await promisify(execFile)("ops/bin/ch-ro", ["prod", "--format", "JSONEachRow", "-q", WPI_SQL], { cwd: REPO });
  const row = JSON.parse(stdout.trim()) as Record<string, unknown>;
  const read = Object.fromEntries(["calls", "failed", "s502", "s503", "last_ms"].map(key => [key, Number(row[key])])) as unknown as WpiRead;
  if (!Number.isFinite(read.calls) || !Number.isFinite(read.failed)) throw new Error(`ch-ro gave no web_profile_info counts: ${stdout.slice(0, 200)}`);
  return read;
}

/** crawler-api.mjs's own output for this run: its three counts, its flagged lines and the time of each count's newest down minute. */
async function readCrawlerApi(): Promise<CrawlerApiOutput> {
  const dir = await mkdtemp(join(tmpdir(), "crawler-api-mcp-"));
  try {
    const file = join(dir, "crawler-api.json");
    await promisify(execFile)("node", ["scripts/duties/crawler/crawler-api.mjs"], { cwd: REPO, env: { ...process.env, OUTPUT_FILE: file }, timeout: 100_000 });
    return JSON.parse(await readFile(file, "utf8")) as CrawlerApiOutput;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The precheck output from the crawler-api.mjs output (or why it failed) and the MCP calls per tier (or why they failed). A count that
 * crawler-api.mjs could not read already holds UNMEASURED, and the headline holds UNMEASURED when either half could not be read.
 */
/** crawler-api.mjs's output, with `n`, the count each of its metrics read, since auto-sns-agent's c249 change on 11-26. */
export type CrawlerApiOutput = PrecheckOutput & { n?: Record<string, number> };
/** The precheck output with `n`, each metric's sample size (board skill plan-and-duties.md, duties rule 9). */
export type CrawlerApiMcpOutput = PrecheckOutput & { n: Record<string, number> };

export function report(api: CrawlerApiOutput | Error, mcp: Record<string, CallResult[]> | Error, now: number, wpi: WpiRead | Error): CrawlerApiMcpOutput {
  const flagged: FlaggedSlice[] = [];
  const read = (key: string, missing = UNMEASURED) => (api instanceof Error ? missing : api.metrics[key] ?? missing);
  if (api instanceof Error) flagged.push({ at: now, kind: "source_error", excerpt: `crawler-api.mjs failed: ${api.message}`.slice(0, 299) });
  else {
    for (const slice of api.flagged ?? []) {
      if (slice.kind === "unmeasured") continue;
      flagged.push(slice.kind === "prod_routes_failing_crawler" ? { ...slice, kind: HEADLINE } : DETAIL_KINDS.has(slice.kind) ? { ...slice, kind: "detail" } : slice);
    }
    const posts = api.metrics[POSTS];
    flagged.push({ at: now, kind: "detail", excerpt: `Instagram posts searchable on prod OpenSearch (alias crawler_v3_posts, p689 kept it at 1,007M or more): ${posts === undefined ? "not read" : posts.toLocaleString("en-US")}.` });
    const renders = api.metrics[RENDERS];
    flagged.push({ at: now, kind: "detail", excerpt: `Onboarding shop page renders under 60 s with 3 at once on the prod crawler (p1076 kept it at 3 of 3): ${renders === undefined ? "not read" : `${renders} of 3`}.` });
  }
  let mcpFailing = UNMEASURED;
  if (mcp instanceof Error) flagged.push({ at: now, kind: "source_error", excerpt: `Query MCP read failed: ${mcp.message}`.slice(0, 299) });
  else {
    const failed = Object.entries(mcp).flatMap(([tier, calls]) => calls.filter(c => !c.ok).map(c => `${tier} ${c.name} (${c.note})`));
    mcpFailing = failed.length;
    if (failed.length) flagged.push({ at: now, kind: HEADLINE, excerpt: `${failed.length} Query MCP calls fail on prod ${Object.values(MCP_URLS).join(" or ")}: ${failed.join("; ")}`.slice(0, 600) });
    for (const [tier, calls] of Object.entries(mcp)) {
      flagged.push({ at: now, kind: "detail", excerpt: `Query MCP ${tier} tier: ` + calls.map(c => `${c.name} ${c.ok ? "ok" : "FAILED"} ${c.ms} ms${c.note ? ` (${c.note})` : ""}`).join("; ") });
    }
  }
  if (wpi instanceof Error) flagged.push({ at: now, kind: "source_error", excerpt: `web_profile_info 5xx read failed: ${wpi.message}`.slice(0, 299) });
  else {
    const last = wpi.failed ? `, the last at ${new Date(wpi.last_ms).toISOString().slice(0, 16)}Z` : "";
    const excerpt = `${wpi.failed} of ${wpi.calls.toLocaleString("en-US")} prod web_profile_info answers in 24 h were 5xx (502 ${wpi.s502}, 503 ${wpi.s503}, other ${wpi.failed - wpi.s502 - wpi.s503})${last}. A miss goes to p183.`;
    flagged.push({ at: now, kind: wpi.failed ? WPI_5XX : "detail", excerpt });
  }
  const routes = read("prod_routes_failing_crawler");
  const metrics = {
    [HEADLINE]: routes === UNMEASURED || mcpFailing === UNMEASURED ? UNMEASURED : routes + mcpFailing,
    api_down_minutes_24h: read("api_down_minutes_24h"),
    health_snapshot_down_minutes_24h: read("health_snapshot_down_minutes_24h"),
    ig_few_post_stats_pct: read("ig_few_post_stats_pct", -UNMEASURED),
    [WPI_5XX]: wpi instanceof Error ? UNMEASURED : wpi.failed,
  };
  // n: the prod routes the d2 run scored plus the MCP calls sent, and crawler-api.mjs's own counts; a read that failed counts 0.
  const counted = (key: string) => (api instanceof Error ? 0 : api.n?.[key] ?? 0);
  const n = {
    [HEADLINE]: counted("prod_routes_failing_crawler") + (mcp instanceof Error ? 0 : Object.values(mcp).flat().length),
    api_down_minutes_24h: counted("api_down_minutes_24h"),
    health_snapshot_down_minutes_24h: counted("health_snapshot_down_minutes_24h"),
    ig_few_post_stats_pct: counted("ig_few_post_stats_pct"),
    [WPI_5XX]: wpi instanceof Error ? 0 : wpi.calls,
  };
  const unmeasured = Object.entries(metrics).filter(([, value]) => Math.abs(value) === UNMEASURED).map(([key]) => key);
  if (unmeasured.length) flagged.push({ at: now, kind: "unmeasured", excerpt: `Not measured this run, so the value is ${UNMEASURED} or -${UNMEASURED} and counts as a miss: ${unmeasured.join(", ")}. Fix the source error first.` });
  const lastEventAt = api instanceof Error ? undefined : api.lastEventAt;
  return { metrics, n, flagged, ...(lastEventAt && Object.keys(lastEventAt).length ? { lastEventAt } : {}) };
}

/** The duty's lights, headline first: the label a person reads, the metric it shows, its target and its unit. */
const LIGHTS = [
  ["prod API routes and MCP calls failing", HEADLINE, "<=", 0, ""],
  ["prod API down, 24 h", "api_down_minutes_24h", "<=", 0, " min"],
  ["a health snapshot down, 24 h", "health_snapshot_down_minutes_24h", "<=", 0, " min"],
  ["small Instagram profiles that show their stats", "ig_few_post_stats_pct", ">=", 95, "%"],
  ["prod web_profile_info 5xx, 24 h", WPI_5XX, "<=", 0, ""],
] as const;

/** The lights of a `report`: a number a half could not read holds UNMEASURED there and is amber "not measured" here, as is one read over 0 things. */
export const lights = (out: CrawlerApiMcpOutput) =>
  LIGHTS.map(([label, key, op, target, unit]) => light(label, Math.abs(out.metrics[key]!) === UNMEASURED ? undefined : out.metrics[key], op, target, unit, out.n[key]));

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("crawler-api-mcp: OUTPUT_FILE is not set\n"); process.exit(2); }
  const asError = (reason: unknown) => (reason instanceof Error ? reason : new Error(String(reason)));
  const [api, mcp, wpi] = await Promise.all([readCrawlerApi().catch(asError), readMcp().catch(asError), readWebProfileInfo().catch(asError)]);
  const out = report(api, mcp, Date.now(), wpi);
  await writeFile(output, JSON.stringify({ lights: lights(out), ...out }, null, 2) + "\n");
  process.stdout.write(`crawler-api-mcp: ${Object.entries(out.metrics).map(([k, v]) => `${k}=${v}`).join(" ")}\n`);
}

if (isMain(import.meta.url)) await main();
