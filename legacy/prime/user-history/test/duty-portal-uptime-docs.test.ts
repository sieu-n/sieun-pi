// Guards d1's /docs check (p110, c110). From 10-29 to 10-30 auto-sns-agent main stayed at 416fae9ac8, whose public docs route was still the
// hand-built page, while staging had the Scalar docs; probes_down_now read 1 for four runs with no outage, so a page main does not ship yet
// must not count, and one main does ship must.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { STOPPED_QUERY, UPTIME_QUERY, docsIsScalar, proxyStopped, readProm, rowUptime, uptimeLights, uptimeMetrics } from "../scripts/duties/portal-uptime.ts";

const UP = [{ labels: { target: "crawler_health" }, value: 1 }, { labels: { target: "crawler_schema" }, value: 1 }, { labels: { target: "portal_openapi" }, value: 1 }, { labels: { target: "portal_auth" }, value: 1 }];
const ANSWERS = { up: UP, uptime: UP, age: UP.map(series => ({ ...series, value: 60 })), p90: [{ labels: { target: "portal_openapi" }, value: 400 }], lastDown: [] };
// The markup staging-api.virev.ai/docs served on 2026-10-29, and prod's hand-built page.
const SCALAR_DOCS = '<link href="./_app/immutable/assets/ApiDocsExplorer.BAbxZU-i.css" rel="stylesheet"><div class="docs"><p class="text-sm font-semibold text-ink">Loading interactive reference</p></div>';
const HAND_BUILT_DOCS = '<meta name="description" content="Full reference for the virev.ai social data API"/><h2 id="authentication">Authentication</h2>';
const OLD_PAGE = { status: 200, ms: 300, scalar: docsIsScalar(HAND_BUILT_DOCS) };
const kinds = (output: ReturnType<typeof uptimeMetrics>) => output.flagged!.map(row => row.kind);

test("a /docs page is Scalar when it carries the ApiDocsExplorer stylesheet or its mount placeholder, and the hand-built page is not", () => {
  assert.equal(docsIsScalar(SCALAR_DOCS), true);
  assert.equal(docsIsScalar("<p>Loading interactive reference</p>"), true);
  assert.equal(docsIsScalar(HAND_BUILT_DOCS), false);
});

test("main without the Scalar docs and prod on the old page counts nothing and gives a public_docs_pending row", () => {
  const output = uptimeMetrics(ANSWERS, 0, {}, undefined, { ...OLD_PAGE, main: false });
  assert.equal(output.metrics.probes_down_now, 0);
  assert.deepEqual(kinds(output).filter(kind => kind.startsWith("public_docs")), ["public_docs_pending"]);
  assert.match(output.flagged!.find(row => row.kind === "public_docs_pending")!.excerpt, /waits on the portal promote that carries p110 and is not counted/);
});

test("main with the Scalar docs and prod on the old page counts one probe down with a public_docs_scalar row", () => {
  const output = uptimeMetrics(ANSWERS, 0, {}, undefined, { ...OLD_PAGE, main: true });
  assert.equal(output.metrics.probes_down_now, 1);
  assert.deepEqual(kinds(output).filter(kind => kind.startsWith("public_docs")), ["public_docs_scalar"]);
  assert.match(output.flagged!.find(row => row.kind === "public_docs_scalar")!.excerpt, /^public_docs_scalar: signed-out GET https:\/\/api\.virev\.ai\/docs gave HTTP 200 with no Scalar reference/);
});

test("main with the Scalar docs and prod on Scalar counts nothing and flags nothing", () => {
  const output = uptimeMetrics(ANSWERS, 0, {}, undefined, { status: 200, ms: 300, scalar: docsIsScalar(SCALAR_DOCS), main: true });
  assert.equal(output.metrics.probes_down_now, 0);
  assert.equal(kinds(output).some(kind => kind.startsWith("public_docs")), false);
});

test("an unread main with prod on the old page is a source_error and leaves probes_down_now unmeasured, never 0", () => {
  const output = uptimeMetrics(ANSWERS, 0, {}, undefined, { ...OLD_PAGE, main: { error: "HTTP 502" } });
  assert.equal(output.metrics.probes_down_now, 999999);
  assert.ok(output.flagged!.some(row => row.kind === "source_error" && row.excerpt.includes("HTTP 502") && row.excerpt.includes("+page.svelte")));
  assert.ok(output.metrics.source_errors! >= 1);
});

test("a failed GET of /docs counts as down with its error whatever main ships", () => {
  for (const main of [true, false] as const) {
    const output = uptimeMetrics(ANSWERS, 0, {}, undefined, { status: 502, ms: 90, scalar: false, main });
    assert.equal(output.metrics.probes_down_now, 1);
    assert.match(output.flagged!.find(row => row.kind === "public_docs_scalar")!.excerpt, /gave HTTP 502 after 90 ms/);
  }
});

test("an offline box leaves probes_down_now unmeasured and does not blame /docs", () => {
  const down = { error: "fetch failed (ENETUNREACH)" };
  const answers = { up: down, uptime: down, age: down, p90: down, lastDown: down };
  const output = uptimeMetrics(answers, 0, {}, undefined, { status: 0, ms: 5, scalar: false, error: "fetch failed (ENETUNREACH)", main: { error: "fetch failed" } });
  assert.equal(output.metrics.probes_down_now, 999999);
  assert.equal(kinds(output).some(kind => kind.startsWith("public_docs")), false);
  assert.ok(kinds(output).includes("box_offline"));
});

// 11-03: Convex disabled the team at 18:11Z, the probe cron wrote no row after it, and d1 read 100% uptime with probes_down_now unmeasured at 23:24Z.
test("a Convex outage that stops the probe cron reads as skipped rounds and a stale probe on every target, the key check too", () => {
  const minute = 60_000;
  const stop = 19 * 60 * minute;
  const rows = ["crawler_health", "crawler_schema", "portal_openapi", "portal_auth"].flatMap(target =>
    Array.from({ length: 19 * 60 }, (_, index) => ({ target, ok: true, createdAt: stop - index * minute })));
  const now = 24 * 60 * minute;
  const read = rowUptime(rows, now);
  assert.deepEqual(read.uptime.map(series => series.labels.target), ["crawler_health", "crawler_schema", "portal_openapi", "portal_auth"]);
  assert.ok(read.uptime.every(series => series.value > 0.79 && series.value < 0.8));
  assert.ok(read.lastDown.every(series => series.value === now / 1000));
  const missing = { error: "no series" };
  const output = uptimeMetrics({ up: [], age: [], p90: missing, ...read } as never, now);
  assert.ok(output.metrics.probe_uptime_24h_pct! < 80);
  assert.equal(output.metrics.probe_age_min, 300);
  assert.ok(kinds(output).includes("stale"));
});

// 12-03 d5 row duties-overlap: d1 sent its own unknown-key call while the Convex probe's portal_auth target sent the same call every minute.
test("the key check is the Convex portal_auth target: a failing api_probe_up counts down and its failed minutes lower the 24 h uptime", () => {
  const minute = 60_000;
  const now = 24 * 60 * minute;
  const rows = ["crawler_health", "crawler_schema", "portal_openapi", "portal_auth"].flatMap(target =>
    Array.from({ length: 24 * 60 }, (_, index) => ({ target, ok: !(target === "portal_auth" && index < 3), createdAt: now - index * minute })));
  const read = rowUptime(rows, now);
  const up = UP.map(series => series.labels.target === "portal_auth" ? { ...series, value: 0 } : series);
  const output = uptimeMetrics({ ...ANSWERS, up, uptime: read.uptime, lastDown: read.lastDown }, now);
  assert.equal(output.metrics.probes_down_now, 1);
  assert.ok(output.metrics.probe_uptime_24h_pct! < 100);
  assert.equal(output.lastEventAt?.probe_uptime_24h_pct, now);
  assert.match(output.flagged!.find(row => row.kind === "down")!.excerpt, /portal_auth fails now/);
});

test("d1 sends no request the Convex probe already sends: its only api.virev.ai URL is the public /docs page", () => {
  const source = readFileSync(new URL("../scripts/duties/portal-uptime.ts", import.meta.url), "utf8");
  assert.deepEqual([...new Set(source.match(/https:\/\/api\.virev\.ai[\w/.?=&%-]*\w/g))], ["https://api.virev.ai/docs"]);
});

/** A Grafana ds/query stand-in for the prod Prometheus: UPTIME_QUERY answers one point per target per minute from `minuteValue`, every
 *  other range query answers no series, STOPPED_QUERY answers `errorInfo`, and the instant probe queries answer the ANSWERS values. */
const promFake = (minuteValue: (target: string, at: number) => number | undefined, errorInfo: { target: string; error: string }[] = []) =>
  async (query: Record<string, unknown>, span?: { from: number; to: number }) => {
    const frame = (labels: Record<string, string>, points: [number, number][]) =>
      ({ schema: { fields: [{ name: "Time" }, { name: "Value", labels }] }, data: { values: [points.map(point => point[0]), points.map(point => point[1])] } });
    if (query.range) {
      if (query.expr !== UPTIME_QUERY || !span) return [];
      return TARGET_NAMES.map(target => {
        const points: [number, number][] = [];
        for (let at = Math.floor(span.from / 60_000) * 60_000; at <= span.to; at += 60_000) {
          const value = minuteValue(target, at);
          if (value !== undefined) points.push([at, value]);
        }
        return frame({ target }, points);
      });
    }
    if (query.expr === STOPPED_QUERY) return errorInfo.map(({ target, error }) => frame({ target, error }, [[0, 1]]));
    const expr = String(query.expr);
    const instant = expr.startsWith("quantile_over_time") ? ANSWERS.p90 : expr.startsWith("api_probe_age_seconds") ? ANSWERS.age : UP;
    return instant.map(series => frame(series.labels, [[0, series.value]]));
  };
const TARGET_NAMES = ["crawler_health", "crawler_schema", "portal_openapi", "portal_auth"];
const NOW = 1_796_400_030_000;

// 12-04: prod Convex wrote no '[healthProbe] result' line because the commit that logs them was not promoted, and d1's uptime light read
// "not measured" while Prometheus held all 1,440 passing scrapes of each of the four targets.
test("a full day of passing Prometheus minutes reads 100% uptime over 5,760 rounds, never not measured", async () => {
  const { answers, stopped } = await readProm(promFake(() => 1), NOW);
  assert.deepEqual(stopped, []);
  const output = uptimeMetrics(answers, NOW);
  assert.equal(output.metrics.probe_uptime_24h_pct, 100);
  assert.equal(output.n.probe_uptime_24h_pct, 5760);
  assert.equal(output.flagged!.some(row => row.excerpt.includes("api_probe")), false);
  const light = uptimeLights(output)[0]!;
  assert.equal(light.value, "100%");
  assert.equal(light.color, "green");
});

// On 10-29 the docker move on us-metal01 stopped the crawler and the estate Prometheus from 02:55 to 05:01Z; avg_over_time skipped the gap and read 99.92%.
test("minutes with no scrape and failed minutes both lower the uptime, per target, and the newest one is the light's event time", async () => {
  const holeEnd = NOW - 60 * 60_000;
  const { answers } = await readProm(promFake((target, at) => {
    if (target.startsWith("crawler") && at > holeEnd - 127 * 60_000 && at <= holeEnd) return undefined;
    return target === "portal_auth" && at > NOW - 3 * 60_000 ? 0 : 1;
  }), NOW);
  const uptime = answers.uptime as { labels: Record<string, string>; value: number }[];
  assert.deepEqual(uptime.map(series => [series.labels.target, Math.round(series.value * 1440)]), [["crawler_health", 1313], ["crawler_schema", 1313], ["portal_openapi", 1440], ["portal_auth", 1437]]);
  const output = uptimeMetrics(answers, NOW);
  assert.ok(output.metrics.probe_uptime_24h_pct! < 100);
  assert.deepEqual(output.flagged!.filter(row => row.kind === "uptime").map(row => row.excerpt.split(" ")[3]), ["crawler_health", "crawler_schema", "portal_auth"]);
  assert.equal(output.lastEventAt?.probe_uptime_24h_pct, Math.floor(NOW / 60_000) * 60_000);
});

test("a failed range read leaves the uptime not measured with its error, and the instant reads still count", async () => {
  const fake = promFake(() => 1);
  const { answers } = await readProm(async (query, span) => { if (query.range) throw new Error("Grafana HTTP 502: bad gateway"); return fake(query, span); }, NOW);
  const output = uptimeMetrics(answers, NOW);
  assert.equal(output.metrics.probe_uptime_24h_pct, -1);
  assert.equal(output.metrics.probes_down_now, 0);
  assert.equal(uptimeLights(output)[0]!.value, "not measured");
  assert.ok(output.flagged!.some(row => row.kind === "source_error" && row.excerpt.includes("HTTP 502")));
});

// 11-23: portal_instagram_profile failed every round with 503 proxy_provider_down while the owner stopped crawling (c230), and probes_down_now read 1.
test("a target the owner stopped for the lapsed proxy is flagged proxy_stopped and not counted down", async () => {
  const errorInfo = [
    { labels: { target: "portal_instagram_profile", error: "proxy_provider_down" }, value: 1 },
    { labels: { target: "portal_auth", error: "upstream_error" }, value: 1 },
  ];
  const stopped = proxyStopped(errorInfo);
  assert.deepEqual(stopped, ["portal_instagram_profile"]);
  assert.deepEqual((await readProm(promFake(() => 1, [{ target: "portal_live_tiktok", error: "proxy_provider_down" }]), NOW)).stopped, ["portal_live_tiktok"]);
  const up = [...UP, { labels: { target: "portal_instagram_profile" }, value: 0 }];
  const output = uptimeMetrics({ ...ANSWERS, up }, 0, {}, undefined, undefined, stopped);
  assert.equal(output.metrics.probes_down_now, 0);
  assert.deepEqual(kinds(output).filter(kind => kind === "down" || kind === "proxy_stopped"), ["proxy_stopped"]);
  assert.equal(uptimeMetrics({ ...ANSWERS, up }, 0).metrics.probes_down_now, 1);
});

test("n names what each metric read, and probe rows of no round read n 0 for the uptime, which lights.mjs shows as not measured (c249)", () => {
  const files = { prod: "A=1\nB=2\n", staging: "A=1\nB=2\n" };
  const env = { main: files, "dev/sieun": files };
  const uptime = UP.map(series => ({ ...series, rounds: 1440 }));
  const read = uptimeMetrics({ ...ANSWERS, uptime }, 0, env);
  assert.deepEqual(read.n, { probe_uptime_24h_pct: 5760, probes_down_now: 4, probe_age_min: 4, env_keys_staging_only: 4 });
  const empty = uptimeMetrics(ANSWERS, 0, { main: { prod: "", staging: "" }, "dev/sieun": { prod: "", staging: "" } });
  assert.equal(empty.n.probe_uptime_24h_pct, 0);
  assert.equal(empty.n.env_keys_staging_only, 0);
  assert.ok(kinds(empty).includes("env_empty"));
});
