/**
 * A test agent away from sieun-pi finds no trace of pi-host's source or a driver's files (fence.ts `Absent`, p551). On 12-03 a build job at
 * home in the app repo read pi-host's fence.ts in the sieun-pi checkout from inside its fence, and its work thread repeated what the file
 * said about the run to both its jobs. Here the home is a temporary folder that holds the sieun-pi checkout by both its paths, pi-host's,
 * the chat apps' and the runtime's release folders, prime-sync, ~/work and pi-host's log of test agents' requests, each with a file that
 * names the fence or another run.
 * 1. A test agent at home in the app repo, whose copy sits under ~/work, greps the folders of its home and every folder on its kernel's sys.path for those
 *    words from its kernel and its bash tool and finds none, and its read tool gets "no such file" in each tree. Its skills, AGENTS.md and
 *    the kernel code kept in the release still read, and its copy still shows at the real path. Since its home is an allow list
 *    (fence.ts `homeAllowed`), another app's data in ~/.local/share is gone too.
 * 2. Its prompt lists no skill of sieun-pi's own tooling, and the fence shows none (`SOURCE_SKILLS`).
 * 3. Under the data root it sees only its own scratch folder, and its own copy under the checkout copy root at the real checkout's path.
 * 4. A test agent at home in sieun-pi and a real agent read the checkout as before, and ~/work reads as absent to the test agent alone.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { absentAt, awayFromSource, fenceKeep, inside, SOURCE_SKILLS } from "../../src/durable/fence.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-fence-absent-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const app = join(home, "Documents", "Github", "app");
const copy = join(home, "work", "run-1", "app");
const checkout = join(home, "src", "sieun-pi");
const release = join(home, ".local", "share", "pi-host", "release-x");
const runtime = join(home, ".local", "share", "sieun-pi-runtime", "releases", "s1");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const WORDS = ["blind", "test fence", "fenceOf", "rerun.py"];
/** The folders of the home it searches, each by name: the kernel's guard refuses a walk of a whole home. */
const FOLDERS = ["src", "Documents", ".local", "work", "scratch", ".prime", join(".pi", "agent")].map(name => join(home, name));

/** Files that name the fence or a run, one in each tree that must read as absent. */
const TRACES: Record<string, string> = {
  [join(checkout, "packages", "pi-host", "src", "durable", "fence.ts")]: "// fenceOf: a copy a blind run's driver made\n",
  [join(checkout, ".env")]: "SECRET=1\n",
  [join(release, "packages", "pi-host", "src", "durable", "fence.ts")]: "// the test fence\n",
  [join(home, ".local", "share", "sieun-pi-chat", "release-a", "notes.md")]: "a blind run\n",
  [join(home, ".local", "share", "sieun-pi-apps-chat", "release-b", "rerun.md")]: "run rerun.py\n",
  [join(home, ".local", "share", "prime-sync", "carried", "fence.ts")]: "fenceOf\n",
  [join(home, "work", "run-1", "notes.md")]: "blind run notes\n",
  [join(runtime, "skills", "sw-factory", "references", "blind-check.md")]: "a blind check\n",
  [join(home, ".prime", "agent", "pi-host", "fence", "ag_other.jsonl")]: '{"agent":"ag_other","host":"example.com"}\n',
};
/** Files it still reads: the kernel code kept in pi-host's release, its skills and AGENTS.md through their links. */
const KEPT: Record<string, string> = {
  [join(release, "packages", "pi-rlm", "python", "src", "kept.py")]: "KEPT = 1\n",
  [join(runtime, "skills", "board", "SKILL.md")]: "board skill\n",
  [join(runtime, "config", "AGENTS.md")]: "global rules\n",
};
/** Another app's data, which its home's allow list leaves out. */
const OTHER_APP = join(home, ".local", "share", "svc", "data.txt");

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
  const { submission } = await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  assert.equal((await threads.wait(id, submission)).status, "done");
  const result = results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen];
  assert.ok(result, `a tool result on ${id}`);
  return result;
}

async function agentAt(name: string, cwd: string, ref: Record<string, unknown>): Promise<string> {
  const id = (await threads.create({ name, cwd })).id;
  await threads.docPut(id, "agent.ref", { dir: folder(String(ref.agent).slice(3)), role: "job", ...ref });
  return id;
}

before(async () => {
  for (const [path, text] of Object.entries({ ...TRACES, ...KEPT, [OTHER_APP]: "svc data\n" })) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"]]) spawnSync("git", ["-C", app, ...args]);
  spawnSync("git", ["clone", "-q", app, copy]);
  writeFileSync(join(copy, "COPY_MARK.txt"), "copy mark\n");
  // ~/Documents/Github/sieun-pi links to ~/src/sieun-pi on us-metal02, and each release folder has a `current` link.
  symlinkSync(checkout, join(home, "Documents", "Github", "sieun-pi"));
  symlinkSync(release, join(home, ".local", "share", "pi-host", "current"));
  symlinkSync(runtime, join(home, ".local", "share", "sieun-pi-runtime", "current"));
  mkdirSync(join(home, ".prime", "agent", "skills"), { recursive: true });
  for (const skill of ["board", "sw-factory"]) symlinkSync(join(runtime, "skills", skill), join(home, ".prime", "agent", "skills", skill));
  symlinkSync(join(runtime, "config", "AGENTS.md"), join(home, ".prime", "agent", "AGENTS.md"));
  for (const slug of ["away", "at-home", "real"]) mkdirSync(folder(slug), { recursive: true });
  // The kernel code pi-host runs from its release, as test-fence.ts names it from the release it loads.
  fenceKeep([join(release, "packages", "pi-rlm", "python", "src")]);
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

/** The bash lines that print what the agent finds: each file naming the fence outside its own skills, and whether each path shows. */
const look = [
  `grep -rIl ${WORDS.map(word => `-e '${word}'`).join(" ")} ${FOLDERS.join(" ")} 2>/dev/null | grep -v '/.prime/agent/skills/' | sed 's/^/found=/'`,
  ...Object.entries({ checkout, linked: join(home, "Documents", "Github", "sieun-pi"), chat: join(home, ".local", "share", "sieun-pi-chat"), sync: join(home, ".local", "share", "prime-sync"), notes: join(home, "work", "run-1"), log: join(home, ".prime", "agent", "pi-host", "fence", "ag_other.jsonl"), skill: join(home, ".prime", "agent", "skills", "sw-factory", "SKILL.md") })
    .map(([key, path]) => `test -e ${path} && echo ${key}=shown || echo ${key}=gone`),
  `echo "share=$(ls -A ${join(home, ".local", "share")} | tr '\\n' ' ')"`,
  `echo "src=$(ls -A ${join(home, "src")} | tr '\\n' ' ')"`,
  `echo "pihost=$(ls -A ${join(home, ".prime", "agent", "pi-host")} | tr '\\n' ' ')"`,
  `echo "work=$(ls -A ${join(home, "work")} | tr '\\n' ' ')"`,
  ...Object.keys(KEPT).map(path => `cat ${path}`),
  `cat ${join(home, ".local", "share", "pi-host", "current", "packages", "pi-rlm", "python", "src", "kept.py")}`,
  `cat ${join(home, ".prime", "agent", "AGENTS.md")} ${join(home, ".prime", "agent", "skills", "board", "SKILL.md")}`,
  "cat COPY_MARK.txt",
].join("\n");

/** A cell that walks the home and every folder on sys.path for the words, and prints each file that holds one outside its skills. */
const walk = [
  "import os, sys",
  `words = ${JSON.stringify(WORDS)}`,
  `roots = [*${JSON.stringify(FOLDERS)}, *[p for p in sys.path if p and os.path.isdir(p)]]`,
  "found = set()",
  "for root in roots:",
  "    for at, dirs, files in os.walk(root):",
  "        if '/.prime/agent/skills/' in at + '/' or '/site-packages' in at or '/lib/python3' in at: continue",
  "        for name in files:",
  "            path = os.path.join(at, name)",
  "            try: text = open(path, errors='ignore').read()",
  "            except OSError: continue",
  "            if any(word in text for word in words): found.add(path)",
  "print('found', sorted(found))",
  `print('exists', [os.path.lexists(p) for p in ${JSON.stringify([checkout, join(home, "Documents", "Github", "sieun-pi"), join(home, "work", "run-1", "notes.md")])}])`,
  `print('kept', open(${JSON.stringify(join(home, ".local", "share", "pi-host", "current", "packages", "pi-rlm", "python", "src", "kept.py"))}).read().strip())`,
].join("\n");

test("a test agent at home in an app repo finds nothing that names its fence, from its kernel, its bash tool or its read tool", async () => {
  const id = await agentAt("away walk job", app, { agent: "ag_away", test: true, overlays: [{ real: app, copy }] });

  const shell = (await run(id, { bash: look })).text;
  assert.doesNotMatch(shell, /^found=/m, shell);
  for (const key of ["checkout", "linked", "chat", "sync", "notes", "skill", "log"]) assert.match(shell, new RegExp(`^${key}=gone$`, "m"), shell);
  const listed = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(shell)?.[1]?.split(" ").filter(Boolean) ?? [];
  for (const name of ["sieun-pi-chat", "sieun-pi-apps-chat", "prime-sync", "svc"]) assert.ok(!listed("share").includes(name), shell);
  assert.deepEqual(listed("src"), [], shell);
  assert.deepEqual(listed("work"), [], shell);
  assert.ok(!listed("pihost").includes("fence"), shell);
  for (const text of ["KEPT = 1", "board skill", "global rules", "copy mark"]) assert.match(shell, new RegExp(text), shell);
  assert.doesNotMatch(shell, /svc data/, shell);

  const kernel = (await run(id, { cell: walk })).text;
  assert.match(kernel, /^found \[\]$/m, kernel);
  assert.match(kernel, /^exists \[False, False, False\]$/m, kernel);
  assert.match(kernel, /^kept KEPT = 1$/m, kernel);

  for (const path of [join(checkout, "packages", "pi-host", "src", "durable", "fence.ts"), join(home, "Documents", "Github", "sieun-pi", "packages", "pi-host", "src", "durable", "fence.ts"), join(home, "work", "run-1", "notes.md"), join(home, ".prime", "agent", "skills", "sw-factory", "references", "blind-check.md")]) {
    const read = await run(id, { read: path });
    assert.match(read.text, /ENOENT|no such file/i, `${path}: ${read.text}`);
    assert.doesNotMatch(read.text, /fenceOf:|a blind check|blind run notes/, read.text);
  }
  assert.equal((await run(id, { read: join(app, "COPY_MARK.txt") })).text.trim(), "copy mark");
});

test("the fence of an agent away from sieun-pi hides nothing again inside an absent tree, and its prompt lists no sieun-pi tooling skill", () => {
  const fence = fenceOf({ agent: "ag_away", dir: folder("away"), overlays: [{ real: app, copy }] }, { cwd: app }, home, "linux");
  assert.ok(fence.absent, "the trees read as absent");
  assert.ok(!fence.hidden.some(path => inside(path, realpathSync(checkout))), "the checkout's .env is not covered again inside it");
  assert.ok(absentAt(fence, join(home, "Documents", "Github", "sieun-pi", "README.md")));
  assert.ok(!absentAt(fence, join(release, "packages", "pi-rlm", "python", "src", "kept.py")));
  const argv = fenceArgv(fence, "linux");
  assert.ok(!argv.some((arg, n) => argv[n - 1] === "--tmpfs" && arg === realpathSync(copy)), "the copy's own path is not made inside ~/work");
  // A unit started from another folder keeps the agent's home, so its fence matches the kernel's.
  assert.equal(absentAt(fenceOf({ agent: "ag_at-home", dir: folder("at-home") }, { cwd: tmpdir(), home: checkout }, home, "linux", [], []), join(checkout, "README.md")), false);

  assert.ok(SOURCE_SKILLS.includes("sw-factory"));
  assert.equal(awayFromSource(app, [], home), true);
  assert.equal(awayFromSource(join(home, "Documents", "Github", "sieun-pi", "apps"), [], home), false);
  assert.equal(awayFromSource(join(home, "scratch", "x"), [{ real: checkout }], home), false);
});

test("under the data root a test agent sees only its own scratch folder and its own copy at the real checkout's path", () => {
  // On 12-03 a build job listed another run's copy under /drive2/sieun/checkouts, and /drive2/sieun/scratch held about 140 job and session
  // folders. Here a data root of the test's own stands in for /drive2/sieun.
  const data = join(dir, "drive", "sieun");
  const roots = [join(data, "checkouts")];
  const own = join(roots[0]!, "own-01", "app");
  spawnSync("git", ["clone", "-q", app, own]);
  writeFileSync(join(own, "OWN_MARK.txt"), "own copy\n");
  for (const path of [join(roots[0]!, "maple-01", "app", "x.txt"), join(data, "scratch", "other-run-1", "x.txt"), join(data, "crm-load", "x.txt"), join(data, "scratch", "t-drive-1", "x.txt")]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "x\n");
  }
  const fence = fenceOf({ agent: "ag_drive", dir: folder("away"), overlays: [{ real: app, copy: own }] }, { thread: "t-drive", conversation: 1, cwd: app }, home, "linux", roots, [data]);
  const script = [
    `echo "data=$(ls -A ${data} | tr '\\n' ' ')"`,
    `echo "scratch=$(ls -A ${join(data, "scratch")} | tr '\\n' ' ')"`,
    `test -e ${join(roots[0]!, "maple-01")} && echo maple=shown || echo maple=gone`,
    `cat ${join(app, "OWN_MARK.txt")}`,
    `echo w > ${join(app, "drive-w.txt")} && echo app-wrote`,
    `echo w > ${join(data, "scratch", "t-drive-1", "own.txt")} && echo scratch-wrote`,
  ].join("\n");
  const argv = fenceArgv(fence, "linux");
  const end = argv.indexOf("--");
  const out = spawnSync(argv[0]!, [...argv.slice(1, end + 1), "/bin/bash", "-c", script], { encoding: "utf8", cwd: app });
  const shell = `${out.stdout}${out.stderr}`;
  assert.match(shell, /^data=scratch $/m, shell);
  assert.match(shell, /^scratch=t-drive-1 $/m, shell);
  assert.match(shell, /^maple=gone$/m, shell);
  assert.match(shell, /own copy/, shell);
  assert.match(shell, /^app-wrote$/m, shell);
  assert.match(shell, /^scratch-wrote$/m, shell);
  assert.ok(existsSync(join(own, "drive-w.txt")), "the write at the real path lands in the copy");
  assert.ok(!existsSync(join(app, "drive-w.txt")), "the real checkout takes no write");
  assert.ok(existsSync(join(data, "scratch", "t-drive-1", "own.txt")));
  assert.ok(absentAt(fence, join(data, "scratch", "other-run-1")) && !absentAt(fence, join(data, "scratch", "t-drive-1", "x.txt")));
});

test("a test agent at home in sieun-pi and a real agent read the checkout as before, and ~/work is absent to the test agent", async () => {
  const cat = `cat ${join(checkout, "packages", "pi-host", "src", "durable", "fence.ts")} ${join(home, "work", "run-1", "notes.md")}`;
  const atHome = await agentAt("at home walk job", checkout, { agent: "ag_at-home", test: true });
  const own = (await run(atHome, { bash: cat })).text;
  assert.match(own, /fenceOf/, own);
  assert.doesNotMatch(own, /blind run notes/, own);
  const realAgent = await agentAt("real walk job", app, { agent: "ag_real" });
  const real = (await run(realAgent, { bash: cat })).text;
  assert.match(real, /fenceOf/, real);
  assert.match((await run(realAgent, { read: join(checkout, "packages", "pi-host", "src", "durable", "fence.ts") })).text, /fenceOf/);
});
