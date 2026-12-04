// 12-03: d2 runs once a day and cached=auto serves only a read saved in the last 24 h, so every run read the last run's routes live
// through GeoNode, 64 on staging for 16.2 MB and 68 on prod for 14.6 MB. The run now asks for the stored answer first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRequest, jobRequest, probe, storedFirst, storedOnly, unstored, type Operation, type ProbeRequest } from "../scripts/duties/portal-parity.ts";

const liveRead: Operation = { parameters: [
  { name: "handle", in: "query", required: true, example: "nike" },
  { name: "cached", in: "query", schema: { default: "auto" } },
] };
const select: Operation = { parameters: [{ name: "handle", in: "query", required: true, example: "nike" }, { name: "max_age", in: "query" }] };

test("a read that documents cached or max_age asks for the stored answer", () => {
  assert.deepEqual(buildRequest("GET /v1/instagram/profile", liveRead), { method: "GET", path: "/v1/instagram/profile", query: { handle: "nike", cached: "cache_only" } });
  assert.deepEqual(buildRequest("GET /v2/instagram/creator", select), { method: "GET", path: "/v2/instagram/creator", query: { handle: "nike", max_age: "any" } });
  assert.deepEqual(buildRequest("GET /v1/search/bing", { parameters: [{ name: "q", in: "query", required: true, example: "virev" }] }).valueOf(),
    { method: "GET", path: "/v1/search/bing", query: { q: "virev" } });
});

test("a job-mode request walks two pages, so it reads at the default freshness", () => {
  const request = buildRequest("GET /v1/instagram/user_feed", liveRead) as ProbeRequest;
  assert.deepEqual(jobRequest(request).query, { handle: "nike", max_pages: "2" });
  assert.deepEqual(unstored({ method: "GET", path: "/x", query: { cached: "live", max_age: "0" } }).query, { cached: "live", max_age: "0" });
});

test("a 404 not_cached goes out once more without the stored input, and any other answer goes out once", async (t) => {
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    sent.push(url.search);
    return url.searchParams.get("cached") === "cache_only"
      ? new Response(JSON.stringify({ error: { code: "not_cached", message: "Nothing saved for nike. Call again with cached=auto to fetch it." } }), { status: 404 })
      : new Response(JSON.stringify({ data: {} }), { status: 200 });
  });
  const org = { id: "org_1", key: "kb_live_x" };
  const request = buildRequest("GET /v1/instagram/profile", liveRead) as ProbeRequest;
  const send = (sentRequest: ProbeRequest, note: string) => probe("https://api.test", org, "GET /v1/instagram/profile", sentRequest, note, 10_000, [0, 0]);
  const answer = await storedFirst(send, request, "docs example");
  assert.deepEqual(sent, ["?handle=nike&cached=cache_only", "?handle=nike"]);
  assert.equal(answer.status, 200);
  assert.match(answer.note, /nothing was stored/);
  sent.length = 0;
  await storedFirst(send, unstored(request), "docs example");
  assert.deepEqual(sent, ["?handle=nike"]);
});

// 12-04: other readers refresh page 1 live through the day, so the stored page 1's cursor is new each run and its page 2 never stored;
// 12 page 2 reads went live on prod for 8.67 MB.
test("a page 2 that finds nothing stored reads as not reached, and any other page 2 answer stays as it is", () => {
  const missed = storedOnly({ op: "GET /v1/x page 2", verdict: "portal", status: 404, ms: 260, code: "not_cached", note: "page 2 with its own cursor" });
  assert.equal(missed.verdict, "unprobed");
  assert.equal(missed.status, 0);
  assert.equal(missed.ms, 0);
  const broken = { op: "GET /v1/x page 2", verdict: "portal" as const, status: 500, ms: 300, code: "internal", note: "page 2 with its own cursor" };
  assert.equal(storedOnly(broken), broken);
});
