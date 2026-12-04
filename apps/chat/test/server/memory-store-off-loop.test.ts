/**
 * An agent folder read opens the agent's memory.sqlite on a worker thread, so the open's wait on the store's writer leaves the server's loop
 * free. A store's first open in a process writes its schema row (pi-harness memory-store.ts `SCHEMA`), and on the loop that wait held the
 * server 1,086 ms at 21:15:14Z 12-04 (GET /api/agents/:id/duties). Here another process holds a write on the store for 1.5 s. At box load 465
 * on 12-04, with the open on the loop, a 50 ms timer set before the read found the loop held 1,470 ms; with the open on the worker, 62 ms at
 * most, and the read returns the same folder.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/memory-store-off-loop.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeMemoryStores, memoryDbPath, putMemory } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import type { HarnessEntry } from "../../../../packages/pi-harness/src/core/store.ts";
import { AgentFolders } from "../../server/agent-folder.ts";
import type { AgentRecord } from "../../server/agent-store.ts";

const HOLD_MS = 1_500;

/** The ms this thread has waited for a CPU while runnable, from Linux's /proc/thread-self/schedstat, or 0 where the file is missing. */
const cpuWaitMs = (): number => {
  try {
    return Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[1]) / 1e6;
  } catch {
    return 0;
  }
};

const holder = (path: string): string => `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(${JSON.stringify(path)});
db.exec("BEGIN IMMEDIATE");
db.exec("UPDATE memory_meta SET value = value");
process.stdout.write("locked\\n");
setTimeout(() => { db.exec("COMMIT"); db.close(); }, ${HOLD_MS});
`;

const entry = (id: string, at: string): HarnessEntry => ({
  id, kind: "memory", title: `the ${id} entry`, content: `what ${id} holds`, path: "general", scope: "local", reference: {}, arguments: {}, metadata: {},
  source: "agent", created_at: at, updated_at: at, version: 1,
});

test("an agent folder read whose memory store waits on a writer leaves the loop free and returns the folder after", async () => {
  const agentsDir = mkdtempSync(join(tmpdir(), "memory-store-off-loop-"));
  const agent = { id: "ag_probe", slug: "probe" } as AgentRecord;
  const harness = join(agentsDir, "probe", "harness");
  mkdirSync(harness, { recursive: true });
  writeFileSync(join(agentsDir, "probe", "brief.md"), "Probe the memory store.\n");
  putMemory(harness, [entry("older", "2026-12-04T10:00:00.000000+00:00"), entry("newer", "2026-12-04T11:00:00.000000+00:00")]);
  // This process opens the store again at the read, as the chat server does at an agent's first folder read after a start.
  closeMemoryStores();
  const child = spawn(process.execPath, ["-e", holder(memoryDbPath(harness))], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  try {
    await new Promise<void>(resolve => child.stdout.once("data", () => resolve()));
    const set = performance.now();
    const waited = cpuWaitMs();
    let late = -1;
    let held = -1;
    const fired = new Promise<void>(resolve => setTimeout(() => {
      late = performance.now() - set - 50;
      // The part of the delay the thread spent waiting for a free CPU on a loaded box is no hold of the loop.
      held = late - (cpuWaitMs() - waited);
      resolve();
    }, 50));
    const folder = await new AgentFolders(() => ({ agentsDir })).read(agent);
    const readMs = performance.now() - set;
    await fired;
    console.log(`the read took ${Math.round(readMs)} ms; the 50 ms timer fired ${Math.round(late)} ms late, ${Math.round(held)} ms of it with the loop held`);
    assert.ok(held < 500, `the loop was held ${Math.round(held)} ms while the store waited on its writer`);
    assert.equal(folder.brief.text, "Probe the memory store.\n");
    assert.equal(folder.brief.preview, "Probe the memory store.");
    assert.equal(folder.brief.exists, true);
    assert.equal(folder.workingMemory.exists, false);
    assert.equal(folder.memory.exists, true);
    assert.equal(folder.memory.count, 2);
    assert.deepEqual(folder.memory.entries.map(e => e.title), ["the newer entry", "the older entry"]);
  } finally {
    await exited;
    rmSync(agentsDir, { recursive: true, force: true });
  }
});
