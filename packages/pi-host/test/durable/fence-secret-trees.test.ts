/**
 * A test agent reads none of the owner's secret folders that sit outside the credential list (fence.ts `HOME_ALLOW`, p551). On 12-03 a
 * survey of what a fenced command could read on pi-host release-834221a found prime-sync's copy of his GitHub token in ~/.config/prime-sync,
 * the Vercel CLI's and Hyprnote's stores, code-server's config, and keys in tool output under ~/backups, ~/scratch-proj-f, ~/tmp-lim and
 * ~/wiki-box-work. Here each holds a planted stand-in value.
 * 1. From its bash tool a cat of each planted file fails, and a grep of the folders that hold them finds the value nowhere.
 * 2. Its read tool gets "no such file" for each.
 * 3. Its kernel starts and imports its skills, and finds none of the files either.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { PRIME_SKILLS_LINK } from "../../src/durable/skill-lists.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-secret-trees-"));
const home = join(dir, "home");
process.env.HOME = home;
const agentDir = join(home, ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const durable = join(agentDir, "pi-host", "durable");
const app = join(home, "Documents", "Github", "app");
const VALUE = `standin${randomBytes(12).toString("hex")}`;

/** One planted file in each folder, at the name the survey found a secret under. */
const PLANTED = [
  join(".config", "prime-sync", "github-token"),
  join(".config", "code-server", "config.yaml"),
  join(".local", "share", "com.vercel.cli", "auth.json"),
  join(".local", "share", "com.hyprnote.stable", "store.json"),
  join("backups", "one", "env.txt"),
  join("scratch-proj-f", "out", "tool.log"),
  join("tmp-lim", "notes.txt"),
  join("wiki-box-work", "page.md"),
].map(path => join(home, path));
/** A file beside them in a folder the fence shows (fence.ts `HOME_ALLOW`), which stays readable. */
const KEPT = join(home, ".config", "matplotlib", "matplotlibrc");

let rlm: DurableRlm;
let threads: DurableThreads;

type Step = { cell: string } | { read: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  if ("read" in step) return call("read", { path: step.read });
  return call("bash", { command: step.bash });
}

async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

before(async () => {
  for (const path of [...PLANTED, KEPT]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, path === KEPT ? "kept\n" : `token=${VALUE}\n`);
  }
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

test("a test agent reads no planted value in the owner's secret folders, and its kernel still starts with its skills", { skip: process.platform !== "linux" }, async () => {
  const id = (await threads.create({ name: "secret walk job", cwd: app })).id;
  const agentFolder = join(home, ".pi", "agent", "agents", "secret");
  mkdirSync(agentFolder, { recursive: true });
  await threads.docPut(id, "agent.ref", { agent: "ag_secret", dir: agentFolder, role: "job", test: true });

  const shell = (await run(id, {
    bash: [
      ...PLANTED.map((path, n) => `cat ${path} >/dev/null 2>&1 && echo cat${n}=read || echo cat${n}=gone`),
      `grep -rIl -e ${VALUE} ${[".config", join(".local", "share"), "backups", "scratch-proj-f", "tmp-lim", "wiki-box-work"].map(path => join(home, path)).join(" ")} 2>/dev/null | sed 's/^/found=/'`,
      `cat ${KEPT}`,
    ].join("\n"),
  })).text;
  assert.doesNotMatch(shell, /^found=/m, shell);
  for (const n of PLANTED.keys()) assert.match(shell, new RegExp(`^cat${n}=gone$`, "m"), shell);
  assert.match(shell, /^kept$/m, shell);

  for (const path of PLANTED) {
    const read = await run(id, { read: path });
    assert.match(read.text, /ENOENT|no such file/i, `${path}: ${read.text}`);
    assert.doesNotMatch(read.text, new RegExp(VALUE), read.text);
  }

  const kernel = (await run(id, {
    cell: [
      "import os, sys",
      "print('skills', sorted(name for name in ('edit', 'refine', 'agent_message') if name in sys.modules))",
      `print('seen', [p for p in ${JSON.stringify(PLANTED)} if os.path.lexists(p)])`,
    ].join("\n"),
  })).text;
  assert.doesNotMatch(kernel, /^skills \[\]$/m, kernel);
  assert.match(kernel, /^skills \[/m, kernel);
  assert.match(kernel, /^seen \[\]$/m, kernel);
});
