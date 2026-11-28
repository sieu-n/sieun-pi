/**
 * A server line names the loop stall its handler began behind (`LoopStalls.before`), so a call that waited in its socket while the loop
 * stood still no longer reads as a fast call: on 11-28, 34 sweep calls waited 1.0 to 3.5 s behind the board clock with server lines of 1 to
 * 219 ms and no stall (~/work/p155-sweep/rig-split.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/request-late.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopStalls } from "../../server/request-log.ts";

/** Holds the loop on CPU for `ms`. */
function hold(ms: number): void {
  for (const until = performance.now() + ms; performance.now() < until;);
}
const turn = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("a handler that begins while the loop still stands, or right after its stall ended, reads the stall; a later one reads none", async () => {
  const stalls = new LoopStalls();
  try {
    hold(600);
    const open = stalls.before(performance.now());
    assert.ok(open > 400, `a handler in the same turn as the stall read ${open} ms`);
    // The stall timer runs in the next turn and records the stall; a handler right after it began behind that stall.
    await turn(25);
    const ended = stalls.before(performance.now());
    assert.ok(ended > 400, `a handler right after the stall ended read ${ended} ms`);
    // On a loaded box an idle loop stalls 50 to 365 ms by itself (request-log.ts `LoopStalls`), so this reads "not the 600 ms stall", not 0.
    await turn(150);
    const later = stalls.before(performance.now());
    assert.ok(later < 400, `a handler 150 ms after the stall read ${later} ms`);
  } finally {
    stalls.stop();
  }
});
