/**
 * A tree read whose first-entry read sleeps 5 s never holds pi-host's loop. On 12-02 at 07:50:38Z a `durable_tree` of 6fad56ba held the loop
 * 34.4 s: the read-only connection first-entry.ts opened on the loop sat 32.5 s in its first prepare, in the kernel, under the box's memory
 * pressure (~/work/p531-pihost-34s-stall/stall-fix/report.md). The read now runs on doc-peek's worker, so while it sleeps the loop stays
 * free and another read of the thread answers; the tree itself answers when the read ends, with the nodes it gave before.
 *
 * The run sits in its own process (slow-first-entry-run.ts) with slow-first-entry-prepare.ts loaded on every thread, the worker's too.
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const SLOW_MS = 5_000;
/** The bound the stall goal sets for a cheap command during a read is 300 ms (cold-tree.test.ts); this asks for 200. */
const HELD_MS = 200;
/**
 * The read beside the tree is timed on the wall clock, which also counts the loop's wait for a CPU: at load 621 a 10 ms timer ran up to
 * 863 ms late (loop-hold.ts), and in this test's first run at load ~600 the read answered 316 ms late with the loop held 7 ms. Half the
 * sleep stays far from both, and on the old code the read waited out the whole sleep, 5,058 ms.
 */
const PING_MS = SLOW_MS / 2;

const scratch = mkdtempSync(join(tmpdir(), "pi-host-slow-first-entry-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("a tree whose first-entry read sleeps 5 s holds the loop under 200 ms, and a read beside it answers before the sleep is half over", { timeout: 120_000 }, async () => {
  const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  const execArgv = process.execArgv.filter(arg => !arg.startsWith("--test"));
  const { stdout } = await promisify(execFile)(process.execPath, [...execArgv, "--import", pathToFileURL(here("slow-first-entry-prepare.ts")).href, here("slow-first-entry-run.ts")], {
    env: { ...process.env, SLOW_FIRST_ENTRY_FLAG: join(scratch, "slow"), SLOW_FIRST_ENTRY_MS: String(SLOW_MS) },
  });
  const run = JSON.parse(stdout.trim().split("\n").at(-1)!) as { nodes: number; same: boolean; treeMs: number; heldMs: number; pingMs: number };
  console.log(`tree of ${run.nodes} nodes in ${run.treeMs} ms; it held the loop at most ${run.heldMs} ms, and a read sent 100 ms in answered ${run.pingMs} ms late`);
  assert.ok(run.treeMs >= SLOW_MS - 100, `the tree took ${run.treeMs} ms, so the slow read did not run`);
  assert.ok(run.same, "the tree gives the nodes it gave before the slow read");
  assert.ok(run.heldMs < HELD_MS, `the tree held the loop ${run.heldMs} ms`);
  assert.ok(run.pingMs < PING_MS, `a read beside the tree answered ${run.pingMs} ms after it was sent`);
});
