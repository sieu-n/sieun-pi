/**
 * A test agent's skills read through their links in every sandbox (fence.ts `LINK_FOLDERS`, `SOURCE_SKILLS`, p590).
 * 1. A kernel that outlives a runtime swap still reads its skills and rules. prime-sync points ~/.prime/agent/skills and ~/.claude/rules at a
 *    new runtime release several times an hour, and a fence that showed those folders whole showed the new links, whose release it never
 *    bound, so every skill read as missing. A command started after the swap reads the new release.
 * 2. A test agent at home in sieun-pi reads the sw-factory skill its prompt offers, from its kernel, its bash tool and a unit it starts, and
 *    one away from sieun-pi finds it absent. From 12-03 to 12-05 the fence hid it from both.
 * The home is a temporary folder with two runtime releases, r1 and r2, as prime-sync installs them.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-skill-links-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const app = join(home, "Documents", "Github", "app");
const checkout = join(home, "src", "sieun-pi");
const releases = join(home, ".local", "share", "sieun-pi-runtime", "releases");
const skills = join(home, ".prime", "agent", "skills");
const rules = join(home, ".claude", "rules");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const tag = `${process.pid}-${Date.now()}`;

let rlm: DurableRlm;
let threads: DurableThreads;

type Step = { cell: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  return "cell" in step ? cell(step.cell) : call("bash", { command: step.bash });
}

async function run(id: string, step: Step): Promise<string> {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return (await until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000)).text;
}

async function agentAt(slug: string, cwd: string): Promise<string> {
  mkdirSync(folder(slug), { recursive: true });
  const id = (await threads.create({ name: `${slug} job`, cwd })).id;
  await threads.docPut(id, "agent.ref", { agent: `ag_${slug}`, dir: folder(slug), role: "job", test: true });
  return id;
}

/** Points each link at `release`, as prime-sync does: a new link beside the old one, renamed over it. */
function linkTo(release: string): void {
  for (const [at, target] of [[join(skills, "board"), "skills/board"], [join(skills, "sw-factory"), "skills/sw-factory"], [join(rules, "style.md"), "config/claude-rules/style.md"]] as const) {
    const part = `${at}.new`;
    rmSync(part, { force: true });
    symlinkSync(join(releases, release, target), part);
    renameSync(part, at);
  }
}

/** A cell and a shell line that print the first line of each skill and rule file, or the error. */
const CELL = [
  "import os",
  "for path in ['~/.prime/agent/skills/board/SKILL.md', '~/.prime/agent/skills/sw-factory/SKILL.md', '~/.claude/rules/style.md']:",
  "    try:",
  "        print(os.path.basename(os.path.dirname(path)), open(os.path.expanduser(path)).readline().strip())",
  "    except OSError as error:",
  "        print(os.path.basename(os.path.dirname(path)), type(error).__name__)",
].join("\n");
const SHELL = "for f in skills/board/SKILL.md skills/sw-factory/SKILL.md; do head -1 ~/.prime/agent/$f 2>&1; done; head -1 ~/.claude/rules/style.md 2>&1";

before(async () => {
  for (const release of ["r1", "r2"]) {
    const files: Record<string, string> = {
      "install-manifest.json": "{}\n",
      "skills/board/SKILL.md": `board ${release}\n`,
      "skills/sw-factory/SKILL.md": `sw-factory ${release}\n`,
      "config/claude-rules/style.md": `style ${release}\n`,
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(releases, release, path)), { recursive: true });
      writeFileSync(join(releases, release, path), text);
    }
  }
  for (const path of [skills, rules, app, checkout]) mkdirSync(path, { recursive: true });
  linkTo("r1");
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
  spawnSync("systemctl", ["--user", "stop", `p590-swf-${tag}.service`]);
  await threads?.shutdown();
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

test("a kernel that outlives a runtime swap still reads its skills and rules, and a later command reads the new release", { skip: process.platform !== "linux" }, async () => {
  linkTo("r1");
  const id = await agentAt("swap-walk", app);
  const first = await run(id, { cell: CELL });
  assert.match(first, /^board board r1$/m, first);
  assert.match(first, /^rules style r1$/m, first);
  linkTo("r2");
  const later = await run(id, { cell: CELL });
  assert.match(later, /^board board r1$/m, later);
  assert.match(later, /^rules style r1$/m, later);
  const shell = await run(id, { bash: SHELL });
  assert.match(shell, /^board r2$/m, shell);
  assert.match(shell, /^style r2$/m, shell);
  linkTo("r1");
});

test("a test agent at home in sieun-pi reads sw-factory from its kernel, its bash tool and a unit, and one away from it finds it absent", { skip: process.platform !== "linux" }, async () => {
  linkTo("r1");
  const atHome = await agentAt("swf-home", checkout);
  const away = await agentAt("swf-away", app);
  const kernel = await run(atHome, { cell: CELL });
  assert.match(kernel, /^sw-factory sw-factory r1$/m, kernel);
  const own = join(home, "scratch", "swf-unit");
  const shell = await run(atHome, { bash: [
    SHELL,
    `mkdir -p ${own}`,
    `systemd-run --user --unit=p590-swf-${tag} --wait --collect --quiet -p StandardOutput=file:${own}/unit.txt head -1 ${join(skills, "sw-factory", "SKILL.md")}; echo "unit=$?"`,
    `cat ${own}/unit.txt`,
  ].join("\n") });
  assert.match(shell, /^unit=0$/m, shell);
  assert.equal(shell.match(/^sw-factory r1$/gm)?.length, 2, shell);
  const awayKernel = await run(away, { cell: CELL });
  assert.match(awayKernel, /^sw-factory FileNotFoundError$/m, awayKernel);
  assert.match(awayKernel, /^board board r1$/m, awayKernel);
  const awayShell = await run(away, { bash: SHELL });
  assert.match(awayShell, /No such file or directory/, awayShell);
  assert.doesNotMatch(awayShell, /^sw-factory r1$/m, awayShell);
});
