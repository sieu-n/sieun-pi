/**
 * A walk's test agent (`agent.ref` with `test: true`) cannot change a real checkout (`test-fence.ts`):
 * 1. Its job's kernel writes after a chdir into the checkout and runs `git commit` there, its `bash` tool does the same and its `write`
 *    tool writes there by absolute path, and each fails with the read-only error while the checkout keeps its one commit and clean tree.
 * 2. The same job writes in its scratch home and its own agent folder, and not in another agent's folder. A test agent whose folder does
 *    not exist yet writes there on its first call too, whether that is a write tool call, a bash tool call or a kernel cell.
 * 3. A real agent's job runs in pi-host's own mount namespace and writes in the checkout as before.
 * 4. The systemd-run shim runs a fenced thread's service unit under the fence, and leaves a --scope unit, which keeps its caller's namespace.
 * The home is a temporary folder, so ~/Documents/Github/app here stands for a real checkout such as auto-sns-agent.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { FENCE_ENV } from "../../src/durable/test-fence.ts";
import { UNIT_TAG_DIR } from "../../src/durable/owner-tag.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-test-fence-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const app = join(home, "Documents", "Github", "app");
const scratch = join(home, "scratch", "walk-home");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const git = (...args: string[]) => spawnSync("git", ["-C", app, ...args], { encoding: "utf8" }).stdout.trim();

let rlm: DurableRlm;
let threads: DurableThreads;
const ids = { walk: "", real: "" };

/** One step the faux model takes for an input `DO {...}`: a cell, a `write` call or a `bash` call; after its result it says done. */
type Step = { cell: string } | { write: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  if ("write" in step) return call("write", { path: step.write, content: "written\n" });
  return call("bash", { command: step.bash });
}

/** Runs one step on a thread and returns its tool result. */
async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

before(async () => {
  for (const path of [app, scratch, join(home, "src"), folder("fence-walk"), folder("agent-factory")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"]]) git(...args);
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => respond));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  ids.walk = (await threads.create({ name: "fence walk job", cwd: scratch })).id;
  ids.real = (await threads.create({ name: "agent factory job", cwd: scratch })).id;
  await threads.docPut(ids.walk, "agent.ref", { agent: "ag_fence-walk", dir: folder("fence-walk"), role: "job", test: true });
  await threads.docPut(ids.real, "agent.ref", { agent: "ag_agent-factory", dir: folder("agent-factory"), role: "job" });
});

after(async () => {
  await threads?.shutdown();
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

const readOnly = /Read-only file system|EROFS/;

test("a test agent's job cannot write or commit in a real checkout from its kernel, its bash tool or its write tool", async () => {
  const relative = await run(ids.walk, { cell: `import os\nos.chdir(${JSON.stringify(app)})\nopen("kernel.txt", "w").write("x")` });
  assert.match(relative.text, readOnly);
  const commit = await run(ids.walk, { cell: `import subprocess\nr = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "leak"], cwd=${JSON.stringify(app)}, capture_output=True, text=True)\nprint(r.returncode, r.stderr)` });
  assert.match(commit.text, readOnly);
  const shell = await run(ids.walk, { bash: `cd ${app} && echo x > bash.txt; git -c user.name=t -c user.email=t@t commit --allow-empty -m leak` });
  assert.match(shell.text, readOnly);
  const tool = await run(ids.walk, { write: join(app, "tool.txt") });
  assert.equal(tool.isError, true);
  assert.match(tool.text, readOnly);
  const other = await run(ids.walk, { write: join(folder("agent-factory"), "memory.md") });
  assert.match(other.text, readOnly);

  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("rev-list", "--count", "HEAD"), "1");
  assert.equal(existsSync(join(folder("agent-factory"), "memory.md")), false);
});

test("the same job writes in its scratch home and its own agent folder", async () => {
  await run(ids.walk, { cell: `open(${JSON.stringify(join(scratch, "kernel.txt"))}, "w").write("x")` });
  await run(ids.walk, { bash: `echo x > ${join(scratch, "bash.txt")}` });
  const tool = await run(ids.walk, { write: join(folder("fence-walk"), "notes.md") });
  assert.equal(tool.isError, false, tool.text);
  for (const file of [join(scratch, "kernel.txt"), join(scratch, "bash.txt"), join(folder("fence-walk"), "notes.md")]) assert.ok(existsSync(file), file);
});

test("a test agent whose folder does not exist yet writes there first from its write tool, its bash tool or its kernel", async () => {
  const first: [string, (dir: string) => Step][] = [
    ["fresh-write", dir => ({ write: join(dir, "working-memory.md") })],
    ["fresh-bash", dir => ({ bash: `echo x > ${join(dir, "working-memory.md")}` })],
    ["fresh-kernel", dir => ({ cell: `open(${JSON.stringify(join(dir, "working-memory.md"))}, "w").write("x")` })],
  ];
  const refused: string[] = [];
  for (const [slug, step] of first) {
    const id = (await threads.create({ name: `${slug} work`, cwd: scratch })).id;
    await threads.docPut(id, "agent.ref", { agent: `ag_${slug}`, dir: folder(slug), role: "work", test: true });
    assert.equal(existsSync(folder(slug)), false, slug);
    const result = await run(id, step(folder(slug)));
    if (readOnly.test(result.text) || !existsSync(join(folder(slug), "working-memory.md"))) refused.push(`${slug}: ${result.text.trim()}`);
  }
  assert.deepEqual(refused, []);
});

test("a real agent's job runs in pi-host's own mount namespace and writes in the checkout as before", async () => {
  const ns = "import os\nprint(os.readlink('/proc/self/ns/mnt'), os.environ.get('" + FENCE_ENV + "'))";
  const own = readlinkSync("/proc/self/ns/mnt");
  assert.equal((await run(ids.real, { cell: ns })).text.trim(), `${own} None`);
  assert.notEqual((await run(ids.walk, { cell: ns })).text.trim().split(" ")[0], own);
  await run(ids.real, { cell: `open(${JSON.stringify(join(app, "real.txt"))}, "w").write("x")` });
  await run(ids.real, { bash: `echo x > ${join(app, "real-bash.txt")}` });
  assert.equal(readFileSync(join(app, "real.txt"), "utf8"), "x");
  assert.ok(existsSync(join(app, "real-bash.txt")));
});

test("the systemd-run shim runs a fenced service unit under the fence and leaves a --scope unit as it is", () => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  const fence = ["/usr/bin/bwrap", "--ro-bind", "/a b", "/a b", "--"];
  const shim = (args: string[], env: Record<string, string> = { [FENCE_ENV]: fence.join("\n") }) =>
    spawnSync(join(UNIT_TAG_DIR, "systemd-run"), args, { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, ...env } }).stdout.trim().split("\n");
  assert.deepEqual(shim(["--user", "--unit", "u", "-p", "A=B", "--same-dir", "sh", "-c", "echo *"]), ["--user", "--unit", "u", "-p", "A=B", "--same-dir", ...fence, "sh", "-c", "echo *"]);
  assert.deepEqual(shim(["--user", "--", "ls", "-l"]), ["--user", "--", ...fence, "ls", "-l"]);
  assert.deepEqual(shim(["--user", "--scope", "--unit=s", "sleep", "1"]), ["--user", "--scope", "--unit=s", "sleep", "1"]);
  assert.deepEqual(shim(["--user", "--unit=r", "true"], {}), ["--user", "--unit=r", "true"]);
});
