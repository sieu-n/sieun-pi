// Guards d1's three first-day checks (fable auditor, ~/work/fable-waste-look-261129/alerts.md rows 2 and 4): the docs Send pane was empty from
// 10-29 to 11-28 while d1 read up, and the agents' web search got 397 HTTP 503 crawl_paused answers from 11-22 19:30Z to 11-25 20:26Z with no
// check naming it. The fixtures are the reads of 11-29.
import assert from "node:assert/strict";
import { test } from "node:test";
import { docsSendCode, docsSendVerdict, type DocsSendRead } from "../scripts/duties/portal-docs-send.ts";
import { refusalsSql, refusalVerdict, searchVerdict, websearchProbe } from "../scripts/duties/portal-house-tools.ts";
import { UNMEASURED, uptimeMetrics } from "../scripts/duties/portal-uptime.ts";

const AT = Date.parse("2026-11-29T00:00:00Z");
/** Send on the prod deployment of b842a1876a (before auto-sns-agent 1bfe10f00), opened signed out at /docs on 11-29. */
const OLD_BUNDLE: DocsSendRead = { signedIn: true, status: 401, body: "", pageErrors: [], consoleErrors: [
  "Failed to load resource: the server responded with a status of 404 ()",
  "Failed to load resource: the server responded with a status of 401 ()",
  "Error: Unrecognized extension value in extension set ([object Object]). This sometimes happens because multiple instances of @codemirror/state are loaded, breaking instanceof checks.",
] };
/** The same Send on 4ecc76d966, which carries the fix. */
const FIXED: DocsSendRead = { signedIn: true, status: 401, pageErrors: [], consoleErrors: OLD_BUNDLE.consoleErrors.slice(0, 2),
  body: '{\n  "error": {\n    "code": "invalid_api_key",\n    "message": "Missing or malformed API key."\n  }\n}' };

test("docs Send reads down on the old bundle's empty Body and script error, and up on the fixed bundle's JSON Body", () => {
  const old = docsSendVerdict(OLD_BUNDLE, AT);
  assert.equal(old.down, 1);
  assert.match(old.flag!.excerpt, /got HTTP 401 and a Body of 0 characters, with the script error Error: Unrecognized extension value/);
  assert.equal(docsSendVerdict(FIXED, AT).down, 0, "a 404 icon and the Send's own 401 are resource loads, not script errors");
  assert.equal(docsSendVerdict({ ...FIXED, body: "" }, AT).down, 1, "an empty Body alone is down");
  assert.equal(docsSendVerdict({ ...FIXED, pageErrors: ["TypeError: x is undefined"] }, AT).down, 1, "a JSON Body with a script error is down");
});

test("docs Send waits for the operation section longer than the slowest render seen on a loaded box", () => {
  const wait = Number(/section\.waitFor\(\{ timeout: (\d+) \}\)/.exec(docsSendCode("ticket"))?.[1]);
  assert.ok(wait >= 2 * 26_000, `the section wait is ${wait} ms, and the render took 26 s at load 430 on 12-04, so d1 read a false docs_send at 30 s`);
});

test("docs Send that never reached the signed-in docs is unmeasured, not up or down", () => {
  const none = docsSendVerdict({ error: "Clerk sign_in_tokens answered HTTP 401" }, AT);
  assert.equal(none.down, "unmeasured");
  assert.equal(none.flag!.kind, "source_error");
  assert.equal(docsSendVerdict({ signedIn: false, consoleErrors: [], pageErrors: [], error: "the sign-in did not hold" }, AT).down, "unmeasured");
});

test("the web search probe reads the skill's crawl_paused refusal of 11-22 to 11-25 as down, and a ready job as up", async () => {
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const paused = await websearchProbe("kb_live_x", async () => answer(503, { error: { code: "crawl_paused", message: "Live reads are paused for this workspace." } }));
  assert.deepEqual([paused.ok, paused.step, paused.status, paused.code], [false, "submit", 503, "crawl_paused"]);
  assert.match(searchVerdict(paused, AT).flag!.excerpt, /got HTTP 503 crawl_paused at its submit step/);
  const calls: string[] = [];
  const ready = await websearchProbe("kb_live_x", async url => {
    calls.push(String(url).replace("https://api.virev.ai", ""));
    if (calls.length === 1) return answer(202, { data: { status: "queued", status_url: "/v1/jobs/b1", results_url: "/v1/jobs/b1/results" } });
    if (calls.length === 2) return answer(200, { data: { status: "ready", status_url: "/v1/jobs/b1", results_url: "/v1/jobs/b1/results" } });
    return answer(200, { data: { results: [] } });
  }, async () => undefined);
  assert.equal(ready.ok, true);
  assert.deepEqual(calls, ["/v1/search/google?q=virev.ai&depth=1&mode=job", "/v1/jobs/b1", "/v1/jobs/b1/results"]);
  assert.equal(searchVerdict(ready, AT).down, 0);
});

test("house tool refusals read every house org's keyed refusal codes over the 24 h before the run, with an item per org and code", () => {
  const sql = refusalsSql(AT);
  assert.match(sql, /ts >= toDateTime64\('2026-11-28 00:00:00.000', 3, 'UTC'\) AND ts < toDateTime64\('2026-11-29 00:00:00.000', 3, 'UTC'\)/);
  // c281 (12-02): the house orgs come from the stored setting in product.house_orgs, never a typed list in this file.
  assert.match(sql, /AND api_key_id != ''\n AND \(org_id IN \(SELECT value FROM product\.house_orgs WHERE kind = 'id'\)/);
  assert.match(sql, /arrayExists\(prefix -> startsWith\(org_id, prefix\), \(SELECT groupArray\(value\) FROM product\.house_orgs WHERE kind = 'prefix'\)\)/);
  assert.doesNotMatch(sql, /'org_[A-Za-z0-9_]+'/);
  assert.match(sql, /http_status IN \(401, 402, 403, 409, 429\) OR error_code = 'crawl_paused'/);
  // 11-29: d3's probe reruns got 3 HTTP 409 sender_paused after Instagram challenged its sender, which is no refusal by the portal.
  // 11-30: Crawler guy's ig-resolve lab got 2 HTTP 403 scrape_blocked from Instagram under org_virev_websearch, a platform block.
  assert.match(sql, /error_code NOT IN \('sender_paused', 'account_paused', 'recipient_request_pending', 'recipient_pending', 'scrape_blocked', 'timeline_hidden', 'login_required'\)/);
  // The 11-23 read: d2's parity calls hit the crawl gate.
  const red = refusalVerdict([{ org: "org_virev_d2_monitoring", status: 409, code: "crawl_unpaid_paused", calls: 85, firstAt: Date.parse("2026-11-23T07:36:14Z") }], AT);
  assert.equal(red.down, 1);
  assert.equal(red.flags[0]!.excerpt, "house_tool_refused: org_virev_d2_monitoring got 85 HTTP 409 crawl_unpaid_paused answers in the last 24 h, first at 2026-11-23T07:36Z.");
  assert.deepEqual(refusalVerdict([], AT), { down: 0, flags: [] });
});

const UP = [{ labels: { target: "crawler_health" }, value: 1 }, { labels: { target: "crawler_schema" }, value: 1 }, { labels: { target: "portal_openapi" }, value: 1 }, { labels: { target: "portal_auth" }, value: 1 }];
const ANSWERS = { up: UP, uptime: UP, age: UP.map(series => ({ ...series, value: 60 })), p90: [{ labels: { target: "portal_openapi" }, value: 400 }], lastDown: [] };
const SEARCH_OK = { ok: true, step: "results" as const, status: 200, ms: 4000 };

test("the three checks count into probes_down_now with their own items, and an unread one makes it unmeasured", () => {
  const green = uptimeMetrics(ANSWERS, AT, {}, undefined, undefined, [], { docsSend: FIXED, search: SEARCH_OK, refusals: [] });
  assert.equal(green.metrics.probes_down_now, 0);
  assert.equal(green.n.probes_down_now, 7);
  const red = uptimeMetrics(ANSWERS, AT, {}, undefined, undefined, [], {
    docsSend: OLD_BUNDLE, search: { ok: false, step: "submit", status: 503, code: "crawl_paused", ms: 300 },
    refusals: [{ org: "org_virev_websearch", status: 429, code: "rate_limited", calls: 8, firstAt: AT - 3_600_000 }] });
  assert.equal(red.metrics.probes_down_now, 3);
  assert.deepEqual(red.flagged!.map(row => row.kind).filter(kind => ["docs_send", "websearch_refused", "house_tool_refused"].includes(kind)), ["docs_send", "websearch_refused", "house_tool_refused"]);
  const unread = uptimeMetrics(ANSWERS, AT, {}, undefined, undefined, [], { docsSend: FIXED, search: SEARCH_OK, refusals: { error: "Grafana HTTP 502" } });
  assert.equal(unread.metrics.probes_down_now, UNMEASURED);
  const floor = uptimeMetrics(ANSWERS, AT, {}, undefined, undefined, [], { docsSend: OLD_BUNDLE, search: SEARCH_OK, refusals: { error: "Grafana HTTP 502" } });
  assert.equal(floor.metrics.probes_down_now, 1, "a known failure is a floor even when another check was not read");
});
