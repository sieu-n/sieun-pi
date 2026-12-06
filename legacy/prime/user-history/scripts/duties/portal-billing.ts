// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../../utils/http1-fetch/http1-fetch.mjs";
import { existsSync, realpathSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import type { DutyMetric, FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { checkCleanup } from "./test-org-cleanup.ts";
import { adminQuery, convexBackend, type EnvRead, readEnvRow } from "./convex-admin.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { DAY, type DsQuery, MINUTE, REPO, SOURCE_DEADLINE_MS, UNMEASURED, frameRows, grafanaClient, readGrafanaAuth, settle, sqlRows, unmeasuredFlag, utc } from "./estate-reads.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";

/**
 * The api portal vp chat's "Portal billing" precheck (`node --import tsx scripts/duties/portal-billing.ts`). No model call. It reads prod and
 * staging, and its only writes are 8 probe calls, one throwaway staging test org it seeds and deletes, and $0.0005 to $0.002 a day on the
 * VIREV_API_KEY_PROD org, plus one v2 creator read on the staging test org.
 * It answers the owner's question after portal billing broke three times in a week, each found by luck: does every call cost what its answer is
 * worth? On 10-18 a crawl preset billed empty pages (a18c147dc9), a burst skipped the rate count and intelligence.profile served bundles free
 * (cb6b4904eb, 0982ee03ca), and Hacker News presets charged $0.0005 for a missing user, a missing item and a zero-hit search (a07e3b3337).
 * 1. billing_mismatches_24h, the headline: prod /v1 calls of the last 24 h whose charge does not match the answer. It pairs each api-portal
 *    request line the Vercel drain writes to otel_logs (ClickHouse, ServiceName api-portal, one START line per request with its status and
 *    duration) with the prod ledger charge of the same catalog operation written inside that request. A 2xx of a priced operation
 *    with no row is a call served free; a priced row that pairs only with a non-2xx answer is a charge for an error. Operations come from
 *    apps/api-portal/src/lib/server/operations.ts at the commit prod runs (newest READY api-portal production deployment). 202 job answers
 *    are left out, since their charge is the crawlJob row written when the job ends. A charge row of a 2xx answer is also wrong when its amount
 *    is not what prod's operations.ts gives for its units: the call price times units, or for a list read at a commit with per-1,000 prices,
 *    readMicros of the items at that price. On 12-05 prod billed every customer instagram.user_feed page 10,000 micros where its row says
 *    500, and the count read 0 over 15,238 calls because it judged only whether a row existed. A $0 row is the gateway's empty answer, and a
 *    charge of several unit kinds has no one price, so neither is judged for its amount.
 * 2. unbilled_reads_24h: prod crawler reads the gateway served (crawl_read rows, surface machine:api, status < 400) of an operation priced in
 *    prod's catalog whose charge_id has no data_api_call row. The crawler writes a crawl_read row for every call it serves, and since the billing
 *    split (owner, #dev-api-portal p73) the gateway posts the charge row itself after the answer, so a call whose post failed shows only here.
 *    On 11-29 prod served 11,225 such reads with no charge row: 11,222 of the free jobs.results and 3 priced youtube.channel_shorts.
 * 3. empty_charged_probe: one call each to a missing Hacker News user, a zero-hit Hacker News search and a missing Instagram profile, which
 *    must cost $0, and to Hacker News user pg, which must cost its operations.ts price at the commit that env serves (prod's deployment, staging's /health revision) when it answers 2xx and $0 when it
 *    does not, on staging-api.virev.ai (a seeded test org) and api.virev.ai (VIREV_API_KEY_PROD). The charge is the sum of that env's
 *    ledger rows for the answer's request_id, so it reads the ledger, never the answer's own meta.cost. Staging also makes one v2 creator read
 *    (V2_CREATOR_PROBE), and each of its parts must cost its operation's price in staging's catalog, read from the part's own ledger rows.
 * 4. balance_mismatch_orgs: prod orgs whose Convex API balance is not their completed credits minus the net Data API charges in the ledger,
 *    to the micro. The balance is what Convex `apiPortal/adminOrg:rosterFacts` answers per org: the sum of its apiPortalBalances rows before the
 *    billing split, deposited minus its apiPortalSpend row after it. House orgs are left out: the ids and prefixes of prod ClickHouse
 *    product.house_orgs, which holds the stored house setting (owner rule c281, 12-02), and an empty table fails the read. The balances are read
 *    first, then the ledger once the outbox sent every row written before the read (crawl job and dataset charges still go through it); a charge
 *    that lands during the read can still split across it, so an org counts only when a second read agrees.
 *    On 11-28 all 11 such orgs matched over 74,817 charges and 6 refunds (p60, reconcile.py).
 * 5. starter_offer_unpaid_orgs: prod orgs that paid $1 for a standard or custom top-up since STARTER_SINCE while the "Pay $1, get $5" offer
 *    was open (no completed starter_bonus credit before it) and never got the $5. The $1 credit plus admin grants keyed
 *    `starter-bonus-missed-<orgId>` must reach $5, and an org whose starter_bonus completed later got the offer. It reads Convex
 *    apiPortalCredits and leaves out the same house orgs. On 12-04 org_3MzrmFrk claimed the offer, then paid a custom $1 and got $1, and
 *    org_3JokpTzE did the same on 09-25; both got $4 by hand (convex-run 47465756374, 47467638829) and auto-sns-agent 7c924b939 fixes the cause.
 * 6. ledger_charge_rows_stuck: charge rows (a charge_usd other than 0) that prod's or staging's Convex ledger outbox could not put in the
 *    ledger: rows the ledger refused for good, which wait in ledgerOutboxRejected until convex-run sends them again with
 *    ledger/outbox:resendRejected, and rows the outbox holds (ledgerOutbox `held`) because the ledger answered 422 for a field it does not
 *    know yet, which land by themselves once the crawler that adds the field serves. On 12-06 auto-sns-agent 30a7554a6 put `fault` on rows
 *    that only crawler 5cdf00ff5 takes, and before the outbox held such a batch a refused one, charges too, went to ledgerOutboxRejected with no alert.
 * The ledger is the ClickHouse table product.usage_events on both tiers (estate_ch_prod, estate_ch_stg), since promote 74 moved prod's
 * usage database into product on 2026-11-25.
 * A gateway call's charge row comes from api-portal (producer api-portal) and a crawl job or dataset charge from Convex's ledgerOutbox
 * (producer convex), so a Data API charge is any `action = 'data_api_call'` row.
 *
 * The targets (METRICS) are all <= 0, because a mismatch is money the customer should not pay or a call the portal gave away, and the
 * gateway's own rule since 10-18 is that both never happen.
 * A source that failed makes the metrics it feeds read missValue() and adds a source_error flag.
 * The card's lights (`billingLights`) are the six counts in the order above, each at 0. A count whose source failed (missValue) or that
 * read 0 calls, probes or orgs reads amber "not measured" (ledger_charge_rows_stuck has no such count, since an empty outbox is the normal case), and a probe count of 0 with a probe the run could not judge is amber too. The duty's definition is portal-billing.duty.json beside this file.
 * Both 24 h counts give `lastEventAt`, the epoch ms of the newest call they count (a served-free call's start, a charge-on-error row's
 * creation, an unbilled read's time), and none when the count is 0. On 10-20 a 24 h count still read prod's fail-open rate check calls
 * after the fix, so a count no new call raised now reads quiet and a fresh one reads live.
 */

/** The numbers the run judges, each with its target. */
export const METRICS: readonly DutyMetric[] = [
  { key: "billing_mismatches_24h", label: "Prod calls served free, charged on an error or charged another amount than their price in 24 h", op: "<=", target: 0 },
  { key: "unbilled_reads_24h", label: "Prod reads of priced operations served with no charge row in 24 h", op: "<=", target: 0 },
  { key: "empty_charged_probe", label: "Probe calls charged another amount than their answer is worth", op: "<=", target: 0 },
  { key: "balance_mismatch_orgs", label: "Prod orgs whose balance is not their credits minus their ledger charges", op: "<=", target: 0 },
  { key: "starter_offer_unpaid_orgs", label: "Prod workspaces that paid $1 while the Pay $1, get $5 offer was open and hold less than $5 of credit from it", op: "<=", target: 0 },
  { key: "ledger_charge_rows_stuck", label: "Charge rows prod's or staging's Convex ledger outbox could not put in the ledger: refused for good, or held for a field the ledger does not know yet", op: "<=", target: 0 },
];
const OPERATIONS = "apps/api-portal/src/lib/server/operations.ts";
const CLICKHOUSE = { uid: "grafana_clickhouse", type: "grafana-clickhouse-datasource" };
/** The Grafana ClickHouse datasource of each tier, which holds that tier's usage events. */
export const LEDGER_DS: Readonly<Record<Env, string>> = { staging: "estate_ch_stg", prod: "estate_ch_prod" };
/**
 * A request's row lands while it runs, and the request line's duration leaves out the hop from Vercel's proxy and a cold start. On 10-19 every
 * prod row of the last 24 h paired within 3 s past the line's end and 1 s left 173 unpaired, so 10 s holds with room.
 */
export const PAIR_SLACK_MS = 10_000;
// measured: on 2026-11-24 the earliest of 1,020 prod charges (self-hosted convex-prod) landed 627 ms before its line's Vercel proxy start, and 0 left 57 unpaired.
export const PAIR_LEAD_MS = 1_000;
/** Calls this close to either end of the 24 h window may have their row or line outside it, so they are not judged. */
export const EDGE_MS = 10 * MINUTE;
/**
 * The drain drops a few request lines in bursts: on 10-19, 99 of 17,924 prod rows (0.6%) had no line, all in our own monitor bursts. Below
 * 90% paired the drain or the query is broken, and a zero would only mean nothing was read.
 */
export const MIN_PAIRED_SHARE = 0.9;
/**
 * Each probe call ends by this deadline, so one hung route leaves only its own probe unjudged. On 10-21 at 04:15Z prod probes answered in 1.8 to
 * 5.1 s and staging's Hacker News 502s in 12.7 s, while staging's instagram missing profile call never answered and aborted the whole staging
 * source at the 110 s source deadline twice; the seed and ledger reads after it took 0.6 s, so 60 s leaves them room.
 */
export const PROBE_DEADLINE_MS = 60_000;

/** A catalog row. `per1000` is set on a list read at a commit that prices list reads per 1,000 items: each per-1,000 price a call of it may bill. */
export interface Operation { id: string; path: string; method: string; costMicros: number; per1000?: readonly number[] }
/** One prod request line: its Vercel request id, method, path without query, status, start (arrival, REQUESTS_SQL) and duration in ms. */
export interface RequestLine { rid: string; method: string; path: string; status: number; start: number; durationMs: number }
/**
 * One Data API charge in the ledger, its rows summed by charge_id. `kind` is call for a /v1 or batch item charge, crawlJob for a crawl job's
 * settle (charge_id `crawl-job:<id>`), refund for a reversal or void refund (requestId is the reversed charge's), and void for the zero-cost
 * 503 row a void writes when no charge committed. `units` and `unitKind` are what the charge billed for, and `parts` counts its rows.
 */
export interface UsageRow { requestId: string; operation: string; costMicros: number; createdAt: number; kind: "call" | "crawlJob" | "refund" | "void"; units: number; unitKind: string; parts: number }
export interface Probe { name: string; path: string; query: Record<string, string>; empty: boolean }
export interface ProbeResult { env: Env; probe: string; status: number; requestId?: string; expected: number; charged?: number; error?: string }
export type Env = "staging" | "prod";

/** The probe calls, the same on both envs. Each ends in a ledger read of its request_id. */
export const PROBES: readonly Probe[] = [
  { name: "hn missing user", path: "/v1/crawl/hackernews/profile", query: { id: "zzq_nouser_8f3k2x" }, empty: true },
  { name: "hn zero-hit search", path: "/v1/crawl/hackernews/search", query: { q: "zzqxv8f3k2xnohitsqq" }, empty: true },
  { name: "instagram missing profile", path: "/v1/instagram/profile", query: { q: "zzq_nouser_8f3k2x_q" }, empty: true },
  { name: "hn user pg", path: "/v1/crawl/hackernews/profile", query: { id: "pg" }, empty: false },
];

/**
 * The v2 creator read the staging probes also make (d5 problem d8-blind-to-v2-creator-read, 11-30). Its parts come from one crawler call
 * (`/api/live/instagram/creator`, step p195) whose crawl_read row names no operation, and each part bills on its own request id, so neither
 * 24 h count can see a part served with no charge or at a wrong price. Two flat-priced parts are the fewest that take the one-call path
 * (creator-read.ts creatorGroup), and highlights rather than about keeps it off the signed-in $0.01 read.
 */
export const V2_CREATOR_PROBE: V2Probe = { name: "v2 creator", path: "/v2/instagram/creator", query: { handle: "nike", include: "account,highlights" } };
export interface V2Probe { name: string; path: string; query: { handle: string; include: string } }
/** One entry of a v2 answer's meta.parts (server/v2/call.ts runParts). */
export interface V2Part { part?: unknown; operation?: unknown; status?: unknown; request_id?: unknown }

export type Source = "prod catalog" | "prod requests" | "prod ledger" | "prod reads" | "staging probes" | "prod probes" | "prod balances" | "prod starter offer"
  | "prod outbox" | "staging outbox";
export const FEEDS: Readonly<Record<Source, readonly string[]>> = {
  "prod catalog": ["billing_mismatches_24h", "unbilled_reads_24h"],
  "prod requests": ["billing_mismatches_24h"],
  "prod ledger": ["billing_mismatches_24h"],
  "prod reads": ["unbilled_reads_24h"],
  "staging probes": ["empty_charged_probe"],
  "prod probes": ["empty_charged_probe"],
  "prod balances": ["balance_mismatch_orgs"],
  "prod starter offer": ["starter_offer_unpaid_orgs"],
  "prod outbox": ["ledger_charge_rows_stuck"],
  "staging outbox": ["ledger_charge_rows_stuck"],
};

/** The prod crawl reads of one operation in the window: how many, how many had no charge row, the newest of those and up to 3 of their charge ids. */
export interface ReadGroup { operation: string; reads: number; unbilled: number; lastAt: number; examples: string[] }
export interface BillingData {
  now: number;
  sha?: string;
  operations?: Operation[];
  requests?: RequestLine[];
  ledger?: UsageRow[];
  reads?: ReadGroup[];
  probes: ProbeResult[];
  balances?: BalanceCheck;
  starter?: StarterCheck;
  stuck?: StuckCharges[];
  errors: { source: Source; message: string }[];
}

/** One org whose balance is not its credits minus its ledger charges, all in micros. */
export interface BalanceMiss { orgId: string; balance: number; credits: number; charged: number; diff: number }
/** The paying orgs checked and the ones off in every read. */
export interface BalanceCheck { orgs: number; off: BalanceMiss[] }
/** One ledgerOutbox or ledgerOutboxRejected document as the stuck check reads it (auto-sns-agent convex/ledger/tables.ts). */
export interface OutboxDoc { rows: { charge_id?: string; charge_usd?: string }[]; batch?: string; status?: number; error?: string; held?: { status: number; error: string } }
/** One env's charge rows its outbox could not land: refused for good, or held for a field the ledger does not know yet. */
export interface StuckCharges { env: Env; rejected: number; held: number; examples: string[] }
/** The house orgs, the shape org/settings:houseOrgs answers in auto-sns-agent. */
export interface HouseOrgs { ids: readonly string[]; prefixes: readonly string[] }
export const isHouse = (house: HouseOrgs, orgId: string): boolean => house.ids.includes(orgId) || house.prefixes.some(prefix => orgId.startsWith(prefix));

/** The day starter_offer_unpaid_orgs starts counting (p410). */
export const STARTER_SINCE = Date.parse("2026-11-20T00:00:00Z");
/** The charge rows of `rejected` (ledgerOutboxRejected) and of the `held` documents of `outbox` (ledgerOutbox), a charge row being one whose
 *  charge_usd is not 0, with up to 3 examples that name the batch and the ledger's answer. */
export function stuckCharges(env: Env, rejected: readonly OutboxDoc[], outbox: readonly OutboxDoc[]): StuckCharges {
  const charges = (doc: OutboxDoc) => doc.rows.filter(row => Number(row.charge_usd ?? 0) !== 0).length;
  const held = outbox.filter(doc => doc.held);
  const example = (what: string, doc: OutboxDoc, answer: { status?: number; error?: string }) =>
    `${what} ${doc.batch ?? "unclaimed"} (${charges(doc)} charge rows, ${answer.status ?? "?"} ${String(answer.error ?? "").slice(0, 60)})`;
  return {
    env,
    rejected: rejected.reduce((sum, doc) => sum + charges(doc), 0),
    held: held.reduce((sum, doc) => sum + charges(doc), 0),
    examples: [...rejected.filter(charges).map(doc => example("refused", doc, doc)), ...held.filter(charges).map(doc => example("held", doc, doc.held!))].slice(0, 3),
  };
}

/** What the starter offer charges and what it credits (STARTER_TOPUP in apps/api-portal topup-selection.ts). */
export const STARTER_PAID_CENTS = 100;
export const STARTER_CREDIT_MICROS = 5_000_000;
/** The adminKey prefix of a grant that pays a missed starter bonus, so a rerun of the grant adds nothing. */
export const STARTER_GRANT_KEY = "starter-bonus-missed-";
/** One apiPortalCredits row, as far as the starter check reads it. */
export interface CreditRow { orgId: string; kind: string; status: string; amountMicros: number; paidCents: number; adminKey?: string; actorUserId?: string; createdAt: number; completedAt?: number }
/** An org that paid $1 while the offer was open: the first such top-up's time and member, and the credit it holds from the offer in micros. */
export interface StarterMiss { orgId: string; at: number; heldMicros: number; actorUserId?: string; email?: string }
/** The $1 payments judged since STARTER_SINCE and the orgs that hold less than $5 from them. */
export interface StarterCheck { payments: number; unpaid: StarterMiss[] }

// ---- pure ----

/** The catalog operation of a request: same method, path matching the catalog path with `{param}` as one segment, fewest params first. */
export function operationMatcher(operations: readonly Operation[]): (method: string, path: string) => Operation | undefined {
  const compiled = operations.map(op => ({ op, params: (op.path.match(/\{/g) ?? []).length,
    pattern: new RegExp(`^${op.path.split(/\{[^}]+\}/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]+")}$`) }))
    .sort((a, b) => a.params - b.params);
  return (method, path) => compiled.find(entry => entry.op.method === method && entry.pattern.test(path))?.op;
}

/**
 * Pairs request intervals [start - lead, start + duration + slack] with row times, one row each: requests in order of their end, each taking
 * the earliest free row at or after the interval's start. That order pairs the most requests possible. Returns the pairs, the unpaired requests and rows.
 */
export function pair<R extends { start: number; durationMs: number }, U extends { createdAt: number }>(requests: readonly R[], rows: readonly U[], slackMs: number, leadMs = 0) {
  const sortedRows = [...rows].sort((a, b) => a.createdAt - b.createdAt);
  const used = new Array<boolean>(sortedRows.length).fill(false);
  const pairs: [R, U][] = [];
  const unpaired: R[] = [];
  for (const request of [...requests].sort((a, b) => (a.start + a.durationMs) - (b.start + b.durationMs))) {
    const end = request.start + request.durationMs + slackMs;
    let low = 0, high = sortedRows.length;
    while (low < high) { const mid = (low + high) >> 1; if (sortedRows[mid]!.createdAt < request.start - leadMs) low = mid + 1; else high = mid; }
    while (low < sortedRows.length && used[low]) low++;
    if (low < sortedRows.length && sortedRows[low]!.createdAt <= end) { used[low] = true; pairs.push([request, sortedRows[low]!]); }
    else unpaired.push(request);
  }
  return { pairs, unpaired, rowsLeft: sortedRows.filter((_, index) => !used[index]) };
}

/** A charge row whose amount is not what its operation's catalog row gives for its units. */
export interface ChargedOff { op: string; row: UsageRow; expected: number }
export interface Reconciled { servedFree: { op: string; line: RequestLine }[]; chargedOnError: { op: string; line: RequestLine; row: UsageRow }[]; chargedOff: ChargedOff[]; paired: number; rows: number; lineless: number }

/**
 * The amounts a charge of `units` may bill for `op`: the call price times units, or for a list read readMicros (operationPrices.ts) at each of
 * its per-1,000 prices, which bills the items returned, at least one, rounded up to a micro.
 */
export const expectedMicros = (op: Operation, units: number): number[] =>
  op.per1000 ? op.per1000.map(price => Math.ceil(Math.max(1, units) * price / 1000)) : [op.costMicros * units];

/** Matches prod request lines to ledger rows per operation over [now - 24 h, now], leaving EDGE_MS at both ends unjudged. */
export function reconcile(operations: readonly Operation[], requests: readonly RequestLine[], ledger: readonly UsageRow[], now: number): Reconciled {
  const from = now - DAY + EDGE_MS, to = now - EDGE_MS;
  const inWindow = (at: number) => at >= from && at <= to;
  const opOf = operationMatcher(operations);
  const byId = new Map(operations.map(op => [op.id, op]));
  const undone = new Set(ledger.filter(row => row.kind === "refund" || row.kind === "void").map(row => row.requestId));
  const lines = new Map<string, RequestLine[]>();
  for (const line of requests) {
    if (line.status === 202) continue;
    const op = opOf(line.method, line.path);
    if (op) lines.set(op.id, [...lines.get(op.id) ?? [], line]);
  }
  const rows = new Map<string, UsageRow[]>();
  for (const row of ledger) if (row.kind === "call") rows.set(row.operation, [...rows.get(row.operation) ?? [], row]);
  const result: Reconciled = { servedFree: [], chargedOnError: [], chargedOff: [], paired: 0, rows: 0, lineless: 0 };
  for (const op of new Set([...lines.keys(), ...rows.keys()])) {
    const all = lines.get(op) ?? [];
    const ok = pair(all.filter(line => line.status >= 200 && line.status < 300), rows.get(op) ?? [], PAIR_SLACK_MS, PAIR_LEAD_MS);
    const failed = pair(all.filter(line => line.status >= 300), ok.rowsLeft, PAIR_SLACK_MS, PAIR_LEAD_MS);
    const catalog = byId.get(op);
    if ((catalog?.costMicros ?? 0) > 0) for (const line of ok.unpaired) if (inWindow(line.start)) result.servedFree.push({ op, line });
    for (const [line, row] of failed.pairs)
      if (row.costMicros > 0 && !undone.has(row.requestId) && inWindow(row.createdAt)) result.chargedOnError.push({ op, line, row });
    const onError = new Set(failed.pairs.map(([, row]) => row));
    for (const row of rows.get(op) ?? []) {
      if (!catalog || onError.has(row) || row.costMicros <= 0 || row.parts !== 1 || undone.has(row.requestId) || !inWindow(row.createdAt)) continue;
      const expected = expectedMicros(catalog, row.units);
      if (!expected.includes(row.costMicros)) result.chargedOff.push({ op, row, expected: expected[0]! });
    }
    result.paired += ok.pairs.filter(([, row]) => inWindow(row.createdAt)).length;
    result.rows += (rows.get(op) ?? []).filter(row => inWindow(row.createdAt)).length;
    result.lineless += failed.rowsLeft.filter(row => inWindow(row.createdAt)).length;
  }
  return result;
}

/** The read groups of operations priced above 0 in `operations`: the reads judged, and the groups with an unbilled read. */
export function unbilledReads(groups: readonly ReadGroup[], operations: readonly Operation[]): { judged: number; unbilled: ReadGroup[] } {
  const priced = new Set(operations.filter(op => op.costMicros > 0).map(op => op.id));
  const judged = groups.filter(group => priced.has(group.operation));
  return { judged: judged.reduce((sum, group) => sum + group.reads, 0), unbilled: judged.filter(group => group.unbilled > 0).sort((a, b) => b.unbilled - a.unbilled) };
}

/** A ClickHouse Decimal sum such as "-12.345678000" as integer micros, exact. */
export const usdMicros = (usd: string): number => {
  const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(usd.trim());
  if (!match) throw new Error(`unreadable charge_usd sum ${usd}`);
  const micros = Number(match[2]) * 1_000_000 + Number((match[3] ?? "").padEnd(9, "0").slice(0, 6));
  return match[1] ? -micros : micros;
};

/** Each non-house org's balance against its completed credits minus its net ledger charges (reconcile.py of p60). Only orgs
 *  rosterFacts lists are judged: a test org's cleanup deletes its Convex rows and the ledger keeps its charges, as for
 *  org_test_promote77_1795649166874 and org_test_funnel_proof_11251507 on 11-28. */
export function reconcileBalances(balances: readonly { orgId: string; balanceMicros: number }[], credits: readonly { orgId: string; status: string; amountMicros: number }[],
  charged: ReadonlyMap<string, number>, house: HouseOrgs): BalanceCheck {
  const balance = new Map<string, number>(), credit = new Map<string, number>();
  for (const row of balances) balance.set(row.orgId, (balance.get(row.orgId) ?? 0) + row.balanceMicros);
  for (const row of credits) if (row.status === "completed") credit.set(row.orgId, (credit.get(row.orgId) ?? 0) + row.amountMicros);
  const orgs = [...balance.keys()].filter(orgId => !isHouse(house, orgId)).sort();
  const off = orgs.map(orgId => {
    const row = { orgId, balance: balance.get(orgId)!, credits: credit.get(orgId) ?? 0, charged: charged.get(orgId) ?? 0 };
    return { ...row, diff: row.balance - (row.credits - row.charged) };
  }).filter(row => row.diff !== 0);
  return { orgs: orgs.length, off };
}

/** Each non-house org's first standard or custom $1 top-up at or after `since` made while it had no completed starter_bonus, when the
 *  org never completed a starter_bonus and that credit plus its STARTER_GRANT_KEY grants stay under STARTER_CREDIT_MICROS. */
export function starterOfferUnpaid(credits: readonly CreditRow[], house: HouseOrgs, since = STARTER_SINCE): StarterCheck {
  const at = (row: CreditRow) => row.completedAt ?? row.createdAt;
  const done = credits.filter(row => row.status === "completed" && !isHouse(house, row.orgId)).sort((a, b) => at(a) - at(b));
  const dollar = done.filter(row => row.paidCents === STARTER_PAID_CENTS && ["starter_bonus", "standard", "custom"].includes(row.kind) && at(row) >= since);
  const unpaid: StarterMiss[] = [];
  for (const orgId of new Set(dollar.filter(row => row.kind !== "starter_bonus").map(row => row.orgId))) {
    const rows = done.filter(row => row.orgId === orgId);
    if (rows.some(row => row.kind === "starter_bonus")) continue;
    const paid = dollar.find(row => row.orgId === orgId)!;
    const granted = rows.filter(row => row.kind === "admin_grant" && row.adminKey?.startsWith(STARTER_GRANT_KEY)).reduce((sum, row) => sum + row.amountMicros, 0);
    const heldMicros = paid.amountMicros + granted;
    if (heldMicros < STARTER_CREDIT_MICROS) unpaid.push({ orgId, at: at(paid), heldMicros, ...paid.actorUserId ? { actorUserId: paid.actorUserId } : {} });
  }
  return { payments: dollar.length, unpaid };
}

/** The orgs off in both reads, with the second read's numbers. */
export const offInBoth = (first: BalanceCheck, second: BalanceCheck): BalanceCheck =>
  ({ orgs: second.orgs, off: second.off.filter(miss => first.off.some(entry => entry.orgId === miss.orgId)) });

/** A tier's price catalog: API_OPERATIONS of operations.ts at the commit that tier serves. */
export interface Catalog { sha: string; operations: Operation[] }

/**
 * The price in micros of a probe's GET path in its tier's catalog. A `/v2/raw/<rest>` path is the `/v1/<rest>` read, as the portal's
 * server/v2/raw.ts routes it. A path with no catalog row throws, so its probe stays unjudged and says why.
 */
export function probePrice(catalog: Catalog, path: string): number {
  const v1 = path.startsWith("/v2/raw/") ? `/v1/${path.slice("/v2/raw/".length)}` : path;
  const op = operationMatcher(catalog.operations)("GET", v1);
  if (!op) throw new Error(`operations.ts at ${catalog.sha.slice(0, 10)} has no GET ${v1} row to price it`);
  return op.costMicros;
}

/**
 * One probe result per part the v2 call asked for. A part answered 200 must cost its operation's price in the tier's catalog, as its /v1 read
 * bills it, and a failed part nothing. A part missing from meta.parts, or one that names no request id, stays unjudged.
 */
export function v2PartResults(env: Env, probe: V2Probe, catalog: Catalog, status: number, parts: readonly V2Part[]): ProbeResult[] {
  const byId = new Map(catalog.operations.map(op => [op.id, op]));
  return probe.query.include.split(",").map((key): ProbeResult => {
    const name = `${probe.name} ${key}`;
    const entry = parts.find(part => part.part === key);
    if (!entry) return { env, probe: name, status, expected: 0, error: `HTTP ${status} with no ${key} entry in meta.parts` };
    const partStatus = Number(entry.status);
    const op = byId.get(String(entry.operation));
    if (!op) return { env, probe: name, status: partStatus, expected: 0, error: `operations.ts at ${catalog.sha.slice(0, 10)} has no ${String(entry.operation)} row to price it` };
    const result: ProbeResult = { env, probe: name, status: partStatus, expected: partStatus === 200 ? op.costMicros : 0 };
    return typeof entry.request_id === "string" ? { ...result, requestId: entry.request_id } : { ...result, error: `part ${key} answered ${partStatus} with no request_id` };
  });
}

/** What a probe answer must cost: its price only for the known-good input answered 2xx, else nothing. */
export const expectedCharge = (probe: Probe, status: number, price: number): number => !probe.empty && status >= 200 && status < 300 ? price : 0;

const counts = <T>(items: readonly T[], key: (item: T) => string): string =>
  [...items.reduce((map, item) => map.set(key(item), (map.get(key(item)) ?? 0) + 1), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} x${count}`).join(", ");

/** The duty's metrics and flags from what the sources returned. */
export function report(data: BillingData, dutyMetrics: readonly DutyMetric[]): PrecheckOutput {
  const at = data.now;
  const flagged: FlaggedSlice[] = [];
  const metrics: Record<string, number> = {};
  const lastEventAt: Record<string, number> = {};
  const unmeasured = new Set<string>();
  const sourceError = (source: Source, message: string) => {
    for (const key of FEEDS[source]) unmeasured.add(key);
    flagged.push({ at, kind: "source_error", excerpt: `${source}: ${message}`.slice(0, 300) });
  };
  for (const error of data.errors) sourceError(error.source, error.message);

  if (data.operations && data.requests && data.ledger) {
    const result = reconcile(data.operations, data.requests, data.ledger, at);
    const share = result.rows ? result.paired / result.rows : 1;
    if (share < MIN_PAIRED_SHARE) sourceError("prod requests", `only ${result.paired} of ${result.rows} prod ledger rows paired with a drained request line (${Math.round(share * 1000) / 10}%), so the api-portal drain into otel_logs lost lines`);
    else {
      metrics.billing_mismatches_24h = result.servedFree.length + result.chargedOnError.length + result.chargedOff.length;
      if (metrics.billing_mismatches_24h) lastEventAt.billing_mismatches_24h = Math.max(...result.servedFree.map(entry => entry.line.start), ...result.chargedOnError.map(entry => entry.row.createdAt), ...result.chargedOff.map(entry => entry.row.createdAt));
      if (result.servedFree.length) flagged.push({ at, kind: "served_free", excerpt: `${result.servedFree.length} prod 2xx answers of priced operations have no ledger charge at prod's ${data.sha?.slice(0, 10) ?? "deployed commit"}: ${counts(result.servedFree, entry => entry.op)}; e.g. ${result.servedFree.slice(0, 3).map(entry => `${entry.line.rid} ${entry.line.path} ${utc(entry.line.start)}`).join(", ")}`.slice(0, 300) });
      if (result.chargedOff.length) flagged.push({ at, kind: "charged_off_price", excerpt: `${result.chargedOff.length} prod charges bill another amount than operations.ts gives at prod's ${data.sha?.slice(0, 10) ?? "deployed commit"}: ${counts(result.chargedOff, entry => `${entry.op} billed ${entry.row.costMicros} for ${entry.row.units} ${entry.row.unitKind} where ${entry.expected} is the price`)}; e.g. ${result.chargedOff.slice(0, 2).map(entry => `${entry.row.requestId} ${utc(entry.row.createdAt)}`).join(", ")}`.slice(0, 300) });
      if (result.chargedOnError.length) flagged.push({ at, kind: "charged_on_error", excerpt: `${result.chargedOnError.length} prod charges pair only with an error answer: ${counts(result.chargedOnError, entry => `${entry.op} ${entry.line.status}`)}; e.g. ${result.chargedOnError.slice(0, 3).map(entry => `${entry.row.requestId} ${entry.row.costMicros} micros ${utc(entry.row.createdAt)}`).join(", ")}`.slice(0, 300) });
    }
  }

  const reads = data.reads && data.operations ? unbilledReads(data.reads, data.operations) : undefined;
  if (reads) {
    metrics.unbilled_reads_24h = reads.unbilled.reduce((sum, group) => sum + group.unbilled, 0);
    if (metrics.unbilled_reads_24h) lastEventAt.unbilled_reads_24h = Math.max(...reads.unbilled.map(group => group.lastAt));
    if (reads.unbilled.length)
      flagged.push({ at, kind: "unbilled_read", excerpt: `${metrics.unbilled_reads_24h} prod reads of priced operations were served with no data_api_call row at prod's ${data.sha?.slice(0, 10) ?? "deployed commit"}: ${reads.unbilled.map(group => `${group.operation} x${group.unbilled}`).join(", ")}; e.g. ${reads.unbilled.flatMap(group => group.examples).slice(0, 3).join(", ")}`.slice(0, 300) });
  }

  const judged = data.probes.filter(result => result.charged !== undefined);
  const misses = judged.filter(result => result.charged !== result.expected);
  if (!unmeasured.has("empty_charged_probe") && judged.length) metrics.empty_charged_probe = misses.length;
  for (const miss of misses) flagged.push({ at, kind: "probe_charge", excerpt: `${miss.env} ${miss.probe} answered ${miss.status} and was charged ${miss.charged} micros where ${miss.expected} is right (request ${miss.requestId})` });
  for (const result of data.probes.filter(entry => entry.charged === undefined))
    flagged.push({ at, kind: "probe_unjudged", excerpt: `${result.env} ${result.probe}: ${result.error ?? "no request id or ledger row read"}`.slice(0, 300) });

  if (data.balances) {
    metrics.balance_mismatch_orgs = data.balances.off.length;
    for (const miss of data.balances.off)
      flagged.push({ at, kind: "balance_mismatch", excerpt: `${miss.orgId} holds ${miss.balance} micros where completed credits ${miss.credits} minus ledger charges ${miss.charged} leave ${miss.credits - miss.charged}, off by ${miss.diff}` });
  }

  if (data.starter) {
    metrics.starter_offer_unpaid_orgs = data.starter.unpaid.length;
    for (const miss of data.starter.unpaid)
      flagged.push({ at, kind: "starter_offer_unpaid", excerpt: `${miss.orgId} (${miss.email ?? "no member email"}) paid $1 at ${utc(miss.at)} while the Pay $1, get $5 offer was open and holds ${miss.heldMicros} micros from it; grant the rest with apiPortal/adminLedger:grantCredit and adminKey ${STARTER_GRANT_KEY}${miss.orgId}`.slice(0, 300) });
  }

  if (data.stuck && !unmeasured.has("ledger_charge_rows_stuck")) {
    metrics.ledger_charge_rows_stuck = data.stuck.reduce((sum, env) => sum + env.rejected + env.held, 0);
    for (const env of data.stuck) if (env.rejected + env.held)
      flagged.push({ at, kind: "ledger_charge_stuck", excerpt: `${env.env}: ${env.rejected} charge rows refused (resend: convex-run ledger/outbox:resendRejected), ${env.held} held for an unknown field; ${env.examples.join("; ")}`.slice(0, 300) });
  }
  const replaced = settle(dutyMetrics, metrics, unmeasured);
  if (replaced.length) flagged.push(unmeasuredFlag(replaced, at));
  for (const key of unmeasured) delete lastEventAt[key];
  const n: Record<string, number> = {};
  if ("billing_mismatches_24h" in metrics) n.billing_mismatches_24h = data.requests?.length ?? 0;
  if ("unbilled_reads_24h" in metrics) n.unbilled_reads_24h = reads?.judged ?? 0;
  if ("empty_charged_probe" in metrics) n.empty_charged_probe = judged.length;
  if ("balance_mismatch_orgs" in metrics) n.balance_mismatch_orgs = data.balances?.orgs ?? 0;
  if ("starter_offer_unpaid_orgs" in metrics) n.starter_offer_unpaid_orgs = data.starter?.payments ?? 0;
  return { metrics, flagged, n, ...Object.keys(lastEventAt).length ? { lastEventAt } : {} };
}

/** The duty card's lights, headline first. A count whose source failed holds missValue() and reads amber "not measured", as one over 0 things does. */
export function billingLights({ metrics, n = {}, flagged = [] }: PrecheckOutput) {
  const counts = typeof n === "number" ? {} : n;
  const one = (label: string, key: string) => light(label, metrics[key] === UNMEASURED ? undefined : metrics[key], "<=", 0, "", counts[key]);
  const probes = one("probe calls charged wrong", "empty_charged_probe");
  // A probe the run could not judge is no probe that passed: on 11-29 the 4 staging probes had no price to judge against and the count read 0 of 4.
  const unjudged = flagged.filter(flag => flag.kind === "probe_unjudged").length;
  return [
    one("prod calls charged wrong, last 24 h", "billing_mismatches_24h"),
    one("prod reads served with no charge row, last 24 h", "unbilled_reads_24h"),
    probes.color === "green" && unjudged ? { ...probes, value: `0 of ${counts.empty_charged_probe} judged, ${unjudged} not judged`, color: "amber" as const } : probes,
    one("prod orgs with a wrong balance", "balance_mismatch_orgs"),
    one("prod orgs that paid $1 for $5 and hold less than $5", "starter_offer_unpaid_orgs"),
    one("charge rows the ledger outbox could not land, prod and staging", "ledger_charge_rows_stuck"),
  ];
}

// ---- I/O ----

const sh = (command: string, cwd: string, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
  execFile("/bin/sh", ["-c", command], { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, signal }, (error, stdout, stderr) =>
    error ? reject(new Error(`${error.message.split("\n")[0]} ${String(stderr).trim().slice(-200)}`)) : resolve(stdout));
});
const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() ?? "";

interface EnvFile { urls: { apiPortal: string; convex: string }; keySources: Record<string, { cmd: string }> }
const envFile = async (name: Env): Promise<EnvFile> => JSON.parse(await readFile(join(REPO, `apps/specs/envs/${name}.json`), "utf8")) as EnvFile;
/** An admin query client on an env's Convex backend, the one its VITE_CONVEX_URL row names (convex-admin.ts). */
export const convexAdmin = async (env: Env, signal: AbortSignal, fetcher: typeof fetch = fetch, read: EnvRead = readEnvRow) =>
  adminQuery(await convexBackend(env === "prod" ? "production" : "staging", fetcher, read, signal), fetcher, signal);

export type SqlRead = (sql: string) => Promise<Record<string, unknown>[]>;
/** A read on one tier's ClickHouse, which holds the ledger table. */
export const ledgerOf = (env: Env, query: DsQuery): SqlRead => sql => sqlRows(query, LEDGER_DS[env], sql);

const LEDGER_TABLE = "product.usage_events";
const CALLS = "action = 'data_api_call'";
const quote = (value: string) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
/** Data API charges at or after `since`, one row per charge_id and row kind (a multi-part charge has event ids `<requestId>|<unitKind>`). */
export const CHARGES_SQL = (since: number) => `SELECT charge_id, any(route) AS operation, toInt64(sum(charge_usd) * 1000000) AS micros,
 toInt64(sum(units)) AS units, any(unit_kind) AS unit_kind, count() AS parts, min(toUnixTimestamp64Milli(ts)) AS created, multiIf(kind = 'refund', 'refund', startsWith(charge_id, 'crawl-job:'), 'crawlJob',
 sum(charge_usd) = 0 AND any(http_status) = 503, 'void', 'call') AS role
FROM ${LEDGER_TABLE} WHERE ${CALLS} AND ts >= fromUnixTimestamp64Milli(${since}) GROUP BY charge_id, kind`;
/** What each request id paid net at or after `since`: its charge rows plus the refunds that name it. */
export const PROBE_CHARGES_SQL = (since: number, requestIds: readonly string[]) => `SELECT charge_id, toInt64(sum(charge_usd) * 1000000) AS micros
FROM ${LEDGER_TABLE} WHERE ${CALLS} AND ts >= fromUnixTimestamp64Milli(${since}) AND charge_id IN (${requestIds.map(quote).join(", ")}) GROUP BY charge_id`;

export const usageRow = (row: Record<string, unknown>): UsageRow => ({
  requestId: String(row.charge_id), operation: String(row.operation), costMicros: Number(row.micros), createdAt: Number(row.created), kind: row.role as UsageRow["kind"],
  units: Number(row.units), unitKind: String(row.unit_kind), parts: Number(row.parts),
});

async function chargesSince(ledger: SqlRead, since: number): Promise<UsageRow[]> {
  return (await ledger(CHARGES_SQL(since))).map(usageRow);
}

// measured: on 2026-11-24 at 01:55Z, 30 reads 0.5 s apart found the staging and prod outboxes empty each time, and the 01:38Z run found
// its prod probe charge at its first ledger read, so a wait is rare and each 1 s step costs one tableData read.
const OUTBOX_POLL_MS = 1_000;
/**
 * Waits until the env's Convex ledgerOutbox holds no row created before `before`. The outbox deletes a row only after the crawler's
 * synchronous ClickHouse insert answered, so then every charge written before `before` is in the ledger.
 */
async function outboxSent(query: (path: string, args: unknown) => Promise<unknown>, before: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    // A held row waits for a crawler that knows its field, so it is no send in flight; ledger_charge_rows_stuck counts it instead.
    const oldest = (await tableRows<{ _creationTime: number; held?: unknown }>(query, "ledgerOutbox")).find(row => !row.held);
    if (!oldest || oldest._creationTime >= before) return;
    await sleep(OUTBOX_POLL_MS, undefined, { signal });
  }
}

/** Net Data API charges per prod org written before `before`, as ClickHouse Decimal strings. */
export const NET_BY_ORG_SQL = (before: number) => `SELECT org_id, toString(sum(charge_usd)) AS net FROM ${LEDGER_TABLE}
WHERE ${CALLS} AND env = 'production' AND ts < fromUnixTimestamp64Milli(${before}) GROUP BY org_id`;

type AdminRead = (path: string, args: unknown) => Promise<unknown>;
async function tableRows<T>(query: AdminRead, table: string): Promise<T[]> {
  const rows: T[] = [];
  for (let cursor: string | null = null; ;) {
    const page = await query("_system/cli/tableData", { table, order: "asc", paginationOpts: { numItems: 1000, cursor } }) as { page: T[]; isDone: boolean; continueCursor: string };
    rows.push(...page.page);
    if (page.isDone) return rows;
    cursor = page.continueCursor;
  }
}

/**
 * One read of prod balances and credits, then the ledger's charges written before the read ended, once the outbox sent them. The balance
 * comes from rosterFacts, because after the billing split the balanceMicros of apiPortalBalances rows is no longer kept.
 */
async function balanceRead(query: AdminRead, ledger: SqlRead, house: HouseOrgs, signal: AbortSignal): Promise<BalanceCheck> {
  const [roster, credits] = await Promise.all([
    query("apiPortal/adminOrg:rosterFacts", {}) as Promise<{ orgs: { orgId: string; balanceMicros: number }[] }>,
    tableRows<{ orgId: string; status: string; amountMicros: number }>(query, "apiPortalCredits"),
  ]);
  const balances = roster.orgs;
  const readAt = Date.now();
  await outboxSent(query, readAt, signal);
  const charged = new Map((await ledger(NET_BY_ORG_SQL(readAt))).map(row => [String(row.org_id), usdMicros(String(row.net))]));
  return reconcileBalances(balances, credits, charged, house);
}

export const HOUSE_ORGS_SQL = "SELECT value, kind FROM product.house_orgs FINAL";
/** The house orgs from a ledger read of product.house_orgs, which throws on an empty table, because then every house org reads as paying. */
export async function houseOrgs(ledger: SqlRead): Promise<HouseOrgs> {
  const rows = await ledger(HOUSE_ORGS_SQL);
  if (!rows.length) throw new Error("product.house_orgs is empty, so no house org can be left out of balance_mismatch_orgs");
  const of = (kind: string) => rows.filter(row => row.kind === kind).map(row => String(row.value));
  return { ids: of("id"), prefixes: of("prefix") };
}

async function prodBalances(ledger: SqlRead, houseRead: Promise<HouseOrgs>, signal: AbortSignal): Promise<BalanceCheck> {
  const query = await convexAdmin("prod", signal);
  const house = await houseRead;
  const first = await balanceRead(query, ledger, house, signal);
  return first.off.length ? offInBoth(first, await balanceRead(query, ledger, house, signal)) : first;
}

/** One env's charge rows its ledger outbox could not land, from its ledgerOutboxRejected and ledgerOutbox tables, which hold only rows not yet
 *  in the ledger and were empty on both envs at 04:00Z on 12-06. */
async function outboxStuck(env: Env, signal: AbortSignal): Promise<StuckCharges> {
  const query = await convexAdmin(env, signal);
  const [rejected, outbox] = await Promise.all([tableRows<OutboxDoc>(query, "ledgerOutboxRejected"), tableRows<OutboxDoc>(query, "ledgerOutbox")]);
  return stuckCharges(env, rejected, outbox);
}

/** The starter check on prod's apiPortalCredits, with the email of each flagged org's paying member from orgMembers. */
async function prodStarterOffer(houseRead: Promise<HouseOrgs>, signal: AbortSignal): Promise<StarterCheck> {
  const query = await convexAdmin("prod", signal);
  const check = starterOfferUnpaid(await tableRows<CreditRow>(query, "apiPortalCredits"), await houseRead);
  if (!check.unpaid.length) return check;
  // actorUserId is the token identifier, such as https://clerk.virev.ai|user_3Mzrm..., and orgMembers keys the bare Clerk user id.
  const members = await tableRows<{ orgId: string; clerkUserId: string; email?: string }>(query, "orgMembers");
  const email = (miss: StarterMiss) => (members.find(row => row.orgId === miss.orgId && row.clerkUserId === miss.actorUserId?.split("|").at(-1)) ?? members.find(row => row.orgId === miss.orgId && row.email))?.email;
  return { ...check, unpaid: check.unpaid.map(miss => { const address = email(miss); return address ? { ...miss, email: address } : miss; }) };
}

/** The commit of the newest READY api-portal production deployment (vercelApi in auto-sns-agent scripts/repo/env/vercel-blobs.mjs). */
async function prodSha(): Promise<string> {
  const vercel = await import(pathToFileURL(join(REPO, "scripts/repo/env/vercel-blobs.mjs")).href) as {
    vercelApi: (path: string, options: { query: Record<string, string> }) => Promise<{ deployments?: { meta?: { githubCommitSha?: string } }[] }>;
    TEAM_ID: string; APPS: Record<string, { projectId: string }>;
  };
  const answer = await vercel.vercelApi("/v6/deployments", { query: { projectId: vercel.APPS["api-portal"]!.projectId, teamId: vercel.TEAM_ID, target: "production", state: "READY", limit: "1" } });
  const commit = answer.deployments?.[0]?.meta?.githubCommitSha;
  if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("the newest READY api-portal production deployment names no commit");
  return commit;
}

/**
 * `source` with each `@convex/<path>` import pointed at a temp copy of that convex file at `sha` (operations.ts reads its prices from
 * convex/apiPortal/operationPrices.ts since f5adac8742). `from` is the convex path of `source` when it is a convex file, so its relative
 * imports resolve too: operationPrices.ts imports './pageItems.json' since auto-sns-agent 3d052840ae (12-03).
 */
export async function inlineConvexImports(source: string, sha: string, dir: string, signal: AbortSignal, from?: string): Promise<string> {
  const targets = new Map<string, string>();
  for (const spec of new Set([...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]!))) {
    const relative = spec.startsWith(".") && from !== undefined;
    if (!spec.startsWith("@convex/") && !relative) continue;
    const rel = relative ? posix.join(posix.dirname(from), spec) : spec.slice("@convex/".length);
    const path = /\.(ts|json)$/.test(rel) ? rel : `${rel}.ts`;
    const copy = join(dir, "convex", path.replaceAll("/", "__"));
    const text = await sh(`git show ${sha}:convex/${path}`, REPO, signal);
    await writeFile(copy, path.endsWith(".json") ? text : await inlineConvexImports(text, sha, dir, signal, path));
    targets.set(spec, pathToFileURL(copy).href);
  }
  return source.replace(/(from\s+['"])([^'"]+)(['"])/g, (whole, open: string, spec: string, close: string) =>
    targets.has(spec) ? `${open}${targets.get(spec)}${close}` : whole);
}

/** The commit staging-api.virev.ai serves, from the `revision` its GET /health names (the staging land sha its image was built from). */
async function stagingSha(signal: AbortSignal): Promise<string> {
  const answer = await fetch(`${(await envFile("staging")).urls.apiPortal}/health`, { signal });
  const revision = answer.ok ? ((await answer.json()) as { revision?: unknown }).revision : undefined;
  if (typeof revision !== "string" || !/^[0-9a-f]{40}$/.test(revision)) throw new Error(`staging api-portal /health gave HTTP ${answer.status} with no 40-hex revision`);
  return revision;
}

/** The price module operations.ts imports, as far as `catalogAt` reads it. Each export is missing at a commit before list reads had per-1,000 prices. */
interface PriceModule {
  listPer1000?: (id: string) => number | undefined; v2ListPer1000?: (id: string) => number | undefined; WATCH_PAGE_MICROS?: number; PRICE_ITEMS?: number;
}

/**
 * `operations` with `per1000` set on each list read the price module prices per 1,000 items: its /v1 price, its v2 price, and a watch page per
 * item, which a YouTube listing with extras bills (live-ops.ts ItemReads). The last also lets a list read billed exactly a watch page an item pass.
 */
export function withListPrices(operations: readonly Operation[], prices: PriceModule): Operation[] {
  const { listPer1000, v2ListPer1000, WATCH_PAGE_MICROS, PRICE_ITEMS } = prices;
  if (!listPer1000) return [...operations];
  return operations.map(op => {
    const per1000 = listPer1000(op.id);
    if (per1000 === undefined) return op;
    const all = [per1000, v2ListPer1000?.(op.id), WATCH_PAGE_MICROS !== undefined && PRICE_ITEMS !== undefined ? WATCH_PAGE_MICROS * PRICE_ITEMS : undefined];
    return { ...op, per1000: [...new Set(all.filter((price): price is number => price !== undefined))] };
  });
}

/** An API_OPERATIONS entry: `costMicros` before staging's 46c994aab9, then `price` (micros a call, or a list read's ListPrice) and `callMicros`. */
export type CatalogRow = Omit<Operation, "costMicros"> & { costMicros?: number; price?: number | { per1000: number }; callMicros?: number };

/** A catalog row with its call price in `costMicros` in either shape; a list read's per-1,000 prices come from withListPrices. */
export function catalogOperation(row: CatalogRow): Operation {
  const { price, callMicros, costMicros, ...rest } = row;
  const call = costMicros ?? (typeof price === "number" ? price : callMicros);
  if (call === undefined) throw new Error(`catalog row ${row.id} names no costMicros, price or callMicros`);
  return { ...rest, costMicros: call };
}

/** API_OPERATIONS from operations.ts at `sha`, imported from a temp copy, with the list prices of its convex/apiPortal/operationPrices.ts. */
async function catalogAt(sha: string, signal: AbortSignal): Promise<Operation[]> {
  const source = await sh(`git cat-file -e ${sha}^{commit} 2>/dev/null || git fetch --quiet origin main staging; git show ${sha}:${OPERATIONS}`, REPO, signal);
  const dir = await mkdtemp(join(tmpdir(), "portal-billing-"));
  try {
    const file = join(dir, "operations.ts");
    await mkdir(join(dir, "convex"));
    await writeFile(file, await inlineConvexImports(source, sha, dir, signal));
    const mod = await import(pathToFileURL(file).href) as { API_OPERATIONS?: Record<string, CatalogRow> };
    const operations = Object.values(mod.API_OPERATIONS ?? {}).map(catalogOperation);
    if (!operations.length) throw new Error(`${OPERATIONS} at ${sha.slice(0, 10)} has no API_OPERATIONS`);
    const pricesFile = join(dir, "convex", "apiPortal__operationPrices.ts");
    const prices: PriceModule = existsSync(pricesFile) ? await import(pathToFileURL(pricesFile).href) as PriceModule : {};
    return withListPrices(operations, prices);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PROD_LOGS = "ServiceName = 'api-portal' AND ResourceAttributes['deployment.environment.name'] = 'production'";
/**
 * One row per prod /v1 request from the START line the Vercel drain writes, over the window plus EDGE_MS before it. Its start is the
 * earlier of the proxy timestamp and the arrival time in the request id (`<region>-<ms>-<hash>`): on 12-05 21:02Z 27 lines named a proxy
 * timestamp up to 17.8 s after arrival, near their end, so 4 charged reads (hnzph-1796504594403-2870d7234840) read as served free.
 */
export const REQUESTS_SQL = (now: number) => `SELECT LogAttributes['vercel.requestId'] AS rid, any(LogAttributes['vercel.proxy.method']) AS method,
 any(splitByChar('?', LogAttributes['vercel.proxy.path'])[1]) AS path, any(LogAttributes['vercel.statusCode']) AS status,
 least(toInt64OrZero(any(LogAttributes['vercel.proxy.timestamp'])), if(toInt64OrZero(splitByChar('-', rid)[2]) > 0, toInt64OrZero(splitByChar('-', rid)[2]), toInt64OrZero(any(LogAttributes['vercel.proxy.timestamp'])))) AS start,
 max(toInt64OrZero(extract(Body, 'Duration: (\\\\d+) ms'))) AS duration
FROM otel_logs WHERE Timestamp >= fromUnixTimestamp64Milli(${now - DAY - EDGE_MS}) AND ${PROD_LOGS}
 AND LogAttributes['vercel.source'] = 'lambda' AND LogAttributes['vercel.type'] = 'stdout' AND Body LIKE 'START RequestId%' AND LogAttributes['vercel.path'] LIKE '/v1/%'
GROUP BY rid`;
/**
 * Prod crawl reads the gateway served in [now - DAY + EDGE_MS, now - EDGE_MS], grouped by operation, each marked unbilled when its charge_id
 * has no data_api_call row in [now - DAY - 2 * EDGE_MS, now]. The gateway posts the charge after the answer, so the wider charge window holds it.
 * A read whose caller hung up first is not unbilled: the gateway wrote its 499 client_closed row and sent no data, so $0 is right. On 11-30
 * req_12a4ab2e8c41d41add34a3db54a2a5fe (youtube.channel_shorts) closed at 11:33:51Z and its read ended 200 at 11:34:02Z. In the 7 days to
 * 11-30, client_closed was the only gateway row on a 2xx read with no charge (13 reads).
 */
export const UNBILLED_SQL = (now: number) => {
  const chargeWindow = `env = 'production' AND ts >= fromUnixTimestamp64Milli(${now - DAY - 2 * EDGE_MS}) AND ts <= fromUnixTimestamp64Milli(${now})`;
  return `SELECT operation, count() AS reads, countIf(free) AS unbilled, toUnixTimestamp64Milli(maxIf(ts, free)) AS last,
 arrayStringConcat(groupArrayIf(3)(charge_id, free), ' ') AS examples FROM
(SELECT operation, ts, charge_id, charge_id NOT IN (SELECT charge_id FROM ${LEDGER_TABLE} WHERE ${CALLS} AND ${chargeWindow})
  AND charge_id NOT IN (SELECT charge_id FROM ${LEDGER_TABLE} WHERE producer = 'api-portal' AND action = 'data_api_request'
  AND error_code = 'client_closed' AND ${chargeWindow}) AS free
 FROM ${LEDGER_TABLE} WHERE action = 'crawl_read' AND env = 'production' AND surface = 'machine:api' AND http_status < 400 AND charge_id != ''
 AND ts >= fromUnixTimestamp64Milli(${now - DAY + EDGE_MS}) AND ts <= fromUnixTimestamp64Milli(${now - EDGE_MS}))
GROUP BY operation`;
};

export const readGroup = (row: Record<string, unknown>): ReadGroup => ({
  operation: String(row.operation), reads: Number(row.reads), unbilled: Number(row.unbilled), lastAt: Number(row.last), examples: String(row.examples ?? "").split(" ").filter(Boolean),
});

/**
 * Calls the probes on one env and reads that env's ledger for each answer's request_id, once the env's outbox sent every charge they wrote.
 * Each probe is priced from `catalog`, the env's own operations.ts at the commit it serves. Until 11-30 the price came from the env's openapi
 * x-dashboard-cost, and staging's v2 document lists the reads only under /v2/raw, so all 4 staging probes went unjudged.
 */
async function probeEnv(env: Env, key: string, query: (path: string, args: unknown) => Promise<unknown>, ledger: SqlRead, catalog: Promise<Catalog>, signal: AbortSignal,
  v2: readonly V2Probe[] = []): Promise<ProbeResult[]> {
  const file = await envFile(env);
  const prices = await catalog.catch((error: unknown) => new Error(`${env} price catalog: ${error instanceof Error ? error.message : String(error)}`));
  const started = Date.now();
  const v2Results = Promise.all(v2.map(async (probe): Promise<ProbeResult[]> => {
    const url = new URL(file.urls.apiPortal + probe.path);
    for (const [name, value] of Object.entries(probe.query)) url.searchParams.set(name, value);
    try {
      if (prices instanceof Error) throw prices;
      const response = await fetch(url, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_DEADLINE_MS)]) });
      const body = await response.json().catch(() => null) as { meta?: { parts?: V2Part[] } } | null;
      return v2PartResults(env, probe, prices, response.status, body?.meta?.parts ?? []);
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return [{ env, probe: probe.name, status: 0, expected: 0, error: timedOut ? `no answer in ${PROBE_DEADLINE_MS / 1000} s` : error instanceof Error ? error.message : String(error) }];
    }
  })).then(lists => lists.flat());
  const v1Results = Promise.all(PROBES.map(async (probe): Promise<ProbeResult> => {
    const url = new URL(file.urls.apiPortal + probe.path);
    for (const [name, value] of Object.entries(probe.query)) url.searchParams.set(name, value);
    try {
      if (prices instanceof Error) throw prices;
      const price = probePrice(prices, probe.path);
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_DEADLINE_MS)]);
      const response = await fetch(url, { headers: { authorization: `Bearer ${key}` }, signal: probeSignal });
      const body = await response.json().catch(() => null) as { meta?: { request_id?: string }; error?: { request_id?: string } } | null;
      const requestId = body?.meta?.request_id ?? body?.error?.request_id;
      const result: ProbeResult = { env, probe: probe.name, status: response.status, expected: expectedCharge(probe, response.status, price) };
      return requestId ? { ...result, requestId } : { ...result, error: `HTTP ${response.status} with no request_id` };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { env, probe: probe.name, status: 0, expected: 0, error: timedOut ? `no answer in ${PROBE_DEADLINE_MS / 1000} s` : error instanceof Error ? error.message : String(error) };
    }
  }));
  const results = [...await v1Results, ...await v2Results];
  const ids = results.flatMap(result => result.requestId === undefined ? [] : [result.requestId]);
  if (!ids.length) return results;
  await outboxSent(query, Date.now(), signal);
  const paid = new Map((await ledger(PROBE_CHARGES_SQL(started - MINUTE, ids))).map(row => [String(row.charge_id), Number(row.micros)]));
  return results.map(result => result.requestId === undefined ? result : { ...result, charged: paid.get(result.requestId) ?? 0 });
}

/** Staging probes run under a throwaway org seeded through the staging Convex test routes, deleted again at the end. */
async function stagingProbes(ledger: SqlRead, catalog: Promise<Catalog>, signal: AbortSignal): Promise<ProbeResult[]> {
  const file = await envFile("staging");
  const secret = lastLine(await sh(file.keySources.CONVEX_WEBHOOK_SECRET!.cmd, REPO, signal));
  if (!secret) throw new Error("the staging CONVEX_WEBHOOK_SECRET is empty");
  const query = await convexAdmin("staging", signal);
  const key = `kb_live_${randomBytes(16).toString("hex")}`;
  const orgId = `org_duty_billing_${Date.now()}`;
  const post = (path: string, body: object) => fetch(`${file.urls.convex}${path}`, { method: "POST", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, secret }) });
  const seeded = await post("/api/test/seed", { keyHash: createHash("sha256").update(key).digest("hex"), keyPrefix: key.slice(0, 16), name: "portal billing duty", orgId,
    actorUserId: "duty|portal-billing", balanceMicros: 1_000_000 });
  if (!seeded.ok) throw new Error(`staging /api/test/seed gave HTTP ${seeded.status}: ${(await seeded.text()).slice(0, 160)}`);
  const keyId = ((await seeded.json()) as { keyId?: string }).keyId;
  try {
    return await probeEnv("staging", key, query, ledger, catalog, signal, [V2_CREATOR_PROBE]);
  } finally {
    if (keyId) await post("/api/test/revoke-key", { keyId }).catch(() => undefined);
    // A cleanup that fails throws here, so "staging probes" becomes a source error naming the org and its metrics are unmeasured, never a pass.
    await checkCleanup(post("/api/test/cleanup", { orgId }), orgId);
  }
}

async function prodProbes(ledger: SqlRead, catalog: Promise<Catalog>, signal: AbortSignal): Promise<ProbeResult[]> {
  const key = process.env.VIREV_API_KEY_PROD || lastLine(await sh("cd apps/api-portal && npx --no-install dotenvx get VIREV_API_KEY_PROD -f .env", REPO, signal));
  if (!key.startsWith("kb_live_")) throw new Error("VIREV_API_KEY_PROD from apps/api-portal/.env is not a kb_live_ key");
  return probeEnv("prod", key, await convexAdmin("prod", signal), ledger, catalog, signal);
}

async function measure(now: number, signal: AbortSignal): Promise<BillingData> {
  const data: BillingData = { now, probes: [], errors: [] };
  const step = async <T>(source: Source, run: () => Promise<T>): Promise<T | undefined> => {
    try { return await run(); } catch (error) { data.errors.push({ source, message: error instanceof Error ? error.message : String(error) }); return undefined; }
  };
  const grafana = readGrafanaAuth().then(auth => grafanaClient(fetch, auth, now, signal));
  const clickhouse = step("prod requests", async () => {
    const query = await grafana;
    return async (rawSql: string) => frameRows(await query({ datasource: CLICKHOUSE, rawSql, format: 1, queryType: "sql" }));
  });
  const prodLedger = grafana.then(query => ledgerOf("prod", query));
  const prodHouse = prodLedger.then(houseOrgs);
  prodHouse.catch(() => undefined);
  const catalogOf = async (sha: Promise<string>): Promise<Catalog> => { const commit = await sha; return { sha: commit, operations: await catalogAt(commit, signal) }; };
  const prodCatalog = catalogOf(prodSha().then(sha => (data.sha = sha)));
  const stagingCatalog = catalogOf(stagingSha(signal));
  // Each catalog is awaited by a source that reports its failure, but a staging seed that fails first never awaits stagingCatalog.
  for (const catalog of [prodCatalog, stagingCatalog]) catalog.catch(() => undefined);
  const [operations, requests, ledger, reads, staging, prod, balances, starter, prodStuck, stagingStuck] = await Promise.all([
    step("prod catalog", async () => (await prodCatalog).operations),
    clickhouse.then(read => read && step("prod requests", async () => (await read(REQUESTS_SQL(now))).map((row): RequestLine => ({
      rid: String(row.rid), method: String(row.method), path: String(row.path), status: Number(row.status), start: Number(row.start), durationMs: Number(row.duration) || 0,
    })).filter(line => Number.isFinite(line.start) && line.status > 0))),
    step("prod ledger", async () => chargesSince(await prodLedger, now - DAY - EDGE_MS)),
    step("prod reads", async () => (await (await prodLedger)(UNBILLED_SQL(now))).map(readGroup)),
    step("staging probes", async () => stagingProbes(ledgerOf("staging", await grafana), stagingCatalog, signal)),
    step("prod probes", async () => prodProbes(await prodLedger, prodCatalog, signal)),
    step("prod balances", async () => prodBalances(await prodLedger, prodHouse, signal)),
    step("prod starter offer", async () => prodStarterOffer(prodHouse, signal)),
    step("prod outbox", async () => outboxStuck("prod", signal)),
    step("staging outbox", async () => outboxStuck("staging", signal)),
  ]);
  if (prodStuck && stagingStuck) data.stuck = [prodStuck, stagingStuck];
  if (balances) data.balances = balances;
  if (starter) data.starter = starter;
  if (operations) data.operations = operations;
  if (requests) {
    if (!requests.length) data.errors.push({ source: "prod requests", message: "otel_logs holds no api-portal /v1 request line for the last 24 h" });
    else data.requests = requests;
  }
  if (ledger) data.ledger = ledger;
  if (reads) data.reads = reads;
  data.probes = [...staging ?? [], ...prod ?? []];
  return data;
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("portal-billing: OUTPUT_FILE is not set\n"); process.exit(2); }
  const now = Date.now();
  const result = report(await measure(now, AbortSignal.timeout(SOURCE_DEADLINE_MS)), METRICS);
  await writeFile(output, JSON.stringify({ lights: billingLights(result), ...result }, null, 2) + "\n");
  process.stdout.write(`portal-billing: ${Object.entries(result.metrics).map(([key, value]) => `${key}=${value}`).join(" ")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
