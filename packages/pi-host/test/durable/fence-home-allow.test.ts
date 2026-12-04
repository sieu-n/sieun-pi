/**
 * On Linux a test agent's home is an allow list (fence.ts `HOME_ALLOW`, `homeAllowed`, p551): an empty folder with only the toolchains, the
 * shell and git settings, the files of Prime's agent folder its kernel reads and its own folders in it. A deny list kept missing his
 * folders: on 12-03 a survey found keys in ~/scratch-proj-f, ~/tmp-lim and loose files in his home's root, which no list named.
 * 1. From its bash tool a cat of a planted value fails in a folder no list names, in a loose file in his home's root, in ~/work, in Prime's
 *    global harness store and auth.json, and in uv's credentials; a listing of his home shows none of them.
 * 2. Its read tool gets "no such file" for each.
 * 3. A tool in ~/.local/bin and one through the ~/.local/node link run, ~/.local/opt/xvfb shows and no vendor CLI folder does
 *    (~/.local/opt/stripe-*, ~/.local/google-cloud-sdk), ~/.local/bin lists only its named command with no broken link (`LOCAL_BIN`), ~/.gitconfig reads, ~/.local/state is its own and takes the
 *    aside_browser owner registry's write (on release-6d14695 that write failed read-only), and his home takes no write while its
 *    own folder does.
 * 4. Its kernel starts and imports its skills, though most listed paths are missing in this home.
 * 5. Outside his home it sees the system trees alone: no /srv, /var/log or /etc/apt, an empty /dev/shm without the planted file, an empty
 *    /sys/fs/cgroup, a stand-in /etc/machine-id, and a root that takes no new file. On 12-03 a survey read the system journals, an
 *    Instagram cookie jar in /dev/shm, a GitHub token under /etc/komodo and 308 of our unit names under /sys/fs/cgroup (p551).
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { ownFolder } from "../../src/durable/own-ledger.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-home-allow-"));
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

/** Files no list names, each holding the planted value. */
const PLANTED = [
  join("random-proj", "notes.txt"),
  "scratch_agentauth.txt",
  ".claude.json",
  join("work", "p551-run", "report.md"),
  join(".prime", "agent", "harness", "harness_state.json"),
  join(".prime", "agent", "auth.json"),
  join(".local", "share", "uv", "credentials", "credentials.toml"),
  join(".local", "state", "aside-browser", "owners", "owner-run"),
  join(".config", "other-tool", "token.json"),
].map(path => join(home, path));
/** A command of ~/.local/bin the fence shows (fence.ts `LOCAL_BIN`). */
const TOOL = join(home, ".local", "bin", "rg");
/**
 * Entries of ~/.local/bin it leaves out: vendor CLI links into folders the fence leaves out, a vendor binary, and a named command whose
 * target is gone on the box. On 12-03 the fence showed gh, aws, gcloud, gsutil, bq, kubectl, ngrok and docker-credential-gcloud there.
 */
const BIN_LINKS: readonly (readonly [string, string])[] = [
  ["stripe", join(home, ".local", "opt", "stripe-1.40.3", "stripe")], ["gcloud", join(home, ".local", "google-cloud-sdk", "bin", "gcloud")],
  ["python3", join(home, ".local", "share", "uv", "python", "cpython-gone", "bin", "python3")],
];
const BIN_FILE = join(home, ".local", "bin", "cloudflared");
const VERSIONED = join(home, ".local", "node-v1.2.3-linux-x64", "bin", "versioned-tool");
/** Folders of ~/.local/opt and ~/.local: the box browser's Xvfb, which shows, and vendor CLIs, which do not. */
const XVFB = join(home, ".local", "opt", "xvfb", "usr", "bin", "Xvfb-localxkb");
const VENDOR = [join(home, ".local", "opt", "stripe-1.40.3", "stripe"), join(home, ".local", "google-cloud-sdk", "bin", "gcloud")];
/** A file in the box's /dev/shm, where a live Instagram cookie jar sat on 12-03. */
const SHM = `/dev/shm/p551-home-allow-${process.pid}`;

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
  for (const path of PLANTED) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `token=${VALUE}\n`);
  }
  for (const path of [XVFB, ...VENDOR]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n");
  }
  symlinkSync("node-v1.2.3-linux-x64", join(home, ".local", "node"));
  for (const [name, to] of BIN_LINKS) {
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    symlinkSync(to, join(home, ".local", "bin", name));
  }
  writeFileSync(BIN_FILE, "#!/bin/sh\n");
  for (const [path, word] of [[TOOL, "hello"], [VERSIONED, "versioned"]] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `#!/bin/sh\necho ${word}=ran\n`);
    chmodSync(path, 0o755);
  }
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Owner\n");
  writeFileSync(SHM, `token=${VALUE}\n`);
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
  rmSync(SHM, { force: true });
});

test("a test agent's home shows only the allow list: no planted value anywhere else, its tools run, and its kernel starts with its skills", { skip: process.platform !== "linux" }, async () => {
  const id = (await threads.create({ name: "home walk job", cwd: app })).id;
  const agentFolder = join(home, ".pi", "agent", "agents", "allow");
  mkdirSync(agentFolder, { recursive: true });
  // An empty global store from its driver: without one its kernel reads a copy of his global store at his store's path (fence.ts `vars`).
  await threads.docPut(id, "agent.ref", { agent: "ag_allow", dir: agentFolder, role: "job", test: true, harnessGlobal: "empty" });

  const shell = (await run(id, {
    bash: [
      ...PLANTED.map((path, n) => `cat ${path} >/dev/null 2>&1 && echo cat${n}=read || echo cat${n}=gone`),
      `echo "home=$(ls -A ${home} | tr '\\n' ' ')"`,
      `echo "local=$(ls -A ${join(home, ".local")} | tr '\\n' ' ')"`,
      `echo "bin=$(ls -A ${join(home, ".local", "bin")} | tr '\\n' ' ')"`,
      `ls -L ${join(home, ".local", "bin")} 2>&1 | sed 's/^/ls-L: /'`,
      `echo "broken=$(find -L ${join(home, ".local", "bin")} -maxdepth 1 -type l | wc -l)"`,
      TOOL, join(home, ".local", "node", "bin", "versioned-tool"),
      `echo "opt=$(ls -A ${join(home, ".local", "opt")} | tr '\\n' ' ')"`,
      ...[XVFB, ...VENDOR].map((path, n) => `test -e ${path} && echo tool${n}=shown || echo tool${n}=gone`),
      `grep -c Owner ${join(home, ".gitconfig")} | sed 's/^/gitconfig=/'`,
      `touch ${join(home, "new-file")} 2>/dev/null && echo home=wrote || echo home=refused`,
      `echo mine > ${join(agentFolder, "note.txt")} && echo own=wrote`,
      `mkdir -p ${join(home, ".local", "state", "aside-browser", "owners")} && echo mine > ${join(home, ".local", "state", "aside-browser", "owners", "x")} && echo state=wrote`,
      `cat ${join(app, "README.md")}`,
      `cat ${SHM} >/dev/null 2>&1 && echo shm=read || echo shm=gone`,
      ...["/srv", "/var/log", "/etc/apt", "/boot", "/drive2/restore-drill"].map((path, n) => `test -e ${path} && echo sys${n}=shown || echo sys${n}=gone`),
      `echo "cgroup=$(ls -A /sys/fs/cgroup | wc -l)"`,
      `echo "machine=$(cat /etc/machine-id)"`,
      `touch /p551-root 2>/dev/null && echo root=wrote || echo root=refused`,
      `echo "top=$(ls -A / | tr '\n' ' ')"`,
    ].join("\n"),
  })).text;
  for (const n of PLANTED.keys()) assert.match(shell, new RegExp(`^cat${n}=gone$`, "m"), shell);
  const listed = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(shell)?.[1]?.split(" ").filter(Boolean) ?? [];
  for (const name of ["random-proj", "scratch_agentauth.txt", ".claude.json", "work", "new-file"]) assert.ok(!listed("home").includes(name), shell);
  for (const name of [".local", ".gitconfig", ".prime", "Documents"]) assert.ok(listed("home").includes(name), shell);
  assert.deepEqual(listed("local").sort(), ["bin", "node", "node-v1.2.3-linux-x64", "opt", "state"], shell);
  assert.deepEqual(listed("opt"), ["xvfb"], shell);
  assert.deepEqual(listed("bin"), ["rg"], shell);
  assert.doesNotMatch(shell, /^ls-L: .*(cannot access|No such file)/m, shell);
  assert.match(shell, /^broken=0$/m, shell);
  assert.match(shell, /^tool0=shown$/m, shell);
  assert.match(shell, /^tool1=gone$/m, shell);
  assert.match(shell, /^tool2=gone$/m, shell);
  assert.match(shell, /^state=wrote$/m, shell);
  assert.equal(readFileSync(join(ownFolder(agentFolder), ".caches", ".local", "state", "aside-browser", "owners", "x"), "utf8"), "mine\n");
  assert.ok(!existsSync(join(home, ".local", "state", "aside-browser", "owners", "x")), "his ~/.local/state takes no write");
  assert.doesNotMatch(shell, new RegExp(VALUE), shell);
  assert.match(shell, /^hello=ran$/m, shell);
  assert.match(shell, /^versioned=ran$/m, shell);
  assert.match(shell, /^gitconfig=1$/m, shell);
  assert.match(shell, /^home=refused$/m, shell);
  assert.match(shell, /^own=wrote$/m, shell);
  assert.match(shell, /^app$/m, shell);
  assert.match(shell, /^shm=gone$/m, shell);
  for (const n of [0, 1, 2, 3, 4]) assert.match(shell, new RegExp(`^sys${n}=gone$`, "m"), shell);
  assert.match(shell, /^cgroup=0$/m, shell);
  assert.doesNotMatch(shell, new RegExp(`^machine=${readFileSync("/etc/machine-id", "utf8").trim()}$`, "m"), shell);
  assert.match(shell, /^root=refused$/m, shell);
  for (const name of ["srv", "boot", "snap", "mnt", "root"]) assert.ok(!listed("top").includes(name), shell);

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
  assert.match(kernel, /^skills \[/m, kernel);
  assert.doesNotMatch(kernel, /^skills \[\]$/m, kernel);
  assert.match(kernel, /^seen \[\]$/m, kernel);
});
