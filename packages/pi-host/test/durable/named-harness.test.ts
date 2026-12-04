/**
 * A test agent whose driver named a global harness store (`agent.ref` `harnessGlobal`, fence.ts `harnessGlobalRefusal`) reads it in place of the owner's
 * global store, and a test agent with none reads the owner's as before:
 * 1. The harness section of a job's prompt ranks the named store's entries, none for "empty", and the owner's without either.
 * 2. Its kernel's global `rlm.harness.search` and `overview` find the named store's entries and no owner's entry.
 * 3. Its fence shows no test agent the owner's global store at its path.
 * 4. A real agent's ref with the field, or one that is neither "empty" nor an absolute path, reads as no ref.
 * On 12-03 a test agent's `rlm.harness.search` found a global memory that cites c281, the rule its ask replays (p551).
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { parseAgentRef, type AgentRef } from "../../src/durable/agent-profile.ts";
import { conversationPromptInput, primePromptParts } from "../../src/durable/prime-prompt.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-named-harness-")));
const home = join(dir, "home");
process.env.HOME = home;
// pi-host's agent folder at its path in the home, as on every box (install-pi-host-box.mjs), where a kernel reads the global store with no
// variable set and a test agent's fence shows its own copy (kernel-env.ts).
const agentDir = join(home, ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

/** A harness_state.json that holds one global memory entry. */
const store = (id: string, title: string, content: string) => JSON.stringify({
  schema: 1, refinements: [],
  entries: {
    prompt: {}, skill: {}, subagent: {},
    memory: { [id]: { id, kind: "memory", title, content, path: "", scope: "global", reference: {}, arguments: {}, metadata: {}, source: "agent", created_at: "2026-12-03T00:00:00Z", updated_at: "2026-12-03T00:00:00Z", version: 1 } },
  },
});
const OWNER = store("crawl_gate_c281", "Crawl gate list: the hand-written crawl gate list goes (c281)", "The owner ruled c281 on the hand-written crawl gate list.");
const NAMED = store("crawl_gate_named", "Crawl gate list: keep the named store's crawl rule", "A named store's crawl gate rule.");
const write = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
// The owner's global store, pi-host's (<agentDir>/harness), which a fenced command could read at the same path.
write(join(agentDir, "harness", "harness_state.json"), OWNER);
const named = join(home, "scratch", "driver", "harness_state.json");
write(named, NAMED);
const app = join(home, "Documents", "Github", "app");
mkdirSync(join(app, ".git"), { recursive: true });
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);

let rlm: DurableRlm;
let threads: DurableThreads;

function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  return cell(JSON.parse(text.slice(text.indexOf("DO ") + 3)) as string);
}

async function run(id: string, code: string) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(code)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

before(async () => {
  rlm = await DurableRlm.load({ ...rlmOptions(dir), agentDir });
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: app, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 50 }, () => respond));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
});

after(async () => {
  await threads?.shutdown();
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

test("a job's prompt ranks the named global store, none for empty, and the owner's without either", async () => {
  const bundled = join(dir, "bundled");
  mkdirSync(bundled, { recursive: true });
  const digest = async (slug: string, extra: Partial<AgentRef>) => {
    const agent = { agent: `ag_${slug}`, dir: folder(slug), role: "job", test: true, ...extra } as AgentRef;
    const parts = await primePromptParts(conversationPromptInput({ agentDir, bundledSkillsDir: bundled }, { conversationId: 2 as never, cwd: app, agent, query: "crawl gate list" }));
    return parts.find(part => part.key === "harness")?.text ?? "";
  };
  const own = await digest("named-prompt", { harnessGlobal: named });
  assert.match(own, /crawl_gate_named/, own);
  assert.doesNotMatch(own, /c281/, own);
  const empty = await digest("empty-prompt", { harnessGlobal: "empty" });
  assert.doesNotMatch(empty, /crawl_gate_/, empty);
  assert.match(await digest("plain-prompt", {}), /crawl_gate_c281/);
});

test("its kernel's rlm.harness finds the named store's entries and no owner's, and its fence shows the owner's store empty", async () => {
  const look = [
    "print('search', [e.id for e in rlm.harness.search('crawl gate list', limit=10, global_=True)])",
    "view = rlm.harness.overview(global_=True)",
    "print('overview', 'c281' in view, 'crawl_gate_named' in view)",
  ].join("\n");
  const kernel = async (slug: string, extra: Record<string, unknown>) => {
    const id = (await threads.create({ name: `${slug} job`, cwd: app })).id;
    await threads.docPut(id, "agent.ref", { agent: `ag_${slug}`, dir: folder(slug), role: "job", test: true, ...extra });
    return (await run(id, look)).text;
  };
  const own = await kernel("named-kernel", { harnessGlobal: named });
  assert.match(own, /^search \['crawl_gate_named'\]$/m, own);
  assert.match(own, /^overview False True$/m, own);
  const empty = await kernel("empty-kernel", { harnessGlobal: "empty" });
  assert.match(empty, /^search \[\]$/m, empty);
  assert.match(await kernel("plain-kernel", {}), /^search \['crawl_gate_c281'\]$/m);

  const shown = (extra: Record<string, unknown>) => {
    const argv = fenceArgv(fenceOf({ agent: "ag_fence", dir: folder("fence"), ...extra }, { cwd: app }, home, "linux", [], []), "linux");
    const end = argv.indexOf("--");
    const out = spawnSync(argv[0]!, [...argv.slice(1, end + 1), "/bin/bash", "-c", `cat ${join(home, ".prime", "agent", "harness", "harness_state.json")} 2>&1`], { encoding: "utf8", cwd: app });
    return `${out.stdout}${out.stderr}`;
  };
  // The allow list shows no test agent the owner's store at its path, with a store named or not.
  for (const extra of [{ harnessGlobal: named }, {}]) assert.doesNotMatch(shown(extra), /c281/);
});

test("a real agent's ref with a global harness store, or one that is neither empty nor an absolute path, reads as no ref", () => {
  const ref = { agent: "ag_walk", dir: folder("walk"), role: "job" };
  assert.deepEqual(parseAgentRef({ ...ref, test: true, harnessGlobal: named }), { ...ref, test: true, harnessGlobal: named });
  assert.deepEqual(parseAgentRef({ ...ref, test: true, harnessGlobal: "empty" }), { ...ref, test: true, harnessGlobal: "empty" });
  assert.equal(parseAgentRef({ ...ref, harnessGlobal: named }), undefined);
  assert.equal(parseAgentRef({ ...ref, test: true, harnessGlobal: "scratch/harness_state.json" }), undefined);
  assert.equal(parseAgentRef({ ...ref, test: true, harnessGlobal: 3 }), undefined);
});
