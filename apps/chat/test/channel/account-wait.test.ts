/**
 * The words of a room's line for turns that wait for a model account (web/src/pages/channel/present.ts `accountWaitLine`), and of a run's
 * place in the box's turn queue (`placeText`, server/queue.ts `waitingPlace`).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/channel/account-wait.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitingPlace } from "../../server/queue.ts";
import { accountWaitLine, placeText, slotWaitText, STATUS_TEXT } from "../../web/src/pages/channel/present.ts";

const NOW = Date.parse("2026-11-29T21:00:00Z");
const since = (minutes: number, seconds = 0): number => NOW - minutes * 60_000 - seconds * 1000;

test("one agent's wait reads as a sentence with whole minutes, and as hours from the sixtieth", () => {
  assert.deepEqual(accountWaitLine([{ name: "API portal", since: since(12, 40) }], NOW), { text: "API portal waits for a model account", waited: "12 min" });
  assert.deepEqual(accountWaitLine([{ name: "API portal", since: since(60) }], NOW), { text: "API portal waits for a model account", waited: "1 h" });
  assert.deepEqual(accountWaitLine([{ name: "API portal", since: since(75) }], NOW), { text: "API portal waits for a model account", waited: "1 h 15 min" });
});

test("there is no line before the first minute fills, for no wait, or for a start the page's clock has not reached", () => {
  assert.equal(accountWaitLine([{ name: "vent", since: since(0, 59) }], NOW), null);
  assert.equal(accountWaitLine([], NOW), null);
  assert.equal(accountWaitLine([{ name: "vent", since: NOW + 5_000 }], NOW), null);
  assert.equal(accountWaitLine([{ name: "vent", since: since(1) }], NOW)?.waited, "1 min");
});

test("several agents share the line, which counts from the longest wait", () => {
  const waits = [{ name: "vent", since: since(12) }, { name: "API portal", since: since(3) }];
  assert.deepEqual(accountWaitLine(waits, NOW), { text: "vent and API portal wait for a model account", waited: "12 min" });
  const three = [...waits, { name: "devops guy", since: since(2) }];
  assert.deepEqual(accountWaitLine(three, NOW), { text: "vent, API portal and devops guy wait for a model account", waited: "12 min" });
  const four = [...three, { name: "gpt guy", since: since(1) }];
  assert.deepEqual(accountWaitLine(four, NOW), { text: "vent, API portal and 2 more wait for a model account", waited: "12 min" });
});

test("a sleeping run with nothing more known keeps one wording on the room's line and on a member's row", () => {
  assert.equal(slotWaitText("vent"), "vent waits for a model slot");
  assert.equal(STATUS_TEXT.sleeping, "Waiting for a model slot");
  assert.equal(slotWaitText(), STATUS_TEXT.sleeping);
});

test("only a run in line in the box's turn queue reads as waiting there; an owner mark the run has not taken reads as nothing", () => {
  assert.equal(placeText({ state: "queued", position: 3, total: 7 }), "waits in line for a model turn, 3 of 7");
  // On 12-01 at 18:43 KST a Mac test agent's DM read "starts next as your turn" under his post while its turn waited for an account,
  // which asks no turn, so pi-pool's mark sat untaken (~/work/p491-mac-account-line).
  assert.equal(placeText({ state: "marked" }), null);
  assert.equal(waitingPlace({ state: "marked" }), undefined, "the server sends a page no marked place");
  assert.deepEqual(waitingPlace({ state: "queued", position: 1, total: 2 }), { state: "queued", position: 1, total: 2 });
  assert.equal(placeText({ state: "working", kind: "owner" }), null);
});
