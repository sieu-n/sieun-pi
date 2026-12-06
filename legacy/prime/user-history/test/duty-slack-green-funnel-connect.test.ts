// 12-02: d1's p151 reading took conversion_targets.py's signup_to_workspace, which counts only signups with a public entry pageview in
// PostHog. It dropped 28 signups and 13 connects and read 15.94% (22 of 138), while every real Supabase account read 35 of 167 (20.96%).
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectCohort, funnelMetrics, readConnects, type ConnectRead, type FunnelReport, type WindowReport } from "../scripts/duties/slack-green-funnel.ts";

const NOW = Date.parse("2026-12-02T03:00:00Z"); // 12:00 KST
const account = (id: string, createdAt: string, isTest = false) => ({ id, created_at: createdAt, isTest });
const accounts = [
  account("a", "2026-11-04T00:00:00+09:00"), // first KST day of the window, connects on day 3
  account("b", "2026-11-20T10:00:00Z"), // no PostHog entry pageview at all; the old reading left it out
  account("c", "2026-11-25T10:00:00Z"), // never connects
  account("t", "2026-11-27T10:00:00Z"), // connects Teams only
  account("q", "2026-11-26T10:00:00Z", true), // QA (profiles.is_test), connects
  account("old", "2026-11-03T23:59:00+09:00"), // the KST day before the window
];
const workspaces = [
  { user_id: "a", created_at: "2026-11-07T00:00:00Z" }, { user_id: "a", created_at: "2026-11-30T00:00:00Z" },
  { user_id: "b", created_at: "2026-11-21T10:00:00Z" }, { user_id: "q", created_at: "2026-11-26T11:00:00Z" },
  { user_id: "t", created_at: "2026-11-27T11:00:00Z" }, // a Teams row counts like a Slack row
];
const window = { start: "2026-11-04", end: "2026-12-02", visitors: 5000, signed_up: 138, workspace_added: 22, pro_or_cli: 0, on_topic_visitors: 4000,
  on_topic_signed_up: 130, off_topic_share: 20, on_topic_visit_to_signup: 3.25, visit_to_signup: 2.76, signup_to_workspace: 15.94,
  signup_to_pro_or_cli: 0, entry_classes: {} } satisfies WindowReport;
const report: FunnelReport = { window, window_error: null, home: null, home_error: null, cohort: null, signups: null };

test("p151 counts every real Supabase signup in the 28 KST days and its first workspace row, not the PostHog entry-pageview cohort", () => {
  const connects: ConnectRead = { kind: "read", cohort: { start: "2026-11-04", end: "2026-12-02", follow_days: 28, signed_up: 167, connected: 35 } };
  const { metrics, flagged } = funnelMetrics({ report, at: NOW, connects });
  assert.equal(metrics.signup_to_workspace_pct, 20.96);
  assert.match(flagged.find(slice => slice.kind === "connect_cohort")!.excerpt, /167 signed up, 35 got their first Slack or Teams workspace within 28 days/);
  assert.doesNotMatch(flagged.find(slice => slice.kind === "window")!.excerpt, /connected a workspace/);
});

test("a failed Supabase read is a source error and leaves p151 out instead of falling back to PostHog", () => {
  const { metrics, flagged } = funnelMetrics({ report, at: NOW, connects: { kind: "error", error: "HTTP 401" } });
  assert.equal(metrics.signup_to_workspace_pct, undefined);
  assert.match(flagged.map(slice => slice.excerpt).join("\n"), /Supabase signup and workspace read failed: HTTP 401/);
});

test("the connect cohort keeps the KST window, leaves QA out and counts a first Slack or Teams row within 28 days", () => {
  assert.deepEqual(connectCohort({ accounts, workspaces, start: "2026-11-04", end: "2026-12-02" }),
    { start: "2026-11-04", end: "2026-12-02", follow_days: 28, signed_up: 4, connected: 3 });
  const late = [account("d", "2026-10-01T00:00:00Z")];
  assert.equal(connectCohort({ accounts: late, workspaces: [{ user_id: "d", created_at: "2026-10-29T00:00:01Z" }], start: "2026-09-30", end: "2026-10-28" }).connected, 0);
});

test("readConnects reads every account and the Slack and Teams rows since the window's start from prod Supabase", async () => {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    const body = url.includes("/auth/v1/admin/users") ? { users: accounts.map(({ id, created_at }) => ({ id, created_at })) }
      : url.includes("/rest/v1/profiles?select=id&is_test=is.true") ? accounts.filter(row => row.isTest).map(({ id }) => ({ id })) : workspaces;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof globalThis.fetch;
  const read = await readConnects({ fetch, env: { SUPABASE_SERVICE_KEY: "s" } }, NOW);
  assert.deepEqual(read, { kind: "read", cohort: { start: "2026-11-04", end: "2026-12-02", follow_days: 28, signed_up: 4, connected: 3 } });
  assert.ok(urls.some(url => url.includes("/rest/v1/slack_workspaces?select=user_id,created_at&created_at=gte.2026-11-04T00:00:00%2B09:00")), urls.join("\n"));
  assert.ok(!urls.some(url => url.includes("platform=")), urls.join("\n"));
  const missing = await readConnects({ fetch, env: {} }, NOW);
  assert.equal(missing.kind === "error" && /SUPABASE_SERVICE_KEY is not set/.test(missing.error), true);
});
