/**
 * An archive ends a thread. On 11-29 the archived test agent ag_blind-replies-1128184354mb ran on: the `[bash-done]` input of a `bash()` handle
 * its kernel still held started a turn on the archived thread, which started 12 parallel `mix test` runs, and us-metal02's load went to 711.
 * 1. `set` with `archived` stops the root's run and its job's, ends both kernels with the handles and the processes they started, and
 *    leaves no kernel scope.
 * 2. The handle's `[bash-done]` input, a wake and a person's input start nothing on the archived thread.
 * 3. After `set` with `archived: false` a new input gets its answer.
 * 4. An archive in the middle of a cell stops the cell and the run, and the run's input settles with no answer.
 * 5. A start ends the run an archived thread still holds, as after a stop that cut its archive off, and does not run it again.
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { InputDropped } from "../../src/durable/children.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, firstUser, inputs, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-archived-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

let rlm: DurableRlm;
before(async () => {
  await testPython();
  rlm = await DurableRlm.load(rlmOptions(dir));
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

// The root's handle waits for this file, which the test writes once the thread is archived. A `sleep 4` handle ended before the archive
// whenever the job's kernel took over 4 s to start, as at box load 641 in release-1f46b22's test stage, and its [bash-done] came in as a
// rightful input before the archive.
const GATE = join(dir, "root-gate");
const STRAY = "import subprocess\np = subprocess.Popen(['sleep', '602'], start_new_session=True)\nprint('stray pid', p.pid)";

function model(messages: Message[]): ReturnType<typeof say> {
  const first = firstUser(messages);
  const last = lastText(messages);
  if (first.startsWith("[task from parent]")) {
    if (last.startsWith("[task from parent]")) return cell("h = bash('sleep 601')\nprint('child pid', h.pid)");
    return say("the child waits for its job");
  }
  if (last === "start") {
    const wait = `while [ ! -e '${GATE}' ]; do sleep 0.1; done; echo done`;
    return cell(`h = bash(${JSON.stringify(wait)})\nprint('root pid', h.pid)\na = await rlm.spawn("run a long job", name="worker")\n${STRAY}`);
  }
  if (last.includes("stray pid")) return say("waiting for the job");
  if (last === "hello again") return say("back at work");
  if (last === "block") return cell(`import time\nopen(${JSON.stringify(join(dir, "cell-started"))}, "w").write("x")\ntime.sleep(300)`);
  return say(`ran on: ${last.slice(0, 120)}`);
}

const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);
const pidOf = (texts: readonly string[], label: string): number => Number(new RegExp(`${label} pid (\\d+)`).exec(texts.join("\n"))?.[1]);
const scopeLines = (thread: string): string[] => execFileSync("systemctl", ["--user", "list-units", "--type=scope", "--plain", "--no-legend", `pi-rlm-kernel-${thread.slice(0, 8)}-*`], { encoding: "utf8" })
  .split("\n").filter(Boolean);
/** The thread's running kernel scopes, or undefined when systemctl fails, as "Transport endpoint is not connected" did 3 times in 48 runs at box load 750. */
const scopes = (thread: string): string[] | undefined => {
  try { return scopeLines(thread).filter(line => line.includes(" running ")).map(line => line.split(/\s+/)[0]!); } catch { return undefined; }
};
const listed = (thread: string): Promise<string[]> => until("a list of the kernel scopes", async () => scopes(thread));
const systemd = process.platform === "linux" && Boolean(process.env.XDG_RUNTIME_DIR);

function newThreads(name: string): DurableThreads {
  return new DurableThreads({
    dir: join(dir, name),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => ({ messages }: { messages: Message[] }) => model(messages)));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
  });
}

test("an archive stops the thread's runs, kernels and processes, later inputs start nothing, and an unarchived thread answers again", { timeout: 240_000 }, async () => {
  const threads = newThreads("threads");
  const started: number[] = [];
  try {
    const { id } = await threads.create({ name: "archived" });
    const texts = async (conversation = 1) => results((await threads.entries(id, { conversation, after: 0, limit: 500 })).entries).map(r => r.text);
    const rootInputs = async () => inputs((await threads.entries(id, { after: 0, limit: 500 })).entries).map(i => i.text);
    const first = await threads.submit(id, { text: "start" });
    assert.equal((await threads.wait(id, first.submission)).status, "done");
    const child = await until("the job's conversation", async () => (await threads.tree(id)).find(node => node.id !== 1)?.id);
    const childPid = await until("the job's handle", async () => pidOf(await texts(child), "child"));
    const strayPid = pidOf(await texts(), "stray");
    const rootPid = pidOf(await texts(), "root");
    started.push(childPid, strayPid, rootPid);
    assert.ok(alive(childPid) && alive(strayPid), "the job's handle and the root's own process run before the archive");
    assert.ok(alive(rootPid), "the root's handle runs before the archive");
    assert.deepEqual(await rootInputs(), ["start"], "no input but the first came before the archive");
    assert.equal(rlm.live().filter(key => key.startsWith(`${id}:`)).length, 2);
    if (systemd) assert.equal((await listed(id)).length, 2);

    const archivedAt = Date.now();
    assert.equal((await threads.set(id, { archived: true })).archived, true);
    // From here the root's handle ends on its own or with its kernel, whichever comes first, and either way its [bash-done] starts nothing.
    writeFileSync(GATE, "x");
    await until("the kernels' end", async () => rlm.live().every(key => !key.startsWith(`${id}:`)), 60_000)
      .catch(async error => { process.stdout.write(`# root inputs: ${JSON.stringify(await rootInputs())}, status ${threads.info(id).status}\n`); throw error; });
    await until("the job's handle's end", async () => !alive(childPid), 30_000);
    await until("the root's handle's end", async () => !alive(rootPid), 30_000);
    if (systemd) {
      await until("the kernel scopes' end", async () => scopes(id)?.length === 0, 30_000)
        .catch(error => { throw new Error(`${error.message}; systemd lists ${JSON.stringify((() => { try { return scopeLines(id); } catch (e) { return String(e); } })())}`); });
      // A scope leaves "running" when its stop starts, before its processes are gone.
      await until("the end of the process the kernel started in its own session, with the kernel's scope", async () => !alive(strayPid), 30_000);
    }
    await until("an idle thread", async () => threads.info(id).status === "idle", 30_000);
    process.stdout.write(`# the archive ended the thread in ${Date.now() - archivedAt} ms\n`);

    await assert.rejects(threads.submit(id, { text: "[wake] look again", requestId: "wake:1", whenBusy: "followUp", entry: { kind: "agent.message", data: { from: "board", via: "wake" } } }),
      (error: unknown) => error instanceof InputDropped && /archived/.test(error.reason));
    await assert.rejects(threads.submit(id, { text: "are you there" }), /archived/);
    await assert.rejects(threads.submit(id, { conversation: child, text: "go on", entry: { kind: "agent.message", data: { from: "ag_other", via: "job-steer" } } }), /archived/);
    assert.deepEqual(await rootInputs(), ["start"], "the root's [bash-done] or another input came in on the archived thread");
    assert.equal(threads.info(id).status, "idle");
    assert.deepEqual((await threads.tree(id)).filter(node => node.status === "running"), []);
    assert.deepEqual(rlm.live().filter(key => key.startsWith(`${id}:`)), []);

    assert.equal((await threads.set(id, { archived: false })).archived, false);
    const again = await threads.submit(id, { text: "hello again" });
    assert.equal((await threads.wait(id, again.submission)).status, "done");
    // A late [bash-done] would sit before the answered input.
    assert.deepEqual(await rootInputs(), ["start", "hello again"], "an input other than the unarchived thread's came in");
  } finally {
    await threads.shutdown();
    // A failed run leaves the processes the archive should have ended.
    for (const pid of started) if (alive(pid)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
});

test("an archive in the middle of a cell stops the cell and the run", { timeout: 180_000 }, async () => {
  const threads = newThreads("mid-cell");
  try {
    const { id } = await threads.create({ name: "archived mid-cell" });
    const sent = await threads.submit(id, { text: "block" });
    await until("the cell's start", async () => existsSync(join(dir, "cell-started")), 90_000);
    assert.equal(threads.info(id).status, "running");
    const archivedAt = Date.now();
    await threads.set(id, { archived: true });
    const settled = await threads.wait(id, sent.submission);
    await threads.endArchived(id);
    process.stdout.write(`# the archive stopped the running cell in ${Date.now() - archivedAt} ms\n`);
    assert.equal(settled.status, "unanswered");
    assert.equal(threads.info(id).status, "idle");
    assert.deepEqual(rlm.live().filter(key => key.startsWith(`${id}:`)), []);
    if (systemd) assert.deepEqual(await listed(id), []);
  } finally {
    await threads.shutdown();
  }
});

test("a start ends the work an archived thread still holds", { timeout: 180_000 }, async () => {
  rmSync(join(dir, "cell-started"), { force: true });
  const first = newThreads("stopped");
  const { id } = await first.create({ name: "archived before a stop" });
  const sent = await first.submit(id, { text: "block" });
  await until("the cell's start", async () => existsSync(join(dir, "cell-started")), 90_000);
  // The row alone, as a stop between the row's write and the end leaves it.
  first.index.update(id, { archived: true });
  await first.shutdown();
  rmSync(join(dir, "cell-started"), { force: true });

  const second = newThreads("stopped");
  try {
    assert.equal(second.info(id).status, "running");
    assert.deepEqual(await second.start(), [id]);
    await second.endArchived(id);
    assert.equal((await second.wait(id, sent.submission)).status, "unanswered");
    assert.equal(second.info(id).status, "idle");
    assert.deepEqual(rlm.live().filter(key => key.startsWith(`${id}:`)), []);
    assert.equal(existsSync(join(dir, "cell-started")), false, "the cell did not run again");
  } finally {
    await second.shutdown();
  }
});
