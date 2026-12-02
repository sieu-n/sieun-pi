/**
 * The prompt and the kernel agree on who may spawn: a job of a job reads "Recursive agent depth: 2" with no spawn guide, and its
 * rlm.spawn is the one the kernel refuses (`prime-prompt.ts` conversationDepth and spawnDepthLimit, `rlm.ts` spawn; board step p467).
 *
 * Before, every conversation but the root was built as depth 1. In the 14 days to 11-30, 1,857 of 3,203 jobs were jobs of jobs whose
 * prompt said depth 1 and carried the spawn guide, and 61 of them tried a spawn the kernel refused (~/work/p467-prompt-slop/job/REPORT.md).
 *
 * A thread that an agent's thread starts with rlm.create_session holds the agent's job ref before its first input (`threads.ts`
 * createSession), so its first request reads as a job's. Before, apps/chat's poll wrote that ref after the first request, and the thread
 * began with the chat's brief and corrections block.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { AgentDoc, ROOT_CONVERSATION_ID, type AgentState } from "@earendil-works/pi-durable";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { JOB_REMOVED_TOOLS } from "../../src/durable/agent-profile.ts";
import { rootJobGuideline } from "../../src/durable/prime-prompt.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, firstUser, lastText, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-spawn-depth-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

let chat: Server;
let rlm: DurableRlm;
before(async () => {
  await testPython();
  // A chat with no wakes, so a child's hold never asks the live chat.
  chat = createServer((_request, response) => response.end(JSON.stringify({ wakes: [] })));
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: `http://127.0.0.1:${(chat.address() as AddressInfo).port}` });
});
after(async () => {
  await rlm?.shutdown();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a job of a job is told depth 2 with no spawn guide, and the kernel refuses its rlm.spawn", { timeout: 180_000 }, async () => {
  const prompts: { root?: string; job?: string; deep?: string } = {};
  let refusal: string | undefined;
  const model = (messages: Message[]): ReturnType<typeof say> => {
    const first = firstUser(messages);
    const last = lastText(messages);
    if (first.startsWith("[task from parent]\n\ntry a spawn")) {
      prompts.deep ??= getCurrentSystemPrompt(messages);
      if (last.startsWith("[task from parent]")) return cell(`try:\n    await rlm.spawn("one more level", name="deeper")\n    print("spawned")\nexcept Exception as error:\n    print("refusal:", error)`);
      if (last.includes("refusal:") || last.includes("spawned")) refusal ??= last;
      return say("done");
    }
    if (first.startsWith("[task from parent]")) {
      prompts.job ??= getCurrentSystemPrompt(messages);
      if (last.startsWith("[task from parent]")) return cell(`g = await rlm.spawn("try a spawn", name="deep")\nprint("spawned", g.name)`);
      return say("waiting");
    }
    prompts.root ??= getCurrentSystemPrompt(messages);
    if (last === "spawn") return cell(`a = await rlm.spawn("spawn a job of your own", name="job")\nprint("spawned", a.name)`);
    return say("ok");
  };
  const options = rlmOptions(dir);
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "threads"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => ({ messages }: { messages: Message[] }) => model(messages)));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
    prompt: { agentDir: options.agentDir, bundledSkillsDir: options.bundledSkillsDir, ledgerDir: join(options.agentDir, "browser-chat") },
  });
  try {
    const { id } = await threads.create({ name: "spawn depth" });
    const first = await threads.submit(id, { text: "spawn" });
    assert.equal((await threads.wait(id, first.submission)).status, "done");
    await until("the deep job's spawn try", async () => refusal, 120_000);
    const guide = /An `rlm` object is already in your global namespace\. `await rlm\.spawn\('sub-task', name='api-reviewer'\)` spawns a child/;
    assert.match(prompts.root!, /Recursive agent depth: 0\n/);
    assert.match(prompts.job!, /Recursive agent depth: 1\n/);
    assert.match(prompts.job!, guide, "a job of the root may spawn, and its prompt says how");
    assert.match(prompts.job!, /\n# Delegating to sub-agents\n/);
    assert.match(prompts.job!, /You are a child agent spawned by spawn depth\. /, "the thread spawned the job");
    assert.match(prompts.deep!, /Recursive agent depth: 2\n/);
    assert.match(prompts.deep!, /You are a child agent spawned by job\. /, "the job spawned its own job, so the line names the job and not the thread");
    assert.doesNotMatch(prompts.deep!, guide);
    assert.doesNotMatch(prompts.deep!, /\n# Delegating to sub-agents\n/);
    assert.match(refusal!, /refusal: .*rlm\.spawn refused: this session is at depth 2 and RLM_MAX_DEPTH is 2/, "the kernel refuses the spawn the prompt left out");
  } finally {
    await threads.shutdown();
  }
});

test("a thread an agent's thread starts with rlm.create_session reads as that agent's job from its first request", { timeout: 180_000 }, async () => {
  const folder = join(dir, "agents", "vent");
  mkdirSync(folder, { recursive: true });
  const seen = new Map<string, string>();
  let work = "";
  const options = rlmOptions(dir);
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "sessions"),
    models: threadId => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 50 }, () => ({ messages }: { messages: Message[] }) => {
        if (!seen.has(threadId)) seen.set(threadId, getCurrentSystemPrompt(messages));
        if (threadId !== work) return say("job done");
        return lastText(messages) === "start the job" ? cell(`s = await rlm.create_session("Check the crawler's queue.", name="queue check")\nprint("started", s.session_id)`) : say("started");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
    prompt: { agentDir: options.agentDir, bundledSkillsDir: options.bundledSkillsDir, ledgerDir: join(options.agentDir, "browser-chat") },
  });
  try {
    work = (await threads.create({ name: "vent" })).id;
    await threads.docPut(work, "agent.ref", { agent: "ag_vent", dir: folder, role: "work" });
    const first = await threads.submit(work, { text: "start the job" });
    assert.equal((await threads.wait(work, first.submission)).status, "done");
    const job = await until("the started thread's first request", async () => [...seen.keys()].find(id => id !== work));
    assert.deepEqual(await threads.docGet(job, "agent.ref"), { agent: "ag_vent", dir: folder, role: "job" }, "the ref apps/chat would write (agent-folder.ts agentRef)");
    const prompt = seen.get(job)!;
    assert.ok(prompt.includes(`${rootJobGuideline("vent", job).map(line => `- ${line}\n`).join("")}`), "the job's lines, with the scratch folder of its own thread");
    assert.match(prompt, /\[corrections\] The owner's corrections that bind jobs, live from the ledger/);
    assert.doesNotMatch(prompt, /This session is a chat|The owner's corrections in force/);
    assert.match(prompt, /Recursive agent depth: 0\n/);
    const state = await (await threads.thread(job)).harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT) as AgentState;
    assert.deepEqual(state.tools, { remove: [...JOB_REMOVED_TOOLS] }, "and a job's tools filter, set before its first input");
    assert.match(seen.get(work)!, /The owner is the CTO and your agent is the VP for its area\./, "the work thread that started it reads its work brief as before");
  } finally {
    await threads.shutdown();
  }
});
