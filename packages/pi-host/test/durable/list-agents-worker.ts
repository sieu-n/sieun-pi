/**
 * The process list-agents-rows.test.ts measures. It gives a work thread <jobs> done jobs beside <roots> open roots, lists the work thread's
 * agents, adds one entry to a job and one to a root, lists again, and writes both listings to <out> with how long each held the loop.
 *
 * The listing runs here and not in the test's process because Node's test runner switches on an async hook there whose init and destroy
 * run for every promise (v26.12.1, internal/test_runner/harness.js, setupProcessState), and pi-host runs with no async hook. On 11-30 at
 * loads of 50 to 67 the first listing took 2.5 to 3.1 s and held the loop 66 to 127 ms under the runner, with 765 of its 2,711 ms of CPU in
 * the hook's frames and minor GCs of 40 to 85 ms, against 0.9 to 1.5 s, 19 to 47 ms and minor GCs of 5 to 17 ms in a plain process
 * (~/work/p457-loud-checks/tail/p457-h2-list-agents-rows/report.md).
 *
 *   node --import tsx pi-host/test/durable/list-agents-worker.ts <dir> <out> <jobs> <roots>
 */
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID, type ConversationId, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { DeliverTask, RlmChildDoc } from "../../src/durable/children.ts";
import { DurableRlm, type RlmThread } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { loopHold, type LoopHold } from "../loop-hold.ts";
import { MODEL } from "./crash-scenario.ts";
import { rlmOptions } from "./rlm-rig.ts";

export type Row = Record<string, unknown> & { sessionId: string; sessionName: string; messageCount?: number; latestMessage?: { text?: string } };
/** What the worker writes to <out>. `changed` names the job and the root that got an entry between the two listings. */
export interface Listed {
  work: string;
  jobs: number[];
  roots: string[];
  changed: { job: number; root: string };
  first: LoopHold<Row[]>;
  second: LoopHold<Row[]>;
}

const [dir, out, jobCount, rootCount] = process.argv.slice(2);
if (!dir || !out || !jobCount || !rootCount) throw new Error("usage: list-agents-worker.ts <dir> <out> <jobs> <roots>");
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const user = (text: string) => ({ kind: "pi.message", model: [{ role: "user", content: text, timestamp: 0 }] }) as never;
const answer = (text: string) => ({ kind: "pi.message", model: [fauxAssistantMessage(text)] }) as never;

/** The host request a kernel's `agent_observe.list_agents()` sends, called the way the kernel's relay calls it. */
interface Requests {
  slot(thread: RlmThread, conversation: number): unknown;
  hostRequest(slot: unknown, request: { type: string }): Promise<{ current: Row; agents: Row[] }>;
  threads: Map<string, RlmThread>;
}

const rlm = await DurableRlm.load(rlmOptions(dir));
const threads = new DurableThreads({
  dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, primeRoots: null, rlm,
  models: () => {
    const models = createModels();
    models.setProvider(fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] }).provider);
    return models;
  },
});

const harnessOf = async (id: string) => (await (threads as unknown as { thread(id: string): Promise<{ harness: Harness }> }).thread(id)).harness;

/**
 * `count` job conversations of the root, each with a task, a done status and two messages. It resolves once every task ended: since
 * pi-durable 1.5 the scheduler ends 2,500 such tasks in one pass of about 1 s, which would otherwise land inside the timed listing.
 */
async function addJobs(harness: Harness, thread: string, count: number): Promise<number[]> {
  const tasks: TaskId[] = [];
  const jobs = await harness.commit(async tx => {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      // A delivery to no conversation ends at once, so the job owns its conversation and nothing runs in it.
      const task = await tx.createTask(DeliverTask, {
        parent: ROOT_CONVERSATION_ID, child: 0, thread, name: `job ${i}`, content: "", from: thread, via: "rlm.spawn", requestId: `rlm-task:${i}`, whenBusy: "steer",
      }, { ownership: { kind: "conversation" }, conversationId: ROOT_CONVERSATION_ID, background: true });
      tasks.push(task);
      const job = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
      Object.assign(await tx.doc(RlmChildDoc, job.id), { id: `sub-${i}`, name: `job ${i}`, task: `Build page ${i}.`, createdAt: 1, status: "done" });
      await tx.appendEntry(job.id, user(`[task from parent]\n\nBuild page ${i}.`));
      await tx.appendEntry(job.id, answer(`Page ${i} is built.`));
      ids.push(job.id);
    }
    return ids;
  }, BACKGROUND_CONTEXT);
  for (const task of tasks) await harness.waitForTask(task, BACKGROUND_CONTEXT);
  return jobs;
}

/** One list_agents of the work thread's root, with how long it held the loop while it went. */
function listed(work: string): Promise<LoopHold<Row[]>> {
  const requests = rlm as unknown as Requests;
  const slot = requests.slot(requests.threads.get(work)!, ROOT_CONVERSATION_ID);
  return loopHold(async () => (await requests.hostRequest(slot, { type: "agent_observe.list" })).agents);
}

const work = await threads.create({ name: "work" });
const harness = await harnessOf(work.id);
const jobs = await addJobs(harness, work.id, Number(jobCount));
const roots: string[] = [];
for (let i = 0; i < Number(rootCount); i++) {
  const root = await threads.create({ name: `root ${String(i).padStart(3, "0")}` });
  await (await harnessOf(root.id)).commit(async tx => {
    for (let n = 0; n < 10; n++) await tx.appendEntry(ROOT_CONVERSATION_ID as ConversationId, n % 2 ? answer(`Answer ${n} of root ${i}.`) : user(`Ask ${n} of root ${i}.`));
  }, BACKGROUND_CONTEXT);
  roots.push(root.id);
}

const first = await listed(work.id);
const changed = { job: jobs[7]!, root: roots[3]! };
await harness.commit(async tx => { await tx.appendEntry(changed.job as ConversationId, user("Add a footer.")); }, BACKGROUND_CONTEXT);
await (await harnessOf(changed.root)).commit(async tx => { await tx.appendEntry(ROOT_CONVERSATION_ID as ConversationId, answer("Root 3 has news.")); }, BACKGROUND_CONTEXT);
const second = await listed(work.id);

writeFileSync(out, JSON.stringify({ work: work.id, jobs, roots, changed, first, second } satisfies Listed));
await threads.shutdown();
await rlm.shutdown();
