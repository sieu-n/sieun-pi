import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { checkCleanup } from "./test-org-cleanup.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";

/**
 * The api portal vp chat's "Portal matches crawler" precheck (`node --import tsx scripts/duties/portal-parity.ts`). No model call.
 * It answers the owner's "is all apis working that work in crawler api work for api portal? all working in prod?" on prod and staging:
 * 1. It reads four openapi.json files: crawler.virev.ai and staging-crawler.virev.ai (each env's crawler routes), api.virev.ai (prod) and
 *    staging-api.virev.ai.
 * 2. On each env it calls every documented non-DM /v1 operation once with its own docs example. Staging calls go out under throwaway test
 *    orgs that it seeds through the staging Convex /api/test/seed route and deletes again through /api/test/cleanup. Prod calls use
 *    VIREV_API_KEY_PROD_MONITOR, the key of the memberless workspace org_virev_d2_monitoring that the crawl gate lets read
 *    (auto-sns-agent convex/org/customerWorkspaces.ts MONITORING_ORG_IDS), and skip only the writes SPEC-93 never makes on prod. The paid reads SPEC-93 leaves out of its prod run for cost
 *    (intelligence profile and contact reads) are called here once a UTC day, and the run output lists what each prod call cost.
 * 3. It sorts each answer: 2xx works, an answer that names a proxy supply hold or a paused source is held, an `upstream_*` or `capacity_exhausted`
 *    code is a crawler cause (the portal passes crawler errors on that way), anything else is a portal cause, and a call it could not make or
 *    judge is unprobed. A page-1 answer with a cursor gets one page-2 call. A held route counts as not working in its env's share. A job-mode
 *    call works only when its job ends ready, never on its 202 receipt alone (jobVerdict). A failure whose message tells the caller to retry,
 *    such as 502 scrape_blocked, goes out once more with the same input and scores on that second answer (againOnRetry).
 * 4. It maps answers to crawler routes through portal-parity.routes.json: an env scores a route its own crawler lists, the route works there
 *    when one of its /v1 operations works there, and a route with no /v1 operation in that env's openapi is missing there. An env that lists
 *    a read only as /v2/raw/<the path after /v1/> serves it there, so the run calls and scores that path (servedOp): since 11-29 staging
 *    documents 39 /v1 paths and puts every other network read under /v2/raw (auto-sns-agent apps/api-portal/src/lib/server/v2/raw.ts).
 * 5. On staging it also scores every select endpoint staging's own openapi lists, GET /v2/<platform>/<subject> (v2SelectRoutes), so
 *    staging_working_pct drops when one breaks. Prod answers /v2 with 404 while API_V2_ENABLED is off there (owner, #dev-api-portal
 *    p47: "NEVER deploy anything to prod before approval. make in dev."), so prod scores no v2 endpoint.
 * A source it cannot read, an env's crawler openapi included, gives -1 for that env's share, a source_errors count and a flagged slice.
 *
 * Sources for the targets in portal-parity.duty.json (the JSON cannot hold comments):
 * - prod_working_pct >= 100 and staging_working_pct >= 100: the owner's words ask for every crawler route, and board goal p18 "Every crawler
 *   route works through our public API the same as in the crawler".
 * - routes_failing_portal <= 0 and routes_failing_crawler <= 0: the same ask, split by who fixes it.
 * Comparing a body against the crawler's own answer is left out: it needs a matched crawler call per route with the portal's parameter
 * renames, which this precheck does not rebuild. Board item p11 owns the 5 differing routes.
 *
 * To check one or two operations after a fix, run a scoped run (parseScope), never the whole precheck:
 * `node --import tsx scripts/duties/portal-parity.ts --only "GET /v1/search/google" [--only "<METHOD /path>"] [--env prod|staging]`.
 * It calls only the named operations, their page 2 and the calls that feed them, prints each answer and the /v1 call count to stdout, and
 * writes no OUTPUT_FILE or STATE_FILE, so it never stands in for a d2 reading. `--env staging` with no --only is a whole run of staging alone,
 * which writes OUTPUT_FILE with prod at -1.
 *
 * The card's lights (`parityLights`) are the four numbers above: the share of crawler routes that work through the portal on prod and on
 * staging, each at 100%, and the routes that fail for a portal cause and for a crawler cause, each at 0. Each share comes from one call per
 * operation in this run (two when the first answer says to retry), so a route that fails in bursts, as /v1/search/bing did from 11-26 to
 * 11-28, can read working in one run and failing in the next with nothing changed; the `retried_<env>` rows name each route that passed
 * only on its second try. An env the run could not score has n 0 and reads amber "not measured". The duty's definition is
 * portal-parity.duty.json beside this file.
 */

const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
const HERE = dirname(fileURLToPath(import.meta.url));
/**
 * Each env's crawler openapi. Each env scores a route only when its own crawler lists it, because on 2026-10-27 the staging crawler moved
 * every platform to /api/live/<network>/<op> (auto-sns-agent bcb1732a0d and the six commits after it) while prod kept the old routes until
 * the next promote, and the 10-28 00:02Z run scored staging against prod's crawler and counted 63 renamed routes as portal failures.
 */
export const CRAWLER_OPENAPI: Record<"prod" | "staging", string> = { prod: "https://crawler.virev.ai/openapi.json", staging: "https://staging-crawler.virev.ai/openapi.json" };
const PROD_OPENAPI = "https://api.virev.ai/openapi.json";
/**
 * The prod org key: VIREV_API_KEY_PROD_MONITOR from the environment, else decrypted from apps/api-portal/.env with the repo's dotenvx.
 * It names org_virev_d2_monitoring, because the crawl gate refuses each live read of a workspace with no customer member, and the old
 * VIREV_API_KEY_PROD names the demo Cosmetics brands org, whose every live d2 read got 409 crawl_unpaid_paused on 11-23. The key source in apps/specs/envs/prod.json exits 1 since auto-sns-agent 4a68dc4b85 (2026-10-18 11:28Z), which left
 * the 12:36Z run with prod_working_pct -1 and 150 routes unprobed. The key is never printed.
 */
export const PROD_KEY_CMD = "cd apps/api-portal && npx dotenvx get VIREV_API_KEY_PROD_MONITOR -f .env";
/** The "could not measure" value, the same one auto-sns-agent scripts/duties/ci/ci-guarantees.mjs prints. */
export const UNMEASURED = 999999;
/**
 * Test orgs per run. The portal allows 100 REST calls a minute per org (DEFAULT_REQUESTS_PER_MINUTE.rest in
 * apps/virev-demo/convex/apiPortal/rateLimits.ts) and 5 open crawl jobs per org (the 429 rate_limited message, measured on staging 2026-10-12).
 * The run makes about 110 calls and 9 of them start jobs, so 3 orgs keep each under both limits.
 */
export const ORGS = 3;
/** Fake staging balance per org: the audit's full staging run cost about $0.27 (findings-brief.md), so $1 covers a third of a run several times. */
const BALANCE_MICROS = 1_000_000;
/**
 * A call runs until the env answers or the portal's own limit passes (PROBE_DEADLINE_MS): on 10-19 the 70 s page-1 cut this run had left 11 to 59 prod routes
 * unprobed, because the calls past the portal's 100 a minute started at the next clock minute. apps/api-portal sets no maxDuration, so
 * Vercel's function limit (300 s by default with fluid compute) ends a call the portal never answers. Node's fetch gives up on an answer
 * with no headers after the same 300 s (undici's default headersTimeout), so the run sees that call as UND_ERR_HEADERS_TIMEOUT and counts it
 * as a portal failure (`NO_ANSWER`): a customer waits as long and gets nothing. At the 10-20 00:00Z daily run 16 prod calls ended this way at
 * 300.0 to 300.6 s and showed as unprobed. The precheck's timeoutMs in portal-parity.duty.json is a soft target, and the runner lets a run
 * go past it (c98).
 */
const NO_ANSWER = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
/**
 * Each probe call ends at this deadline, its body read included, and counts as a portal failure with no answer, because undici's 300 s cuts
 * bound only the wait for headers and the gap between body chunks.
 */
export const PROBE_DEADLINE_MS = 301_000; // measured: Vercel's 300 s cut answered 504 FUNCTION_INVOCATION_TIMEOUT at 300.1 s (d2 11-04 01:54Z), undici's at 300.0 to 300.6 s (10-20 00:00Z)
/**
 * The portal allows an org 100 REST calls in each clock minute (DEFAULT_REQUESTS_PER_MINUTE.rest and currentWindowStart in
 * apps/virev-demo/convex/apiPortal/rateLimits.ts), so an env's calls start one every 60 s / (100 x its orgs) (pacedSlot): prod's one org one
 * every 0.6 s, staging's ORGS one every 0.2 s.
 */
const ORG_PER_MINUTE = 100;
/**
 * The per-minute pace of an env's calls with these orgs. Staging was unpaced until 10-23: at 08:40:03Z the run started 173 staging calls in
 * one second, the one crawler-api process took about 233 requests at once, its /api/live reads took 11.8 s at p50 and two Home widget reads
 * answered 504 at the search app's 4.6 s cut. The same 168 crawler GETs replayed at once on 10-23 13:40Z waited 1.2 s at p50 for a DB
 * session; started one every 0.2 s they waited 0 ms at p50 and 117 ms at most, and the calls took 164 ms at p50 against 2.7 s.
 */
export function perMinute(orgs: readonly unknown[]): number {
  return ORG_PER_MINUTE * Math.max(1, orgs.length);
}
/** Response keys that carry the next page, and the query parameter that takes it back. */
const CURSOR_KEYS = ["next_cursor", "cursor", "continuationToken", "continuation_token", "next_page_id"] as const;
/**
 * Response keys a POST search answers its next page in, which go back in the request body under the name without `next`, such as
 * `nextSearchAfter` as `searchAfter`. d2 followed query cursors only, so on 2026-11-08 it read POST /v1/creators/content/search as working
 * while every page 2 after a post with no likes answered 500 (req_6cd1ea8809c58e2d26504d54b072f753).
 */
const BODY_CURSOR_KEYS = ["nextSearchAfter", "nextCursor", "next_cursor"] as const;

interface Param { name: string; in: string; required?: boolean; example?: unknown; schema?: { example?: unknown; default?: unknown }; examples?: Record<string, { value?: unknown }> }
type MediaExample = { example?: unknown; examples?: Record<string, { value?: unknown }>; schema?: { example?: unknown; properties?: Record<string, unknown> } };
export interface Operation { parameters?: Param[]; requestBody?: { content?: Record<string, MediaExample> }; responses?: Record<string, { content?: Record<string, MediaExample> }>; "x-example-query"?: Record<string, unknown> }
export type OpenApi = { paths?: Record<string, Record<string, Operation>> };
/**
 * One crawler route and the /v1 operations that reach it. `envs` limits the entry to those envs, for a route whose crawler path stayed while
 * the portal side changed on one env only, such as the Douyin stored reads that prod still pauses by design and staging serves.
 */
export interface Route { crawler: string; group: string; portal: string[]; aliases?: string[]; byDesign?: string; envs?: Env[]; v2?: true }

/**
 * A select endpoint's path, GET /v2/<platform>/<subject> such as /v2/instagram/creator, which takes include= parts (auto-sns-agent
 * 20fa6dd79c). /v2/raw paths have three or more segments and /v2/batch and /v2/track ids carry a {param}, so neither matches.
 */
const V2_SELECT = /^\/v2\/(?!raw\/)([a-z0-9_]+)\/([a-z0-9_]+)$/;
/**
 * One staging-only route entry per select endpoint the env's openapi lists. The run read them from auto-sns-agent's
 * apps/api-portal/src/lib/v2/catalog.ts until that file took a `$lib` import on 11-29 18:20Z, which no plain import resolves, and staging
 * read not measured; the served openapi is what staging answers. No crawler route sits behind an endpoint, so `crawler` holds its own
 * operation and `v2` lets it score with no crawler openapi listing.
 */
export function v2SelectRoutes(doc: OpenApi): Route[] {
  return Object.entries(doc.paths ?? {}).flatMap(([path, ops]) => {
    const match = V2_SELECT.exec(path);
    return match && ops.get ? [{ crawler: `GET ${path}`, group: `v2 ${match[1]}`, portal: [`GET ${path}`], envs: ["staging" as Env], v2: true as const }] : [];
  });
}
/** Where an env documents a network read it lists only under /v2/raw (auto-sns-agent apps/api-portal/src/lib/server/v2/raw.ts RAW_PREFIX). */
export const RAW_PREFIX = "/v2/raw/";
/** "GET /v1/x" as its raw path "GET /v2/raw/x", and any other operation as it is. */
export const rawOp = (op: string) => op.replace(/^(\S+) \/v1\//, `$1 ${RAW_PREFIX}`);
/** "GET /v2/raw/x" as the /v1 operation "GET /v1/x" it runs, and any other operation as it is. */
export const v1Op = (op: string) => op.replace(/^(\S+) \/v2\/raw\//, "$1 /v1/");
/**
 * The operation an env serves for a route map entry: the entry itself when the env documents it, else its /v2/raw path when the env
 * documents that, keeping a " job" suffix. On 11-29 staging documented 39 /v1 paths against prod's 196, and the run read 142 crawler
 * routes as failing in the portal there, though staging served each one under /v2/raw.
 */
export function servedOp(op: string, ops: ReadonlyMap<string, unknown>): string {
  const base = baseOp(op);
  if (ops.has(base)) return op;
  const raw = rawOp(base);
  return raw !== base && ops.has(raw) ? `${raw}${op.slice(base.length)}` : op;
}
export interface ProbeRequest { method: string; path: string; query: Record<string, string>; body?: unknown }
export type Verdict = "ok" | "crawler" | "portal" | "held" | "unprobed" | "skipped";
/** `firstTry` is the refusal of a call that went out a second time because its answer told the caller to retry (againOnRetry). */
export interface ProbeResult { op: string; verdict: Verdict; status: number; ms: number; code?: string | undefined; note: string; costUsd?: number; firstTry?: { status: number; code?: string | undefined; ms: number } }
/**
 * `ms` holds each "<env> <op>" call's last answer time, which orders the next run's page-1 calls slowest first. `paidAt` holds when each
 * paid prod read last got a working answer, so the run calls it once a UTC day while it works.
 */
/** The precheck output with `n`, the routes each duty metric judged (a key with n 0 reads not measured, amber, in lights.mjs). */
export type ParityOutput = PrecheckOutput & { n: Record<string, number> };
export interface ParityState { verdicts: Record<string, Verdict>; ms?: Record<string, number>; paidAt?: Record<string, number> }
/** The saved state, or undefined for none. The duty runner seeds STATE_FILE with "{}" before the first run, which has no verdicts. */
export function parseState(text: string): ParityState | undefined {
  const state = JSON.parse(text) as Partial<ParityState> | null;
  if (!state || typeof state.verdicts !== "object" || state.verdicts === null) return undefined;
  const record = (value: unknown) => typeof value === "object" && value !== null ? value as Record<string, number> : undefined;
  const ms = record(state.ms), paidAt = record(state.paidAt);
  return { verdicts: state.verdicts, ...(ms ? { ms } : {}), ...(paidAt ? { paidAt } : {}) };
}

/** Every operation in an openapi document as "METHOD /path". */
export function operations(doc: OpenApi): Map<string, Operation> {
  const out = new Map<string, Operation>();
  for (const [path, ops] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries(ops)) if (["get", "post", "put", "patch", "delete"].includes(method)) out.set(`${method.toUpperCase()} ${path}`, op);
  }
  return out;
}

/** DM operations are never called: a send reaches a real Instagram user (c37), and board item p12 owns DM. */
export const isDm = (op: string) => / \/v(1|2\/raw)\/instagram\/dm(\/|$)/.test(op);
/** A route map entry "GET /v1/x job" is GET /v1/x in job mode. */
export const JOB = " job";
export const baseOp = (op: string) => op.endsWith(JOB) ? op.slice(0, -JOB.length) : op;
/**
 * The job-mode request of an operation: its docs example with max_pages 2. The docs say "The default request creates a durable job (202).
 * Use max_pages=1 for one synchronous Page response (200)" (GET /v1/instagram/user_feed), so 2 is the smallest job. It reads at the docs
 * default freshness, because "cached=cache_only reads one saved page per request".
 */
export function jobRequest(request: ProbeRequest): ProbeRequest {
  const { query } = unstored(request);
  return { ...request, query: { ...query, max_pages: "2" } };
}
/** Operations whose path id comes from an earlier answer in the same run. */
export const CHAINED = /\{(job_id|snapshot_id)\}/;

/**
 * Operations whose query input comes only from another operation's answer in this run, called with the first item id of that answer.
 * A Xiaohongshu note opens only with the xsec_token an explore answer issues, so note_detail's fixed docs example answered 502
 * acquisition_credential_unavailable on staging on 2026-10-28 at 00:02Z, while 10 of 10 notes from an explore answer opened there at 01:4xZ.
 */
export const QUERY_CHAINS: Readonly<Record<string, { from: string; what: string; query: (body: unknown, from: Record<string, string>) => Record<string, string> | undefined }>> = {
  "GET /v1/xiaohongshu/note_detail": { from: "GET /v1/xiaohongshu/explore", what: "note_id", query: body => {
    const id = firstItemId(body);
    return id ? { note_id: id } : undefined;
  } },
  /** The v2 note runs note_detail, so its docs example id answered 400 invalid_request on staging on 11-26 at 06:58Z, as note_detail's did. */
  "GET /v2/xiaohongshu/note": { from: "GET /v1/xiaohongshu/explore", what: "note_id", query: body => {
    const id = firstItemId(body);
    return id ? { note_id: id } : undefined;
  } },
  /**
   * A Facebook expansion_token stops working 7 days after post_comments issues it: the docs example token of 10-27 20:35Z read its
   * replies on prod at 6.88 days and got field_exception on staging at 7.2 days (d2, 11-04 01:53Z), while a token from a fresh
   * post_comments answer read the same comment and its page 2 on staging at 11-04 02:39Z. Since crawler 837085764e (11-19) the replies read
   * the page of the post the comment is on, so the call also sends that post_comments call's post as url.
   */
  "GET /v1/facebook/post_comment_replies": { from: "GET /v1/facebook/post_comments", what: "feedback_id, expansion_token and post url", query: (body, from) => {
    const keys = firstReplyKeys(body);
    return keys && from.post ? { ...keys, url: from.post } : keys;
  } },
};

/** The query chain of an operation in an env, for its /v1 name or its /v2/raw name, with `from` as that env serves it (servedOp). */
export function chainOf(op: string, ops: ReadonlyMap<string, unknown>): typeof QUERY_CHAINS[string] | undefined {
  const chain = QUERY_CHAINS[op] ?? QUERY_CHAINS[v1Op(op)];
  return chain && { ...chain, from: servedOp(chain.from, ops) };
}

/** The first comment of a list answer that carries both `extra.feedback_id` and `extra.expansion_token`, as post_comment_replies' query. */
export function firstReplyKeys(body: unknown): Record<string, string> | undefined {
  const data = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(data) ? data : (data as { items?: unknown } | null)?.items;
  for (const item of Array.isArray(list) ? list : []) {
    const extra = (item as { extra?: { feedback_id?: unknown; expansion_token?: unknown } } | null)?.extra;
    if (typeof extra?.feedback_id === "string" && extra.feedback_id && typeof extra.expansion_token === "string" && extra.expansion_token) {
      return { feedback_id: extra.feedback_id, expansion_token: extra.expansion_token };
    }
  }
  return undefined;
}

/**
 * What holds an env's proxy supply in its crawler's GET /ops/status answer (`supply_holds`), or null when nothing does. Every /v1/crawl
 * preset reads through the crawler's proxy pool since auto-sns-agent 5088551f80 (11-20), so the run sends them under a hold too and the
 * crawler answers them held. On 11-23 at 07:37Z the 18 the run held back unsent were the one held route with no crawler answer to check.
 */
export function supplyHoldOf(status: unknown): string | null {
  const holds = (status as { data?: { supply_holds?: unknown } } | null)?.data?.supply_holds;
  if (!Array.isArray(holds)) return "the crawler's /ops/status answer has no supply_holds list";
  if (!holds.length) return null;
  return holds.map(hold => {
    const { provider, code, message, since } = (hold ?? {}) as { provider?: unknown; code?: unknown; message?: unknown; since?: unknown };
    const what = [provider, code ?? message].filter(part => typeof part === "string" && part).join(" ") || "a hold";
    return typeof since === "number" ? `${what} since ${new Date(since * 1000).toISOString().slice(0, 16)}Z` : what;
  }).join("; ");
}

/** The first item id of a list answer, whose `data` is the list or holds it as `items`. */
export function firstItemId(body: unknown): string | undefined {
  const data = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(data) ? data : (data as { items?: unknown } | null)?.items;
  const id = Array.isArray(list) ? (list[0] as { id?: unknown } | undefined)?.id : undefined;
  return typeof id === "string" && id ? id : undefined;
}
/**
 * Runs the chained operations of one id with every read answered before any write starts, so a cancel or a delete never ends the job or
 * snapshot that a read of the same run is about to read. On staging, where the cancel is called, the reads and the cancel used to start
 * together: on 10-20 at 14:23:57Z POST /v1/jobs/{job_id}/cancel reached staging Convex 33 ms before GET /v1/jobs/{job_id}/results, which
 * then read a cancelled job and answered 502 upstream_error "The crawl job failed". The cancel came first at every staging run that scored the
 * results route as a crawler failure (10-19 05:16Z and 06:05Z, 10-20 14:23Z), and at the 14:37Z run both reads came 4 ms before it and passed.
 */
export async function readsThenWrites<E extends readonly [string, ...unknown[]], T>(entries: readonly E[], run: (entry: E) => Promise<T>): Promise<T[]> {
  const isRead = (entry: E) => entry[0].startsWith("GET ");
  const reads = await Promise.all(entries.filter(isRead).map(run));
  return [...reads, ...await Promise.all(entries.filter(entry => !isRead(entry)).map(run))];
}

/** The batch statuses the docs name as still running: GET /v1/batch/snapshot/{snapshot_id} answers 409 snapshot_not_ready while a job is in one. */
const BATCH_RUNNING = new Set(["starting", "running"]);
export const SNAPSHOT_READ = "GET /v1/batch/snapshot/{snapshot_id}";
/** One progress read a second keeps a job's polls at 60 a minute, under the 100 calls a minute its org may make (ORG_PER_MINUTE). */
export const BATCH_POLL_MS = 1_000;

/** The open crawl jobs the portal allows one org (MAX_ACTIVE_JOBS_PER_ORG in auto-sns-agent convex/apiPortal/batch/model.ts). */
export const JOB_SLOTS = 5;
/**
 * How long a job-mode probe watches its job before it judges it. Until 11-24 the run cancelled every job but the first about 0.15 s after
 * its 202 receipt (staging apiPortalCrawlJobs, 05:58Z run) and scored the receipt, so it never saw a job end. A submit that Vent or the
 * crawler holds keeps its job queued for 30 min since auto-sns-agent f07311cf80, and such a job read as working.
 */
export const JOB_DEADLINE_MS = 100_000; // measured: 37 ready 2-page prod jobs ended 2 to 63 s after submit (convex-prod apiPortalCrawlJobs, 11-24), d2's 16 ready staging jobs of 11-08 8 to 96 s, one at 384 s
export const JOB_POLL_MS = 10_000; // measured: 90% of those 37 prod jobs ended within 20 s, and 5 open jobs read every 10 s take 30 of the org's 100 calls a minute
const JOB_ENDED = new Set(["ready", "failed"]);

/** The fields of a GET /v1/jobs/{job_id} answer this run reads. */
export interface JobState { status?: unknown; error?: unknown }

/**
 * Reads GET /v1/jobs/{job_id} every JOB_POLL_MS until the job is ready or failed, an answer is not 2xx, or `deadline` passes, and gives the
 * last answer and the number of reads. A read that got no HTTP answer (status 0, a fetch error call() sorts as unprobed) is read again,
 * because on 2026-11-26 at 06:03 KST one such error ended the watch of 4 prod jobs that all ended ready 61 to 70 s after a rerun.
 */
export async function untilJobEnds<A extends { status: number; body: unknown; verdict?: Verdict }>(read: () => Promise<A>, deadline: number, now: () => number = Date.now,
  sleep: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<{ reads: number; last: A }> {
  for (let reads = 1; ; reads++) {
    const last = await read();
    const status = (last.body as { data?: JobState } | null)?.data?.status;
    const noAnswer = last.status === 0 && last.verdict === "unprobed";
    if (now() >= deadline || JOB_ENDED.has(String(status)) || (!noAnswer && (last.status < 200 || last.status >= 300))) return { reads, last };
    await sleep(JOB_POLL_MS);
  }
}

/**
 * A job-mode probe's verdict from what its job did, never from the 202 receipt alone: a ready job works; a failed one is the crawler's, or
 * held when the env's proxy supply is held or its error names a hold; a job someone else cancelled is unprobed. A job still queued at the
 * deadline was never taken by the crawler, and one still running did not end its 2 pages, so both are the crawler's, or held under a supply
 * hold. A status read that is not 2xx is sorted as any other answer.
 */
export function jobVerdict(last: { status: number; body: unknown; note?: string }, waitedMs: number, hold: string | null | undefined): { verdict: Verdict; code?: string | undefined; note: string; ended: boolean } {
  const after = `${Math.round(waitedMs / 1000)} s after its submit`;
  if (last.status < 200 || last.status >= 300) {
    const { verdict, code } = classify(last.status, last.body);
    const answered = `the job's status read answered ${last.status} ${code ?? ""}`.trim();
    return { verdict: verdict === "ok" ? "unprobed" : verdict, code, note: last.note ? `${answered} ${after} (${last.note})` : answered, ended: false };
  }
  const job = (last.body as { data?: JobState } | null)?.data;
  const status = String(job?.status);
  const error = typeof job?.error === "string" ? job.error : undefined;
  const heldBy = (code: string, why: string) => hold ? { verdict: "held" as const, code, note: `${why} while the proxy supply is held (${hold})` } : { verdict: "crawler" as const, code, note: why };
  if (status === "ready") return { verdict: "ok", note: `job ready ${after}`, ended: true };
  if (status === "failed" && error === "cancelled") return { verdict: "unprobed", code: "job_cancelled", note: `job cancelled ${after} by a caller other than this run`, ended: true };
  if (status === "failed") {
    const why = `job failed ${error ?? "with no error"} ${after}`;
    return error && HELD_ANSWER.test(error) ? { verdict: "held", code: error, note: why, ended: true } : { ...heldBy(error ?? "job_failed", why), ended: true };
  }
  if (status === "queued") return { ...heldBy("job_not_started", `job still queued ${after}: the crawler never took its submit`), ended: false };
  return { ...heldBy("job_not_finished", `job still ${status} ${after}`), ended: false };
}

/** A count of free slots that `take` waits on and `give` frees, one per open crawl job of an org. */
export function slotPool(size: number): { take(): Promise<void>; give(): void } {
  let free = size;
  const waiting: (() => void)[] = [];
  return {
    take: () => free > 0 ? (free--, Promise.resolve()) : new Promise<void>(resolve => waiting.push(resolve)),
    give: () => { const next = waiting.shift(); if (next) next(); else free++; },
  };
}
/**
 * The longest a docs-example job can run: its 3 rows run at once (MAX_INFLIGHT_PER_ORG is 8 in auto-sns-agent convex/apiPortal/batch/model.ts),
 * and each row makes at most MAX_ITEM_ATTEMPTS 3 calls, each ended by Vercel's 300 s function limit, with retry waits of 10 s and 20 s
 * (RETRY_BASE_MS doubling) between them.
 */
export const BATCH_DEADLINE_MS = 3 * 300_000 + 10_000 + 20_000;

/** The fields of a batch progress answer this run reads. */
export interface BatchProgress { status?: unknown; rows_total?: unknown; rows_ready?: unknown; rows_failed?: unknown }

/**
 * Polls GET /v1/batch/progress/{snapshot_id} until the job leaves `starting` and `running`, as the docs tell a caller to before it downloads
 * ("poll `progress`, download the finished snapshot"). On 10-29 at 02:25Z the run read a snapshot 0.8 s after its trigger and got 409
 * snapshot_not_ready, and a staging repro at 05:33Z read 409 1.0 s after the trigger, then ready on the first progress read and 200 on the download.
 * It stops early on a progress answer that is not 2xx and once BATCH_DEADLINE_MS has passed, and gives the number of progress reads and the
 * last progress the job answered.
 */
export async function untilBatchEnds(read: () => Promise<{ status: number; body: unknown }>, now: () => number = Date.now,
  sleep: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<{ reads: number; progress?: BatchProgress }> {
  const end = now() + BATCH_DEADLINE_MS;
  for (let reads = 1; ; reads++) {
    const answer = await read();
    const progress = (answer.body as { data?: BatchProgress } | null)?.data;
    const ok = answer.status >= 200 && answer.status < 300;
    if (!ok || typeof progress?.status !== "string" || !BATCH_RUNNING.has(progress.status) || now() >= end) return ok && progress ? { reads, progress } : { reads };
    await sleep(BATCH_POLL_MS);
  }
}

/**
 * Why a finished job counts as broken, or null when it does not: a job whose every row failed still ends `ready` and downloads 200 with no
 * rows. Until 10-29 the trigger docs example sent `q` rows to instagram.web_profile_info, every row failed invalid_request, and d2 scored the
 * snapshot read as working on both envs.
 */
export function batchRowsBroken(progress: BatchProgress | undefined): string | null {
  const { rows_total: total, rows_ready: ready, rows_failed: failed } = progress ?? {};
  if (typeof total !== "number" || total < 1 || ready !== 0) return null;
  return `every row of the job failed (rows_failed ${String(failed)} of ${total})`;
}

/**
 * The held result of an operation whose input comes from other answers of this run, when none of those answers worked and one was held, or
 * null. On 11-20 at 11:5xZ staging held its post_comments, explore and every answer that links a media URL, and d2 read post_comment_replies,
 * note_detail and the keyless media read as unprobed, 3 of the 8 routes staging judged.
 */
export function heldInput(op: string, what: string, sources: readonly Pick<ProbeResult, "verdict">[]): ProbeResult | null {
  if (sources.some(source => source.verdict === "ok") || !sources.some(source => source.verdict === "held")) return null;
  return { op, verdict: "held", status: 0, ms: 0, note: `not sent: no ${what}, because the answers it comes from were held` };
}

/**
 * The held media read when no working answer of this run linked a /v1/media URL and some answer was held, or null. On 11-20 at 12:0xZ staging
 * held every profile and feed read, its 5 working answers linked no media, and d2 read the media route as unprobed.
 */
export function heldMedia(url: string | null, results: readonly Pick<ProbeResult, "verdict">[]): ProbeResult | null {
  return url ? null : heldInput(MEDIA_OP, "/v1/media URL in this run's working answers", results.filter(result => result.verdict !== "ok"));
}

/**
 * A downloaded snapshot whose every row failed: held while the env's proxy supply is held (`hold`), because each row is a crawler read the hold
 * refuses, else the portal's. On 11-20 at 11:5xZ every staging row failed under the geonode hold and d2 flagged a portal fix.
 */
export function snapshotRowsVerdict<T extends ProbeResult>(result: T, broken: string | null, hold: string | null | undefined): T {
  if (!broken) return result;
  return hold ? { ...result, verdict: "held", code: "batch_rows_failed", note: `${result.note}: ${broken} while the proxy supply is held (${hold})` }
    : { ...result, verdict: "portal", code: "batch_rows_failed", note: `${result.note}: ${broken}` };
}

const exampleOf = (param: Param) => param.example ?? param.schema?.example ?? Object.values(param.examples ?? {})[0]?.value;

/**
 * The docs example request of an operation: the curated `x-example-query` when the docs carry one, else every required parameter's example,
 * else the first optional parameter with an example that is not its schema default (for one-of pairs like id or url, where sending both is
 * a 400). Null names what is missing. Since auto-sns-agent 65b326e63e the docs show each optional parameter's default as an unticked example,
 * and on 10-29 at 22:19Z the run sent the snapshot read's default `part=0` alone, which the docs say needs `batch_size`, and got 400.
 */
export function buildRequest(op: string, operation: Operation, ids: Record<string, string> = {}): ProbeRequest | { missing: string } {
  const [method, template] = op.split(" ") as [string, string];
  let path = template;
  const query: Record<string, string> = {};
  const params = operation.parameters ?? [];
  for (const param of params.filter(p => p.in === "path")) {
    const value = ids[param.name] ?? (CHAINED.test(`{${param.name}}`) ? undefined : exampleOf(param));
    if (value === undefined) return { missing: `no ${param.name} from an earlier answer in this run` };
    path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)));
  }
  if (operation["x-example-query"]) Object.assign(query, Object.fromEntries(Object.entries(operation["x-example-query"]).map(([k, v]) => [k, String(v)])));
  else {
    for (const param of params.filter(p => p.in === "query" && p.required)) {
      const value = exampleOf(param);
      if (value === undefined) return { missing: `required query ${param.name} has no docs example` };
      query[param.name] = String(value);
    }
    if (!Object.keys(query).length) {
      const first = params.find(p => p.in === "query" && exampleOf(p) !== undefined && exampleOf(p) !== p.schema?.default);
      if (first) query[first.name] = String(exampleOf(first));
    }
  }
  Object.assign(query, storedQuery(params, query));
  if (!operation.requestBody) return { method, path, query };
  const content = operation.requestBody.content?.["application/json"];
  const body = content?.example ?? Object.values(content?.examples ?? {})[0]?.value ?? content?.schema?.example;
  return body === undefined ? { missing: "the request body has no docs example" } : { method, path, query, body };
}

/**
 * The stored-read value of each freshness input the docs list: `cached` on a /v1 or /v2/raw read and `max_age` on a /v2 select endpoint.
 * d2 runs once a day at 00:00Z and `cached=auto` serves only a read saved in the last 24 h, so each run found the last run's reads just
 * past that age and read them live through GeoNode: on 12-03 the staging run read 64 routes live for 16.2 MB and the prod run 68 for
 * 14.6 MB (product.usage_events wire_bytes of org_duty_parity_1796256012912_* and org_virev_d2_monitoring). A stored answer still runs
 * the portal's wrapper, billing and body shape, which is what d2 compares, and the run reads live only what nothing has stored (storedFirst).
 */
export const STORED_READ: Readonly<Record<string, string>> = { cached: "cache_only", max_age: "any" };

/** The stored-read inputs a request lacks among those its operation documents, leaving out `cached` when it walks past one page. */
export function storedQuery(params: readonly Param[], query: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const param of params) {
    const value = STORED_READ[param.name];
    if (param.in !== "query" || value === undefined || param.name in query) continue;
    // The docs say "cached=cache_only reads one saved page per request: omit max_pages or pass 1".
    if (param.name === "cached" && Number(query.max_pages ?? 1) > 1) continue;
    out[param.name] = value;
  }
  return out;
}

/** The request with the stored-read inputs that storedQuery added taken out, so it reads at the docs default (auto, 24h). */
export function unstored(request: ProbeRequest): ProbeRequest {
  const query = Object.fromEntries(Object.entries(request.query).filter(([name, value]) => STORED_READ[name] !== value));
  return { ...request, query };
}

/**
 * Sends a request with its stored-read inputs, and sends it again at the docs default when the answer is 404 not_cached, as the docs tell
 * a caller ("call again with cached=auto to fetch it"). Only that second call can read the platform.
 */
export async function storedFirst<A extends ProbeResult>(send: (request: ProbeRequest, note: string) => Promise<A>, request: ProbeRequest, note: string): Promise<A> {
  const first = await send(request, note);
  const fresh = unstored(request);
  if (first.status !== 404 || first.code !== NOT_CACHED || Object.keys(fresh.query).length === Object.keys(request.query).length) return first;
  return send(fresh, `${note}, read at the default freshness because nothing was stored`);
}

/**
 * A page 2 answer of 404 not_cached as a page the run did not reach, which leaves page 1's verdict. Page 2 is read stored only, because
 * other readers refresh page 1 live through the day (Crawler guy's endpoint-health and platform-parity duties, 12-03), so the cursor of
 * the stored page 1 is new each day and its page 2 is never stored: at 12-04 00:00Z the page 2 reads that fell back to a live read were
 * 12 of 36 live reads and 8.67 of 13.92 MB on prod, and 10 of 36 and 3.69 of 6.18 MB on staging.
 */
export function storedOnly<A extends ProbeResult>(answer: A): A {
  if (answer.status !== 404 || answer.code !== NOT_CACHED) return answer;
  return { ...answer, verdict: "unprobed", status: 0, ms: 0, note: `${answer.note}: nothing stored for this cursor, so page 2 is not read live` };
}

/**
 * The portal's code for the crawler's 503 fleet_exhausted: every logged-in reader the crawler may spend on the read is busy
 * (apps/api-portal/src/lib/server/gateway.ts), so the fix is in the crawler's reader fleet, not the portal.
 */
const CRAWLER_CAPACITY = "capacity_exhausted";
/** The 404 code of a stored read that found nothing saved (`cached=cache_only` or `max_age=any`). */
const NOT_CACHED = "not_cached";
/**
 * The portal's 503 on job results when a closed crawl route, such as the Instagram feed breaker, failed the job (auto-sns-agent
 * 2a71670a01, apps/api-portal/src/lib/server/crawl-jobs.ts): the fix is in the crawler.
 */
const CRAWLER_CLOSED = "temporarily_unavailable";
/**
 * The portal's 502 when the crawler answered 502 scrape_blocked, the platform's refusal of every exit the read tried (auto-sns-agent
 * apps/api-portal/src/lib/server/gateway.ts): the fix is in the crawler. On 11-24 at 05:57Z prod's Google search got /sorry/ on 24 exits
 * and d2 read routes_failing_portal 1.
 */
const CRAWLER_BLOCKED = "scrape_blocked";
const JOB_FINISHED = "job_finished";
/** The crawl gate's refusal of an org it does not admit; every org this run calls is admitted, so the fix is in the crawler. */
const CRAWL_UNPAID = "crawl_unpaid_paused";
/**
 * The portal's unbilled 503 when the crawler paused the source on purpose: a crawler `pipeline_paused`, or a /v1/media slot whose page refresh
 * an operator pause holds, which the crawler marks with x-crawler-held (auto-sns-agent apps/api-portal media route). On 11-20 at 11:05Z a
 * refresh_paused staging media slot under pause.media_refresh read as a portal media_unavailable and d2 read routes_failing_portal 1.
 */
const CRAWLER_PAUSED = "source_paused";
/** The portal's 429 when the org's calls this clock minute reached its limit; it answers with Retry-After (apps/api-portal/src/lib/server/gateway.ts). */
const RATE_LIMITED = "rate_limit_exceeded";

/**
 * The words of a portal refusal that tell the caller to call again, such as scrape_blocked's "The platform blocked this read. Retry it. You
 * are not charged." Bing serves a decoy page to a share of fresh sessions that swings by hour and query (crawler guy, ~/work/crawler-guy/bing-1125),
 * so on 11-27 one Bing 502 after 20.2 s read staging_working_pct 99.5% while a customer's retry gets the page.
 */
const SAYS_RETRY = /\bRetry\b/;

/**
 * Runs `once` and, when its answer is a failure (crawler or portal) whose error message tells the caller to retry, runs it once more and
 * gives that second answer with the first one in `firstTry` and its note. A held answer, an unprobed one and a 429 go out once here.
 */
export async function againOnRetry<A extends ProbeResult & { body: unknown }>(once: () => Promise<A>): Promise<A> {
  const first = await once();
  const message = (first.body as { error?: { message?: unknown } } | null)?.error?.message;
  if ((first.verdict !== "crawler" && first.verdict !== "portal") || first.status === 429 || typeof message !== "string" || !SAYS_RETRY.test(message)) return first;
  const second = await once();
  const firstTry = { status: first.status, code: first.code, ms: first.ms };
  return { ...second, firstTry, note: `${second.note}, on a second try after ${first.status} ${first.code ?? ""} in ${first.ms} ms`.replace(/ {2}/g, " ") };
}

/** The error code of a portal error body, if any. */
export function errorCode(body: unknown): string | undefined {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * The words of an answer the crawler held on purpose while its proxy supply is held or a Vent switch is off (owner rule c230): the crawler's
 * 503 proxy_provider_down says "upstream temporarily unavailable" (crawler-v3 http/errors.py PUBLIC_SUPPLY_ERROR), which the portal passes on
 * as 503 upstream_error, and a switched-off Vent integration says "is switched off on this Vent" (vent proxy.py). On 11-20 at 11:21Z prod
 * answered 35 calls this way, 18 of them /v1/crawl presets, and staging 20, and d2 read them as 20 routes failing in the crawler.
 * The crawler's crawl gate (crawler-v3 control/crawl_gate.py, owner p42 on 2026-11-22) refuses a crawl read of a workspace Convex does not
 * list as a customer with 409 crawl_unpaid_paused, which the portal passes on unchanged since auto-sns-agent 40d4571ef. The gate admits every
 * org this run calls (org_virev_d2_monitoring on prod, the monitoring prefix on staging), so that answer is a crawler failure, not a hold: on
 * 11-24 at 02:39Z the same org read 109 live routes and its Xiaohongshu explore page 2 alone got 409 in 8 ms (CRAWL_UNPAID).
 */
export const HELD_ANSWER = /\b(proxy_provider_down|proxy_auth_failed|proxy_quota_exhausted|proxy_unreachable|vent_integration_disabled|vent_crawl_paused)\b|upstream temporarily unavailable|is switched off on this Vent/;

/**
 * Who a probe answer blames. 2xx works. An answer that names a proxy supply hold or a paused source (source_paused) is held: nobody fixes it
 * while the hold lasts. `upstream_*` is the crawler, because the portal passes crawler failures on with that code (audit findings-brief.md),
 * and so are capacity_exhausted, temporarily_unavailable and scrape_blocked. 429 and 402 come from this run's own test orgs, and status 0 is a call that got
 * no answer, so those are unprobed. Every other answer is the portal's: a 503 batch_unavailable, a 400 on the docs example or on the
 * portal's own cursor, a 5xx of its own.
 */
export function classify(status: number, body: unknown): { verdict: Verdict; code?: string | undefined } {
  const code = errorCode(body);
  if (status >= 200 && status < 300) return { verdict: "ok" };
  // A cancel of a job that already ended answers 409 job_finished with the job's real state, which is the route working.
  if (status === 409 && code === JOB_FINISHED) return { verdict: "ok", code };
  if (status === 0 || status === 429 || status === 402) return { verdict: "unprobed", code };
  if (code === CRAWL_UNPAID || JSON.stringify(body ?? null).includes(CRAWL_UNPAID)) return { verdict: "crawler", code };
  if (code === CRAWLER_PAUSED || HELD_ANSWER.test(JSON.stringify(body ?? null))) return { verdict: "held", code };
  if (code?.startsWith("upstream_") || code === CRAWLER_CAPACITY || code === CRAWLER_CLOSED || code === CRAWLER_BLOCKED) return { verdict: "crawler", code };
  return { verdict: "portal", code };
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Why a 200 answer does not have the body its docs promise, or null when it does or the docs show no example: the answer's `data` must be
 * the same kind as the 200 example's `data` (object or list) and hold every top-level field that example shows. A status alone missed this:
 * on 11-01 after 05:20Z prod crawler 0b7addc2cb answered the old /api/live paths in their successors' flat shape, and prod's portal (main
 * 416fae9ac8) answered GET /v1/tiktok/live/profile 200 with no data and billed it (req_20a6dc07f84b09204e9ab4510ff863f1), while d2 read 82.2.
 */
export function bodyGap(operation: Operation, body: unknown): string | null {
  const media = operation.responses?.["200"]?.content?.["application/json"];
  const example = media?.example ?? Object.values(media?.examples ?? {})[0]?.value ?? media?.schema?.example;
  if (!isRecord(example) || !("data" in example)) return null;
  const want = example.data;
  const got = isRecord(body) ? body.data : undefined;
  if (Array.isArray(want)) return Array.isArray(got) ? null : `data is ${got === undefined ? "missing" : typeof got}, the docs example shows a list`;
  if (!isRecord(want)) return null;
  if (!isRecord(got)) return `data is ${got === undefined ? "missing" : Array.isArray(got) ? "a list" : String(got)}, the docs example shows fields ${Object.keys(want).slice(0, 6).join(", ")}`;
  const missing = Object.keys(want).filter(key => !(key in got));
  return missing.length ? `data lacks ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ` and ${missing.length - 6} more` : ""} that the docs example shows` : null;
}

/**
 * The next-page token in a page-1 answer and the parameter the operation takes it in, or null when there is no next page to try.
 * An answer that says `has_more: false` has no next page: on 2026-10-18 prod GET /v1/facebook/live/profile/events for nasa answered
 * `has_more: false` and `cursor: null` with the Page's `next_page_id`, and sending that id as `cursor` hung prod for 90 s.
 */
export function nextPage(operation: Operation, body: unknown): { param: string; value: unknown; in: "query" | "body" } | null {
  const accepts = new Set((operation.parameters ?? []).filter(p => p.in === "query").map(p => p.name));
  const fields = new Set(Object.keys(operation.requestBody?.content?.["application/json"]?.schema?.properties ?? {}));
  const record = body as { data?: Record<string, unknown>; meta?: Record<string, unknown> } | null;
  for (const holder of [record?.data, record?.meta, record as Record<string, unknown> | null]) {
    if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue;
    if (holder.has_more === false) return null;
    for (const key of CURSOR_KEYS) {
      const value = holder[key];
      if (typeof value !== "string" || !value) continue;
      const param = accepts.has(key) ? key : accepts.has("cursor") ? "cursor" : accepts.has("continuationToken") ? "continuationToken" : null;
      if (param) return { param, value, in: "query" };
    }
    for (const key of BODY_CURSOR_KEYS) {
      const value = holder[key];
      if (!(typeof value === "string" ? value : Array.isArray(value) && value.length)) continue;
      const bare = key.replace(/^next_?/, "");
      const param = [bare, bare.charAt(0).toLowerCase() + bare.slice(1)].find(name => fields.has(name));
      if (param) return { param, value, in: "body" };
    }
  }
  return null;
}

/** Page 1's request with its answer's next-page token where the operation takes it back. */
export function pageTwoRequest(request: ProbeRequest, next: NonNullable<ReturnType<typeof nextPage>>): ProbeRequest {
  if (next.in === "query") return { ...request, query: { ...request.query, [next.param]: String(next.value) } };
  return { ...request, body: { ...(request.body as Record<string, unknown>), [next.param]: next.value } };
}

/**
 * Ids for chained operations from this run's answers, with the index of the answer that gave each: a job id from any 202 job receipt,
 * a snapshot id from the batch trigger. Jobs are owner-checked, so the chained call must use the test org of that answer.
 */
export function chainIds(bodies: readonly unknown[]): Record<string, { value: string; from: number }> {
  const ids: Record<string, { value: string; from: number }> = {};
  bodies.forEach((body, from) => {
    const data = (body as { data?: Record<string, unknown> } | null)?.data;
    if (!data) return;
    if (!ids.job_id && typeof data.batch_id === "string" && data.batch_id.startsWith("job_")) ids.job_id = { value: data.batch_id, from };
    if (!ids.snapshot_id && typeof data.snapshot_id === "string") ids.snapshot_id = { value: data.snapshot_id, from };
  });
  return ids;
}

/** The two envs the duty measures, as the owner asked ("all working in prod?", "local-staging-prod"). */
export const ENVS = ["prod", "staging"] as const;
export type Env = typeof ENVS[number];

/**
 * The operations and envs of a scoped run, from `--only "<METHOD /path>"` (one or more) and `--env prod|staging`, or null with no --only.
 * The scope adds the operation each named one takes its query from (QUERY_CHAINS). From 11-24 05:57Z to 11-25 05:49Z sessions reran the
 * whole precheck 11 times besides the daily run, 9 of them to check one or two routes, and each rerun made about 1,300 /v1 calls per env,
 * which took keys:authorize and rateLimits:windowCount to 101 and 107 MB a day of prod Convex reads.
 */
export function parseScope(args: readonly string[]): { only: ReadonlySet<string> | undefined; envs: readonly Env[] } | null {
  const { values } = parseArgs({ args: [...args], options: { only: { type: "string", multiple: true }, env: { type: "string" } }, strict: true });
  if (values.env !== undefined && !(ENVS as readonly string[]).includes(values.env)) throw new Error(`--env takes ${ENVS.join(" or ")}, not ${values.env}`);
  // --env alone is a whole run of that one env, which writes OUTPUT_FILE as a duty run does and reads -1 for the other env.
  if (!values.only?.length) return values.env ? { only: undefined, envs: [values.env as Env] } : null;
  const only = new Set<string>();
  for (const raw of values.only) {
    const op = raw.trim().replace(/^(\S+)\s+/, (_, method: string) => `${method.toUpperCase()} `);
    if (!/^(GET|POST|PUT|PATCH|DELETE) \/v[12]\/\S+$/.test(op)) throw new Error(`--only takes "METHOD /v1/path" or "METHOD /v2/path", such as "GET /v1/search/google", not ${JSON.stringify(raw)}`);
    only.add(op);
    const feeder = QUERY_CHAINS[op]?.from ?? QUERY_CHAINS[v1Op(op)]?.from;
    if (feeder) only.add(op === v1Op(op) ? feeder : rawOp(feeder));
  }
  return { only, envs: values.env ? [values.env as Env] : ENVS };
}

/** Whether a scoped run calls an operation or job-mode route entry: every one with no scope. */
export const inScope = (op: string, only: ReadonlySet<string> | undefined) => !only || only.has(baseOp(op));
/** The "could not measure" value of a share: below any target, so a run that measured nothing never looks on target. */
export const UNMEASURED_PCT = -1;
/** How one crawler route does through the portal on one env. `skipped` is a route SPEC-93 does not call on prod because it is a write. */
export type RouteVerdict = "works" | "missing" | "portal" | "crawler" | "held" | "unprobed" | "skipped";

/** Whether a route entry applies to an env: it names no envs, or names this one. */
export const appliesTo = (route: Route, env: Env) => !route.envs || route.envs.includes(env);

/**
 * The routes an env scores: not byDesign, applying to the env, and listed in that env's crawler openapi. With that openapi unread
 * (`crawlerOps` null) every applying route counts, and the env's share is unmeasured.
 */
export function scoredRoutes(routes: readonly Route[], env: Env, crawlerOps: Map<string, Operation> | null): Route[] {
  return routes.filter(route => !route.byDesign && appliesTo(route, env) && (route.v2 || !crawlerOps || listedBy(route, crawlerOps)));
}

/**
 * Whether a crawler openapi serves a route under its own path or one of its `aliases`, the paths a rename replaced. One entry per read keeps a
 * crawler that serves both names from scoring the read twice: on 11-01 prod crawler c9d8d290b7 served only the new names while prod's portal
 * called the old ones, and an alias release would serve both, which split entries read as 75 new routes missing on prod.
 */
export const listedBy = (route: Route, crawlerOps: Map<string, Operation>) =>
  crawlerOps.has(route.crawler) || (route.aliases ?? []).some(alias => crawlerOps.has(alias));

/**
 * The keyless media read that every Data API answer links its images to. No openapi lists it, because an <img> sends no key, so a run reads the
 * first /v1/media URL in its own working answers and fetches it with no key (probeMedia). From 11-10 08:38Z to 11-13 prod answered every such
 * URL 502 media_unavailable, because Vent refused the portal's media read as vent_missing_actor (auto-sns-agent cca08bba2c), and no run saw it.
 */
export const MEDIA_OP = "GET /v1/media/{kind}/{entity_id}/{slot}";
const MEDIA_URL = /https?:\/\/[^"\s]+?\/v1\/media\/[a-z_]+\/[0-9]+\/[a-z0-9_]+\?e=[0-9]+&s=[0-9a-f]+/;

/** The first signed /v1/media URL in these answer bodies, or null. */
export function firstMediaUrl(bodies: readonly unknown[]): string | null {
  for (const body of bodies) {
    const found = body === null || body === undefined ? null : MEDIA_URL.exec(JSON.stringify(body));
    if (found) return found[0];
  }
  return null;
}

/** One keyless GET of a signed media URL, as a browser's <img> sends it: an image or video answer works, and any other answer is the portal's. */
export async function probeMedia(url: string | null): Promise<ProbeResult> {
  if (!url) return { op: MEDIA_OP, verdict: "unprobed", status: 0, ms: 0, note: "no /v1/media URL in this run's working answers" };
  const start = Date.now();
  try {
    const response = await fetch(url, { headers: CALLER, redirect: "manual" });
    const type = response.headers.get("content-type") ?? "";
    const text = Buffer.from(await response.arrayBuffer());
    const ms = Date.now() - start;
    const note = `keyless GET of ${new URL(url).pathname}`;
    if (response.status === 200 && /^(image|video)\//.test(type)) return { op: MEDIA_OP, verdict: "ok", status: 200, ms, note: `${note}: ${type}, ${text.length} bytes` };
    let body: unknown = null;
    try { body = JSON.parse(text.toString("utf8")); } catch { body = null; }
    const { verdict, code } = classify(response.status, body);
    return { op: MEDIA_OP, verdict: verdict === "ok" ? "portal" : verdict, status: response.status, ms, code: code ?? (verdict === "ok" ? "not_media" : undefined),
      note: `${note}: ${type || "no content type"}` };
  } catch (error) {
    return { op: MEDIA_OP, verdict: "unprobed", status: 0, ms: Date.now() - start, note: `keyless media GET: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** A route's verdict on one env from that env's documented operations (null when unread) and that env's probe results. */
export function routeVerdict(route: Route, ops: Map<string, Operation> | null, byOp: ReadonlyMap<string, ProbeResult>): RouteVerdict {
  if (!ops) return "unprobed";
  const listed = route.portal.map(op => op === MEDIA_OP ? op : servedOp(op, ops)).filter(op => op === MEDIA_OP || ops.has(baseOp(op)));
  if (!listed.length) return "missing";
  // A route works only when none of its called operations fails: 18 /v1/crawl presets share POST /api/crawl/fetch, and on 11-02 from 21:20Z
  // GET /v1/crawl/taplink/page answered 502 on prod while the other 17 passed, so "any ok" scored the route working and d2 read 100.
  const results = listed.map(op => byOp.get(op));
  if (results.some(result => result?.verdict === "portal")) return "portal";
  if (results.some(result => result?.verdict === "crawler")) return "crawler";
  if (results.some(result => result?.verdict === "held")) return "held";
  // A job-mode call that got no job, such as a 429 when another run held the org's job slots, leaves the route unproven: on 11-24 at
  // 06:11Z four prod job calls answered 429 and their routes scored working on the page-mode call alone.
  if (listed.some((op, index) => op.endsWith(JOB) && results[index]?.verdict === "unprobed")) return "unprobed";
  if (results.some(result => result?.verdict === "ok")) return "works";
  if (results.every(result => result?.verdict === "skipped")) return "skipped";
  return "unprobed";
}

/**
 * The live search operations whose 502 scrape_blocked Crawler guy's d9 counts with every call of 24 h, by the d9 light that counts them
 * (auto-sns-agent scripts/duties/crawler/platform-parity.mjs, bing_live_served_pct and google_live_served_pct, target 50%). Bing decoys
 * fresh sessions on one query in waves (Crawler guy's p78, p130 and p212 found no lever), so this run's one probe of 'best korean skincare
 * creators instagram' at 00:00Z answered 502 scrape_blocked twice on 11-27, 11-28, 12-02 and 12-04, while staging and other queries served
 * in the same minutes. routes_failing_crawler counted each as a failing route and went red again on 12-01 and 12-04 for a share d9 owns
 * (agent factory d7 run 261205-061510). Crawler guy's d5 drops the same answer from its count (auto-sns-agent 544956eb7).
 */
export const SERVED_SHARE_OPS: Readonly<Record<string, string>> = {
  "GET /v1/search/bing": "Crawler guy's d9 'Bing live searches answered'",
  "GET /v1/search/google": "Crawler guy's d9 'Google live searches answered'",
};

/** True when a crawler-failing route fails only by SERVED_SHARE_OPS answers of 502 scrape_blocked; any other failure still counts. */
export function decoyedSearchOnly(route: Route, byOp: ReadonlyMap<string, ProbeResult>): boolean {
  const failed = route.portal.map(op => byOp.get(op)).filter((probe): probe is ProbeResult => probe !== undefined && probe.verdict !== "ok" && probe.verdict !== "skipped");
  return failed.length > 0 && failed.every(probe => probe.verdict === "crawler" && probe.status === 502 && probe.code === CRAWLER_BLOCKED && SERVED_SHARE_OPS[probe.op] !== undefined);
}

/**
 * The duty's metrics. The headline is the share of customer crawler routes whose /v1 route works on prod; staging_working_pct is the same on
 * staging with every select endpoint of staging's openapi counted in too (v2SelectRoutes). Each env scores the routes its own crawler openapi lists (scoredRoutes), and an env whose crawler openapi is unread has an
 * unmeasured share. routes_failing_portal counts routes that fail on either env for a portal cause (no /v1 or /v2/raw route there, or a portal error), and
 * routes_failing_crawler those that fail with an upstream crawler error or a held answer and no portal cause, because a proxy supply hold
 * stops the crawler's reads. A held route counts as not working, and `<env>_routes_held` and `routes_held` count it apart. Every other count
 * goes to the run detail.
 */
export function parityMetrics(input: {
  routes: readonly Route[]; crawler: Record<Env, OpenApi | null>; docs: Record<Env, OpenApi | null>; probes: Record<Env, readonly ProbeResult[]>;
  sourceErrors: readonly string[]; previous?: ParityState | undefined; at: number; prodCostUsd?: number; paid?: ReadonlySet<string>;
  cleanupErrors?: readonly string[]; v2Unread?: boolean;
}): { output: ParityOutput; state: ParityState } {
  const { routes, at } = input;
  const cleanupErrors = input.cleanupErrors ?? [];
  const flagged: FlaggedSlice[] = [...input.sourceErrors, ...cleanupErrors].map(excerpt => ({ at, kind: "source_error", excerpt: excerpt.slice(0, 300) }));
  const crawlerOps = Object.fromEntries(ENVS.map(env => [env, input.crawler[env] && operations(input.crawler[env]!)])) as Record<Env, Map<string, Operation> | null>;
  const listedSomewhere = (route: Route) => ENVS.some(env => appliesTo(route, env) && (route.v2 || !crawlerOps[env] || listedBy(route, crawlerOps[env]!)));
  for (const route of routes) if (!listedSomewhere(route)) flagged.push({ at, kind: "crawler_route_gone", excerpt: `${route.crawler} is in neither crawler openapi it applies to; drop it from portal-parity.routes.json if that is meant` });
  for (const route of routes) if (route.byDesign && listedSomewhere(route)) flagged.push({ at, kind: "by_design", excerpt: `${route.crawler}${route.envs ? ` on ${route.envs.join(", ")}` : ""}: ${route.byDesign}` });
  const scoredBy = Object.fromEntries(ENVS.map(env => [env, scoredRoutes(routes, env, crawlerOps[env])])) as Record<Env, Route[]>;
  const scored = routes.filter(route => ENVS.some(env => scoredBy[env].includes(route)));
  const metrics: Record<string, number> = {};
  const n: Record<string, number> = { prod_working_pct: 0, staging_working_pct: 0, routes_failing_portal: 0, routes_failing_crawler: 0 };
  const verdicts: Record<Env, Map<Route, RouteVerdict>> = { prod: new Map(), staging: new Map() };
  const decoyed: Record<Env, Set<Route>> = { prod: new Set(), staging: new Set() };
  for (const env of ENVS) {
    const doc = input.docs[env];
    const ops = doc && operations(doc);
    const byOp = new Map(input.probes[env].map(probe => [probe.op, probe]));
    for (const route of scoredBy[env]) verdicts[env].set(route, crawlerOps[env] ? routeVerdict(route, ops, byOp) : "unprobed");
    for (const route of scoredBy[env]) if (verdicts[env].get(route) === "crawler" && decoyedSearchOnly(route, byOp)) decoyed[env].add(route);
    const count = (verdict: RouteVerdict) => [...verdicts[env].values()].filter(value => value === verdict).length;
    const judged = scoredBy[env].length - count("skipped");
    metrics[`${env}_routes_scored`] = scoredBy[env].length;
    metrics[`${env}_working_pct`] = ops && crawlerOps[env] && input.probes[env].length && judged ? Math.round(1000 * count("works") / judged) / 10 : UNMEASURED_PCT;
    n[`${env}_working_pct`] = metrics[`${env}_working_pct`] === UNMEASURED_PCT ? 0 : judged;
    for (const verdict of ["works", "missing", "portal", "crawler", "held", "unprobed", "skipped"] as const) metrics[`${env}_routes_${verdict}`] = count(verdict);
    const v2 = scoredBy[env].filter(route => route.v2);
    if (v2.length) {
      metrics[`${env}_v2_scored`] = v2.length;
      metrics[`${env}_v2_works`] = v2.filter(route => verdicts[env].get(route) === "works").length;
    }
    const notSent = (probe: ProbeResult) => probe.verdict === "skipped" || (probe.verdict === "held" && probe.status === 0);
    metrics[`${env}_v1_ops_called`] = input.probes[env].filter(probe => !notSent(probe)).length;
    const held = input.probes[env].filter(probe => probe.verdict === "held");
    metrics[`${env}_v1_ops_held`] = held.length;
    const answered = held.filter(probe => !notSent(probe));
    const byNote = new Map<string, string[]>();
    for (const probe of held.filter(notSent)) byNote.set(probe.note, [...byNote.get(probe.note) ?? [], probe.op]);
    const heldRow = (excerpt: string) => flagged.push({ at, kind: `held_${env}`, excerpt: excerpt.slice(0, 600) });
    const tail = `on ${env}, counted as not working with no fix job (c230, p42)`;
    for (const [note, ops] of byNote) heldRow(`${ops.length} /v1 operations not sent ${tail}: ${note}: ${ops.join(", ")}`);
    if (answered.length) heldRow(`${answered.length} /v1 operations answered held ${tail}: ${answered.map(probe => `${probe.op} ${probe.status} ${probe.code ?? ""}`.trim()).join(", ")}`);
    const missing = scoredBy[env].filter(route => verdicts[env].get(route) === "missing");
    const byGroup = new Map<string, string[]>();
    for (const route of missing) byGroup.set(route.group, [...(byGroup.get(route.group) ?? []), route.crawler]);
    for (const [group, list] of byGroup) flagged.push({ at, kind: `missing_${env}`, item: group, excerpt: (group.startsWith("v2 ")
      ? `${group}: ${list.length} v2 catalog endpoints that ${env}'s openapi does not document: ${list.join(", ")}`
      : `${group}: ${list.length} crawler routes with no /v1 or /v2/raw route on ${env}: ${list.join(", ")}`).slice(0, 600) });
    for (const probe of input.probes[env]) {
      if (probe.firstTry && probe.verdict === "ok") flagged.push({ at, kind: `retried_${env}`,
        excerpt: `${probe.op} on ${env}: first try ${probe.firstTry.status} ${probe.firstTry.code ?? ""} after ${probe.firstTry.ms} ms, second try ${probe.status} after ${probe.ms} ms`.slice(0, 400) });
      if (probe.verdict === "ok" || probe.verdict === "held") continue;
      flagged.push({ at, kind: probe.verdict === "unprobed" || probe.verdict === "skipped" ? `${probe.verdict}_${env}` : `broken_${probe.verdict}_${env}`,
        excerpt: `${probe.op} on ${env}: ${probe.status || "no answer"}${probe.code ? ` ${probe.code}` : ""} after ${probe.ms} ms, ${probe.note}`.slice(0, 400) });
      const before = input.previous?.verdicts[`${env} ${probe.op}`] ?? (env === "staging" ? input.previous?.verdicts[probe.op] : undefined);
      if (before === "ok" && (probe.verdict === "portal" || probe.verdict === "crawler")) flagged.push({ at, kind: "regression", excerpt: `${probe.op} worked on ${env} at the last run and now fails (${probe.status} ${probe.code ?? ""})`.trim() });
    }
  }
  const either = (wanted: RouteVerdict[]) => scored.filter(route => ENVS.some(env => { const verdict = verdicts[env].get(route); return verdict !== undefined && wanted.includes(verdict); }));
  const portalRoutes = either(["missing", "portal"]);
  const portalSet = new Set(portalRoutes);
  metrics.routes_failing_portal = portalRoutes.length;
  // A route whose only crawler failure on an env is a decoyed search (decoyedSearchOnly) is d9's served share, so it counts here only when
  // it fails some other way on the other env.
  const crawlerFails = (route: Route) => ENVS.some(env => { const verdict = verdicts[env].get(route); return verdict === "held" || (verdict === "crawler" && !decoyed[env].has(route)); });
  metrics.routes_failing_crawler = scored.filter(route => !portalSet.has(route) && crawlerFails(route)).length;
  for (const route of scored) for (const env of ENVS) if (decoyed[env].has(route) && !portalSet.has(route) && !crawlerFails(route)) for (const op of route.portal) if (SERVED_SHARE_OPS[op])
    flagged.push({ at, kind: `served_share_${env}`, excerpt: `${op} on ${env} answered 502 scrape_blocked. ${SERVED_SHARE_OPS[op]} counts it with every call of 24 h, so routes_failing_crawler leaves it out.` });
  const failing = new Set(either(["missing", "portal", "crawler"]));
  metrics.routes_held = either(["held"]).filter(route => !failing.has(route)).length;
  metrics.routes_scored = scored.length;
  n.routes_failing_portal = n.routes_failing_crawler = either(["works", "missing", "portal", "crawler", "held"]).length;
  if (!n.routes_failing_portal) flagged.push({ at, kind: "no_routes", excerpt: "routes_failing_portal and routes_failing_crawler read 0 judged routes: no route got a verdict on either env, so their 0 measured nothing" });
  metrics.source_errors = input.sourceErrors.length + cleanupErrors.length;
  // A run whose staging test orgs were not deleted never passes: its staging share is unmeasured (test-org-cleanup.ts).
  // So does a run whose staging openapi lists no select endpoint, because staging's share counts every v2 endpoint.
  if (cleanupErrors.length || input.v2Unread) { metrics.staging_working_pct = UNMEASURED_PCT; n.staging_working_pct = 0; }
  if (input.prodCostUsd !== undefined) metrics.prod_cost_usd = Math.round(input.prodCostUsd * 10_000) / 10_000;
  const paid = input.probes.prod.filter(probe => probe.costUsd).sort((a, b) => b.costUsd! - a.costUsd!);
  if (paid.length) flagged.push({ at, kind: "prod_cost", excerpt: `Prod cost per call, highest first: ${paid.map(probe => `${probe.op} $${probe.costUsd}`).join(", ")}`.slice(0, 600) });
  const state: ParityState = { verdicts: { ...input.previous?.verdicts } };
  // A held answer keeps the verdict from before the hold, so a route that breaks once the hold ends still reads as a regression.
  for (const env of ENVS) for (const probe of input.probes[env]) if (probe.verdict !== "skipped" && probe.verdict !== "unprobed" && probe.verdict !== "held") state.verdicts[`${env} ${probe.op}`] = probe.verdict;
  state.ms = { ...input.previous?.ms };
  for (const env of ENVS) for (const probe of input.probes[env]) if (probe.ms > 0) state.ms[`${env} ${probe.op}`] = probe.ms;
  state.paidAt = { ...input.previous?.paidAt };
  for (const probe of input.probes.prod) {
    if (!input.paid?.has(probe.op) || probe.ms <= 0) continue;
    if (probe.verdict === "ok") state.paidAt[probe.op] = at;
    else delete state.paidAt[probe.op];
  }
  return { output: { metrics, flagged, n }, state };
}

const utcDay = (ms: number) => Math.floor(ms / 86_400_000);

/**
 * The paid prod reads whose working answer from earlier the same UTC day the run reuses instead of calling them again. Only an "ok" answer
 * is held, because the gateway charges nothing for a failed call (apps/api-portal "No charge on upstream failure"), and on 11-04 the 00:00Z
 * run's four failures in a Convex billing outage were held all day and pinned prod_working_pct at 97.5% while the routes worked.
 */
export function heldPaidReads(paid: Iterable<string>, previous: ParityState | undefined, start: number): Map<string, ProbeResult> {
  const held = new Map<string, ProbeResult>();
  for (const op of paid) {
    const at = previous?.paidAt?.[op];
    if (at !== undefined && previous?.verdicts[`prod ${op}`] === "ok" && utcDay(at) === utcDay(start))
      held.set(op, { op, verdict: "ok", status: 0, ms: 0, note: `paid read, answer of ${new Date(at).toISOString()} reused; called again on the next UTC day` });
  }
  return held;
}

// ---- I/O ----

const sh = (command: string, cwd: string) => new Promise<string>((resolve, reject) => {
  execFile("/bin/sh", ["-c", command], { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
});

async function getJson(url: string): Promise<OpenApi> {
  return retryDropped(async () => {
    const response = await fetch(url, { redirect: "manual" });
    if (response.status !== 200) throw new Error(`GET ${url} gave HTTP ${response.status}`);
    return await response.json() as OpenApi;
  }, DROP_WAITS_MS);
}

interface Org { id: string; key: string; keyId?: string | undefined }

async function seedOrg(convex: string, secret: string, index: number, at: number): Promise<Org> {
  const key = `kb_live_${randomBytes(16).toString("hex")}`;
  const id = `org_duty_parity_${at}_${index}`;
  const response = await fetch(`${convex}/api/test/seed`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyHash: createHash("sha256").update(key).digest("hex"), keyPrefix: key.slice(0, 16), name: "portal parity duty", orgId: id,
      actorUserId: "duty|portal-parity", balanceMicros: BALANCE_MICROS, secret }),
  });
  if (!response.ok) throw new Error(`staging /api/test/seed gave HTTP ${response.status}: ${(await response.text()).slice(0, 160)}`);
  return { id, key, keyId: ((await response.json()) as { keyId?: string }).keyId };
}

async function cleanupOrg(convex: string, secret: string, org: Org): Promise<void> {
  const post = (path: string, body: object) => fetch(`${convex}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, secret }) });
  if (org.keyId) await post("/api/test/revoke-key", { keyId: org.keyId });
  await checkCleanup(post("/api/test/cleanup", { orgId: org.id }), org.id);
}

type Answer = ProbeResult & { body: unknown; retryAfterS?: number };

/**
 * Socket errors that say this box lost the connection, not that the env answered: us-metal02's uplink failover
 * (auto-sns-agent apps/infra/metal/config/host/uplink-failover) destroys every TCP socket on the primary address with `ss -K` when it moves
 * the default route. At 21:32:19Z on 11-25 it did, and the d2 run of 21:31:34Z lost 40 prod and 114 staging calls that had waited 0.2 to
 * 31 s, each "fetch failed (ECONNABORTED read ECONNABORTED)", so d2 read prod 80% and staging 35.3% while no customer call failed.
 */
const DROPPED = new Set(["ECONNABORTED", "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
/**
 * The waits before each new try of a call whose connection dropped: one 5 s failover round, then 20 s, past the failover's 3 failed
 * rounds (15 s) that move the route off a dark address (ROUND_SECONDS and SWITCH_AFTER in uplink_failover.py).
 */
export const DROP_WAITS_MS: readonly number[] = [5_000, 20_000];

/** The cause code of a fetch error that is a dropped connection, else undefined. */
export function droppedCode(error: unknown): string | undefined {
  const code = (error as { cause?: { code?: unknown }; code?: unknown } | null)?.cause?.code ?? (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && DROPPED.has(code) ? code : undefined;
}

function errorText(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const code = typeof cause?.code === "string" ? `${cause.code} ` : "";
  return `${error instanceof Error ? error.message : String(error)}${typeof cause?.message === "string" ? ` (${code}${cause.message})` : ""}`;
}

const droppedNote = (drops: readonly string[]) => drops.length ? `, after ${drops.length} dropped connection${drops.length === 1 ? "" : "s"} (${drops.join(", ")})` : "";

/**
 * Runs `once` and runs it again after each wait in `waits` while it throws a dropped connection (droppedCode), and pushes each drop's code
 * onto `drops`, and awaits `before` ahead of each new try. Another error, an answer of any status, or `signal` ending stops it, and it
 * throws the last error.
 */
export async function retryDropped<T>(once: () => Promise<T>, waits: readonly number[], drops: string[] = [], signal?: AbortSignal,
  before: () => Promise<void> = async () => {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await once();
    } catch (error) {
      const code = droppedCode(error);
      if (!code || attempt >= waits.length || signal?.aborted) throw error;
      drops.push(code);
      await new Promise(resolve => setTimeout(resolve, waits[attempt]));
      await before();
      if (signal?.aborted) throw error;
    }
  }
}

/**
 * The X-Virev-Caller of every call this duty makes. The portal passes a probe: label on to the crawler, which counts it out of its latency
 * SLO (auto-sns-agent 2435aff5e): on prod on 11-04 from 01:30 to 05:30Z d2 reruns sent 19 unlabeled profile searches at a p50 of 13.9 s.
 */
const CALLER = { "x-virev-caller": "probe:portal-parity" };

export async function probe(base: string, org: Org, op: string, request: ProbeRequest, note: string,
  deadlineMs = PROBE_DEADLINE_MS, waits: readonly number[] = DROP_WAITS_MS, resend?: () => Promise<void>): Promise<Answer> {
  const url = new URL(base + request.path);
  for (const [key, value] of Object.entries(request.query)) url.searchParams.set(key, value);
  const start = Date.now();
  const signal = AbortSignal.timeout(deadlineMs);
  const drops: string[] = [];
  try {
    const { response, text } = await retryDropped(async () => {
      const response = await fetch(url, {
        method: request.method,
        headers: { authorization: `Bearer ${org.key}`, ...CALLER, ...(request.body === undefined ? {} : { "content-type": "application/json" }) },
        body: request.body === undefined ? null : JSON.stringify(request.body),
        redirect: "manual",
        signal,
      });
      return { response, text: await response.text() };
    }, waits, drops, signal, resend);
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = null; }
    const { verdict, code } = classify(response.status, body);
    const message = (body as { error?: { message?: string } } | null)?.error?.message;
    const retryAfterS = Number(response.headers.get("retry-after"));
    const said = message ? `${note}: ${message}` : body === null && text ? `${note}: not JSON: ${text.slice(0, 80)}` : note;
    return { op, verdict, status: response.status, ms: Date.now() - start, code, note: said + droppedNote(drops), body,
      ...(Number.isFinite(retryAfterS) && retryAfterS > 0 ? { retryAfterS } : {}) };
  } catch (error) {
    const ms = Date.now() - start;
    if (signal.aborted && !droppedCode(error)) return { op, verdict: "portal", status: 0, ms, code: "no_answer", note: `${note}: no answer in ${deadlineMs / 1000} s`, body: null };
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    if (typeof cause === "string" && NO_ANSWER.has(cause))
      return { op, verdict: "portal", status: 0, ms, code: "no_answer", note: `${note}: the portal sent no answer in ${Math.round(ms / 1000)} s (${cause})`, body: null };
    return { op, verdict: "unprobed", status: 0, ms, note: `${note}: ${errorText(error)}${droppedNote(drops)}`, body: null };
  }
}

/**
 * Cancels one job this run started, so it stops holding one of the org's 5 open job slots. The staging cancel answered in 756 ms on 10-15.
 * True when the job holds no slot any more: 200 cancelled, 409 job_finished, or 404 for a job the portal no longer has.
 */
async function cancelJob(base: string, org: Org, id: string): Promise<boolean> {
  return fetch(`${base}/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST", headers: { authorization: `Bearer ${org.key}`, ...CALLER }, signal: AbortSignal.timeout(10_000) })
    .then(response => { void response.body?.cancel(); return [200, 404, 409].includes(response.status); }).catch(() => false);
}

/**
 * Prod jobs a run opened and has not cancelled yet, one file per run, `<pid>.json` under JOBS_DIR. A run that dies before its last cancel
 * leaves its first job open: on 10-19 runs started at 02:25Z, 03:04Z, 17:09Z and 17:12Z, none of them a duty run, left 4 prod user_feed jobs
 * running 4 to 19 h while the crawler retried them, which held 4 of the prod org's 5 job slots, so job-mode calls got 429. So each run first
 * cancels the jobs in the file of every run whose process is gone (`cancelLeftovers`).
 */
const JOBS_DIR = process.env.PORTAL_PARITY_JOBS_DIR || join(homedir(), ".cache/virev/portal-parity-jobs");

export interface JobLedger { add(id: string): Promise<void>; drop(id: string): Promise<void> }

/** This run's file of open jobs. It writes on each change and deletes the file once no job is open. */
export function jobLedger(dir: string, pid = process.pid): JobLedger {
  const file = join(dir, `${pid}.json`);
  const ids = new Set<string>();
  let writing = Promise.resolve();
  const save = () => writing = writing.then(async () => {
    if (!ids.size) return void await rm(file, { force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(file, JSON.stringify([...ids]) + "\n");
  }).catch(() => undefined);
  return { add: id => { ids.add(id); return save(); }, drop: id => { ids.delete(id); return save(); } };
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** The open jobs in the files of runs whose process is gone. */
export async function leftoverJobs(dir: string, alive: (pid: number) => boolean = pidAlive): Promise<{ file: string; ids: string[] }[]> {
  const out: { file: string; ids: string[] }[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const pid = Number(name.replace(/\.json$/, ""));
    if (!name.endsWith(".json") || !Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) continue;
    const ids: unknown = await readFile(join(dir, name), "utf8").then(text => JSON.parse(text) as unknown).catch(() => []);
    out.push({ file: join(dir, name), ids: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [] });
  }
  return out;
}

/** Cancels the prod jobs that runs which are gone left open, and keeps in their files only the ones whose cancel got no answer. */
export async function cancelLeftovers(base: string, org: Org): Promise<void> {
  for (const { file, ids } of await leftoverJobs(JOBS_DIR)) {
    const kept = (await Promise.all(ids.map(async id => await cancelJob(base, org, id) ? null : id))).filter(id => id !== null);
    await (kept.length ? writeFile(file, JSON.stringify(kept) + "\n") : rm(file, { force: true }));
  }
}

/**
 * The start gate of a run with a per-minute quota: one call every 60 s / perMinute, so no clock minute holds more than perMinute starts.
 * Until 10-21 the gate let a minute's whole quota start at once and held the rest for the next minute, so each prod minute opened with 100
 * calls in one second. At 03:48:05Z on 10-21 that put 245 api-portal request lines in one second and 72 to 75 crawler-api requests a second
 * at 03:48:08Z and 03:49:01Z, and the 13 prod /api/profiles reads in those seconds took 1.0 s at p50 and 3.2 s at p95, against 51 ms and
 * 0.18 s for the other 227 reads of that hour (otel_traces and otel_logs, board goal p8). The spacing is the portal's own limit, spread out.
 */
export function pacedSlot(perMinute: number, now: () => number = Date.now, sleep: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))): () => Promise<void> {
  const gap = 60_000 / perMinute;
  let next = 0;
  return async () => {
    const at = Math.max(now(), next);
    next = at + gap;
    const wait = at - now();
    if (wait > 0) await sleep(wait);
  };
}

interface ProbeTarget { env: Env; base: string; doc: OpenApi; orgs: Org[]; skip: ReadonlyMap<string, string>; held?: ReadonlyMap<string, ProbeResult>; hold?: string | null; perMinute?: number; spend?: { usd: number }; lastMs?: Record<string, number> | undefined; ledger?: JobLedger; only?: ReadonlySet<string> | undefined; calls?: { n: number } }

/**
 * Calls every documented non-DM operation of one env once with its docs example, the job-mode route entries with max_pages 2, the chained
 * operations with ids from this run, and page 2 of each page-1 answer with a cursor. An operation in `skip` is not called, and one in `held`
 * gives its held result without a call. With `perMinute`, calls start one every 60 s / perMinute (pacedSlot), inside the limit the portal
 * counts per clock minute. With `spend`, each call's meta.cost goes on its result and into the run's total. With `only`, it calls only those
 * operations (inScope) and reads no media unless MEDIA_OP is named. With `calls`, it counts each /v1 call it sends, job polls and cancels included.
 */
async function probeEnv(target: ProbeTarget, routes: readonly Route[]): Promise<ProbeResult[]> {
  const { env, base, doc, orgs, skip } = target;
  routes = routes.filter(route => appliesTo(route, env));
  const slot = target.perMinute ? pacedSlot(target.perMinute) : async () => {};
  // Another caller on the same key, such as a second run of this duty, also fills the portal's minute: on 10-19 at 15:10Z a push run of d2
  // and a hand run together got 52 prod answers of 429 rate_limit_exceeded. So a 429 rate_limit_exceeded waits its Retry-After and calls again.
  // A call whose connection dropped goes out again through the same start gate (retryDropped), so the run's new tries keep its pace.
  const send = async () => { await slot(); if (target.calls) target.calls.n++; };
  const once = async (org: Org, op: string, request: ProbeRequest, note: string): Promise<Answer> => {
    await send();
    let result = await probe(base, org, op, request, note, PROBE_DEADLINE_MS, DROP_WAITS_MS, send);
    for (let waits = 1; result.status === 429 && result.code === RATE_LIMITED; waits++) {
      await new Promise(resolve => setTimeout(resolve, (result.retryAfterS ?? 1) * 1000));
      await send();
      const again = await probe(base, org, op, request, note, PROBE_DEADLINE_MS, DROP_WAITS_MS, send);
      result = { ...again, note: `${again.note}, after ${waits} rate limit wait${waits === 1 ? "" : "s"}` };
    }
    return result;
  };
  const call = async (org: Org, op: string, request: ProbeRequest, note: string, orLive = true): Promise<Answer> => {
    const send = (sent: ProbeRequest, said: string) => againOnRetry(() => once(org, op, sent, said));
    const result = orLive ? await storedFirst(send, request, note) : storedOnly(await send(request, note));
    if (!target.spend) return result;
    const costUsd = money((result.body as { meta?: { cost?: unknown } } | null)?.meta?.cost);
    target.spend.usd += costUsd;
    return { ...result, costUsd };
  };
  const preset = (op: string): (ProbeResult & { body: unknown }) | undefined => {
    const held = target.held?.get(baseOp(op));
    if (held) return { ...held, op, body: null };
    return skip.has(baseOp(op)) ? { op, verdict: "skipped", status: 0, ms: 0, note: `not called on ${env}: ${skip.get(baseOp(op))}`, body: null } : undefined;
  };
  const all = operations(doc);
  // A byDesign route is not scored, so its own operations are not called: on 10-20 at 01:52Z the staging Douyin posts call alone ran 147.7 s,
  // the slowest of the run, and the precheck took 168 s.
  const served = (route: Route) => route.portal.map(op => baseOp(servedOp(op, all)));
  const scoredOps = new Set(routes.filter(route => !route.byDesign).flatMap(served));
  const notScored = new Set(routes.filter(route => route.byDesign).flatMap(served).filter(op => !scoredOps.has(op)));
  const ops = [...all].filter(([op]) => !isDm(op) && !notScored.has(op) && inScope(op, target.only));
  const later: [string, Operation][] = [];
  const fedLater: [string, Operation][] = [];
  const first = ops.filter(([op, operation]) => {
    if (CHAINED.test(op)) { later.push([op, operation]); return false; }
    if (chainOf(op, all)) { fedLater.push([op, operation]); return false; }
    return true;
  });
  // With perMinute, calls start one every 60 s / perMinute. The calls slowest at the last run go first, so
  // the run ends sooner, and a call with no time on record counts as slowest.
  const lastMs = (op: string) => target.lastMs?.[`${env} ${op}`] ?? Number.POSITIVE_INFINITY;
  first.sort(([a], [b]) => lastMs(b) - lastMs(a));
  // A job entry this env does not document is not called: the map holds both grammars' job rows, and each env documents one of them.
  const jobOps = [...new Set(routes.flatMap(route => route.portal).map(op => servedOp(op, all)).filter(op => op.endsWith(JOB) && all.has(baseOp(op)) && !notScored.has(baseOp(op)) && inScope(op, target.only)))];
  // The portal allows an org JOB_SLOTS open crawl jobs (the 429 rate_limited message, measured on staging 10-12 and prod 10-15), and a run
  // has more job-mode entries than that. So job calls go one at a time, each waits for a free slot of its org, and each job is watched until
  // it ends or JOB_DEADLINE_MS passes (jobVerdict). A job that has not ended by then is cancelled, except the first, which the chained calls
  // read and which is cancelled at the run's end: on 2026-10-18 a prod run 8 min after another got 429 'At most 5 crawl jobs' on 8 job rows,
  // because the earlier run's jobs still held the org's slots.
  const opened: { org: Org; id: string }[] = [];
  const cancel = async (org: Org, id: string) => {
    if (target.calls) target.calls.n++;
    if (await cancelJob(base, org, id)) await target.ledger?.drop(id);
  };
  const slots = new Map(orgs.map(org => [org, slotPool(JOB_SLOTS)]));
  const watch = async (org: Org, id: string, receipt: Answer, keep: boolean): Promise<Answer> => {
    const start = Date.now();
    const { last } = await untilJobEnds(() => call(org, "GET /v1/jobs/{job_id}", { method: "GET", path: `/v1/jobs/${encodeURIComponent(id)}`, query: {} }, "job status read"), start + JOB_DEADLINE_MS);
    const { ended, ...judged } = jobVerdict(last, Date.now() - start, target.hold);
    if (ended) await target.ledger?.drop(id);
    else if (!keep) await cancel(org, id);
    if (ended || !keep) slots.get(org)!.give();
    return { ...receipt, ...judged, note: `${receipt.note}: ${judged.note}` };
  };
  const jobsRun = (async () => {
    const results: Promise<Answer>[] = [];
    for (const [index, op] of jobOps.entries()) {
      const before = preset(op);
      if (before) { results.push(Promise.resolve(before)); continue; }
      const operation = all.get(baseOp(op));
      const request = operation && buildRequest(baseOp(op), operation);
      if (!request || "missing" in request) { results.push(Promise.resolve({ op, verdict: "unprobed" as const, status: 0, ms: 0, note: request ? request.missing : `not in the ${env} openapi`, body: null })); continue; }
      const org = orgs[index % orgs.length]!;
      await slots.get(org)!.take();
      const result = await call(org, op, jobRequest(request), "docs example in job mode");
      const id = result.verdict === "ok" ? chainIds([result.body]).job_id?.value : undefined;
      if (!id) { slots.get(org)!.give(); results.push(Promise.resolve(result)); continue; }
      await target.ledger?.add(id);
      const keep = !opened.length;
      if (keep) opened.push({ org, id });
      results.push(watch(org, id, result, keep));
    }
    return Promise.all(results);
  })();
  // Page 2 starts as soon as its own page 1 answers. Waiting for the slowest page 1 left page 2 as little as 30 s on 10-17, and a
  // staging page 2 that answers in 1.5 s alone took over 30 s under the run's own load.
  // The chained calls wait for page 1 only, so a slow page 2 does not hold them.
  const pageTwo = new Map<string, ProbeResult & { body: unknown }>();
  const pageTwoRuns: Promise<void>[] = [];
  // A chain source reads at the docs default, because the token its answer hands on expires: a Facebook expansion_token 7 days after
  // post_comments issues it (QUERY_CHAINS), and a stored answer can be older than that.
  const chainSources = new Set(fedLater.map(([op]) => chainOf(op, all)!.from));
  const phase1Run = Promise.all(first.map(async ([op, operation], index) => {
    const before = preset(op);
    if (before) return before;
    const built = buildRequest(op, operation);
    const request = "missing" in built || !chainSources.has(op) ? built : unstored(built);
    if ("missing" in request) return { op, verdict: "unprobed" as const, status: 0, ms: 0, note: request.missing, body: null };
    const org = orgs[index % orgs.length]!;
    const answer = await call(org, op, request, "docs example");
    const gap = answer.verdict === "ok" && answer.status === 200 ? bodyGap(operation, answer.body) : null;
    const result = gap ? { ...answer, verdict: "portal" as const, code: "body_shape", note: `${answer.note}: ${gap}` } : answer;
    const next = result.verdict === "ok" ? nextPage(operation, result.body) : null;
    if (next) pageTwoRuns.push(call(org, `${op} page 2`, pageTwoRequest(request, next), `page 2 with its own ${next.param}`, false)
      .then(second => { pageTwo.set(op, second); }));
    return result;
  }));
  const [jobs, phase1] = await Promise.all([jobsRun, phase1Run]);
  const sources = [...jobs.map((result, index) => ({ result, org: index % orgs.length })), ...phase1.map((result, index) => ({ result, org: index % orgs.length }))];
  const chained = chainIds(sources.map(source => source.result.body));
  const ids = Object.fromEntries(Object.entries(chained).map(([name, id]) => [name, id.value]));
  const phase2 = await readsThenWrites(later, async ([op, operation]) => {
    const before = preset(op);
    if (before) return before;
    const request = buildRequest(op, operation, ids);
    if ("missing" in request) return { op, verdict: "unprobed" as const, status: 0, ms: 0, note: request.missing, body: null };
    const name = CHAINED.exec(op)![1]!;
    const org = orgs[sources[chained[name]!.from]!.org]!;
    if (op !== SNAPSHOT_READ) return call(org, op, request, "id from this run, same test org");
    const { reads, progress } = await untilBatchEnds(() => call(org, "GET /v1/batch/progress/{snapshot_id}", { method: "GET", path: `/v1/batch/progress/${encodeURIComponent(ids.snapshot_id!)}`, query: {} }, "progress poll"));
    const result = await call(org, op, request, `id from this run, same test org, after ${reads} progress read${reads === 1 ? "" : "s"}`);
    return snapshotRowsVerdict(result, result.verdict === "ok" ? batchRowsBroken(progress) : null, target.hold);
  });
  const fed = await Promise.all(fedLater.map(async ([op, operation]) => {
    const before = preset(op);
    if (before) return before;
    const chain = chainOf(op, all)!;
    const index = first.findIndex(([name]) => name === chain.from);
    const source = index >= 0 ? phase1[index] : undefined;
    const fromRequest = index >= 0 ? buildRequest(chain.from, first[index]![1]) : undefined;
    const fromQuery = fromRequest && !("missing" in fromRequest) ? fromRequest.query : {};
    const values = source?.verdict === "ok" ? chain.query(source.body, fromQuery) : undefined;
    if (!values) {
      const held = heldInput(op, `${chain.what} from a ${chain.from} answer`, source ? [source] : []);
      return { ...held ?? { op, verdict: "unprobed" as const, status: 0, ms: 0, note: `no ${chain.what} from a ${chain.from} answer in this run` }, body: null };
    }
    const request = buildRequest(op, operation);
    if ("missing" in request) return { op, verdict: "unprobed" as const, status: 0, ms: 0, note: request.missing, body: null };
    const org = orgs[index % orgs.length]!;
    // Only the names this env documents go out, so an env whose portal does not take url yet gets no url and no 400.
    const documented = new Set((operation.parameters ?? []).filter(param => param.in === "query").map(param => param.name));
    const fedRequest = { ...request, query: { ...request.query, ...Object.fromEntries(Object.entries(values).filter(([name]) => documented.has(name))) } };
    const result = await call(org, op, fedRequest, `${chain.what} from this run's ${chain.from} answer`);
    const next = result.verdict === "ok" ? nextPage(operation, result.body) : null;
    if (next) pageTwo.set(op, await call(org, `${op} page 2`, pageTwoRequest(fedRequest, next), `page 2 with its own ${next.param}`, false));
    return result;
  }));
  const mediaUrl = firstMediaUrl([...phase1, ...fed].filter(result => result.verdict === "ok").map(result => result.body));
  const mediaHeld = heldMedia(mediaUrl, [...phase1, ...fed]);
  const media = target.only && !target.only.has(MEDIA_OP) ? null : mediaHeld ? Promise.resolve(mediaHeld) : probeMedia(mediaUrl);
  await Promise.all([...pageTwoRuns, ...opened.map(job => cancel(job.org, job.id))]);
  // A page-2 failure counts against the operation, and a held page 2 holds it: a customer cannot get past page 1. A page 2 the run did not
  // reach leaves page 1's verdict.
  const out: ProbeResult[] = [];
  for (const result of [...phase1, ...jobs, ...phase2, ...fed]) {
    const second = pageTwo.get(result.op);
    const failed = second && (second.verdict === "portal" || second.verdict === "crawler" || second.verdict === "held" || (second.verdict === "unprobed" && second.status === 0 && second.ms > 0));
    const { body: _body, ...plain } = failed ? { ...second, op: result.op, note: `page 1 worked, ${second.note}` }
      : second?.firstTry && !result.firstTry ? { ...result, firstTry: second.firstTry, note: `${result.note}, page 2 ${second.note}` } : result;
    out.push(plain);
  }
  if (media) out.push(await media);
  return out;
}

/** A money string or number from a portal answer's meta.cost, as SPEC-93's session reads it. */
function money(value: unknown): number {
  const number = typeof value === "number" ? value : Number(String(value ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(number) ? number : 0;
}

/**
 * SPEC-93 skips a case on prod for cost (`prod-cost`, its $0.15 run cap) or because it writes. This duty calls the cost skips anyway, once a
 * UTC day: they are the paid intelligence reads customers pay the most for, and the 10-19 plan audit found that no run checked them on prod.
 * The duty reran every 15 min on 10-19 (d2.last-runs.json), and contact/complete alone cost $0.05 a call that day, so a run later the same
 * day reuses the day's answer.
 */
const PAID = "prod-cost";

/**
 * The operations SPEC-93 never calls on prod, read from auto-sns-agent apps/specs/lib/api-portal/<group>.mjs, the cases the prod
 * spec run uses. An operation every case of which skips on prod for cost is `paid`; one with any other skip reason is in `skip`, with it.
 */
async function prodSkips(): Promise<{ skip: Map<string, string>; paid: Set<string> }> {
  const lib = join(REPO, "apps/specs/lib");
  const portal = await import(pathToFileURL(join(lib, "api-portal.mjs")).href) as { SKIP_REASONS: Record<string, string> };
  const cases: { op: string; skip?: { prod?: { reason: string } } }[] = [];
  for (const file of (await readdir(join(lib, "api-portal"))).filter(name => name.endsWith(".mjs")))
    cases.push(...((await import(pathToFileURL(join(lib, "api-portal", file)).href)) as { default: typeof cases }).default);
  const byOp = new Map<string, (string | undefined)[]>();
  for (const one of cases) byOp.set(one.op, [...(byOp.get(one.op) ?? []), one.skip?.prod?.reason]);
  const skip = new Map<string, string>();
  const paid = new Set<string>();
  for (const [op, reasons] of byOp) {
    if (!reasons.every(reason => reason)) continue;
    const other = reasons.find(reason => reason !== PAID);
    if (other) skip.set(op, `${other}, ${portal.SKIP_REASONS[other] ?? "SPEC-93 skips it on prod"}`);
    else paid.add(op);
  }
  return { skip, paid };
}

/** The duty card's lights, headline first. An env the run could not score has n 0 and reads amber "not measured". */
export const parityLights = ({ metrics, n }: ParityOutput) => [
  light("prod routes working", metrics.prod_working_pct, ">=", 100, "%", n.prod_working_pct),
  light("staging routes working", metrics.staging_working_pct, ">=", 100, "%", n.staging_working_pct),
  light("routes failing in the portal", metrics.routes_failing_portal, "<=", 0, "", n.routes_failing_portal),
  light("routes failing in the crawler", metrics.routes_failing_crawler, "<=", 0, "", n.routes_failing_crawler),
];

async function main(): Promise<void> {
  const scope = parseScope(process.argv.slice(2));
  const only = scope?.only;
  const output = process.env.OUTPUT_FILE;
  const stateFile = process.env.STATE_FILE;
  // A scoped run's partial answers must never read as a d2 run, so it prints them and refuses the duty runner's files.
  if (only && (output || stateFile)) { process.stderr.write("portal-parity: a --only run prints its answers to stdout; unset OUTPUT_FILE and STATE_FILE\n"); process.exit(2); }
  if (!only && !output) { process.stderr.write("portal-parity: OUTPUT_FILE is not set\n"); process.exit(2); }
  const runs = (env: Env) => !scope || scope.envs.includes(env);
  const start = Date.now();
  const previous = stateFile ? await readFile(stateFile, "utf8").then(parseState).catch(() => undefined) : undefined;
  const sourceErrors: string[] = [];
  const cleanupErrors: string[] = [];
  const attempt = async <T>(what: string, run: () => Promise<T>): Promise<T | null> => {
    try { return await run(); } catch (error) { sourceErrors.push(`${what}: ${errorText(error)}`); return null; }
  };
  const mapped = (JSON.parse(await readFile(join(HERE, "portal-parity.routes.json"), "utf8")) as { routes: Route[] }).routes;
  type EnvFile = { urls: Record<string, string>; keySources: Record<string, { cmd: string }> };
  // A supply hold the run cannot read counts as held, so a batch whose rows all failed under an unread /ops/status reads held.
  const supplyHold = async (name: Env, file: EnvFile | null): Promise<string | null> => {
    if (!file) return null;
    const read = await attempt(`the ${name} crawler's /ops/status supply holds`, async () => {
      const key = await sh(file.keySources.CRAWLER_API_KEY!.cmd, REPO);
      const response = await fetch(`${file.urls.crawler}/ops/status`, { headers: { "x-api-key": key, ...CALLER }, redirect: "manual" });
      if (response.status !== 200) throw new Error(`GET ${file.urls.crawler}/ops/status gave HTTP ${response.status}`);
      return { hold: supplyHoldOf(await response.json()) };
    });
    return read ? read.hold : "its supply holds are unreadable, see the source_error row";
  };
  const readEnv = (name: string) => attempt(`auto-sns-agent apps/specs/envs/${name}.json`, async () =>
    JSON.parse(await readFile(join(REPO, `apps/specs/envs/${name}.json`), "utf8")) as EnvFile);
  const [env, prodEnv] = await Promise.all([readEnv("staging"), readEnv("prod")]);
  const [crawlerProd, crawlerStaging, prod, secret, prodKey, skips] = await Promise.all([
    only ? null : attempt(CRAWLER_OPENAPI.prod, () => getJson(CRAWLER_OPENAPI.prod)),
    only ? null : attempt(CRAWLER_OPENAPI.staging, () => getJson(CRAWLER_OPENAPI.staging)),
    runs("prod") ? attempt(PROD_OPENAPI, () => getJson(PROD_OPENAPI)) : null,
    env && runs("staging") ? attempt("CONVEX_WEBHOOK_SECRET key source", () => sh(env.keySources.CONVEX_WEBHOOK_SECRET!.cmd, REPO)) : null,
    !runs("prod") ? null : process.env.VIREV_API_KEY_PROD_MONITOR || attempt("VIREV_API_KEY_PROD_MONITOR from apps/api-portal/.env", () => sh(PROD_KEY_CMD, REPO)),
    runs("prod") ? attempt("SPEC-93 prod skips in apps/specs/lib/api-portal", prodSkips) : null,
  ]);
  const [stagingHold, prodHold] = await Promise.all([runs("staging") ? supplyHold("staging", env) : null, runs("prod") ? supplyHold("prod", prodEnv) : null]);
  const base = env?.urls.apiPortal ?? "";
  const staging = env && runs("staging") ? await attempt(`${base}/openapi.json`, () => getJson(`${base}/openapi.json`)) : null;
  // Staging serves the v2 build, so an openapi with no select endpoint means v2 went dark there, and staging's share is unmeasured.
  const v2 = only || !staging ? [] : v2SelectRoutes(staging);
  const v2Unread = !only && !!staging && !v2.length;
  if (v2Unread) sourceErrors.push(`${base}/openapi.json lists no GET /v2/<platform>/<subject> select endpoint, so the v2 build is not served on staging`);
  const routes = [...mapped, ...v2];
  const probes: Record<Env, ProbeResult[]> = { prod: [], staging: [] };
  const orgs: Org[] = [];
  const spend = { usd: 0 };
  const calls: Record<Env, { n: number }> = { prod: { n: 0 }, staging: { n: 0 } };
  const held = heldPaidReads(skips?.paid ?? [], previous, start);
  const prodOrg: Org | null = prodKey ? { id: "prod", key: prodKey } : null;
  if (prodOrg && prodEnv) await attempt("cancel of prod jobs that earlier runs left open", () => cancelLeftovers(prodEnv.urls.apiPortal!, prodOrg));
  try {
    if (env && staging && secret) {
      // A scoped run makes a few calls, so one test org stays far under its limits.
      const seeded = await attempt("staging test org seed", () => Promise.all(Array.from({ length: only ? 1 : ORGS }, (_, index) => seedOrg(env.urls.convex!, secret, index, start))));
      if (seeded) orgs.push(...seeded);
    }
    await Promise.all([
      orgs.length && staging ? probeEnv({ env: "staging", base, doc: staging, orgs, skip: new Map(), hold: stagingHold, perMinute: perMinute(orgs), lastMs: previous?.ms, only, calls: calls.staging }, routes)
        .then(results => { probes.staging = results; }) : null,
      prod && prodOrg && skips && prodEnv ? probeEnv({ env: "prod", base: prodEnv.urls.apiPortal!, doc: prod, orgs: [prodOrg], skip: skips.skip, held, hold: prodHold, perMinute: perMinute([prodOrg]), spend, lastMs: previous?.ms, ledger: jobLedger(JOBS_DIR), only, calls: calls.prod }, routes)
        .then(results => { probes.prod = results; }) : null,
    ]);
  } finally {
    if (env && secret) await Promise.all(orgs.map(org => cleanupOrg(env.urls.convex!, secret, org).catch((error: unknown) =>
      cleanupErrors.push(error instanceof Error ? error.message : `cleanup of test org ${org.id} failed: ${String(error)}`))));
  }
  if (scope && only) {
    const envs = Object.fromEntries(scope.envs.map(name => [name, { v1_calls: calls[name].n, results: probes[name] }]));
    process.stdout.write(JSON.stringify({ only: [...only], envs, sourceErrors, cleanupErrors, ...(probes.prod.length ? { prodCostUsd: spend.usd } : {}) }, null, 2) + "\n");
    return;
  }
  const result = parityMetrics({ routes, cleanupErrors, v2Unread, crawler: { prod: crawlerProd, staging: crawlerStaging }, docs: { prod, staging }, probes, sourceErrors, previous, at: start, ...(skips ? { paid: skips.paid } : {}), ...(probes.prod.length ? { prodCostUsd: spend.usd } : {}) });
  await writeFile(output!, JSON.stringify({ lights: parityLights(result.output), ...result.output }, null, 2) + "\n");
  if (stateFile && (probes.prod.length || probes.staging.length)) await writeFile(stateFile, JSON.stringify(result.state) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
