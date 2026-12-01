// Guards p483 (12-01): a job whose start names no model runs the host's job default (models.ts `jobDefaults`, Opus 5.5 at high on every
// box, c31), whatever model the thread that starts it runs, and a PATCH of one job's model moves that job only (threads.ts `setJob`).
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { rlmOptions, textOf } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-job-model-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const OPUS = "anthropic/claude-opus-5-5";
const FABLE = "anthropic/claude-fable-5-2";
/** The model each request went to, by the first user text of its conversation. */
const asked: { first: string; model: string }[] = [];

const firstText = (messages: readonly Message[]): string => {
  const first = messages.find(m => m.role === "user");
  return typeof first?.content === "string" ? first.content : (first?.content ?? []).map(c => (c.type === "text" ? c.text : "")).join("");
};
const lastText = (messages: readonly Message[]): string => {
  const last = messages.at(-1);
  return last && last.role !== "system" ? textOf(last.content as never) : "";
};
const cell = (code: string) => fauxAssistantMessage([fauxToolCall("ipython", { code })], { stopReason: "toolUse" });

let rlm: DurableRlm;
let threads: DurableThreads;
before(async () => {
  await testPython();
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    dir: join(dir, "threads"),
    models: () => {
      const faux = fauxProvider({ provider: "anthropic", models: [{ id: "claude-opus-5-5" }, { id: "claude-fable-5-2" }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 60 }, () => ({ messages }: { messages: Message[] }, _options: unknown, _state: unknown, model: { provider: string; id: string }) => {
        const first = firstText(messages);
        asked.push({ first, model: `${model.provider}/${model.id}` });
        const last = lastText(messages);
        if (first === "spawn" && last === "spawn") {
          return cell(`a = await rlm.spawn("job a", name="a")\nb = await rlm.spawn("job b", name="b", model="${FABLE}")\nprint(a.model, b.model)`);
        }
        if (first === "tool" && last === "tool") return fauxAssistantMessage([fauxToolCall("subagent", { task: "job c", name: "c" })], { stopReason: "toolUse" });
        return fauxAssistantMessage("ok");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: { provider: "anthropic", modelId: "claude-fable-5-2" },
    defaultThinkingLevel: "medium",
    defaultCwd: dir,
    rlm,
  });
});
after(async () => {
  await threads?.shutdown();
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

async function jobs(thread: string, count: number) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const nodes = (await threads.tree(thread)).filter(node => node.parent !== null);
    if (nodes.length >= count) return nodes;
    if (Date.now() > deadline) throw new Error(`thread ${thread} has ${nodes.length} jobs, not ${count}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test("rlm.spawn starts a job with no model= on the job default, not its Fable parent's model, and one with model= on that model", async () => {
  writeFileSync(join(dir, "agent", "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-5", defaultThinkingLevel: "high" }));
  const thread = await threads.create({ name: "fable agent", model: { provider: "anthropic", modelId: "claude-fable-5-2" }, thinkingLevel: "high" });
  const { submission } = await threads.submit(thread.id, { text: "spawn" });
  assert.equal((await threads.wait(thread.id, submission)).status, "done");
  const [a, b] = await jobs(thread.id, 2);
  assert.deepEqual([a!.model, b!.model], [OPUS, FABLE]);
  const until = Date.now() + 60_000;
  while (!asked.some(r => r.first.includes("job a")) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(asked.find(r => r.first.includes("job a"))?.model, OPUS, "job a's request went to Opus 5.5");
  assert.equal(asked.find(r => r.first === "spawn")?.model, FABLE, "the parent stays on its own model");
});

test("the subagent tool starts its job on the job default, and setJob moves that one job from its next request while the root keeps its model", async () => {
  const thread = await threads.create({ name: "tool agent", model: { provider: "anthropic", modelId: "claude-fable-5-2" }, thinkingLevel: "high" });
  const { submission } = await threads.submit(thread.id, { text: "tool" });
  assert.equal((await threads.wait(thread.id, submission)).status, "done");
  const [c] = await jobs(thread.id, 1);
  assert.equal(c!.model, OPUS);

  const set = await threads.setJob(thread.id, c!.id, { model: { provider: "anthropic", modelId: "claude-fable-5-2" }, thinkingLevel: "low" });
  assert.deepEqual(set, { model: FABLE, thinkingLevel: "low" });
  const root = threads.list().find(row => row.id === thread.id)!;
  assert.equal(`${root.provider}/${root.modelId} ${root.thinkingLevel}`, `${FABLE} high`, "the thread's root keeps its model");
  assert.deepEqual((await threads.tree(thread.id)).map(node => node.model), [FABLE, FABLE]);

  const before = asked.length;
  const next = await threads.submit(thread.id, { text: "again", conversation: c!.id });
  assert.equal((await threads.wait(thread.id, next.submission)).status, "done");
  assert.ok(asked.slice(before).length > 0 && asked.slice(before).every(r => r.model === FABLE), "the job's next request goes to its new model");

  await assert.rejects(threads.setJob(thread.id, 1, { model: { provider: "anthropic", modelId: "claude-opus-5-5" } }), /root/);
});
