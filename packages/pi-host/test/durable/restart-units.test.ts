/**
 * A pi-host shutdown stops no unit of a job that still works, on a real systemd user manager (p502, 12-02). Until then the close freed each
 * kernel before it closed the thread's Harness, so a job held on a `bash()` handle lost the handle, its delivery reported it done and
 * stopped its units: on 12-01 the install at 15:46Z stopped p495-fix-search-measure.service, and the stop of another job's unit ran 90 s
 * inside the close until systemd killed pi-host.
 * 1. The shutdown leaves the job's unit active and ends inside 10 s, also while the root runs a cell, whose kernel takes longest to free.
 * 2. The next pi-host sends the job the `[bash-cut]` notice, the job goes on, and its real finish stops the unit.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, firstUser, inputs, lastText, rlmOptions, say, until } from "./rlm-rig.ts";

const userManager = process.platform === "linux" && !!process.env.XDG_RUNTIME_DIR && existsSync(join(process.env.XDG_RUNTIME_DIR, "systemd", "private"));

const dir = mkdtempSync(join(tmpdir(), "pi-host-restart-units-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
process.env.PI_HOST_WAKE_POLL_MS = "100";

const UNIT = `restart-units-test-${process.pid}`;
const state = (): string => spawnSync("systemctl", ["--user", "is-active", `${UNIT}.service`], { encoding: "utf8" }).stdout.trim();

let chat: Server;
let chatUrl = "";
before(async () => {
  if (!userManager) return;
  await testPython();
  // A chat that answers every wake read with no wakes, so only the job's `bash()` handle holds it.
  chat = createServer((request, response) => {
    request.resume();
    request.on("end", () => response.end(request.method === "POST" ? "{}" : JSON.stringify({ wakes: [] })));
  });
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  chatUrl = `http://127.0.0.1:${(chat.address() as AddressInfo).port}`;
});
after(() => {
  spawnSync("systemctl", ["--user", "stop", `${UNIT}.service`]);
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

const START = `r = await bash("systemd-run --user --unit=${UNIT} --collect sleep 600")
h = bash("while systemctl --user is-active -q ${UNIT}; do sleep 1; done; echo gone")
print("unit started", r.exit_code)`;
const CHECK = `import subprocess
print("unit is", subprocess.run(["systemctl", "--user", "is-active", "${UNIT}.service"], capture_output=True, text=True).stdout.strip())`;

function model(messages: Message[]): ReturnType<typeof say> {
  const first = firstUser(messages);
  const last = lastText(messages);
  if (first.startsWith("[task from parent]")) {
    if (last.startsWith("[task from parent]")) return cell(START);
    if (last.includes("unit started")) return say("waiting on the unit");
    if (last.startsWith("[bash-cut]")) return cell(CHECK);
    if (last.includes("unit is")) return say(`finished; ${last.trim()}`);
    return say("noted");
  }
  if (last === "spawn") return cell(`a = await rlm.spawn("start a unit and wait on it", name="worker")\nprint("spawned", a.name)`);
  if (last === "busy") return cell("import time\nprint('busy', flush=True)\ntime.sleep(60)");
  return say("noted");
}

function host(rlm: DurableRlm): DurableThreads {
  return new DurableThreads({
    dir: join(dir, "threads"),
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

test("a shutdown keeps a working job's unit, and the job's real finish after the restart stops it", { skip: !userManager, timeout: 240_000 }, async () => {
  const first = host(await DurableRlm.load({ ...rlmOptions(dir), chatUrl }));
  const { id } = await first.create({ name: "restart units" });
  const exits = async (threads: DurableThreads) =>
    inputs((await threads.entries(id, { after: 0, limit: 500 })).entries).map(i => i.text).filter(t => t.startsWith("[child-exited"));
  const spawned = await first.submit(id, { text: "spawn" });
  assert.equal((await first.wait(id, spawned.submission)).status, "done");
  await until("the unit", async () => state() === "active", 120_000);
  // The job's run is over and its handle polls the unit, so its delivery holds it.
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.deepEqual(await exits(first), [], "the job is held while its bash() handle runs");
  // The root runs a cell at the SIGTERM, as a work thread does, so its kernel's free waits out the snapshot while the job's is freed.
  await first.submit(id, { text: "busy" });
  await until("the root's busy cell", async () => (await first.entries(id, { limit: 5 })).entries.some(entry => JSON.stringify(entry).includes("busy")));
  await new Promise(resolve => setTimeout(resolve, 1000));

  const started = Date.now();
  await first.shutdown();
  const ms = Date.now() - started;
  process.stdout.write(`# shutdown took ${ms} ms\n`);
  assert.equal(state(), "active", "the shutdown leaves the working job's unit running");
  assert.ok(ms < 10_000, `the shutdown ends inside 10 s, took ${ms} ms`);

  const second = host(await DurableRlm.load({ ...rlmOptions(dir), chatUrl }));
  try {
    await second.start();
    const exit = await until("the job's exit after the restart", async () => (await exits(second))[0], 120_000);
    assert.match(exit, /child:worker/);
    assert.match(exit, /unit is active/, "the job read its unit still running after the [bash-cut] notice");
    assert.equal(state(), "inactive", "the job's real finish stops its unit");
    assert.equal((await exits(second)).length, 1, "the job is reported done once");
  } finally {
    await second.shutdown();
  }
});
