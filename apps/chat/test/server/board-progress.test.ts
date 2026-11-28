/**
 * The percent on a row of the Board page's Plans list (web/src/pages/board/model.ts). On 11-29 vent's row read "202 of 203 done" and
 * "100%" side by side, because the percent was rounded to the nearest whole number.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { donePercent } from "../../web/src/pages/board/model.ts";

test("a plan with an open step never reads 100%", () => {
  assert.equal(donePercent({ done: 202, total: 203 }), 99);
  assert.equal(donePercent({ done: 388, total: 401 }), 96);
  assert.equal(donePercent({ done: 1, total: 1000 }), 0);
});

test("a plan with every step done reads 100%, and an empty plan reads 0%", () => {
  assert.equal(donePercent({ done: 18, total: 18 }), 100);
  assert.equal(donePercent({ done: 0, total: 0 }), 0);
});
