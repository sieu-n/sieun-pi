/**
 * The systemd-run units a job starts stop with the job, on a real systemd user manager (p481, 11-30). A thread lives for weeks, and a unit
 * named only its thread: p466dd-fix0.service, the fixture server of a job of thread 72ba1ed2, ran 15 h on 127.0.0.1:5741 after its job.
 * 1. A job that finishes loses the units it started from its kernel and from its `bash` tool, when its delivery reports it done.
 * 2. A unit started with `UNIT_OUTLIVES_JOB=<why>` runs on after that, and stops when `rlm.delete_subagent` removes the job.
 * 3. A job that set a `board.wake` and ended its turn keeps its unit, as a release that a wake reads later needs, and loses it when the
 *    run its wake started is over.
 * 4. A wake read that fails before the chat ever answered ends no job and stops no unit, unless the chat refuses the connection. On 11-30
 *    the pi-host that started at 10:51Z timed out on such reads and reported three working jobs done.
 */
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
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
import { call, cell, firstUser, inputs, lastText, rlmOptions, say, until } from "./rlm-rig.ts";

const userManager = process.platform === "linux" && !!process.env.XDG_RUNTIME_DIR && existsSync(join(process.env.XDG_RUNTIME_DIR, "systemd", "private"));

const dir = mkdtempSync(join(tmpdir(), "pi-host-job-units-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
process.env.PI_HOST_WAKE_POLL_MS = "100";

const PREFIX = `job-units-test-${process.pid}`;
const UNITS = { kernel: `${PREFIX}-kernel`, tool: `${PREFIX}-tool`, outlives: `${PREFIX}-outlives`, waits: `${PREFIX}-waits` };
const state = (unit: string): string => spawnSync("systemctl", ["--user", "is-active", `${unit}.service`], { encoding: "utf8" }).stdout.trim();
const states = (): Record<string, string> => Object.fromEntries(Object.entries(UNITS).map(([key, unit]) => [key, state(unit)]));

const wakes: { thread: string; conversation: number; note: string }[] = [];
/** While set, the fake chat drops every wake read, as a chat too busy to answer in time does. */
let down = true;
let chat: Server;
let rlm: DurableRlm;
before(async () => {
  if (!userManager) return;
  await testPython();
  chat = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://chat");
    const thread = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    let body = "";
    request.on("data", chunk => (body += chunk));
    request.on("end", () => {
      if (request.method === "POST" && !url.pathname.endsWith("/wakes")) {
        response.end("{}");
        return;
      }
      if (request.method === "POST") {
        const asked = JSON.parse(body) as { conversation: number; note: string };
        wakes.push({ thread, conversation: asked.conversation, note: asked.note });
        response.end(JSON.stringify({ path: "wakes/x.json" }));
        return;
      }
      if (down) {
        request.socket.destroy();
        return;
      }
      const conversation = Number(url.searchParams.get("conversation"));
      response.end(JSON.stringify({ wakes: wakes.filter(w => w.thread === thread && w.conversation === conversation) }));
    });
  });
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: `http://127.0.0.1:${(chat.address() as AddressInfo).port}` });
});
after(async () => {
  for (const unit of Object.values(UNITS)) spawnSync("systemctl", ["--user", "stop", `${unit}.service`]);
  await rlm?.shutdown();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (unit: string, env = "") => `${env}systemd-run --user --unit=${unit} --collect sleep 600`;
const ARM = `import os, json, urllib.request
r = await bash(${JSON.stringify(run(UNITS.waits))})
body = json.dumps({"conversation": int(os.environ["PI_HOST_CONVERSATION"]), "on": {"kind": "time", "at": 0}, "note": "read the unit"}).encode()
urllib.request.urlopen(urllib.request.Request(os.environ["PI_HOST_CHAT_URL"] + "/api/threads/" + os.environ["PI_HOST_THREAD"] + "/wakes", data=body, headers={"Content-Type": "application/json"}))
print("Wake set", r.exit_code)`;

function model(messages: Message[]): ReturnType<typeof say> {
  const first = firstUser(messages);
  const last = lastText(messages);
  if (first.startsWith("[task from parent]") && first.includes("finish")) {
    if (last.startsWith("[task from parent]")) return cell(`r = await bash(${JSON.stringify(run(UNITS.kernel))})\nprint("kernel unit", r.exit_code)`);
    if (last.includes("kernel unit")) return call("bash", { command: `${run(UNITS.tool)} && echo tool unit started` });
    if (last.includes("tool unit started")) return call("bash", { command: `${run(UNITS.outlives, "UNIT_OUTLIVES_JOB='the parent reads it' ")} && echo outlives unit started` });
    return say("finished");
  }
  if (first.startsWith("[task from parent]")) {
    if (last.startsWith("[task from parent]")) return cell(ARM);
    if (last.includes("Wake set")) return say("waiting for the wake");
    return say("read the unit");
  }
  if (last === "spawn") return cell(`a = await rlm.spawn("start units and finish", name="finisher")\nb = await rlm.spawn("start a unit and wait for a wake", name="waiter")\nprint("spawned", a.name, b.name)`);
  if (last === "delete") return cell(`r = await rlm.delete_subagent("finisher")\nprint("deleted", r["status"] if isinstance(r, dict) else r.status)`);
  return say("noted");
}

test("a job's units stop when it finishes or is removed, and never while its wake is out or the chat cannot say", { skip: !userManager, timeout: 240_000 }, async () => {
  const threads = new DurableThreads({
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
  try {
    const { id } = await threads.create({ name: "job units" });
    const exits = async () => inputs((await threads.entries(id, { after: 0, limit: 500 })).entries).map(i => i.text).filter(t => t.startsWith("[child-exited"));
    const spawned = await threads.submit(id, { text: "spawn" });
    assert.equal((await threads.wait(id, spawned.submission)).status, "done");
    await until("all four units", async () => Object.values(states()).every(s => s === "active"), 120_000)
      .catch(error => { process.stdout.write(`# units: ${JSON.stringify(states())}\n`); throw error; });
    const wake = await until("the waiter's wake", async () => wakes.find(w => w.thread === id));
    for (const unit of Object.values(UNITS)) {
      const environment = execFileSync("systemctl", ["--user", "show", "-p", "Environment", "--value", `${unit}.service`], { encoding: "utf8" });
      assert.match(environment, new RegExp(`LC_PRIME_JOB=${id}:\\d+(\\s|$)`), `${unit} names the job that started it`);
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
    assert.deepEqual(await exits(), [], "no job is reported done while the chat has never answered a wake read and does not refuse the connection");
    assert.deepEqual(states(), { kernel: "active", tool: "active", outlives: "active", waits: "active" });

    down = false;
    await until("the finisher's exit", async () => (await exits()).some(t => t.includes("child:finisher")));
    assert.deepEqual(states(), { kernel: "inactive", tool: "inactive", outlives: "active", waits: "active" },
      "the finished job's units are stopped when its parent hears of it, the unit that outlives it and the waiting job's unit run on");
    assert.deepEqual((await exits()).filter(t => t.includes("child:waiter")), []);

    wakes.splice(wakes.indexOf(wake), 1);
    await threads.submit(id, { conversation: wake.conversation, text: `[wake] It is now. Your note: ${wake.note}`, whenBusy: "followUp", entry: { kind: "agent.message", data: { from: "board", via: "wake" } } });
    await until("the waiter's exit", async () => (await exits()).some(t => t.includes("child:waiter")));
    assert.deepEqual(states(), { kernel: "inactive", tool: "inactive", outlives: "active", waits: "inactive" });

    const removed = await threads.submit(id, { text: "delete" });
    assert.equal((await threads.wait(id, removed.submission)).status, "done");
    assert.equal(state(UNITS.outlives), "inactive", "a removed job's unit that outlived its finish is stopped");
  } finally {
    await threads.shutdown();
  }
});
