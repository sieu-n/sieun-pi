/**
 * A held event loop leaves its stack in host.log (`src/held-loop.ts`). On 12-01 pi-host held its loop 13 min and earlyoom killed it with
 * no line naming the code that ran, because the stall line (`loop-stall.ts`) is written only when the loop comes back.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

/** Long enough for the child to start under tsx and for two 1 s holds to pass at a box load of several hundred. */
const WAIT_MS = 30_000;

test("a loop held in a for(;;) writes its stack, naming the spinning function, with rss, while it stays held", async () => {
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fixtures", "held-loop-spin.ts")], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  child.stderr.setEncoding("utf8");
  try {
    const held = await new Promise<string[]>(resolve => {
      const timer = setTimeout(() => resolve([]), WAIT_MS);
      child.stderr.on("data", (chunk: string) => {
        err += chunk;
        const lines = err.split("\n").filter(line => line.includes("loop held") && line.includes("spinForHeldLoopTest"));
        if (lines.length >= 2) { clearTimeout(timer); resolve(lines); }
      });
      child.on("exit", () => { clearTimeout(timer); resolve([]); });
    });
    assert.equal(held.length, 2, `expected two held-loop stacks naming spinForHeldLoopTest, stderr was:\n${err.slice(0, 3000)}`);
    assert.match(held[0]!, /pi-host loop held \d+ s since \d\d:\d\d:\d\d\.\d{3}Z \| rss \d+ MB, swap \d+ MB, main thread state \w/);
    assert.match(held[0]!, /its stack: (get node:internal\S+ < )?spinForHeldLoopTest [^ ]*held-loop-spin\.ts:(9|10|11) /);
  } finally {
    child.kill("SIGKILL");
  }
});
