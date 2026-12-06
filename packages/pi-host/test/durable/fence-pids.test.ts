/**
 * Every test agent's fence on Linux has its own process table, with a checkout copy or without one (fence.ts `fenceArgv`). On 12-03 a
 * test agent with no copy, on pi-host release-ee6f2a2, listed 2,568 host processes with `ps`: other agents' ids, the fences' socket
 * paths, other fences' bwrap lines and ~/work job paths (p551). Here this process runs a stand-in of another agent's process.
 * 1. Its kernel and its bash tool list a few processes of their own, never the stand-in, and no agent id but their own.
 * 2. pi-host still sees the kernel's processes by their host pids. Its stop ends the kernel and its relay, and the thread's archive ends
 *    every process in the fence, a child in a session of its own included.
 * 3. The archive and a job's removal find a test agent's kernel scope, whose relay socket sits in the fence folder (`thread-units.ts`).
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-pids.test.ts
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { jobUnitsOf, stopThreadUnits, unitsOf } from "../../src/durable/thread-units.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const LINUX = process.platform === "linux";
const dir = mkdtempSync(join(tmpdir(), "pi-host-fence-pids-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const scratch = join(home, "scratch", "pids-home");
const folder = join(home, ".pi", "agent", "agents", "pids-walk");
const AGENT = "ag_pids-walk";

let rlm: DurableRlm;
let threads: DurableThreads;
let id = "";
/** A stand-in of another agent's process on the box, whose command line names its agent id. */
let other: ChildProcess | undefined;

type Step = { cell: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  return call("bash", { command: step.bash });
}

async function run(step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  const { submission } = await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  // The turn's settle, not a clock: at a load of 350 to 450 on 12-06 a fenced kernel took 71 s to start and this file failed a 120 s wait (p614).
  const settled = await threads.wait(id, submission);
  const result = results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen];
  assert.ok(result, `no tool result on ${id} for ${JSON.stringify(step)}: its turn ended ${settled.status}`);
  return result;
}

/** A Python script that prints how many processes `ps` lists, whether the stand-in's pid shows, every agent id seen and its pid namespace. */
const probe = (pid: number): string => [
  "import glob, os, re, subprocess",
  "ps = subprocess.run(['ps', '-eo', 'pid=,args='], capture_output=True, text=True).stdout",
  "texts = [ps]",
  "for path in glob.glob('/proc/[0-9]*/cmdline'):",
  "    try:",
  "        texts.append(open(path, 'rb').read().replace(bytes(1), b' ').decode(errors='replace'))",
  "    except OSError:",
  "        pass",
  "ids = sorted({found for text in texts for found in re.findall(r'ag_[a-z0-9-]+', text)})",
  `print(f'procs={len([line for line in ps.splitlines() if line.strip()])} other={int(os.path.exists("/proc/${pid}"))}')`,
  "print('ids=' + ','.join(ids))",
  "print('ns=' + os.readlink('/proc/self/ns/pid'))",
].join("\n");

const value = (out: string, key: string): number => Number(new RegExp(`\\b${key}=(\\d+)\\b`).exec(out)?.[1] ?? Number.NaN);
const idsOf = (out: string): string[] => /^ids=(.*)$/m.exec(out)?.[1]?.split(",").filter(Boolean) ?? [];

/** The host pids of every process in the pid namespace `ns`, as pi-host's own process reads them. */
function hostPids(ns: string): number[] {
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readlinkSync(`/proc/${name}/ns/pid`) === ns) pids.push(Number(name));
    } catch {
      // Gone, or not ours.
    }
  }
  return pids;
}

const comm = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return "gone";
  }
};
const cmdline = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
  } catch {
    return "gone";
  }
};

before(async () => {
  if (!LINUX) return;
  for (const path of [scratch, folder]) mkdirSync(path, { recursive: true });
  other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)", "ag_other-agent"], { stdio: "ignore" });
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 50 }, () => respond));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  id = (await threads.create({ name: "pids walk job", cwd: scratch })).id;
  // A plain test agent: no checkout copy.
  await threads.docPut(id, "agent.ref", { agent: AGENT, dir: folder, role: "job", test: true });
});

after(async () => {
  other?.kill("SIGKILL");
  // A failed run leaves the kernel scope and the child in its own session, which the archive's stop ends.
  if (LINUX && id) await stopThreadUnits(id).catch(() => []);
  await threads?.shutdown();
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

test("a test agent with no checkout copy lists only its own processes from its kernel and its bash tool", { skip: !LINUX }, async () => {
  const pid = other!.pid!;
  const host = readlinkSync("/proc/self/ns/pid");
  for (const [name, out] of [["kernel", (await run({ cell: probe(pid) })).text], ["bash", (await run({ bash: `python3 - <<'EOF'\n${probe(pid)}\nEOF` })).text]]) {
    assert.ok(value(out, "procs") >= 1 && value(out, "procs") <= 20, `${name}: ${out}`);
    assert.equal(value(out, "other"), 0, `${name}: ${out}`);
    assert.deepEqual(idsOf(out).filter(found => found !== AGENT), [], `${name}: ${out}`);
    assert.notEqual(/^ns=(.*)$/m.exec(out)?.[1], host, `${name}: ${out}`);
  }
});

test("pi-host sees a test agent's kernel by its host pids, its stop ends the kernel and the thread's archive ends every process", { skip: !LINUX }, async () => {
  // A child in a session of its own, which a kill of the kernel's process group misses.
  const out = (await run({ cell: "import subprocess\nsubprocess.Popen(['sleep', '86399'], start_new_session=True)\n" + probe(other!.pid!) })).text;
  const ns = /^ns=(.*)$/m.exec(out)?.[1] ?? "";
  assert.notEqual(ns, readlinkSync("/proc/self/ns/pid"), out);
  const before = hostPids(ns);
  assert.ok(before.length >= 3, `host pids in ${ns}: ${before.join(", ")}`);
  const pythons = () => hostPids(ns).filter(pid => /^python/.test(comm(pid)));
  assert.ok(pythons().length >= 2, `no kernel or relay among ${before.map(pid => `${pid} ${comm(pid)}`).join("; ")}`);
  // Its stop, as at an idle unload: the kernel and its relay end. The child in its own session outlives it until the archive, as before.
  await rlm.closeThread(id, "test");
  await until(`the kernel and relay in ${ns} to end`, async () => pythons().length === 0, 30_000).catch(() => undefined);
  assert.deepEqual(pythons(), [], `left in ${ns}: ${pythons().map(pid => `${pid} ${cmdline(pid)}`).join("; ")}`);
  // The archive stops the thread's kernel scope (`DurableRlm.endThread`), which ends every process in the fence.
  await stopThreadUnits(id);
  const left = await until(`no process left in ${ns}`, async () => (hostPids(ns).length ? undefined : true), 30_000).then(() => [], () => hostPids(ns));
  assert.deepEqual(left, [], `left in ${ns}: ${left.map(pid => `${pid} ${cmdline(pid)}`).join("; ")}`);
});

test("a test agent's kernel scope, whose relay socket sits in the fence folder, is its thread's at an archive and its job's at a removal", () => {
  const thread = "041a14d9-0e98-4fe1-8c43-100386a47937";
  const scope = (socket: string) => ({ id: `pi-rlm-kernel-${thread.slice(0, 8)}-mx74uz6r-5f81.scope`, text: `[Scope]\nDescription=[systemd-run] /usr/bin/python3 -I -c "..." /run/user/1001/pi-host-fence/bin/init /run/user/1001/pi-host-fence/args/8ff2 -- python kernel_relay.py --socket ${socket} -- python -m rlm.repl\n` });
  const fenced = scope(`/run/user/1001/pi-host-fence/k/934c0158/${thread}-7.sock`);
  const plain = scope(`/run/user/1001/pi-rlm/kernel-${thread}-7.sock`);
  for (const file of [fenced, plain]) {
    assert.deepEqual(unitsOf([file], thread), [file.id]);
    assert.deepEqual(jobUnitsOf([file], thread, 1, "removed", [7]), [file.id]);
    assert.deepEqual(jobUnitsOf([file], thread, 1, "removed", [70]), []);
  }
  // Another thread that shares the first 8 characters of the id.
  assert.deepEqual(unitsOf([fenced], `${thread.slice(0, 8)}-ffff-4fe1-8c43-100386a47937`), []);
});
