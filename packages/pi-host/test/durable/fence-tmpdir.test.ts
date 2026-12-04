/**
 * A Linux test agent's temp folder is its own /tmp, whatever TMPDIR pi-host runs with (fence.ts `fenceOf` unset, p551). The test stage of
 * pi-host release-0e9a6c3 ran with TMPDIR=/tmp/x<pid>/t, the fence passed it through, and inside the fence that folder showed read-only,
 * so the box browser's mkdtemp failed with EROFS. pi-host.service has no TMPDIR, so the fence takes it away instead of setting one.
 * 1. The caller's TMPDIR is a folder under /tmp beside the test's home, and the kernel starts through DurableThreads.
 * 2. From its kernel, tempfile.mkdtemp() works, and from its bash tool, mktemp -d works.
 * 3. Neither sees a TMPDIR, and each new folder lies in the agent's own /tmp folder outside the fence.
 */
import { RUN_FOLDER } from "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { OWN_TMP } from "../../src/durable/fence.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { PRIME_SKILLS_LINK } from "../../src/durable/skill-lists.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

delete process.env.TMPDIR;
// TMPDIR is gone, so its folder goes in the run folder by name, which a service removes after a cut run (run-folder.ts).
const dir = mkdtempSync(join(RUN_FOLDER ?? tmpdir(), "pi-host-tmpdir-"));
const callerTmp = join(dir, "t");
mkdirSync(callerTmp, { recursive: true });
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

before(async () => {
  mkdirSync(app, { recursive: true });
  const options = rlmOptions(dir);
  mkdirSync(join(agentDir, "pi-host"), { recursive: true });
  symlinkSync(options.bundledSkillsDir, join(agentDir, "pi-host", PRIME_SKILLS_LINK));
  // The caller's TMPDIR from here on, as the release test stage had it.
  process.env.TMPDIR = callerTmp;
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
  delete process.env.TMPDIR;
  rmSync(dir, { recursive: true, force: true });
});

test("a test agent's mkdtemp and mktemp -d work in its own /tmp when pi-host runs with a TMPDIR under /tmp", { skip: process.platform !== "linux" }, async () => {
  const id = (await threads.create({ name: "tmpdir walk job", cwd: app })).id;
  const agentFolder = join(home, ".pi", "agent", "agents", "tmp-walk");
  mkdirSync(agentFolder, { recursive: true });
  await threads.docPut(id, "agent.ref", { agent: "ag_tmp-walk", dir: agentFolder, role: "job", test: true, harnessGlobal: "empty" });

  const kernel = (await run(id, {
    cell: [
      "import os, tempfile",
      "print('ktmpdir=' + os.environ.get('TMPDIR', '(none)'))",
      "try:",
      "    print('kmade=' + tempfile.mkdtemp(prefix='walk-'))",
      "except OSError as e:",
      "    print('kmade=failed ' + repr(e))",
    ].join("\n"),
  })).text;
  const shell = (await run(id, { bash: 'echo "tmpdir=${TMPDIR-(none)}"; echo "made=$(mktemp -d 2>&1)"' })).text;
  const field = (text: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.trim() ?? "(none)";
  const own = join(ownFolder(agentFolder), OWN_TMP);

  const made = field(shell, "made");
  assert.match(made, /^\/tmp\/tmp\.[^/]+$/, shell);
  assert.ok(existsSync(join(own, relative("/tmp", made))), `the bash tool's folder ${made} lies in the agent's own /tmp ${own}`);
  assert.equal(field(shell, "tmpdir"), "(none)", shell);

  const kmade = field(kernel, "kmade");
  assert.match(kmade, /^\/tmp\/walk-[^/]+$/, kernel);
  assert.ok(existsSync(join(own, relative("/tmp", kmade))), `the kernel's folder ${kmade} lies in the agent's own /tmp ${own}`);
  assert.equal(field(kernel, "ktmpdir"), "(none)", kernel);
});
