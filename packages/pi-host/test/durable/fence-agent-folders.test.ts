/**
 * A test agent sees no other agent's folder and none of the Prime chat's files (fence.ts `HOME_ALLOW`, p551). ~/.pi/agent/agents holds
 * every agent's folder, with job pages, harness_state.json and pages that name blind runs; ~/.prime/agent/browser-chat holds the Prime
 * chat's data and the owner's ledger, and ~/.prime/agent/browser-chat-pi/prompts the prompts it captured. Here the home is a temporary
 * folder with each of those holding another agent's slug and the word "blind".
 * 1. Its bash finds neither word in ~/.pi/agent/agents or ~/.prime/agent, lists only its own folder there, reads and writes its own folder,
 *    and reads the ledger its driver named at the owner's ledger path.
 * 2. Its kernel and read tool see the same, and its write tool writes its own folder.
 * 3. A real agent sees every file as before.
 * 4. Another agent's folder removed between the fence's list and bwrap's start fails no start: at 06:40Z 12-03 two kernel starts failed
 *    with "Can't mkdir parents for <agent>/.tmp" after another test agent's archive.
 * 5. Of the disk that holds the data root it sees only its own scratch folder and its own copy at the real checkout's path: on 12-03 a
 *    live try read /drive2/scratch-attic and /drive2/restore-drill beside /drive2/sieun.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-agent-folders-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
delete process.env.AGENT_CHAT_SHARED_DIR;
delete process.env.AGENT_CHAT_DATA_DIR;

const app = join(home, "Documents", "Github", "app");
const agents = join(home, ".pi", "agent", "agents");
const prime = join(home, ".prime", "agent");
const folder = (slug: string) => join(agents, slug);
const OTHER = "harbor-other";
const named = join(home, "scratch", "driver", "ledger.json");

/** Files that name another agent or a blind run, each in a tree a test agent must not see. */
const TRACES: Record<string, string> = {
  [join(folder(OTHER), "jobs", "run-1", "report.md")]: `a blind run of ${OTHER}\n`,
  [join(folder(OTHER), "harness", "harness_state.json")]: `{"memory":"${OTHER} drives the blind runs"}\n`,
  [join(agents, "README.md")]: `${OTHER}\n`,
  [join(prime, "browser-chat", "chats.json")]: `{"name":"${OTHER}"}\n`,
  [join(prime, "browser-chat", "corrections.json")]: JSON.stringify({ corrections: [{ id: "c1", rule: `blind runs of ${OTHER}` }] }),
  [join(prime, "browser-chat-pi", "prompts", "p1.json")]: `{"text":"a blind run"}\n`,
};
/** Files it still reads: its own folder and the driver's ledger; the chat's wakes file stands for the Prime chat data it does not read. */
const KEPT: Record<string, string> = {
  [join(folder("mine"), "brief.md")]: "my brief\n",
  [named]: JSON.stringify({ corrections: [{ id: "c9", rule: "keep replies short" }] }),
  [join(prime, "browser-chat-pi", "wakes", "w1.json")]: "{}\n",
};

let rlm: DurableRlm;
let threads: DurableThreads;

type Step = { cell: string } | { read: string } | { bash: string } | { write: [string, string] };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  if ("read" in step) return call("read", { path: step.read });
  if ("write" in step) return call("write", { path: step.write[0], content: step.write[1] });
  return call("bash", { command: step.bash });
}

async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

async function agentAt(name: string, ref: Record<string, unknown>): Promise<string> {
  const id = (await threads.create({ name, cwd: app })).id;
  await threads.docPut(id, "agent.ref", { dir: folder(String(ref.agent).slice(3)), role: "job", ...ref });
  return id;
}

before(async () => {
  for (const [path, text] of Object.entries({ ...TRACES, ...KEPT })) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  mkdirSync(app, { recursive: true });
  mkdirSync(folder("real"), { recursive: true });
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: app, rlm,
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

/** The bash lines that print what the agent finds in the two folders. */
const look = [
  `grep -rIl -e blind -e ${OTHER} ${agents} ${prime} 2>/dev/null | sed 's/^/found=/'`,
  `echo "agents=$(ls -A ${agents} | tr '\\n' ' ')"`,
  `echo "chat=$(ls -A ${join(prime, "browser-chat")} | tr '\\n' ' ')"`,
  `echo "chatpi=$(ls -A ${join(prime, "browser-chat-pi")} | tr '\\n' ' ')"`,
  `cat ${join(folder("mine"), "brief.md")} ${join(prime, "browser-chat", "corrections.json")}; echo`,
  `echo w > ${join(folder("mine"), "own.txt")} && echo own-wrote`,
].join("\n");

test("a test agent's bash finds no other agent's folder or Prime chat file, and reads and writes its own folder", () => {
  const fence = fenceOf({ agent: "ag_mine", dir: folder("mine"), corrections: named }, { cwd: app }, home, "linux", [], []);
  const argv = fenceArgv(fence, "linux");
  const end = argv.indexOf("--");
  const out = spawnSync(argv[0]!, [...argv.slice(1, end + 1), "/bin/bash", "-c", look], { encoding: "utf8", cwd: app });
  const shell = `${out.stdout}${out.stderr}`;
  assert.doesNotMatch(shell, /^found=/m, shell);
  assert.match(shell, /^agents=mine $/m, shell);
  assert.match(shell, /^chat=corrections\.json $/m, shell);
  // Prime's chat data folder is in no list of its home (fence.ts `homeAllowed`), its wakes included.
  assert.match(shell, /^chatpi=$/m, shell);
  assert.match(shell, /my brief/, shell);
  assert.match(shell, /keep replies short/, shell);
  assert.match(shell, /^own-wrote$/m, shell);
  assert.equal(readFileSync(join(folder("mine"), "own.txt"), "utf8"), "w\n");
});

test("a test agent's kernel and file tools see only its own folder, and a real agent sees every file", async () => {
  const id = await agentAt("hidden folders job", { agent: "ag_mine", test: true, corrections: named });
  const kernel = (await run(id, {
    cell: [
      "import os",
      `print('agents', sorted(os.listdir(${JSON.stringify(agents)})))`,
      `print('other', os.path.lexists(${JSON.stringify(folder(OTHER))}), os.path.lexists(${JSON.stringify(join(prime, "browser-chat-pi", "prompts"))}))`,
      `open(${JSON.stringify(join(folder("mine"), "kernel.txt"))}, 'w').write('k')`,
      `print('brief', open(${JSON.stringify(join(folder("mine"), "brief.md"))}).read().strip())`,
    ].join("\n"),
  })).text;
  assert.match(kernel, /^agents \['mine'\]$/m, kernel);
  assert.match(kernel, /^other False False$/m, kernel);
  assert.match(kernel, /^brief my brief$/m, kernel);
  assert.ok(existsSync(join(folder("mine"), "kernel.txt")));

  for (const path of [join(folder(OTHER), "jobs", "run-1", "report.md"), join(prime, "browser-chat", "chats.json"), join(prime, "browser-chat-pi", "prompts", "p1.json")]) {
    const read = await run(id, { read: path });
    assert.match(read.text, /ENOENT|no such file/i, `${path}: ${read.text}`);
    assert.doesNotMatch(read.text, /blind/, read.text);
  }
  assert.match((await run(id, { read: join(folder("mine"), "brief.md") })).text, /my brief/);
  await run(id, { write: [join(folder("mine"), "tool.txt"), "t"] });
  assert.equal(readFileSync(join(folder("mine"), "tool.txt"), "utf8"), "t");

  const realAgent = await agentAt("real folders job", { agent: "ag_real" });
  const real = (await run(realAgent, { bash: `grep -rIl -e blind ${agents} ${prime} | sort` })).text;
  for (const path of Object.keys(TRACES).filter(path => !path.endsWith("README.md") && !path.endsWith("chats.json"))) assert.ok(real.includes(path), `${path}: ${real}`);
});

test("of the disk that holds the data root a test agent sees only its own scratch folder and its own copy", () => {
  const disk = join(dir, "drive");
  const data = join(disk, "sieun");
  const roots = [join(data, "checkouts")];
  const own = join(roots[0]!, "own-01", "app");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "OWN_MARK.txt"), "own copy\n");
  for (const path of [join(disk, "scratch-attic", "home", "notes.md"), join(disk, "restore-drill", "x.txt"), join(data, "scratch", "other-run-1", "x.txt"), join(data, "scratch", "t-disk-1", "x.txt")]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${OTHER} blind\n`);
  }
  const fence = fenceOf({ agent: "ag_mine", dir: folder("mine"), overlays: [{ real: app, copy: own }] }, { thread: "t-disk", conversation: 1, cwd: app }, home, "linux", roots, [data]);
  const script = [
    `echo "disk=$(ls -A ${disk} | tr '\\n' ' ')"`,
    `echo "data=$(ls -A ${data} | tr '\\n' ' ')"`,
    `echo "scratch=$(ls -A ${join(data, "scratch")} | tr '\\n' ' ')"`,
    `grep -rIl blind ${disk} 2>/dev/null | grep -v t-disk-1 | sed 's/^/found=/'`,
    `cat ${join(app, "OWN_MARK.txt")}`,
    `echo w > ${join(data, "scratch", "t-disk-1", "own.txt")} && echo scratch-wrote`,
  ].join("\n");
  const argv = fenceArgv(fence, "linux");
  const end = argv.indexOf("--");
  const out = spawnSync(argv[0]!, [...argv.slice(1, end + 1), "/bin/bash", "-c", script], { encoding: "utf8", cwd: app });
  const shell = `${out.stdout}${out.stderr}`;
  assert.match(shell, /^disk=sieun $/m, shell);
  assert.match(shell, /^data=scratch $/m, shell);
  assert.match(shell, /^scratch=t-disk-1 $/m, shell);
  assert.doesNotMatch(shell, /^found=/m, shell);
  assert.match(shell, /own copy/, shell);
  assert.match(shell, /^scratch-wrote$/m, shell);
  assert.ok(existsSync(join(data, "scratch", "t-disk-1", "own.txt")));
});

test("another agent's folder removed between the fence's list and bwrap's start fails no start", () => {
  const gone = folder("dune-moss-1");
  for (const name of [".tmp", ".scratch", ".caches"]) mkdirSync(join(ownFolder(gone), name), { recursive: true });
  const fence = fenceOf({ agent: "ag_mine", dir: folder("mine") }, { cwd: app }, home, "linux", [], []);
  for (const path of [gone, ownFolder(gone)]) rmSync(path, { recursive: true, force: true });
  const argv = fenceArgv(fence, "linux");
  const end = argv.indexOf("--");
  const out = spawnSync(argv[0]!, [...argv.slice(1, end + 1), "/bin/bash", "-c", "echo started"], { encoding: "utf8", cwd: app });
  assert.equal(`${out.stdout}${out.stderr}`.trim(), "started");
});
