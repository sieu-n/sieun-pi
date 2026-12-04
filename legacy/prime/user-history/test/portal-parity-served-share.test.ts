// d2-261204-090019: GET /v1/search/bing answered d2's one probe 502 scrape_blocked twice on prod, while staging served it. Bing decoys that
// query in waves and Crawler guy's d9 counts the answer in its served share, so routes_failing_crawler read 1 and went red again on 12-01
// and 12-04 for a share d9 owns (agent factory d7 run 261205-061510).
import assert from "node:assert/strict";
import { test } from "node:test";
import { decoyedSearchOnly, parityMetrics, type OpenApi, type ProbeResult, type Route } from "../scripts/duties/portal-parity.ts";

const doc = (...ops: string[]): OpenApi => {
  const paths: NonNullable<OpenApi["paths"]> = {};
  for (const op of ops) { const [method, path] = op.split(" ") as [string, string]; paths[path] = { ...paths[path], [method.toLowerCase()]: {} }; }
  return { paths };
};
const ok = (op: string): ProbeResult => ({ op, verdict: "ok", status: 200, ms: 5, note: "docs example" });
const fail = (op: string, status: number, code: string): ProbeResult => ({ op, verdict: "crawler", status, code, ms: 19805, note: "docs example" });

const BING: Route = { crawler: "GET /api/live/search/bing", group: "search", portal: ["GET /v1/search/bing"] };
const HN: Route = { crawler: "GET /api/live/hackernews/story/comments", group: "hackernews", portal: ["GET /v1/crawl/hackernews/story/comments"] };
const ROUTES = [BING, HN];
const both = { prod: doc(BING.crawler, HN.crawler), staging: doc(BING.crawler, HN.crawler) };
const docs = { prod: doc(...BING.portal, ...HN.portal), staging: doc(...BING.portal, ...HN.portal) };
const run = (prod: ProbeResult[], staging: ProbeResult[] = [ok(BING.portal[0]!), ok(HN.portal[0]!)]) => { const { metrics, flagged = [] } = parityMetrics({ routes: ROUTES, crawler: both, docs, probes: { prod, staging }, sourceErrors: [], at: 1 }).output; return { metrics, flagged }; };

test("a Bing probe that Bing decoyed is d9's served share, so routes_failing_crawler reads 0 on d2-261204-090019", () => {
  const out = run([fail(BING.portal[0]!, 502, "scrape_blocked"), ok(HN.portal[0]!)]);
  assert.equal(out.metrics.routes_failing_crawler, 0);
  assert.equal(out.metrics.prod_routes_crawler, 1, "the route still reads not working on prod");
  assert.ok(out.flagged.some(slice => slice.kind === "served_share_prod" && slice.excerpt.startsWith("GET /v1/search/bing on prod answered 502 scrape_blocked")));
  assert.ok(out.flagged.some(slice => slice.kind === "broken_crawler_prod"), "the failure itself stays in the detail");
});

test("any other crawler failure still counts: a Bing 500, the 12-01 Hacker News 502, a Bing block next to a staging Bing 500", () => {
  assert.equal(run([fail(BING.portal[0]!, 500, "upstream_error"), ok(HN.portal[0]!)]).metrics.routes_failing_crawler, 1);
  assert.equal(run([ok(BING.portal[0]!), fail(HN.portal[0]!, 502, "upstream_error")]).metrics.routes_failing_crawler, 1);
  assert.equal(run([ok(BING.portal[0]!), fail(HN.portal[0]!, 502, "scrape_blocked")]).metrics.routes_failing_crawler, 1);
  const mixed = run([fail(BING.portal[0]!, 502, "scrape_blocked"), ok(HN.portal[0]!)], [fail(BING.portal[0]!, 500, "upstream_error"), ok(HN.portal[0]!)]);
  assert.equal(mixed.metrics.routes_failing_crawler, 1);
  assert.equal(mixed.flagged.filter(slice => slice.kind.startsWith("served_share_")).length, 0);
});

test("decoyedSearchOnly needs every failing operation of the route to be a served-share 502 scrape_blocked", () => {
  const byOp = (...probes: ProbeResult[]) => new Map(probes.map(probe => [probe.op, probe]));
  assert.equal(decoyedSearchOnly(BING, byOp(fail(BING.portal[0]!, 502, "scrape_blocked"))), true);
  assert.equal(decoyedSearchOnly(BING, byOp(ok(BING.portal[0]!))), false);
  assert.equal(decoyedSearchOnly(HN, byOp(fail(HN.portal[0]!, 502, "scrape_blocked"))), false);
});
