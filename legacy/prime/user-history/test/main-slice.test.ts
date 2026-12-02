// The chat's main thread asks for a short EEVDF slice. At 04:23:48Z on 12-02 its event loop stalled 1,182 ms on us-metal02 under 5.3 runnable
// tasks a core, and on the default 2.8 ms slice it waited for a CPU about as long as it ran.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAIN_SLICE_NS, shortenMainSlice } from "../src/main-slice.ts";

const slice = (): number => Number(/^se\.slice\s*:\s*(\d+)/m.exec(readFileSync(`/proc/${process.pid}/sched`, "utf8"))?.[1]);

test("the main thread runs on the short slice after the call", { skip: process.platform !== "linux" }, async () => {
  const lines: string[] = [];
  await shortenMainSlice(line => lines.push(line));
  assert.deepEqual(lines, [`main slice: ${MAIN_SLICE_NS / 1e6} ms`]);
  assert.equal(slice(), MAIN_SLICE_NS);
  assert.ok(MAIN_SLICE_NS < 2_800_000, "shorter than the kernel's default");
});
