import assert from "node:assert/strict";
import { test } from "node:test";
import { clientTimings, queryOf } from "../../server/request-log.ts";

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
