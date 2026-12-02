/**
 * The run behind slow-first-entry.test.ts, in a plain process so the loop's hold leaves out node:test's async hook (loop-hold.ts). It builds
 * a thread of JOBS jobs, drops its kept tree nodes, and reads the tree while each first-entry prepare sleeps SLOW_FIRST_ENTRY_MS
 * (slow-first-entry-prepare.ts). A cheap read of the same thread is sent PING_AFTER_MS into the tree read. It prints one JSON line.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID, type Harness } from "@earendil-works/pi-durable";
import { DeliverTask } from "../../src/durable/children.ts";
import { DurableThreads, type TreeNode } from "../../src/durable/threads.ts";
import { loopHold } from "../loop-hold.ts";
import { MODEL } from "./crash-scenario.ts";

const JOBS = 30;
const PING_AFTER_MS = 100;

const flag = process.env.SLOW_FIRST_ENTRY_FLAG;
if (!flag) throw new Error("slow-first-entry-run: set SLOW_FIRST_ENTRY_FLAG");
const scratch = mkdtempSync(join(tmpdir(), "pi-host-slow-first-entry-"));
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const threads = new DurableThreads({
  dir: join(scratch, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, primeRoots: null,
  models: () => {
    const models = createModels();
    models.setProvider(fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] }).provider);
    return models;
  },
});

type Open = { harness: Harness; treeNodes: Map<number, TreeNode> };
const openOf = (id: string) => (threads as unknown as { thread(id: string): Promise<Open> }).thread(id);

try {
  const work = await threads.create({ name: "work" });
  const { harness } = await openOf(work.id);
  await harness.commit(async tx => {
    for (let i = 0; i < JOBS; i++) {
      const owner = await tx.createTask(DeliverTask, {
        parent: ROOT_CONVERSATION_ID, child: 0, thread: work.id, name: `job ${i}`, content: "", from: work.id, via: "rlm.spawn", requestId: `rlm-task:${i}`, whenBusy: "steer",
      }, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true });
      const job = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
      await tx.appendEntry(job.id, { kind: "pi.user", model: [{ role: "user", content: `Build page ${i} of the relay site.`, timestamp: 1_700_000_000_000 + i }] } as never);
    }
  }, BACKGROUND_CONTEXT);
  const warm = await threads.tree(work.id);
  (await openOf(work.id)).treeNodes.clear();

  writeFileSync(flag, "");
  let pingMs = -1;
  const ping = new Promise<void>(resolve => {
    const due = performance.now() + PING_AFTER_MS;
    setTimeout(() => void threads.entries(work.id, { limit: 1 }).then(() => { pingMs = performance.now() - due; resolve(); }), PING_AFTER_MS);
  });
  const { value: nodes, heldMs, ms } = await loopHold(() => threads.tree(work.id));
  await ping;
  console.log(JSON.stringify({ nodes: nodes.length, same: JSON.stringify(nodes) === JSON.stringify(warm), treeMs: Math.round(ms), heldMs: Math.round(heldMs), pingMs: Math.round(pingMs) }));
} finally {
  rmSync(flag, { force: true });
  await threads.shutdown();
  rmSync(scratch, { recursive: true, force: true });
}
