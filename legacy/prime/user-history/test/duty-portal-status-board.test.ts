// Guards the api-portal agent's API status board duty, which keeps the owner's ask for per-platform and slow or failing endpoint insight
// (#dev-api-portal p19, mww214m1, 2026-11-25): youtube/channel_shorts answered customers at p90 26.24 s over 323 calls on 11-25.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UNMEASURED } from "../scripts/duties/estate-reads.ts";
import { ROUTE_P90_TARGET_S } from "../scripts/duties/customer-api-failures.ts";
import { ENDPOINT_PANEL_ID, billedDay, billedDays, checkPanels, endpointRows, endpointTarget, functionJump, p90TargetS, panelSpanMs, parseChartsRead, report, withCharts, type Charge } from "../scripts/duties/portal-status-board.ts";

test("an endpoint counts as slow over 15 s p90 and as failing over 5% of its calls failed on our side", () => {
  const out = report([
    { endpoint: "youtube/channel_shorts", calls: 323, failedPct: 0.9, p90S: 26.24, topError: "502 scrape_blocked" },
    { endpoint: "instagram/user_feed", calls: 100, failedPct: 6, p90S: 8.44, topError: "503 no code" },
    { endpoint: "search/languages", calls: 25, failedPct: 0, p90S: 0, topError: "" },
    { endpoint: "instagram/send_dm", calls: 30, failedPct: 100, p90S: null, topError: "429 rate_limit_exceeded" },
  ], [{ id: 13, title: "Which customer calls failed, and why?" }], []);
  assert.deepEqual(out.metrics, { slow_endpoints_24h: 1, failing_endpoints_24h: 2, broken_panels_24h: 0, vercel_hours_flags: UNMEASURED });
  assert.match(out.flagged![0]!.excerpt, /youtube\/channel_shorts: 323 customer calls in 24 h, p90 26.24 s against 15 s, 0.9% failed/);
  assert.match(out.flagged![2]!.excerpt, /instagram\/send_dm: 30 customer calls in 24 h, p90 none s against 15 s, 100% failed on our side \(most often 429 rate_limit_exceeded\)/);
});

test("a source that failed reads unmeasured, never 0", () => {
  assert.equal(report([], [], ["board: GET dashboard virev-api-portal answered 403"]).metrics.broken_panels_24h, UNMEASURED);
  assert.equal(report([], [], ["endpoints: Grafana HTTP 500"]).metrics.slow_endpoints_24h, UNMEASURED);
});

// arch review 11-29 (our-4xx-list-drift): d6 kept its own SQL over crawl_read rows with 7 of the alert's 9 our-fault codes, so a 429
// rate_limit_exceeded refusal fired the alert and showed on board panel 20 while d6 read the endpoint as fine.
test("the endpoint rows come from running the board's own panel 20 query, so d6 counts the calls and codes the alert and board count", () => {
  const panelSql = "SELECT 1 AS endpoint\nFROM (\n  SELECT org_id FROM ${events}\n  WHERE $__timeFilter(ts) AND error_code IN ('sender_paused', 'rate_limit_exceeded')\n)\nGROUP BY endpoint\nLIMIT 50";
  const dashboard = { templating: { list: [{ name: "events", type: "constant", query: "product.customer_usage_events" }] }, panels: [
    { id: 1, type: "row", title: "Endpoints", panels: [
      { id: ENDPOINT_PANEL_ID, type: "table", title: "Which endpoints fail or answer slowly?", targets: [{ refId: "A", rawSql: panelSql, datasource: { uid: "estate_ch_prod" } }] },
    ] },
  ] };
  const target = endpointTarget(dashboard);
  assert.equal(target.rawSql, panelSql.replace("${events}", "product.customer_usage_events").replace("\nLIMIT 50", ""));
  assert.deepEqual(target.datasource, { uid: "estate_ch_prod" });
  assert.throws(() => endpointTarget({ panels: [] }), /no panel 20/);
  const frame = (names: string[], values: unknown[][]) => ({ schema: { fields: names.map(name => ({ name })) }, data: { values } });
  const columns = ["endpoint", "calls", "failed_pct", "customer_pct", "top_error", "p50_s", "p90_s"];
  assert.deepEqual(endpointRows([frame(columns, [["instagram/send_dm"], [30], [100], [0], ["429 rate_limit_exceeded"], [null], [null]])]),
    [{ endpoint: "instagram/send_dm", calls: 30, failedPct: 100, p90S: null, topError: "429 rate_limit_exceeded" }]);
  assert.throws(() => endpointRows([frame(["endpoint", "calls", "p90_s"], [[], [], []])]), /no failed_pct, top_error column/);
});

test("an endpoint is held to d4's p90 target for its route, so search/bing gets 22 s and others 15 s", () => {
  assert.equal(p90TargetS("search/bing"), ROUTE_P90_TARGET_S["search.bing"]);
  assert.equal(p90TargetS("search/bing"), 22);
  assert.equal(p90TargetS("youtube/channel_shorts"), 15);
  const out = report([
    { endpoint: "search/bing", calls: 21, failedPct: 0, p90S: 21.5, topError: "" },
    { endpoint: "youtube/channel_shorts", calls: 23, failedPct: 0, p90S: 15.2, topError: "" },
  ], [], []);
  assert.equal(out.metrics.slow_endpoints_24h, 1);
  assert.match(out.flagged![0]!.excerpt, /youtube\/channel_shorts: .*p90 15.2 s against 15 s/);
});

test("a panel that errors or answers nothing is broken, unless its noValue text says nothing happened", async () => {
  const dashboard = { templating: { list: [{ name: "events", type: "constant", query: "product.usage_events" }] }, panels: [
    { id: 1, type: "stat", title: "worked", targets: [{ rawSql: "SELECT 1 FROM ${events}" }] },
    { id: 2, type: "table", title: "failed", targets: [{ rawSql: "SELECT 2" }], fieldConfig: { defaults: { noValue: "No customer call failed" } } },
    { id: 3, type: "table", title: "broken", targets: [{ rawSql: "SELECT 3" }] },
  ] };
  const empty = { frames: [{ schema: { fields: [{ name: "n" }] }, data: { values: [[]] } }] };
  const checks = await checkPanels(dashboard, async target => String(target.rawSql).includes("product.usage_events") ? empty
    : target.rawSql === "SELECT 3" ? { error: "Unknown table" } : empty, Date.now());
  assert.deepEqual(checks.map(check => check.problem), ["no_data", undefined, "error"]);
  assert.equal(panelSpanMs("1h"), 3_600_000);
});

test("n is the customer calls behind the endpoint rows and the panels checked, and no rows read n 0 and say so (c249)", () => {
  const out = report([{ endpoint: "youtube/channel_shorts", calls: 323, failedPct: 0.9, p90S: 26.24, topError: "" }], [{ id: 13, title: "x" }], []);
  assert.deepEqual(out.n, { slow_endpoints_24h: 323, failing_endpoints_24h: 323, broken_panels_24h: 1, vercel_hours_flags: 0 });
  const empty = report([], [], []);
  assert.deepEqual(empty.n, { slow_endpoints_24h: 0, failing_endpoints_24h: 0, broken_panels_24h: 0, vercel_hours_flags: 0 });
  assert.deepEqual(empty.flagged!.map(slice => slice.kind), ["no_calls", "no_panels"]);
});

// auto-sns-agent p243: summed REPORT durations read 10.18 h (20.35 GB-h) for the billing day from 08:00Z 11-27, while Vercel billed 15.40 GB-h.
test("vercel_hours_flags reads Vercel's billed Fluid GB-hours of auto-sns-api over its newest ended billing day, flags one over 8 h", () => {
  const row = (start: string, end: string, service: string, quantity: number, project = "auto-sns-api"): Charge =>
    ({ ServiceName: service, ConsumedQuantity: quantity, ChargePeriodStart: start, ChargePeriodEnd: end, Tags: { ProjectName: project } });
  const charges = [
    row("2026-11-26T08:00:00.000Z", "2026-11-27T08:00:00.000Z", "Fluid Provisioned Memory", 37.154),
    row("2026-11-27T08:00:00.000Z", "2026-11-28T08:00:00.000Z", "Fluid Provisioned Memory", 15.4),
    row("2026-11-27T08:00:00.000Z", "2026-11-28T08:00:00.000Z", "Fluid Active CPU", 0.733),
    row("2026-11-27T08:00:00.000Z", "2026-11-28T08:00:00.000Z", "Function Invocations", 106_828.6),
    row("2026-11-27T08:00:00.000Z", "2026-11-28T08:00:00.000Z", "Fluid Provisioned Memory", 99, "auto-sns-search"),
    row("2026-11-28T08:00:00.000Z", "2026-11-29T08:00:00.000Z", "Fluid Provisioned Memory", 3),
  ];
  const day = billedDay(charges, Date.parse("2026-11-28T09:00:00Z"))!;
  assert.deepEqual(day, { start: "2026-11-27T08:00:00.000Z", gbHours: 15.4, cpuHours: 0.733, invocations: 106_829 });
  const under = report([], [], [], day);
  assert.equal(under.metrics.vercel_hours_flags, 0);
  assert.equal(under.metrics.billed_vercel_hours_day, 7.7);
  assert.equal(under.n.vercel_hours_flags, 106_829);
  assert.equal(under.flagged!.some(slice => slice.kind === "function_time"), false);
  const over = report([], [], [], billedDay(charges, Date.parse("2026-11-27T09:00:00Z")));
  assert.equal(over.metrics.vercel_hours_flags, 1);
  assert.equal(over.metrics.billed_vercel_hours_day, 18.577);
  assert.match(over.flagged!.find(slice => slice.kind === "function_time")!.excerpt, /Vercel billed auto-sns-api 18.577 instance hours \(37.15 GB-h/);
  assert.equal(report([], [], ["function: Vercel billing charges answered 403"], null).metrics.vercel_hours_flags, UNMEASURED);
});

// Owner, #1124-cost-management p52 and p54 (11-28): a PostHog sync cost up to $80 a day for 11 days because its duty judged only a fixed line.
// Vercel billed auto-sns-api 2.91, 5.69 and 17.30 instance hours on the days from 08:00Z 11-23, 11-24 and 11-25, all but one under 8 h.
test("the jump flag of vercel_hours_flags counts a billing day over 2 times the median of the 7 before it, also under 8 h, and needs 8 days", () => {
  const hours = [4.219, 1.938, 0.822, 1.178, 3.258, 1.229, 0.364, 1.947, 0.79, 0.311, 0.85, 2.908, 5.69, 17.298];
  const charges: Charge[] = hours.map((value, index) => {
    const start = Date.parse("2026-11-12T08:00:00Z") + index * 86_400_000;
    return { ServiceName: "Fluid Provisioned Memory", ConsumedQuantity: 2 * value, ChargePeriodStart: new Date(start).toISOString(),
      ChargePeriodEnd: new Date(start + 86_400_000).toISOString(), Tags: { ProjectName: "auto-sns-api" } };
  });
  const until = (day: string) => functionJump(billedDays(charges, Date.parse(`${day}T09:00:00Z`)));
  const quiet = until("2026-11-23")!;
  assert.deepEqual([quiet.hours, quiet.medianHours], [0.85, 1.178]);
  assert.equal(report([], [], [], quiet.day, quiet).metrics.vercel_hours_flags, 0);
  const jump = until("2026-11-25")!;
  assert.equal(jump.day.start, "2026-11-24T08:00:00.000Z");
  const out = report([], [], [], billedDays(charges, Date.parse("2026-11-25T09:00:00Z")).at(-1)!, jump);
  assert.equal(out.metrics.billed_vercel_hours_day, 5.69);
  assert.equal(out.metrics.vercel_hours_flags, 1, "the jump alone, since 5.69 h is under the 8 h line");
  assert.equal(out.flagged!.some(slice => slice.kind === "function_time"), false);
  assert.match(out.flagged!.find(slice => slice.kind === "function_time_jump")!.excerpt,
    /billed auto-sns-api 5.69 instance hours on the billing day from 2026-11-24T08:00:00.000Z, 6.7 times the median of 0.85 h over the 7 days from 2026-11-17 to 2026-11-23/);
  assert.equal(functionJump(billedDays(charges, Date.parse("2026-11-25T09:00:00Z")).slice(-7)), null, "7 days are too few");
  assert.equal(report([], [], [], null, null).metrics.vercel_hours_flags, UNMEASURED);
  const both = report([], [], [], billedDays(charges, Date.parse("2026-11-26T09:00:00Z")).at(-1)!, until("2026-11-26")!);
  assert.equal(both.metrics.vercel_hours_flags, 2, "17.30 h is over 8 h and over 2 times the median");
  assert.deepEqual(both.flagged!.filter(slice => slice.kind.startsWith("function_time")).map(slice => slice.kind), ["function_time", "function_time_jump"]);
});

test("PostHog charts: verify's JSON counts matching charts, and a failed or odd read is not measured", () => {
  const read = parseChartsRead(JSON.stringify({ dashboard: "https://us.posthog.com/project/354457/dashboard/2446873", at: "x",
    charts: [{ name: "Do sign-ups reach a paid call?", ok: true, rows: [["a", 1]] }, { name: "Which paying orgs went quiet?", ok: false, rows: [["org_x"]], problem: "1 rows of house orgs" }], extraTiles: [] }));
  const out = withCharts(report([], [], []), read);
  assert.equal(out.metrics.posthog_charts_matching, 1);
  assert.equal(out.n.posthog_charts_matching, 2);
  assert.deepEqual(out.flagged?.filter(item => item.kind === "posthog_chart").map(item => item.excerpt), [
    'PostHog chart "Which paying orgs went quiet?" on https://us.posthog.com/project/354457/dashboard/2446873: 1 rows of house orgs',
    "https://us.posthog.com/project/354457/dashboard/2446873 lists 2 charts, against 7.",
  ]);
  for (const bad of ["Error: no dashboard named API portal (proposed)", JSON.stringify({ charts: [] })]) {
    const failed = withCharts(report([], [], []), parseChartsRead(bad));
    assert.equal(failed.metrics.posthog_charts_matching, UNMEASURED);
    assert.equal(failed.n.posthog_charts_matching, 0);
  }
});
