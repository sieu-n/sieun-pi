// Guards the Portal billing duty (d8 of API portal). On 2026-10-18 prod's intelligence.profile served bundles with no charge (0982ee03ca),
// and prod charged $0.0005 for a missing Hacker News user and a zero-hit search (a07e3b3337). Since the billing split (owner,
// #dev-api-portal p73) the gateway posts each charge row after the answer, so a read served with no charge row is counted too.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DutyMetric } from "../src/shared/chat-duties.ts";
import { type BillingData, catalogOperation, convexAdmin, houseOrgs, HOUSE_ORGS_SQL, type Operation, type ReadGroup, type RequestLine, type UsageRow, expectedCharge, offInBoth, withListPrices, PAIR_LEAD_MS, PROBES, probePrice, reconcile, reconcileBalances, report, starterOfferUnpaid, STARTER_SINCE, stuckCharges, usdMicros, V2_CREATOR_PROBE, v2PartResults } from "../scripts/duties/portal-billing.ts";

const NOW = Date.parse("2026-10-19T16:00:00Z");
const AT = NOW - 6 * 3_600_000;
const OPERATIONS: Operation[] = [
  { id: "intelligence.profile", path: "/v1/intelligence/profile", method: "GET", costMicros: 50_000 },
  { id: "live.youtube.channel_shorts", path: "/v1/youtube/live/channel/shorts", method: "GET", costMicros: 500 },
  { id: "jobs.status", path: "/v1/jobs/{job_id}", method: "GET", costMicros: 0 },
];
const METRICS: DutyMetric[] = [
  { key: "billing_mismatches_24h", label: "", op: "<=", target: 0, headline: true },
  { key: "unbilled_reads_24h", label: "", op: "<=", target: 0 },
  { key: "empty_charged_probe", label: "", op: "<=", target: 0 },
];
const line = (rid: string, path: string, status: number, start: number, durationMs = 3_000): RequestLine => ({ rid, method: "GET", path, status, start, durationMs });
const reads = (operation: string, count: number, unbilled: number, lastAt = 0): ReadGroup =>
  ({ operation, reads: count, unbilled, lastAt, examples: Array.from({ length: Math.min(unbilled, 3) }, (_, i) => `req_${operation}_${i}`) });
const row = (requestId: string, operation: string, createdAt: number, costMicros = 500, kind: UsageRow["kind"] = "call", units = 1, unitKind = "call"): UsageRow =>
  ({ requestId, operation, createdAt, costMicros, kind, units, unitKind, parts: 1 });

test("a priced 2xx with no ledger row is served free, and a free route or a 202 job answer is not", () => {
  const result = reconcile(OPERATIONS, [
    line("a", "/v1/intelligence/profile", 200, AT),
    line("b", "/v1/jobs/j1", 200, AT),
    line("c", "/v1/youtube/live/channel/shorts", 202, AT),
  ], [], NOW);
  assert.deepEqual(result.servedFree.map(entry => entry.line.rid), ["a"]);
});

test("a 202 job answer that ends first does not take the row of the 200 beside it (10-19 channel_shorts page 2)", () => {
  const result = reconcile(OPERATIONS, [
    line("page2", "/v1/youtube/live/channel/shorts", 200, AT, 2_902),
    line("job", "/v1/youtube/live/channel/shorts", 202, AT + 1_060, 287),
  ], [row("r1", "live.youtube.channel_shorts", AT + 3_045)], NOW);
  assert.equal(result.servedFree.length, 0);
});

test("a charge that lands up to PAIR_LEAD_MS before its line's proxy start still pairs (11-24: 57 charged calls read as served free)", () => {
  const result = reconcile(OPERATIONS, [line("a", "/v1/intelligence/profile", 200, AT), line("b", "/v1/intelligence/profile", 200, AT + 60_000)],
    [row("r1", "intelligence.profile", AT - 627, 50_000), row("r2", "intelligence.profile", AT + 60_000 - PAIR_LEAD_MS - 1, 50_000)], NOW);
  assert.deepEqual(result.servedFree.map(entry => entry.line.rid), ["b"]);
});

test("a charge that pairs only with a 404 is a charge for an error, and a voided, refunded or crawl job charge is not", () => {
  const result = reconcile(OPERATIONS, [0, 1, 2, 3].map(i => line(`x${i}`, "/v1/youtube/live/channel/shorts", 404, AT + i * 60_000)), [
    row("r1", "live.youtube.channel_shorts", AT + 1_000),
    row("r2", "live.youtube.channel_shorts", AT + 61_000),
    row("r2", "live.youtube.channel_shorts", AT + 62_000, 0, "void"),
    row("r3", "live.youtube.channel_shorts", AT + 121_000),
    row("r3", "live.youtube.channel_shorts", AT + 122_000, -500, "refund"),
    row("crawl-job:j1", "live.youtube.channel_shorts", AT + 181_000, 500, "crawlJob"),
  ], NOW);
  assert.deepEqual(result.chargedOnError.map(entry => entry.row.requestId), ["r1"]);
});

test("a 2xx charge that bills another amount than its row gives for its units is charged wrong (12-05: user_feed pages billed 10,000 where the row says 500)", () => {
  const ops: Operation[] = [...OPERATIONS, { id: "instagram.user_feed", path: "/v1/instagram/user_feed", method: "GET", costMicros: 500 }];
  const result = reconcile(ops, [0, 1, 2, 3].map(i => line(`f${i}`, "/v1/instagram/user_feed", 200, AT + i * 60_000)), [
    row("r1", "instagram.user_feed", AT + 1_000, 10_000, "call", 1, "page"),
    row("r2", "instagram.user_feed", AT + 61_000, 1_000, "call", 2, "page"),
    row("r3", "instagram.user_feed", AT + 121_000, 0),
    { ...row("r4", "instagram.user_feed", AT + 181_000, 9_000), parts: 2 },
  ], NOW);
  assert.deepEqual(result.chargedOff.map(entry => [entry.row.requestId, entry.expected]), [["r1", 500]]);
  const data: BillingData = { now: NOW, sha: "e504047f1b", operations: ops, requests: [line("f0", "/v1/instagram/user_feed", 200, AT)],
    ledger: [row("r1", "instagram.user_feed", AT + 1_000, 10_000, "call", 1, "page")], probes: [], errors: [] };
  const out = report(data, METRICS);
  assert.equal(out.metrics.billing_mismatches_24h, 1);
  assert.match(out.flagged!.find(flag => flag.kind === "charged_off_price")!.excerpt, /instagram\.user_feed billed 10000 for 1 page where 500 is the price/);
});

test("a list read at a per-1,000 commit bills its items at any of its per-1,000 prices, rounded up, at least one item (29a4642dde)", () => {
  const ops = withListPrices([{ id: "instagram.followers", path: "/v1/instagram/followers", method: "GET", costMicros: 20_000 }, OPERATIONS[0]!],
    { listPer1000: id => id === "instagram.followers" ? 20_000 : undefined, v2ListPer1000: id => id === "instagram.followers" ? 40_000 : undefined, WATCH_PAGE_MICROS: 500, PRICE_ITEMS: 1000 });
  assert.deepEqual(ops.map(op => op.per1000), [[20_000, 40_000, 500_000], undefined]);
  const result = reconcile(ops, [0, 1, 2, 3].map(i => line(`l${i}`, "/v1/instagram/followers", 200, AT + i * 60_000)), [
    row("v1", "instagram.followers", AT + 1_000, 1_000, "call", 50, "item"),
    row("v2", "instagram.followers", AT + 61_000, 2_000, "call", 50, "item"),
    row("none", "instagram.followers", AT + 121_000, 20, "call", 1, "item"),
    row("off", "instagram.followers", AT + 181_000, 10_000, "call", 1, "page"),
  ], NOW);
  assert.deepEqual(result.chargedOff.map(entry => [entry.row.requestId, entry.expected]), [["off", 20]]);
});

test("a probe is priced from its tier's operations.ts rows, a /v2/raw path as its /v1 read, and a path with no row says so (11-30: 4 staging probes unjudged)", () => {
  const catalog = { sha: "1d6d036d686a0ca0a02114746379d5a979db0a47", operations: [
    { id: "crawl.hackernews.profile", path: "/v1/crawl/hackernews/profile", method: "GET", costMicros: 500 },
    { id: "instagram.profile", path: "/v1/instagram/profile", method: "GET", costMicros: 700 },
  ] };
  assert.equal(probePrice(catalog, "/v1/crawl/hackernews/profile"), 500);
  assert.equal(probePrice(catalog, "/v2/raw/instagram/profile"), 700);
  assert.throws(() => probePrice(catalog, "/v1/crawl/hackernews/search"), /operations\.ts at 1d6d036d68 has no GET \/v1\/crawl\/hackernews\/search row/);
});

test("each v2 creator part is priced by its own operation, a failed part at $0 and a missing part unjudged (11-30 d8-blind-to-v2-creator-read)", () => {
  const catalog = { sha: "863adb1b768c60724277f51a9b15ea8acf3679b0", operations: [
    { id: "instagram.web_profile_info", path: "/v1/instagram/web_profile_info", method: "GET", costMicros: 500 },
    { id: "instagram.highlights_tray", path: "/v1/instagram/highlights_tray", method: "GET", costMicros: 400 },
  ] };
  const results = v2PartResults("staging", V2_CREATOR_PROBE, catalog, 200, [
    { part: "account", operation: "instagram.web_profile_info", status: 200, request_id: "req_a" },
    { part: "highlights", operation: "instagram.highlights_tray", status: 502, request_id: "req_h" },
  ]);
  assert.deepEqual(results.map(r => [r.probe, r.requestId, r.expected]), [["v2 creator account", "req_a", 500], ["v2 creator highlights", "req_h", 0]]);
  const missing = v2PartResults("staging", V2_CREATOR_PROBE, catalog, 200, [{ part: "account", operation: "instagram.web_profile_info", status: 200, request_id: "req_a" }]);
  assert.match(missing[1]!.error ?? "", /no highlights entry in meta\.parts/);
});

test("the report counts unbilled priced reads and probe charges, and a failed source never reads green", () => {
  const empty = PROBES.find(probe => probe.empty)!;
  const good = PROBES.find(probe => !probe.empty)!;
  assert.equal(expectedCharge(empty, 200, 500), 0);
  assert.equal(expectedCharge(good, 200, 500), 500);
  assert.equal(expectedCharge(good, 502, 500), 0);
  const data: BillingData = {
    now: NOW, operations: OPERATIONS, requests: [line("a", "/v1/intelligence/profile", 200, AT)], ledger: [row("r", "intelligence.profile", AT + 1_000, 50_000)],
    reads: [reads("intelligence.profile", 40, 2, AT), reads("jobs.status", 6_059, 6_059, AT + 5_000)],
    probes: [
      { env: "prod", probe: "hn missing user", status: 200, requestId: "q1", expected: 0, charged: 500 },
      { env: "staging", probe: "hn missing user", status: 200, requestId: "q2", expected: 0, charged: 0 },
    ],
    errors: [],
  };
  const out = report(data, METRICS);
  assert.deepEqual(out.metrics, { billing_mismatches_24h: 0, unbilled_reads_24h: 2, empty_charged_probe: 1 });
  assert.equal((out.n as Record<string, number>).unbilled_reads_24h, 40);
  assert.ok(out.flagged!.some(slice => slice.kind === "unbilled_read" && slice.excerpt.includes("intelligence.profile x2") && !slice.excerpt.includes("jobs.status")));
  const broken = report({ ...data, errors: [{ source: "prod ledger", message: "HTTP 500" }] }, METRICS);
  assert.ok(broken.metrics.billing_mismatches_24h! > 0);
  assert.ok(broken.flagged!.some(slice => slice.kind === "source_error"));
});

test("each 24 h count gives the time of its newest counted call, and a zero count gives none (10-20 d9: a fixed count stayed red)", () => {
  const data: BillingData = {
    now: NOW, operations: OPERATIONS,
    requests: [line("a", "/v1/intelligence/profile", 200, AT), line("b", "/v1/intelligence/profile", 200, AT + 60_000), line("x", "/v1/youtube/live/channel/shorts", 404, AT + 120_000),
      ...Array.from({ length: 20 }, (_, i) => line(`ok${i}`, "/v1/intelligence/profile", 200, AT - 3_600_000 + i * 60_000))],
    ledger: [row("r1", "live.youtube.channel_shorts", AT + 121_000), ...Array.from({ length: 20 }, (_, i) => row(`ok${i}`, "intelligence.profile", AT - 3_599_000 + i * 60_000, 50_000))],
    reads: [reads("live.youtube.channel_shorts", 9, 1, AT - 7_200_000), reads("intelligence.profile", 30, 3, AT - 3_600_000), reads("jobs.status", 500, 500, AT)],
    probes: [], errors: [],
  };
  const live = report(data, METRICS);
  assert.equal(live.metrics.billing_mismatches_24h, 3);
  assert.equal(live.metrics.unbilled_reads_24h, 4);
  assert.deepEqual(live.lastEventAt, { billing_mismatches_24h: AT + 121_000, unbilled_reads_24h: AT - 3_600_000 });
  const quiet = report({ ...data, requests: [line("a", "/v1/intelligence/profile", 200, AT)], ledger: [row("r", "intelligence.profile", AT + 1_000, 50_000)],
    reads: [reads("intelligence.profile", 30, 0), reads("jobs.status", 500, 500, AT)] }, METRICS);
  assert.equal(quiet.metrics.billing_mismatches_24h, 0);
  assert.equal(quiet.metrics.unbilled_reads_24h, 0);
  assert.equal((quiet.n as Record<string, number>).unbilled_reads_24h, 30);
  assert.equal(quiet.lastEventAt, undefined);
  const { reads: _, ...unread } = data;
  for (const source of ["prod reads", "prod catalog"] as const) {
    const broken = report({ ...unread, ...source === "prod catalog" ? { reads: data.reads } : {}, errors: [{ source, message: "HTTP 500" }] }, METRICS);
    assert.ok(broken.metrics.unbilled_reads_24h! > 0);
    assert.equal(broken.lastEventAt?.unbilled_reads_24h, undefined);
  }
});

test("the prod Convex admin client reads the backend the prod VITE_CONVEX_URL row names, with that instance's admin key (prod cutover 11-04)", async () => {
  const calls: { url: string; authorization: string | undefined }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
    if (url.endsWith("/instance_name")) return new Response("convex-prod");
    return new Response(JSON.stringify({ status: "success", value: [] }));
  }) as typeof fetch;
  const rows: Record<string, string> = { "apps/api-portal/.env VITE_CONVEX_URL": "https://convex.virev.ai",
    "apps/ci/.env": JSON.stringify({ CONVEX_DEPLOY_KEY: "prod:befitting-sparrow-356|old", CONVEX_SELF_HOSTED_ADMIN_KEY: "convex-prod|new" }) };
  const query = await convexAdmin("prod", AbortSignal.timeout(5000), fetcher, async (file, name) => rows[name ? `${file} ${name}` : file]!);
  await query("apiPortal/usage:any", {});
  assert.deepEqual(calls, [{ url: "https://convex.virev.ai/instance_name", authorization: undefined },
    { url: "https://convex.virev.ai/api/query", authorization: "Convex convex-prod|new" }]);
});

test("balance_mismatch_orgs counts orgs whose balance is not credits minus ledger charges in both reads, and skips house orgs and orgs with no balance row (p60, 11-28)", () => {
  const house = { ids: ["org_house"], prefixes: ["org_duty_"] };
  assert.equal(usdMicros("12.345678000"), 12_345_678);
  assert.equal(usdMicros("-0.03"), -30_000);
  const balances = [{ orgId: "org_a", balanceMicros: 700_000 }, { orgId: "org_b", balanceMicros: 500_000 }, { orgId: "org_house", balanceMicros: 9 }, { orgId: "org_duty_1", balanceMicros: 9 }];
  const credits = [{ orgId: "org_a", status: "completed", amountMicros: 1_000_000 }, { orgId: "org_a", status: "pending", amountMicros: 5_000_000 },
    { orgId: "org_b", status: "completed", amountMicros: 1_000_000 }];
  const charged = new Map([["org_a", 300_000], ["org_b", 400_000], ["org_c", 1]]);
  const first = reconcileBalances(balances, credits, charged, house);
  assert.equal(first.orgs, 2);
  assert.deepEqual(first.off.map(miss => [miss.orgId, miss.diff]), [["org_b", -100_000]]);
  const second = reconcileBalances(balances, credits, new Map([["org_a", 300_000], ["org_b", 500_000]]), house);
  assert.deepEqual(second.off, []);
  assert.deepEqual(offInBoth(first, second).off, []);
  const data: BillingData = { now: NOW, probes: [], errors: [], balances: offInBoth(first, first) };
  const metrics = [...METRICS, { key: "balance_mismatch_orgs", label: "", op: "<=" as const, target: 0 }];
  const out = report(data, metrics);
  assert.equal(out.metrics.balance_mismatch_orgs, 1);
  assert.equal((out.n as Record<string, number>).balance_mismatch_orgs, 2);
  assert.ok(out.flagged!.some(slice => slice.kind === "balance_mismatch" && slice.excerpt.includes("org_b")));
  const broken = report({ now: NOW, probes: [], errors: [{ source: "prod balances", message: "HTTP 500" }] }, metrics);
  assert.ok(broken.metrics.balance_mismatch_orgs! > 0);
});

test("house orgs come from product.house_orgs, the stored house setting, and an empty table fails the read (c281, 12-02)", async () => {
  const asked: string[] = [];
  const house = await houseOrgs(async sql => { asked.push(sql); return [{ value: "org_house", kind: "id" }, { value: "org_duty_", kind: "prefix" }]; });
  assert.deepEqual(asked, [HOUSE_ORGS_SQL]);
  assert.deepEqual(house, { ids: ["org_house"], prefixes: ["org_duty_"] });
  await assert.rejects(houseOrgs(async () => []), /product\.house_orgs is empty/);
});

test("starter_offer_unpaid_orgs counts orgs that paid $1 while the offer was open and hold less than $5 from it (p410, org_3MzrmFrk on 12-04)", () => {
  const house = { ids: ["org_house"], prefixes: ["org_duty_"] };
  const day = STARTER_SINCE + 14 * 86_400_000;
  const credit = (orgId: string, kind: string, createdAt: number, amountMicros = 1_000_000, paidCents = 100, adminKey?: string) =>
    ({ orgId, kind, status: "completed", amountMicros, paidCents, createdAt, actorUserId: `user_${orgId}`, ...adminKey ? { adminKey } : {} });
  const credits = [
    credit("org_scx", "custom", day),
    credit("org_granted", "custom", day), credit("org_granted", "admin_grant", day + 1, 4_000_000, 0, "starter-bonus-missed-org_granted"),
    credit("org_other_grant", "custom", day), credit("org_other_grant", "admin_grant", day + 1, 4_000_000, 0, "seed_backfill_x"),
    credit("org_used", "starter_bonus", day, 5_000_000), credit("org_used", "custom", day + 1),
    credit("org_later", "custom", day), credit("org_later", "starter_bonus", day + 60_000, 5_000_000),
    credit("org_old", "custom", STARTER_SINCE - 1),
    credit("org_ten", "standard", day, 10_000_000, 1_000),
    credit("org_house", "custom", day),
    { ...credit("org_failed", "custom", day), status: "failed" },
  ];
  const check = starterOfferUnpaid(credits, house);
  assert.deepEqual(check.unpaid.map(miss => [miss.orgId, miss.heldMicros, miss.at]), [["org_scx", 1_000_000, day], ["org_other_grant", 1_000_000, day]]);
  assert.equal(check.payments, 7);
  const metrics = [...METRICS, { key: "starter_offer_unpaid_orgs", label: "", op: "<=" as const, target: 0 }];
  const out = report({ now: NOW, probes: [], errors: [], starter: { ...check, unpaid: [{ ...check.unpaid[0]!, email: "scx@yourenshop.com" }] } }, metrics);
  assert.equal(out.metrics.starter_offer_unpaid_orgs, 1);
  assert.equal((out.n as Record<string, number>).starter_offer_unpaid_orgs, 7);
  assert.ok(out.flagged!.some(slice => slice.kind === "starter_offer_unpaid" && slice.excerpt.includes("org_scx") && slice.excerpt.includes("scx@yourenshop.com")));
  const broken = report({ now: NOW, probes: [], errors: [{ source: "prod starter offer", message: "HTTP 500" }] }, metrics);
  assert.ok(broken.metrics.starter_offer_unpaid_orgs! > 0);
  assert.ok(broken.flagged!.some(slice => slice.kind === "source_error" && slice.excerpt.startsWith("prod starter offer")));
});

test("a catalog row prices its call from costMicros, or from price and callMicros at commits after staging's 46c994aab9 (12-06: v2 creator parts read 'undefined is right')", () => {
  const base = { id: "instagram.profile", path: "/v1/instagram/profile", method: "GET" };
  assert.equal(catalogOperation({ ...base, costMicros: 500 }).costMicros, 500);
  assert.equal(catalogOperation({ ...base, price: 500, callMicros: 500 }).costMicros, 500);
  assert.equal(catalogOperation({ ...base, id: "instagram.user_feed", price: { per1000: 166_666 }, callMicros: 5_500 }).costMicros, 5_500);
  assert.throws(() => catalogOperation(base), /names no costMicros, price or callMicros/);
});

test("ledger_charge_rows_stuck counts charge rows the outbox refused for good or holds, on prod and staging (p416, 12-06)", () => {
  const charge = (id: string) => ({ charge_id: id, charge_usd: "0.002000000" });
  const free = { charge_id: "r", charge_usd: "0.000000000" };
  const prod = stuckCharges("prod", [{ rows: [charge("a"), free], batch: "outbox:1", status: 422, error: "ledger rows of env development refused" }],
    [{ rows: [charge("b")], batch: "outbox:2", held: { status: 422, error: "extra_forbidden fault" } }, { rows: [charge("c")], batch: "outbox:3" }]);
  assert.deepEqual([prod.rejected, prod.held], [1, 1]);
  const staging = stuckCharges("staging", [], [{ rows: [free] }]);
  const metrics = [...METRICS, { key: "ledger_charge_rows_stuck", label: "", op: "<=" as const, target: 0 }];
  const out = report({ now: NOW, probes: [], errors: [], stuck: [prod, staging] }, metrics);
  assert.equal(out.metrics.ledger_charge_rows_stuck, 2);
  const flags = out.flagged!.filter(slice => slice.kind === "ledger_charge_stuck");
  assert.equal(flags.length, 1);
  assert.ok(flags[0]!.excerpt.startsWith("prod: 1 charge rows refused (resend") && flags[0]!.excerpt.includes("resendRejected") && flags[0]!.excerpt.includes("held outbox:2"));
  const broken = report({ now: NOW, probes: [], errors: [{ source: "staging outbox", message: "HTTP 500" }] }, metrics);
  assert.ok(broken.metrics.ledger_charge_rows_stuck! > 0);
});
