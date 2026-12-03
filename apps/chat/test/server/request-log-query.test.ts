import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clientTimings, queryOf, RequestLog } from "../../server/request-log.ts";

// On 11-28 the pages around 10 Cmd K hits in one room logged as 10 reads of /api/c/ch_e6bd8de7/items, since `p` drops the query.
test("a line names its query's parameters in q, without their values", () => {
  assert.deepEqual(queryOf("/api/c/ch_e6bd8de7/items?around=p12"), { q: "around" });
  assert.deepEqual(queryOf("/api/search?q=board&limit=20&q=x"), { q: "q,limit" });
  assert.deepEqual(queryOf("/api/c/ch_e6bd8de7/items"), {});
  assert.deepEqual(queryOf(undefined), {});
});

test("a client line keeps a q of parameter names and drops any other q", () => {
  const [kept, dropped] = clientTimings({ samples: [
    { m: "GET", p: "/api/c/ch_e6bd8de7/items", q: "around", s: 200, ms: 230, bg: "ahead" },
    { m: "GET", p: "/api/search", q: "board words", s: 200, ms: 30 },
  ] });
  assert.equal(kept!.q, "around");
  assert.equal(dropped!.q, undefined);
});

// On 11-29 at 14:35 UTC a reload's room read counted as the owner's wait and no line said what the kept page lacked.
test("a client line keeps a why of item ids and field names and drops any other why", () => {
  const [kept, dropped] = clientTimings({ samples: [
    { m: "GET", p: "/api/c/ch_f7d79163/items", s: 200, ms: 234, why: "+p27,p26:thread+deliveries+reactions,-r:53483bfb" },
    { m: "GET", p: "/api/c/ch_f7d79163/items", s: 200, ms: 234, why: "the post's text" },
  ] });
  assert.equal(kept!.why, "+p27,p26:thread+deliveries+reactions,-r:53483bfb");
  assert.equal(dropped!.why, undefined);
});

// p488, 12-03: a search's line says how many of the page's own rows its key showed, so a slow first paint tells a miss from a slow render.
test("a client line keeps a held count of 0 or more whole rows, and drops any other", () => {
  const lines = clientTimings({ samples: [0, 10, -1, 2.5, "3"].map(held => ({ m: "GET", p: "/api/search", s: 200, ms: 300, held })) });
  assert.deepEqual(lines.map(line => line.held), [0, 10, undefined, undefined, undefined]);
});

// p488, 12-01: the page times the owner's key to the first Cmd K rows it paints, which the speed duty's search light reads.
test("a client line keeps a firstRows of 0 or more ms, rounded like ms on disk, and drops any other firstRows", async () => {
  const [kept, zero, negative, text, endless] = clientTimings({ samples: [
    { m: "GET", p: "/api/search", s: 200, ms: 310, firstRows: 12.34 },
    { m: "GET", p: "/api/search", s: 200, ms: 310, firstRows: 0 },
    { m: "GET", p: "/api/search", s: 200, ms: 310, firstRows: -3 },
    { m: "GET", p: "/api/search", s: 200, ms: 310, firstRows: "fast" },
    { m: "GET", p: "/api/search", s: 200, ms: 310, firstRows: null },
  ] });
  assert.deepEqual([kept!.firstRows, zero!.firstRows, negative!.firstRows, text!.firstRows, endless!.firstRows], [12.34, 0, undefined, undefined, undefined]);
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-first-rows-"));
  try {
    const log = new RequestLog(dir);
    log.write({ at: Date.UTC(2026, 11, 1, 10), src: "client", r: "/api/search", ...kept! });
    await log.flushed();
    assert.equal(JSON.parse(readFileSync(join(dir, "2026-12-01.jsonl"), "utf8")).firstRows, 12.3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
