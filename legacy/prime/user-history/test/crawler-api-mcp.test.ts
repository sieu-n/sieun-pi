// 10-29 06:20 KST, and again 11-03 with the p1168 metric: duty d6 Crawler API and MCP carried 5 metrics against the shape of one headline and at most 3 more (c75, c133).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HEADLINE, MCP_URLS, WPI_5XX, mintToken, report, type CallResult } from "../scripts/duties/crawler-api-mcp.ts";

const ok = (name: string): CallResult => ({ name, ok: true, ms: 500, note: "" });
const wpi = { calls: 218, failed: 0, s502: 0, s503: 0, last_ms: 0 };
const mcp = { standard: [ok("describe"), ok("sql")], full: [ok("describe"), ok("sql")] };
const api = (posts: number, flagged: { kind: string; at: number; excerpt: string }[] = []) => ({
  metrics: { prod_routes_failing_crawler: 0, api_down_minutes_24h: 6, health_snapshot_down_minutes_24h: 292, ig_posts_searchable: posts, onboarding_renders_3x_under_60s: 3, ig_few_post_stats_pct: 96.2 },
  flagged,
});

test("the duty reads one headline and 4 supporting metrics, and the posts and render counts are detail lines", () => {
  const out = report(api(2_928_155_538), mcp, 1, wpi);
  assert.deepEqual(out.metrics, { [HEADLINE]: 0, api_down_minutes_24h: 6, health_snapshot_down_minutes_24h: 292, ig_few_post_stats_pct: 96.2, [WPI_5XX]: 0 });
  assert.ok((out.flagged ?? []).some(f => f.kind === "detail" && f.excerpt.includes("2,928,155,538")));
  assert.ok((out.flagged ?? []).some(f => f.kind === "detail" && f.excerpt.includes("3 of 3")));
});

test("a low posts count from crawler-api.mjs shows as a detail line, never as a metric miss", () => {
  const out = report(api(0, [{ kind: "ig_posts_searchable", at: 1, excerpt: "Prod search finds 0 Instagram posts" }]), mcp, 1, wpi);
  assert.equal((out.flagged ?? []).filter(f => f.kind === "ig_posts_searchable").length, 0);
  assert.ok((out.flagged ?? []).some(f => f.kind === "detail" && f.excerpt.startsWith("Prod search finds 0")));
});

test("the full org's token names the /mcp/insight endpoint, since the search app picks the tier from it (11-04, p1071)", () => {
  const claims = (tier: "standard" | "full") => JSON.parse(Buffer.from(mintToken("s", tier, 1).split(".")[1] ?? "", "base64url").toString());
  assert.equal(claims("full").aud, "https://virev.ai/mcp/insight");
  assert.equal(claims("full").resource, MCP_URLS.full);
  assert.equal(claims("standard").aud, "https://virev.ai/mcp");
});

test("n is the routes scored plus the MCP calls sent, and crawler-api.mjs's counts for the rest (c249, 11-26)", () => {
  const counts = { prod_routes_failing_crawler: 167, api_down_minutes_24h: 1441, health_snapshot_down_minutes_24h: 1441, ig_few_post_stats_pct: 412 };
  assert.deepEqual(report({ ...api(1), n: counts }, mcp, 1, wpi).n, { [HEADLINE]: 171, api_down_minutes_24h: 1441, health_snapshot_down_minutes_24h: 1441, ig_few_post_stats_pct: 412, [WPI_5XX]: 218 });
  assert.equal(report(new Error("x"), mcp, 1, wpi).n[HEADLINE], 4);
});

test("web_profile_info 5xx answers of 24 h are a metric with a line naming p183, and a failed read is unmeasured (12-01, p183)", () => {
  const out = report(api(1), mcp, 1, { calls: 5189, failed: 57, s502: 32, s503: 25, last_ms: Date.UTC(2026, 11, 1, 9, 57) });
  assert.equal(out.metrics[WPI_5XX], 57);
  assert.ok((out.flagged ?? []).some(f => f.kind === WPI_5XX && f.excerpt.includes("502 32, 503 25") && f.excerpt.includes("09:57Z")));
  assert.equal(report(api(1), mcp, 1, new Error("ch-ro")).metrics[WPI_5XX], 999999);
});
