/**
 * A Linux test agent's own agent folder lists what a fresh real agent's folder lists (p551, 12-03). Before, a builder's folder inside its
 * fence listed .caches, .scratch, .tmp, corrections.json and harness-global and no brief.md, and Wren Hollow 527's first write to
 * <agent folder>/.scratch/example-com.png failed with EACCES. Those files now sit in the folder beside its agent folder (own-ledger.ts
 * `ownFolder`), which the fence shows at the paths their readers use.
 * 1. A real agent and a test agent each get a brief.md, as the chat server writes it, and run one kernel cell and one bash call.
 * 2. The test agent's listing of its own folder, from its kernel and from its bash tool inside its fence, equals the real agent's.
 * 3. Its /tmp, ~/scratch, ~/.local/state, its ledger and its global harness store still work, and their files land beside its folder.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { PRIME_SKILLS_LINK } from "../../src/durable/skill-lists.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-own-folder-"));
const home = join(dir, "home");
process.env.HOME = home;
for (const name of ["AGENT_CHAT_SHARED_DIR", "AGENT_CHAT_DATA_DIR"]) delete process.env[name];
const agentDir = join(home, ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const durable = join(agentDir, "pi-host", "durable");
const app = join(home, "Documents", "Github", "app");
const agents = join(home, ".pi", "agent", "agents");
const realFolder = join(agents, "fresh-real");
const testFolder = join(agents, "fresh-test");
const TAG = `own-folder-${process.pid}`;

let rlm: DurableRlm;
let threads: DurableThreads;

type Step = { cell: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  return "cell" in step ? cell(step.cell) : call("bash", { command: step.bash });
}

async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

/** A thread of an agent whose folder holds the brief the chat server writes at its create (apps/chat agent-folder.ts `writeBrief`). */
async function agentThread(folder: string, test: boolean): Promise<string> {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "brief.md"), "# Brief\n\nBuild the page.\n");
  const id = (await threads.create({ name: `${test ? "test" : "real"} agent job`, cwd: app })).id;
  await threads.docPut(id, "agent.ref", { agent: `ag_${folder.split("/").at(-1)}`, dir: folder, role: "job", ...test ? { test: true } : {} });
  return id;
}

const LIST = (folder: string) => `import os\nprint('listed=' + ' '.join(sorted(os.listdir(${JSON.stringify(folder)}))))`;
const listed = (text: string): string[] => /^listed=(.*)$/m.exec(text)?.[1]?.split(" ").filter(Boolean) ?? [];

before(async () => {
  mkdirSync(join(agentDir, "browser-chat"), { recursive: true });
  writeFileSync(join(agentDir, "browser-chat", "corrections.json"), JSON.stringify({ corrections: [{ id: "c900", rule: `the rule of ${TAG}` }] }));
  mkdirSync(join(agentDir, "harness"), { recursive: true });
  writeFileSync(join(agentDir, "harness", "harness_state.json"), JSON.stringify({ schema: 1, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} }, refinements: [] }));
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  const options = rlmOptions(dir);
  mkdirSync(join(agentDir, "pi-host"), { recursive: true });
  symlinkSync(options.bundledSkillsDir, join(agentDir, "pi-host", PRIME_SKILLS_LINK));
  rlm = await DurableRlm.load({ ...options, agentDir, venvRoot: durable });
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: durable, defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: app, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => respond));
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

test("a test agent's own folder lists what a fresh real agent's folder lists, and its own files work beside it", { skip: process.platform !== "linux" }, async () => {
  const real = await agentThread(realFolder, false);
  const fenced = await agentThread(testFolder, true);
  const realListed = listed((await run(real, { cell: LIST(realFolder) })).text);
  await run(real, { bash: "true" });

  const kernel = (await run(fenced, {
    cell: [
      LIST(testFolder),
      `open('/tmp/${TAG}.txt', 'w').write('tmp\\n')`,
      `os.makedirs(os.path.expanduser('~/scratch/${TAG}'), exist_ok=True)`,
      `open(os.path.expanduser('~/scratch/${TAG}/shot.png'), 'w').write('png\\n')`,
      // Where pi-rlm's harness.py and the board skill read with no variable set, as in a real kernel (kernel-env.ts).
      "import importlib",
      "store = importlib.import_module('rlm.harness')._state_file(global_=True)",
      "print('harness=' + ('read' if 'entries' in open(store).read() else 'empty'))",
      "print('ledger=' + open(os.path.join(os.environ['PRIME_AGENT_CODING_AGENT_DIR'], 'browser-chat', 'corrections.json')).read())",
      "print('names=' + ','.join(n for n in ('RLM_GLOBAL_HARNESS_STATE_DIR', 'CORRECTIONS_LEDGER', 'SVC_UNITS') if n in os.environ))",
    ].join("\n"),
  })).text;
  const shell = (await run(fenced, {
    bash: [
      `echo "listed=$(ls -A ${testFolder} | tr '\\n' ' ')"`,
      `mkdir -p ~/.local/state/${TAG} && echo mine > ~/.local/state/${TAG}/x && echo state=wrote`,
      `echo note > ${join(testFolder, "note.txt")} && echo own=wrote`,
    ].join("\n"),
  })).text;
  // The real agent's folder holds the same names after the same steps, read again now that its bash call has run.
  const realNow = readdirSync(realFolder).sort();

  assert.ok(realListed.includes("brief.md"), `real: ${realListed.join(" ")}`);
  assert.deepEqual(listed(kernel), realListed, `kernel: ${kernel}\nreal: ${realListed.join(" ")}`);
  assert.deepEqual(listed(shell), realNow, `bash: ${shell}\nreal: ${realNow.join(" ")}`);
  for (const name of [".tmp", ".scratch", ".caches", "corrections.json", "harness-global"]) assert.ok(!listed(shell).includes(name), shell);

  // The folder beside its agent folder (own-ledger.ts `ownFolder`).
  const own = join(agents, ".fresh-test");
  assert.equal(readFileSync(join(own, ".tmp", `${TAG}.txt`), "utf8"), "tmp\n");
  assert.equal(readFileSync(join(own, ".scratch", TAG, "shot.png"), "utf8"), "png\n");
  assert.equal(readFileSync(join(own, ".caches", ".local", "state", TAG, "x"), "utf8"), "mine\n");
  assert.ok(!existsSync(join(home, "scratch", TAG)), "his ~/scratch takes no write");
  assert.match(kernel, /^harness=read$/m, kernel);
  assert.match(kernel, /^names=$/m, kernel);
  assert.match(kernel, new RegExp(`ledger=.*the rule of ${TAG}`), kernel);
  assert.ok(existsSync(join(own, "corrections.json")) && existsSync(join(own, "harness-global", "harness_state.json")), readdirSync(own).join(" "));
  assert.match(shell, /^state=wrote$/m, shell);
  assert.match(shell, /^own=wrote$/m, shell);
  assert.equal(readFileSync(join(testFolder, "note.txt"), "utf8"), "note\n");
});
