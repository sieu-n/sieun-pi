/**
 * A Linux test agent's PATH folders show what the allow list names (fence.ts `wantedOf`, `LOCAL_BIN`, p551). pi-host's PATH holds
 * ~/.nvm/versions/node/<version>/bin and ~/.local/bin, and the fence kept every PATH folder whole: on 12-03 a live test agent's kernel on
 * release-9d4c1bf listed 171 entries in ~/.local/bin, 49 of them links into folders the fence leaves out, and `command -v gh` answered
 * ~/.local/bin/gh. fence-home-allow.test.ts passed meanwhile, because its home's ~/.local/bin was on no PATH.
 * 1. The test's PATH starts as the live one does, with the home's node folder and ~/.local/bin, and the kernel starts through DurableThreads.
 * 2. From its bash tool and its kernel, ~/.local/bin lists only the named command, holds no broken link, and gh is not found there.
 * 3. The node folder on PATH shows whole, with its links into ~/.nvm working.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const dir = mkdtempSync(join(tmpdir(), "pi-host-path-bin-"));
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
const bin = join(home, ".local", "bin");
const nodeBin = join(home, ".nvm", "versions", "node", "v26.12.1", "bin");
// pi-host.service's PATH on us-metal02 starts with these two folders.
process.env.PATH = [nodeBin, bin, process.env.PATH].join(":");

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

function script(path: string, word: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho ${word}=ran\n`);
  chmodSync(path, 0o755);
}

before(async () => {
  // ~/.local/bin as on the box: a named command, the app repo's gh shim, a vendor binary and a link into a vendor folder the fence leaves out.
  script(join(bin, "rg"), "rg");
  script(join(bin, "gh"), "shim");
  script(join(bin, "cloudflared"), "cloudflared");
  script(join(home, ".local", "google-cloud-sdk", "bin", "gcloud"), "gcloud");
  symlinkSync(join(home, ".local", "google-cloud-sdk", "bin", "gcloud"), join(bin, "gcloud"));
  // The node folder: a global package's link into ~/.nvm.
  script(join(nodeBin, "..", "lib", "node_modules", "pnpm", "bin", "pnpm.cjs"), "pnpm");
  mkdirSync(nodeBin, { recursive: true });
  symlinkSync("../lib/node_modules/pnpm/bin/pnpm.cjs", join(nodeBin, "pnpm"));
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

test("a test agent's PATH folders show only what its allow list names: no broken link and no gh in ~/.local/bin", { skip: process.platform !== "linux" }, async () => {
  const id = (await threads.create({ name: "path walk job", cwd: app })).id;
  const agentFolder = join(home, ".pi", "agent", "agents", "path-bin");
  mkdirSync(agentFolder, { recursive: true });
  await threads.docPut(id, "agent.ref", { agent: "ag_path-bin", dir: agentFolder, role: "job", test: true, harnessGlobal: "empty" });

  const shell = (await run(id, {
    bash: [
      `echo "bin=$(ls -A ${bin} | tr '\\n' ' ')"`,
      `echo "broken=$(find ${bin} -maxdepth 1 -xtype l | tr '\\n' ' ')"`,
      `echo "gh=$(command -v gh)"`,
      "rg",
      `echo "node=$(ls -A ${nodeBin} | tr '\\n' ' ')"`,
      `echo "nodebroken=$(find ${nodeBin} -maxdepth 1 -xtype l | wc -l)"`,
      "pnpm",
    ].join("\n"),
  })).text;
  const kernel = (await run(id, {
    cell: [
      "import os, shutil, subprocess",
      "print('kpath=' + os.environ['PATH'])",
      `print('kbin=' + ' '.join(sorted(os.listdir(${JSON.stringify(bin)}))))`,
      `print('kbroken=' + subprocess.run(['find', ${JSON.stringify(bin)}, '-maxdepth', '1', '-xtype', 'l'], capture_output=True, text=True).stdout.strip())`,
      "print('kgh=' + str(shutil.which('gh')))",
    ].join("\n"),
  })).text;
  const field = (text: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.trim() ?? "(none)";

  assert.equal(field(shell, "bin"), "rg", shell);
  assert.equal(field(shell, "broken"), "", shell);
  assert.notEqual(field(shell, "gh"), join(bin, "gh"), shell);
  assert.match(shell, /^rg=ran$/m, shell);
  assert.equal(field(shell, "node"), "pnpm", shell);
  assert.equal(field(shell, "nodebroken"), "0", shell);
  assert.match(shell, /^pnpm=ran$/m, shell);

  assert.ok(field(kernel, "kpath").split(":").includes(bin), `the kernel's PATH holds ~/.local/bin: ${kernel}`);
  assert.equal(field(kernel, "kbin"), "rg", kernel);
  assert.equal(field(kernel, "kbroken"), "", kernel);
  assert.notEqual(field(kernel, "kgh"), join(bin, "gh"), kernel);
});
