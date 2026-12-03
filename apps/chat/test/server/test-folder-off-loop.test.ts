/**
 * Removing an archived test agent's folders never holds the chat server's loop (agents.ts `dropTestFolder`): `follow` runs on every thread
 * list read, and its rmSync of them stood the loop still 22 times in the 24 h to 21:30Z 12-03, up to 2,702 ms with 197 ms on CPU. On 12-04
 * at box load 30 a scratch folder of 50,000 files held this test's loop 360 and 402 ms with rmSync, and 43 to 52 ms with the walk, which
 * took 2.8 to 3.1 s; an idle server held it 18 to 21 ms.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/test-folder-off-loop.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { Agents } from "../../server/agents.ts";
import { start, until, type Running } from "./helpers.ts";

const FILES = 50_000;
const HELD_MS = 150;

/** The ms this thread has waited for a CPU while runnable, from Linux's /proc/thread-self/schedstat, or 0 where the file is missing. */
const cpuWaitMs = (): number => {
  try {
    return Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[1]) / 1e6;
  } catch {
    return 0;
  }
};

/**
 * The longest the loop stood between two runs of a 10 ms timer while `work` ran, past the 10 ms, less the thread's wait for a free CPU in
 * that gap, as packages/pi-host/test/loop-hold.ts measures it; a release's copy holds no pi-host test file to import.
 */
async function loopHold(work: () => Promise<void>): Promise<{ heldMs: number; lateMs: number; ms: number }> {
  const start = performance.now();
  let last = { at: start, waited: cpuWaitMs() };
  let heldMs = 0, lateMs = 0;
  const tick = (): void => {
    const now = { at: performance.now(), waited: cpuWaitMs() };
    lateMs = Math.max(lateMs, now.at - last.at - 10);
    heldMs = Math.max(heldMs, now.at - last.at - 10 - (now.waited - last.waited));
    last = now;
  };
  const timer = setInterval(tick, 10);
  try {
    await work();
    tick();
  } finally {
    clearInterval(timer);
  }
  return { heldMs, lateMs, ms: performance.now() - start };
}

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

test("a thread list read removes an archived test agent's scratch folder of 50,000 files without holding the loop", async () => {
  const agent = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name: "slow scratch probe", test: true })).body;
  const record = s.app.agents.record(agent.id)!;
  assert.equal((await s.send("PATCH", `/api/c/${agent.thread}`, { archived: true })).status, 200);
  await until(async () => s.app.agents.record(agent.id)?.archived, Boolean);
  // Only the records made below remove its folders from here on, so no thread list read of the server races them.
  s.app.agents.forgetDropped([record], new Set());

  // Its folder and a thread's ~/scratch folder written again after the archive, the second of a size whose rmSync holds the loop.
  mkdirSync(join(s.app.config.agentsDir, record.slug), { recursive: true });
  const scratch = join(s.app.config.dataDir, "scratch");
  const built = join(scratch, "building");
  for (let i = 0; i < FILES / 100; i++) {
    mkdirSync(join(built, String(i)), { recursive: true });
    for (let j = 0; j < 100; j++) writeFileSync(join(built, String(i), String(j)), "x");
  }
  const folder = join(scratch, `${record.workThread}-1`);
  renameSync(built, folder);
  const { store, state, host, config } = s.app.agents;
  const restarted = new Agents(store, state, host, config);

  const { heldMs, lateMs, ms } = await loopHold(async () => {
    restarted.follow(new Map());
    await until(async () => existsSync(folder), there => !there, 60_000);
  });
  console.log(`removal ${ms.toFixed(0)} ms, loop held ${heldMs.toFixed(1)} ms (${lateMs.toFixed(1)} ms late)`);
  assert.ok(heldMs < HELD_MS, `the loop stood still ${heldMs.toFixed(1)} ms`);
  await restarted.dropped();
  assert.equal(existsSync(join(s.app.config.agentsDir, record.slug)), false);
});
