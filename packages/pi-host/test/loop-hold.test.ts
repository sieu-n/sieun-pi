import { strict as assert } from "node:assert";
import { loadavg } from "node:os";
import { test } from "node:test";
import { loopHold } from "./loop-hold.ts";

const HOLD_MS = 200;
/** A hold begins up to 10 ms before the timer is due, and that part is the timer's own interval. */
const HELD_AT_LEAST_MS = HOLD_MS - 20;
/** `process.threadCpuUsage` is in Node 23.9 and later, and @types/node 22 does not declare it. */
const threadCpuMs = (): number => {
  const used = (process as unknown as { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage();
  return (used.user + used.system) / 1000;
};
const said = (what: string, hold: { heldMs: number; lateMs: number }): string =>
  `${what} read as held ${Math.round(hold.heldMs)} ms, with the timer ${Math.round(hold.lateMs)} ms late, at load ${loadavg()[0]!.toFixed(0)}`;

test("a turn that uses 200 ms of the thread's CPU reads as a hold of its length", async () => {
  const hold = await loopHold(async () => {
    const start = threadCpuMs();
    while (threadCpuMs() - start < HOLD_MS);
  });
  console.log(said("200 ms of CPU in one turn", hold));
  assert.ok(hold.heldMs >= HELD_AT_LEAST_MS, said("200 ms of CPU in one turn", hold));
});

test("a turn that sleeps 200 ms in a blocking call reads as a hold of its length", async () => {
  const hold = await loopHold(async () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HOLD_MS);
  });
  console.log(said("a 200 ms sleep in one turn", hold));
  assert.ok(hold.heldMs >= HELD_AT_LEAST_MS, said("a 200 ms sleep in one turn", hold));
});

test("a 300 ms wait that leaves the loop free reads as no hold, however late the box runs the timer", async () => {
  const hold = await loopHold(() => new Promise<void>(resolve => setTimeout(resolve, 300)));
  console.log(said("a 300 ms wait with the loop free", hold));
  assert.ok(hold.heldMs < 30, said("a 300 ms wait with the loop free", hold));
});
