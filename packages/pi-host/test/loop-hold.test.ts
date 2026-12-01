import { strict as assert } from "node:assert";
import { loadavg } from "node:os";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { heldIn, loopHold } from "./loop-hold.ts";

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

test("a turn whose GCs cost the thread 150 ms of CPU reads as a hold of that CPU", async () => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const live = Array.from({ length: 2_000_000 }, (_, n) => ({ n, text: `row ${n}` }));
  const hold = await loopHold(async () => {
    const start = threadCpuMs();
    while (threadCpuMs() - start < 150) collect();
  });
  console.log(said(`full GCs of ${live.length} live rows for 150 ms of CPU in one turn`, hold));
  assert.ok(hold.heldMs >= 130, said("150 ms of CPU in GCs in one turn", hold));
});

test("a sleep inside a GC counts, less the part in which a helper thread waited for a CPU", () => {
  // Three gaps measured on 12-01: free CPUs at load 31, then one CPU shared with three busy loops.
  assert.equal(heldIn({ wall: 49, ran: 15, waited: 0, gc: 36, helperWaited: 0 }), 39);
  assert.equal(heldIn({ wall: 152, ran: 11, waited: 43, gc: 127, helperWaited: 91 }), 11);
  assert.equal(heldIn({ wall: 110, ran: 6, waited: 18, gc: 97, helperWaited: 76 }), 6);
  assert.equal(heldIn({ wall: 1010, ran: 0, waited: 0, gc: 0, helperWaited: 400 }), 1000, "a sleep outside a GC counts whole");
  assert.equal(heldIn({ wall: 210, ran: 200, waited: 0, gc: 200, helperWaited: 150 }), 200, "a GC on the thread's own CPU counts whole");
});

test("a 300 ms wait that leaves the loop free reads as no hold, however late the box runs the timer", async () => {
  const hold = await loopHold(() => new Promise<void>(resolve => setTimeout(resolve, 300)));
  console.log(said("a 300 ms wait with the loop free", hold));
  assert.ok(hold.heldMs < 30, said("a 300 ms wait with the loop free", hold));
});
