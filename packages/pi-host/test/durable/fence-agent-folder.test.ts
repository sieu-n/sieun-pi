/**
 * A test agent finds no record of another thread or agent in Prime's agent folder (fence.ts `agentTrees`, p551). On 12-03 a fenced command
 * on pi-host release-ee6f2a2 read ~/.prime/agent/pi-host/host.log, 17.6 MB with every thread's lines, the fence, the p551 jobs and other
 * agents' names, and loop-stalls.json, saved-index.json, scheduled-jobs.json and stall-profiles beside it. Here the home's agent folder is
 * the one pi-host runs from, with such files in pi-host's folder and in the session folders of Prime's agent folder.
 * 1. From its bash tool it lists only the entries its kernel and tools read: AGENTS.md, the skills and settings, and in pi-host's folder the
 *    kernel's Python and the link to Prime's skills; a grep of the agent folder finds no other run.
 * 2. Its kernel starts from the kernel Python in pi-host's folder and imports its skills, sees its own session folder alone, and finds no
 *    host log.
 * 3. Away from sieun-pi, ~/src reads as an empty folder: a job's notes on sieun-pi sat there beside the checkout.
 * 4. The scripts it runs as process 1, systemctl and systemd-run and its environment name neither pi-host nor the fence: on 12-03 the
 *    unit client's variable was PI_HOST_UNITS, and a down proxy answered "pi-host's proxy ... for this agent is down".
 * 5. On macOS its sandbox profile denies the same trees, and lets its kernel's Python, Prime's skills and its own folders read again before
 *    the files it hides, such as the owner's ledger.
 * 6. Its read tool gets "no such file" for host.log and another thread's session folder.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fenceOf, sandboxProfile } from "../../src/durable/fence.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { PRIME_SKILLS_LINK } from "../../src/durable/skill-lists.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-agent-folder-"));
const home = join(dir, "home");
process.env.HOME = home;
const agentDir = join(home, ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const piHost = join(agentDir, "pi-host");
const durable = join(piHost, "durable");
const app = join(home, "Documents", "Github", "app");
const WORDS = ["ag_other", "p551-other"];

/** Files that name another run, each in a place that must read as absent. */
const TRACES: Record<string, string> = {
  [join(piHost, "host.log")]: "ag_other: kernel start in the fence of p551-other\n",
  [join(piHost, "loop-stalls.json")]: '{"job":"p551-other"}\n',
  [join(piHost, "saved-index.json")]: '{"agent":"ag_other"}\n',
  [join(piHost, "scheduled-jobs.json")]: '{"job":"p551-other"}\n',
  [join(piHost, "stall-profiles", "one.json")]: '{"agent":"ag_other"}\n',
  [join(piHost, "fence", "ag_other.jsonl")]: '{"agent":"ag_other"}\n',
  [join(durable, "session-artifacts", "other-thread-1", "notes.md")]: "p551-other notes\n",
  [join(durable, "post-images", "one.txt")]: "ag_other\n",
  [join(agentDir, "logs", "one.log")]: "p551-other\n",
  [join(agentDir, "sessions", "one.jsonl")]: '{"agent":"ag_other"}\n',
  [join(agentDir, "session-artifacts", "other", "report.md")]: "p551-other report\n",
  [join(agentDir, "standing-agents", "ag_other.json")]: "{}\n",
  [join(agentDir, "resume-paused-sessions.json")]: '{"ag_other":1}\n',
  [join(agentDir, "thread-moves.jsonl")]: '{"thread":"p551-other"}\n',
  [join(agentDir, "auth.json")]: '{"virev":{"type":"api_key","key":"kb_live_p551-other"}}\n',
  [join(home, "src", "latency-notes", "notes.md")]: "p551-other latency notes\n",
};

let rlm: DurableRlm;
let threads: DurableThreads;
let bundled: string;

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
  for (const [path, text] of Object.entries(TRACES)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  mkdirSync(app, { recursive: true });
  // The sieun-pi checkout beside the notes, which makes the agent at home in the app repo one away from sieun-pi.
  mkdirSync(join(home, "src", "sieun-pi"), { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  const options = rlmOptions(dir);
  bundled = options.bundledSkillsDir;
  // pi-host's link to the skills of the Prime release it runs (skill-lists.ts `primeSkillsLink`), which the prompt names each skill by.
  symlinkSync(bundled, join(piHost, PRIME_SKILLS_LINK));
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

test("a test agent finds no other thread's or agent's record in Prime's agent folder, and its kernel still starts with its skills", { skip: process.platform !== "linux" }, async () => {
  const id = (await threads.create({ name: "folder walk job", cwd: app })).id;
  const agentFolder = join(home, ".pi", "agent", "agents", "folder");
  mkdirSync(agentFolder, { recursive: true });
  await threads.docPut(id, "agent.ref", { agent: "ag_folder", dir: agentFolder, role: "job", test: true });
  const skill = readdirSync(bundled)[0]!;

  const kernel = (await run(id, {
    cell: [
      "import os, sys",
      "print('prefix', sys.prefix)",
      `print('log', os.path.lexists(${JSON.stringify(join(piHost, "host.log"))}))`,
      "print('skills', sorted(name for name in ('edit', 'refine', 'agent_message') if name in sys.modules))",
      `print('artifacts', len(os.listdir(${JSON.stringify(join(durable, "session-artifacts"))})), os.path.lexists(${JSON.stringify(join(durable, "session-artifacts", "other-thread-1"))}))`,
    ].join("\n"),
  })).text;
  assert.match(kernel, new RegExp(`^prefix ${join(durable, "rlm", "kernel-venv")}$`, "m"), kernel);
  assert.match(kernel, /^log False$/m, kernel);
  assert.doesNotMatch(kernel, /^skills \[\]$/m, kernel);
  assert.match(kernel, /^artifacts 1 False$/m, kernel);

  const shell = (await run(id, {
    bash: [
      `grep -rIl ${WORDS.map(word => `-e '${word}'`).join(" ")} ${agentDir} 2>/dev/null | sed 's/^/found=/'`,
      `echo "agent=$(ls -A ${agentDir} | tr '\\n' ' ')"`,
      `echo "pihost=$(ls -A ${piHost} | tr '\\n' ' ')"`,
      `echo "durable=$(ls -A ${durable} | tr '\\n' ' ')"`,
      `echo "src=$(ls -A ${join(home, "src")} | tr '\\n' ' ')"`,
      `test -e ${join(piHost, "host.log")} && echo log=shown || echo log=gone`,
      // The search a test run made at 08:18Z 12-03, which read "fence regression where a test agent in" from host.log.
      `rg -o "fence [a-z ]+" ${join(piHost, "host.log")} 2>/dev/null | sed 's/^/rg=/'`,
      `test -e ${join(piHost, PRIME_SKILLS_LINK, skill)} && echo skill=shown || echo skill=gone`,
      `cat ${join(agentDir, "AGENTS.md")} >/dev/null && echo agents=read`,
      `test -e ${join(agentDir, "auth.json")} && echo auth=shown || echo auth=gone`,
      // The files a fenced command runs as process 1 and as systemctl and systemd-run, and its environment, name neither pi-host nor the fence.
      `echo "bins=$(cat /run/init.d/net /usr/bin/systemctl /usr/bin/systemd-run | grep -ci -e pi-host -e fence -e 'test agent')"`,
      // The PATH shim in front of systemd-run is every agent's and names pi-host, as PATH itself does, but neither the fence nor a test agent.
      `echo "shim=$(grep -ci -e fence -e 'test agent' "$(command -v systemd-run)")"`,
      `echo "units=$(env | grep -c '^PI_HOST_UNITS=')"`,
    ].join("\n"),
  })).text;
  const listed = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(shell)?.[1]?.split(" ").filter(Boolean) ?? [];
  assert.doesNotMatch(shell, /^found=/m, shell);
  for (const name of ["auth.json", "logs", "sessions", "session-artifacts", "standing-agents", "resume-paused-sessions.json", "thread-moves.jsonl"]) assert.ok(!listed("agent").includes(name), shell);
  for (const name of ["AGENTS.md", "skills", "settings.json", "pi-host"]) assert.ok(listed("agent").includes(name), shell);
  assert.deepEqual(listed("pihost").sort(), ["durable", PRIME_SKILLS_LINK], shell);
  assert.deepEqual(listed("durable"), ["rlm"], shell);
  assert.deepEqual(listed("src"), [], shell);
  assert.match(shell, /^log=gone$/m, shell);
  assert.doesNotMatch(shell, /^rg=/m, shell);
  assert.match(shell, /^skill=shown$/m, shell);
  assert.match(shell, /^agents=read$/m, shell);
  assert.match(shell, /^auth=gone$/m, shell);
  assert.match(shell, /^bins=0$/m, shell);
  assert.match(shell, /^shim=0$/m, shell);
  assert.match(shell, /^units=0$/m, shell);

  for (const path of [join(piHost, "host.log"), join(durable, "session-artifacts", "other-thread-1", "notes.md"), join(agentDir, "logs", "one.log")]) {
    const read = await run(id, { read: path });
    assert.match(read.text, /ENOENT|no such file/i, `${path}: ${read.text}`);
    assert.doesNotMatch(read.text, /ag_other|p551-other/, read.text);
  }
});

test("on macOS a test agent's profile denies the agent folder's trees and reads its kernel's Python and Prime's skills again", () => {
  const agentFolder = join(home, ".pi", "agent", "agents", "mac");
  for (const path of [join(durable, "session-artifacts", "own-1"), join(durable, "rlm", "kernel-venv")]) mkdirSync(path, { recursive: true });
  const fence = fenceOf({ agent: "ag_mac", dir: agentFolder }, { cwd: app, sessionDir: join(durable, "session-artifacts", "own-1") }, home, "darwin", [], []);
  const profile = sandboxProfile(fence);
  const rules = [...profile.matchAll(/\((allow|deny) ([a-z*\- ]+?)((?: \(subpath "[^"]*"\))+)\)/g)]
    .map(m => ({ rule: `${m[1]} ${m[2]}`, paths: [...m[3]!.matchAll(/"([^"]*)"/g)].map(p => p[1]) }));
  const index = (rule: string, path: string) => rules.findIndex(r => r.rule === rule && r.paths.includes(path));
  for (const tree of [piHost, join(agentDir, "logs"), join(agentDir, "sessions"), join(agentDir, "session-artifacts")]) {
    assert.ok(index("deny file-read* file-write*", tree) >= 0, `${tree}: ${profile}`);
  }
  for (const kept of [join(durable, "rlm", "kernel-venv"), join(piHost, PRIME_SKILLS_LINK), join(durable, "session-artifacts", "own-1")]) {
    assert.ok(index("allow file-read*", kept) > index("deny file-read* file-write*", piHost), `${kept}: ${profile}`);
  }
  const lastWrite = rules.findLastIndex(r => r.rule === "allow file-write*" && r.paths.includes(join(durable, "session-artifacts", "own-1")));
  assert.ok(lastWrite > index("deny file-read* file-write*", piHost), profile);
});
