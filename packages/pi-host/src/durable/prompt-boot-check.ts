/**
 * The prompt step of an install's boot check (`scripts/install-pi-host-box.mjs`): one request and a follow-up on a scratch thread of each
 * kind, a plain chat, a work thread, a comm thread and a job thread, with a model that answers "ok" and calls nothing, and the sections of
 * a child job. It exits 1 with the error when a request does not end `done` or the model gets no system prompt, and the install then
 * switches nothing.
 *
 * The boot check asked only `durable_threads`, which builds no prompt. On 12-01 from 06:36:35Z to 06:38:15Z origin/main threw a
 * ReferenceError in `primePrompt` on every request, since 387a8ec0a had removed three consts that 56eae79cf called; a release of that
 * window would have passed the boot check and failed every turn after the restart.
 *
 * It reads the agent dir it is given, the box's own skills, rules and corrections ledger, and writes only under a temp folder.
 *   node --import tsx pi-host/src/durable/prompt-boot-check.ts --agent-dir ~/.prime/agent
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import type { AgentRef, PlatformAgent } from "./agent-profile.ts";
import { conversationPromptInput, primePromptParts, promptTools } from "./prime-prompt.ts";
import { DurableThreads } from "./threads.ts";

const MODEL = { provider: "anthropic", modelId: "claude-opus-5-5" };
const PLATFORM: PlatformAgent = { id: "ag_boot-check", name: "boot check" };

/** Runs the check against `agentDir` and returns each kind with the length of the system prompt its follow-up request got. */
export async function promptBootCheck(agentDir: string): Promise<Record<string, number>> {
  const dir = mkdtempSync(join(tmpdir(), "pi-host-prompt-boot-"));
  const cwd = join(dir, "cwd");
  const folder = join(dir, "agents", "boot-check");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "brief.md"), "The boot check's agent.\n");
  const seen: Message[][] = [];
  const prompt = { agentDir, tools: promptTools() };
  const threads = new DurableThreads({
    dir: join(dir, "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 4 }, () => ({ messages }: { messages: Message[] }) => {
        seen.push(messages);
        return fauxAssistantMessage("ok");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: cwd, prompt,
    // The work and comm role texts name the platform agent; the check's own agent stands in, so it asks no live chat server.
    platformAgent: async () => PLATFORM,
  });
  const refs: Record<string, AgentRef | null> = {
    chat: null,
    work: { agent: "ag_boot-check", dir: folder, role: "work" },
    comm: { agent: "ag_boot-check", dir: folder, role: "comm", room: "dm_boot-check", work: "00000000-0000-4000-8000-000000000000" },
    job: { agent: "ag_boot-check", dir: folder, role: "job" },
  };
  const sizes: Record<string, number> = {};
  try {
    for (const [kind, ref] of Object.entries(refs)) {
      const { id } = await threads.create({ name: `boot check ${kind}` });
      if (ref) await threads.docPut(id, "agent.ref", ref);
      for (const text of ["boot check", "boot check again"]) {
        const calls = seen.length;
        const { submission } = await threads.submit(id, { text });
        const { status } = await threads.wait(id, submission);
        if (status !== "done") throw new Error(`a ${kind} thread's request ended ${status}`);
        if (seen.length === calls) throw new Error(`a ${kind} thread's request reached no model call`);
        sizes[kind] = getCurrentSystemPrompt(seen.at(-1)!).length;
        if (!sizes[kind]) throw new Error(`a ${kind} thread's request sent the model no system prompt`);
      }
    }
    const child = await primePromptParts(conversationPromptInput(prompt, { conversationId: 2 as never, cwd, thread: { id: "boot-check", file: join(dir, "boot-check.sqlite"), name: "boot check" }, agent: refs.work! }));
    sizes["child job"] = child.reduce((sum, part) => sum + part.text.length, 0);
    if (!sizes["child job"]) throw new Error("a child job's prompt has no section");
    return sizes;
  } finally {
    await threads.shutdown().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { "agent-dir": { type: "string" } } });
  if (!values["agent-dir"]) {
    process.stderr.write("usage: prompt-boot-check.ts --agent-dir <dir>\n");
    process.exit(2);
  }
  try {
    process.stdout.write(`${JSON.stringify(await promptBootCheck(values["agent-dir"]))}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`prompt boot check failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  }
}
