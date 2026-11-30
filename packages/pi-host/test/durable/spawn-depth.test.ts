/**
 * The prompt and the kernel agree on who may spawn: a job of a job reads "Recursive agent depth: 2" with no spawn guide, and its
 * rlm.spawn is the one the kernel refuses (`prime-prompt.ts` conversationDepth and spawnDepthLimit, `rlm.ts` spawn; board step p467).
 *
 * Before, every conversation but the root was built as depth 1. In the 14 days to 11-30, 1,857 of 3,203 jobs were jobs of jobs whose
 * prompt said depth 1 and carried the spawn guide, and 61 of them tried a spawn the kernel refused (~/work/p467-prompt-slop/job/REPORT.md).
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, firstUser, lastText, rlmOptions, say, until } from "./rlm-rig.ts";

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
    assert.match(prompts.deep!, /Recursive agent depth: 2\n/);
    assert.doesNotMatch(prompts.deep!, guide);
    assert.doesNotMatch(prompts.deep!, /\n# Delegating to sub-agents\n/);
    assert.match(refusal!, /refusal: .*rlm\.spawn refused: this session is at depth 2 and RLM_MAX_DEPTH is 2/, "the kernel refuses the spawn the prompt left out");
  } finally {
    await threads.shutdown();
  }
});
