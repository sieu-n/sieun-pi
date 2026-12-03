/**
 * A server line names the loop stall its handler began behind (`LoopStalls.before`), so a call that waited in its socket while the loop
 * stood still no longer reads as a fast call: on 11-28, 34 sweep calls waited 1.0 to 3.5 s behind the board clock with server lines of 1 to
 * 219 ms and no stall (~/work/p155-sweep/rig-split.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/request-late.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopStalls } from "../../server/request-log.ts";

/** This thread's CPU time in ms, which the stall's CPU reads (`LoopStalls`). */
const cpuMs = (): number => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
/**
 * Holds the loop until this thread ran `ms` on CPU. A hold of `ms` wall time gave the stall 31 ms of CPU at a box load near 345 on 12-03,
 * since the kernel ran other work in it, and the CPU checks below failed with no change to the code under test.
 */
function hold(ms: number): void {
  for (const until = cpuMs() + ms; cpuMs() < until;);
}
const turn = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Runs a stall check up to 3 times and passes on the first try that passes. On a loaded box the kernel can take this process off the CPU
 * for 50 ms or more between the stall timer and a read, which the code reads as a new stall on purpose: at a box load near 520 on 12-03
 * such gaps made a read right after the hold see 0 ms and 174 ms, and a line that began after it see a stall of 92 ms.
 */
async function onSomeTry(check: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await check();
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}

test("a handler that begins while the loop still stands, or right after its stall ended, reads the stall; a later one reads none", async () => {
  await onSomeTry(async () => {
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
});

test("a fast handler behind a stall names the stall's CPU time, which its own line's stall does not hold", async () => {
  await onSomeTry(async () => {
    const stalls = new LoopStalls();
    try {
      hold(300);
      // The handler begins in the turn the stall ended and is done in 1 ms; its response closes a turn later, after the stall timer ran.
      const began = performance.now();
      assert.ok(stalls.before(began) > 200);
      await turn(30);
      assert.equal(stalls.worst(performance.now()).stall, 0, "a line that began after the stall carries no stall of its own");
      const behind = stalls.behind(began);
      assert.ok(behind && behind.lateCpu > 200, `the stall behind the handler ran ${behind?.lateCpu} ms on CPU`);
      // A handler well after the stall began behind none, and a short stall is not named.
      // On a loaded box an idle loop stalls by itself with little CPU, so this reads "not the 300 ms hold", not none.
      await turn(150);
      const later = stalls.behind(performance.now());
      assert.ok((later?.lateCpu ?? 0) < 200, `a handler 150 ms after the stall read ${later?.lateCpu} ms of CPU behind it`);
    } finally {
      stalls.stop();
    }
  });
});
