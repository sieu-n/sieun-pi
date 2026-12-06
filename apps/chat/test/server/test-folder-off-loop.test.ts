/**
 * Removing an archived test agent's folders never holds the chat server's loop (agents.ts `dropTestFolder`): `follow` runs on every thread
 * list read, and its rmSync of them stood the loop still 22 times in the 24 h to 21:30Z 12-03, up to 2,702 ms with 197 ms on CPU. On 12-04
 * at box load 30 a scratch folder of 50,000 files held this test's loop 360 and 402 ms with rmSync, and 43 to 52 ms with the walk, which
 * took 2.8 to 3.1 s; an idle server held it 18 to 21 ms.
 * Wall time failed at box load 400 to 800 on 12-06 (316.6 ms, and 160.3 ms with 34 s removal), past the CPU wait schedstat shows, while our
 * code ran no long call. So the bound is the loop thread's own CPU time in its longest gap, against an rmSync of the same folder in the same
 * run: at load 220 the walk's worst gap used 74 ms of CPU, 39 ms of it a GC, and rmSync's 415 ms.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/test-folder-off-loop.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { Agents } from "../../server/agents.ts";
import { start, until, type Running } from "./helpers.ts";

const FILES = 50_000;

/** The ms this thread has run on a CPU, from Linux's /proc/thread-self/schedstat. */
const cpuMs = (): number => Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[0]) / 1e6;

/**
 * The most CPU time the loop thread used between two runs of a 10 ms timer while `work` ran, and how late the latest run came. CPU time
 * stays the same when a busy box makes the thread wait for a core, or for its GC helpers, so load alone does not change it.
 */
async function loopHold(work: () => Promise<void>): Promise<{ heldMs: number; lateMs: number; ms: number }> {
  const start = performance.now();
  let last = { at: start, cpu: cpuMs() };
  let heldMs = 0, lateMs = 0;
  const tick = (): void => {
    const now = { at: performance.now(), cpu: cpuMs() };
    lateMs = Math.max(lateMs, now.at - last.at - 10);
    heldMs = Math.max(heldMs, now.cpu - last.cpu);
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

/** Writes 50,000 one-byte files into `dir`, in folders of 100. */
function build(dir: string): void {
  for (let i = 0; i < FILES / 100; i++) {
    mkdirSync(join(dir, String(i)), { recursive: true });
    for (let j = 0; j < 100; j++) writeFileSync(join(dir, String(i), String(j)), "x");
  }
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
  build(built);
  const folder = join(scratch, `${record.workThread}-1`);
  renameSync(built, folder);
  const { store, state, host, config } = s.app.agents;
  const restarted = new Agents(store, state, host, config);

  const walk = await loopHold(async () => {
    restarted.follow(new Map());
    await until(async () => existsSync(folder), there => !there, 300_000);
  });
  // The control: rmSync of a folder of the same size, which held the loop before the walk.
  build(built);
  const control = await loopHold(async () => rmSync(built, { recursive: true, force: true }));
  const line = (r: typeof walk): string => `${r.ms.toFixed(0)} ms, loop held ${r.heldMs.toFixed(1)} ms on CPU (${r.lateMs.toFixed(1)} ms late)`;
  console.log(`removal ${line(walk)}; rmSync ${line(control)}`);
  assert.ok(walk.heldMs < control.heldMs / 2, `the loop used ${walk.heldMs.toFixed(1)} ms of CPU in one gap, rmSync ${control.heldMs.toFixed(1)} ms`);
  await restarted.dropped();
  assert.equal(existsSync(join(s.app.config.agentsDir, record.slug)), false);
});
