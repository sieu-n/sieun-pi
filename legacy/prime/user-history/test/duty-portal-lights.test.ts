import assert from "node:assert/strict";
import { test } from "node:test";
import { dmLights, probeLight } from "../scripts/duties/dm-outreach.ts";
import { architectureLights } from "../scripts/duties/portal-architecture.ts";
import { billingLights } from "../scripts/duties/portal-billing.ts";
import { parityLights } from "../scripts/duties/portal-parity.ts";
import { sloppyLights, STAGING_BASE, type Visit } from "../scripts/duties/portal-sloppy-ui.ts";
import { statusLights } from "../scripts/duties/portal-status-board.ts";
import { uptimeLights } from "../scripts/duties/portal-uptime.ts";

const UNMEASURED = 999999;
const colors = (lights: readonly { color: string }[]) => lights.map(light => light.color);
const values = (lights: readonly { value: number | string }[]) => lights.map(light => light.value);

test("Portal stays up: three lights with units, and a source that gave nothing reads not measured", () => {
  const lights = uptimeLights({ metrics: { probe_uptime_24h_pct: 99.93, probes_down_now: 0, probe_age_min: 0.7, env_keys_staging_only: 0 },
    n: { probe_uptime_24h_pct: 4320, probes_down_now: 17, probe_age_min: 15, env_keys_staging_only: 29 } });
  assert.deepEqual(lights, [
    { label: "prod uptime, last 24 h", value: "99.93%", target: "at least 100%", color: "red" },
    { label: "prod checks failing", value: 0, target: "at most 0", color: "green" },
    { label: "age of the newest prod check", value: "0.7 min", target: "at most 15 min", color: "green" },
  ]);
  const unread = uptimeLights({ metrics: { probe_uptime_24h_pct: -1, probes_down_now: UNMEASURED, probe_age_min: UNMEASURED },
    n: { probe_uptime_24h_pct: 0, probes_down_now: 0, probe_age_min: 0 } });
  assert.deepEqual(values(unread), ["not measured", "not measured", "not measured"]);
  assert.deepEqual(colors(unread), ["amber", "amber", "amber"]);
});

test("Portal matches crawler: an env the run could not score is amber, never green or a -1%", () => {
  const lights = parityLights({ metrics: { prod_working_pct: 99.4, staging_working_pct: -1, routes_failing_portal: 0, routes_failing_crawler: 1 },
    n: { prod_working_pct: 172, staging_working_pct: 0, routes_failing_portal: 172, routes_failing_crawler: 172 } });
  assert.deepEqual(values(lights), ["99.4%", "not measured", 0, 1]);
  assert.deepEqual(colors(lights), ["red", "amber", "green", "red"]);
  assert.equal(lights[0]!.label, "prod routes working");
});

test("DM outreach works: the probe DM leads, and no send to judge reads not measured", () => {
  const to = { id: 93, username: "ours", batch: "b/1", generation: 1 };
  assert.deepEqual(probeLight({ kind: "sent", to, token: "t", at: 1, status: "sent", arrived: true, conversation: 11 }),
    { label: "today's probe DM", target: "sent and arrived", value: "sent and arrived", color: "green" });
  assert.equal(probeLight({ kind: "sent", to, token: "t", at: 1, status: "queued", arrived: false, conversation: 11 }).color, "red");
  assert.deepEqual(probeLight({ kind: "refused", to, token: "t", at: 1, status: 409, code: "sender_paused", refusals: [] }),
    { label: "today's probe DM", target: "sent and arrived", value: "refused, 409 sender_paused", color: "red" });
  assert.deepEqual(probeLight({ kind: "refused", to, token: "t", at: 1, status: 409, code: "account_paused", refusals: [], sentAt: Date.parse("2026-11-29T19:08:33Z") }),
    { label: "today's probe DM", target: "sent and arrived", value: "sent 11-29 19:08Z, a replay now is refused, 409 account_paused", color: "red" });
  assert.equal(probeLight({ kind: "skipped", at: 1, reason: "no key" }).color, "amber");
  assert.equal(probeLight(undefined).value, "not measured");
  const week = dmLights({ now: 1, window: "7 days", errors: [] }, { metrics: { sending_available: 1, sendable_accounts: 24 }, n: { sendable_accounts: 251, failed_sends_24h: 0 } });
  assert.deepEqual(week.map(light => light.label), ["today's probe DM", "prod accounts that can send now", "sends that failed, last 7 days"]);
  assert.deepEqual(values(week), ["not measured", 24, "not measured"]);
  const dead = dmLights({ now: 1, errors: [] }, { metrics: { sendable_accounts: -UNMEASURED, failed_sends_24h: 2 }, n: { sendable_accounts: 0, failed_sends_24h: 5 } });
  assert.deepEqual(colors(dead), ["amber", "amber", "red"]);
});

test("Portal architecture: the review's counts, and a missing status file reads not measured", () => {
  const lights = architectureLights({ metrics: { high_problems_open: 1, review_age_h: 21.3, problems_open: 14 }, n: { high_problems_open: 41, review_age_h: 2, problems_open: 41 } });
  assert.deepEqual(lights.map(light => [light.label, light.value, light.color]),
    [["high problems open", 1, "red"], ["problems open", 14, "green"], ["age of the last review", "21.3 h", "green"]]);
  assert.deepEqual(colors(architectureLights({ metrics: { high_problems_open: UNMEASURED, review_age_h: UNMEASURED, problems_open: UNMEASURED },
    n: { high_problems_open: 0, review_age_h: 0, problems_open: 0 } })), ["amber", "amber", "amber"]);
});

test("API status board: endpoint counts over 0 calls and a failed day read are amber", () => {
  const board = { metrics: { slow_endpoints_24h: 1, failing_endpoints_24h: 0, broken_panels_24h: 0, vercel_hours_flags: 1, posthog_charts_matching: 9 },
    n: { slow_endpoints_24h: 823, failing_endpoints_24h: 823, broken_panels_24h: 8, vercel_hours_flags: 25843, posthog_charts_matching: 9 } };
  const day = { metrics: { customer_5xx_share_pct: 0.38, slow_route_over_target_s: -2.03, org_operation_jumps: 2, source_errors: 0 },
    n: { customer_5xx_share_pct: 1050, slow_route_over_target_s: 60, org_operation_jumps: 532, source_errors: 1 } };
  const lights = statusLights(board, day);
  assert.deepEqual(lights.map(light => [light.label, light.value, light.color]), [
    ["endpoints failing for customers, last 24 h", 0, "green"],
    ["endpoints slower than their target, last 24 h", 1, "red"],
    ["customer calls answered 5xx, last full UTC day", "0.38%", "green"],
    ["panels broken on the Grafana status board and the PostHog charts", 0, "green"],
  ]);
  const quiet = statusLights({ metrics: { slow_endpoints_24h: 0, failing_endpoints_24h: 0, broken_panels_24h: UNMEASURED }, n: { slow_endpoints_24h: 0, failing_endpoints_24h: 0, broken_panels_24h: 0 } },
    { metrics: { customer_5xx_share_pct: UNMEASURED }, n: { customer_5xx_share_pct: 0 } });
  assert.deepEqual(colors(quiet), ["amber", "amber", "amber", "amber"]);
  const short = (matching: number) => statusLights({ ...board, metrics: { ...board.metrics, posthog_charts_matching: matching } }, day)[3]!;
  assert.deepEqual([short(5).value, short(5).color], [4, "red"]);
  assert.deepEqual([short(UNMEASURED).value, short(UNMEASURED).color], ["not measured", "amber"]);
});

test("Portal billing: a failed source and an unjudged probe never read green", () => {
  const n = { billing_mismatches_24h: 21042, unbilled_reads_24h: 1290, empty_charged_probe: 4, balance_mismatch_orgs: 28, starter_offer_unpaid_orgs: 7 };
  const clean = { billing_mismatches_24h: 0, unbilled_reads_24h: 0, empty_charged_probe: 0, balance_mismatch_orgs: 0, starter_offer_unpaid_orgs: 0, ledger_charge_rows_stuck: 0 };
  assert.deepEqual(colors(billingLights({ metrics: clean, n: { ...n, empty_charged_probe: 8 } })), ["green", "green", "green", "green", "green", "green"]);
  const half = billingLights({ metrics: clean, n, flagged: Array.from({ length: 4 }, () => ({ kind: "probe_unjudged", excerpt: "staging openapi has no x-dashboard-cost" })) });
  assert.deepEqual(half[2], { label: "probe calls charged wrong", value: "0 of 4 judged, 4 not judged", target: "at most 0", color: "amber" });
  const broken = billingLights({ metrics: { ...clean, billing_mismatches_24h: UNMEASURED, unbilled_reads_24h: 3 }, n });
  assert.deepEqual(values(broken), ["not measured", 3, 0, 0, 0, 0]);
  assert.deepEqual(colors(broken), ["amber", "red", "green", "green", "green", "green"]);
  const missed = billingLights({ metrics: { ...clean, starter_offer_unpaid_orgs: 1 }, n });
  assert.deepEqual([missed[4]!.value, missed[4]!.color], [1, "red"]);
  // An empty outbox is the normal case, so 0 stuck rows reads green with no count of rows read (p416, 12-06).
  assert.deepEqual([missed[5]!.value, missed[5]!.color], [0, "green"]);
  assert.equal(broken[1]!.label, "prod reads served with no charge row, last 24 h");
});

test("Portal UI stays clean: the label names the portal, and a 0 with a page not read is amber", () => {
  const visit = (spots: number, error?: string): Visit => ({ page: "/keys", state: "empty", spots: Array.from({ length: spots }, () => ({ page: "/keys", state: "empty", kind: "raw_error", text: "Error: x" })), ...error ? { error } : {} }) as Visit;
  assert.deepEqual(sloppyLights([visit(2), visit(1)], [], "https://us-metal02-dev.tail0c093d.ts.net:15175"),
    [{ label: "sloppy UI spots on the dev portal", value: 3, target: "at most 0", color: "red" }]);
  assert.deepEqual(sloppyLights([visit(0)], [], STAGING_BASE), [{ label: "sloppy UI spots on staging", value: 0, target: "at most 0", color: "green" }]);
  assert.deepEqual(sloppyLights([visit(0), visit(0, "timeout")], ["seeding test credit failed"], STAGING_BASE)[0],
    { label: "sloppy UI spots on staging", value: "0, with 2 pages or states not read", target: "at most 0", color: "amber" });
  assert.deepEqual(sloppyLights([visit(0, "no sign-in")], [], STAGING_BASE)[0]!.value, "not measured");
});
