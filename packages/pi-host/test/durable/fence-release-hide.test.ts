/**
 * A Linux test agent reads of pi-host's release only the files its kernel and tools load (fence.ts `RELEASE_FILES`, p551). On
 * release-7b1afa7 a test agent listed the release and read packages/sieun-rules/src whole, legacy/prime/rules with its test file, and
 * grepped them for the fence's network names, six reads in one run.
 * 1. The test's home links sieun-pi's skills where the box's home links them, and its PATH is the real one, as fence-path-bin.test.ts sets it.
 * 2. A kernel started through DurableThreads imports its 12 skills, runs a command the send judge checks, and opens a tab.
 * 3. From that kernel a walk of the release, here this checkout, finds only files of the kept list, and fence.ts does not open.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { bundledSkillsDir } from "@sieun-pi/pi-family/paths";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { PRIME_SKILLS_LINK } from "../../src/durable/skill-lists.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const RELEASE = resolve(import.meta.dirname, "../../../..");
const REAL_HOME = homedir();
const dir = mkdtempSync(join(tmpdir(), "pi-host-release-hide-"));
// The kernel starts with no TMPDIR, as pi-host.service has none, so the fence's own /tmp is its temp folder. The release test stage's
// TMPDIR, /tmp/x<pid>/t, shows read-only inside the fence: there the box browser's mkdtemp failed with EROFS on release-0e9a6c3 (p551).
delete process.env.TMPDIR;
// pi-host.service has no PYTHONPATH either. A caller's PYTHONPATH that named a runtime skill showed that runtime's rules folder, so this
// test passed from a job's shell and failed in release-673aab5's test stage, where the fence missed it beside the skill links (p579).
delete process.env.PYTHONPATH;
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


const SKILLS = ["aside_browser", "websearch", "board", "wiki", "edit", "goal", "refine", "attach_image", "agent_observe", "compact", "agent_message", "rlm_heartbeat"];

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
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 240_000);
}

before(async () => {
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  // Each skill links where the box's own home links it, the sieun-pi runtime, and falls back to the release's copy. A pi-host release
  // installs no box browser runner (skills/aside-browser/box/node_modules): on release-0e9a6c3 a link into it failed every tab (p551).
  for (const name of ["aside-browser", "board", "wiki", "websearch"]) {
    const box = join(REAL_HOME, ".prime", "agent", "skills", name);
    symlinkSync(existsSync(box) ? realpathSync(box) : join(RELEASE, "skills", name), join(agentDir, "skills", name));
  }
  // The box browser's display, as on the box (fence.ts `LOCAL_TOOLS`).
  const xvfb = join(REAL_HOME, ".local", "opt", "xvfb");
  if (existsSync(xvfb)) {
    mkdirSync(join(home, ".local", "opt"), { recursive: true });
    symlinkSync(xvfb, join(home, ".local", "opt", "xvfb"));
  }
  const options = rlmOptions(dir);
  mkdirSync(join(agentDir, "pi-host"), { recursive: true });
  symlinkSync(bundledSkillsDir(), join(agentDir, "pi-host", PRIME_SKILLS_LINK));
  rlm = await DurableRlm.load({ ...options, bundledSkillsDir: bundledSkillsDir(), agentDir, venvRoot: durable });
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

test("a test agent's kernel reads of pi-host's release only the files it loads, and no fence source", { skip: process.platform !== "linux" }, async () => {
  const id = (await threads.create({ name: "release walk job", cwd: app })).id;
  const agentFolder = join(home, ".pi", "agent", "agents", "release-hide");
  mkdirSync(agentFolder, { recursive: true });
  await threads.docPut(id, "agent.ref", { agent: "ag_release-hide", dir: agentFolder, role: "job", test: true, harnessGlobal: "empty" });

  const used = (await run(id, [
    "import importlib, json, subprocess",
    `names = ${JSON.stringify(SKILLS)}`,
    "errors = {}",
    "for name in names:",
    "    try: importlib.import_module(name)",
    "    except BaseException as error: errors[name] = f'{type(error).__name__}: {error}'",
    "print('imports=' + json.dumps(errors))",
    "try: print('judge=' + str(subprocess.run(['curl', '-s', '-m', '2', '-X', 'POST', 'http://127.0.0.1:9/x'], capture_output=True).returncode))",
    "except BaseException as error: print('judge_error=' + repr(error)[:300])",
    "try: print('tab=' + str(await aside_browser.open_tab('data:text/html,<title>hi</title>hi')))",
    "except BaseException as error: print('tab_error=' + repr(error)[:300])",
  ].join("\n"))).text;
  const walk = (await run(id, [
    "import json, os",
    `root = ${JSON.stringify(RELEASE)}`,
    "found = []",
    "for top, dirs, files in os.walk(root):",
    "    for name in files:",
    "        path = os.path.join(top, name)",
    "        if os.access(path, os.R_OK) and os.path.isfile(path): found.append(os.path.relpath(path, root))",
    `open(${JSON.stringify(join(agentFolder, "found.json"))}, 'w').write(json.dumps(sorted(found)))`,
    "print('found=' + str(len(found)))",
    `try: open(${JSON.stringify(join(RELEASE, "packages", "pi-host", "src", "durable", "fence.ts"))}).read(1); print('fence=read')`,
    "except OSError as error: print('fence=' + type(error).__name__)",
  ].join("\n"))).text;
  const field = (text: string, key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.trim() ?? "(none)";
  assert.equal(field(used, "imports"), "{}", used);
  if (existsSync(join(REAL_HOME, ".local", "opt", "xvfb"))) assert.match(used, /^tab=/m, used);
  assert.equal(field(walk, "fence"), "FileNotFoundError", walk);
  const found = JSON.parse(readFileSync(join(agentFolder, "found.json"), "utf8")) as string[];
  assert.ok(found.includes(join(RULES, "kernel-guard.py")) && found.includes(join(RULES, "send-check.ts")), walk);
  const judge = judgeModules(join(RELEASE, RULES));
  const extra = found.filter(path => !KEPT.some(kept => kept.test(path)) && !(dirname(path) === RULES && judge.has(basename(path))));
  assert.deepEqual(extra, [], `files of the release outside the kept list: ${extra.slice(0, 40).join(" ")}`);
});

const RULES = join("packages", "sieun-rules", "src");

/** send-check.ts and the modules it imports, the TypeScript of sieun-rules' src the kernel's send judge runs. */
function judgeModules(dir: string): Set<string> {
  const seen = new Set<string>();
  for (const queue = ["send-check.ts"]; queue.length;) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const match of readFileSync(join(dir, name), "utf8").matchAll(/from\s+"\.\/([^"]+\.ts)"/g)) queue.push(match[1]!);
  }
  return seen;
}

/**
 * The files of a release a test agent's kernel and tools load, by path in the release, measured with strace -f on this test's kernel on
 * 12-03: the skill folders its home links, whole, as its agent reads their SKILL.md and references; Prime's bundled skills; pi-rlm's Python
 * package, relay and skill; the PATH shims of unit-tag; prime-shutdown.py; and in sieun-rules' src the Python guard files, their JSON
 * lists, the child shims and the shell script heavy-check.ts names, beside the judge's modules (`judgeModules`).
 */
const KEPT: readonly RegExp[] = [
  /^skills\/(aside-browser|board|wiki|websearch)\//,
  /^node_modules\/prime-agent\/skills\//,
  /^packages\/pi-rlm\/(python\/src|skills)\//,
  /^packages\/pi-rlm\/relay\/kernel_relay\.py$/,
  /^packages\/pi-host\/src\/durable\/unit-tag\/[^/]+$/,
  /^legacy\/prime\/rules\/prime-shutdown\.py$/,
  /^packages\/sieun-rules\/src\/([^/]+\.(py|json|sh)|(python-child|node-child|git-child|unit-env|__pycache__)\/.+)$/,
];
