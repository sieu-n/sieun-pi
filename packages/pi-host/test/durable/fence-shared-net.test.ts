/**
 * A test agent's kernel, bash calls and units share one network namespace on Linux (fence.ts `FenceNet.held`, fence-net.ts `holdNet`), so a
 * dev server it starts in a unit answers its kernel and its bash tool on 127.0.0.1, as a real agent's does. On release-2d2bc79 each fenced
 * command had a namespace of its own, and a builder bridged its vite server to its kernel through a socket file (p551, 12-03). Another test
 * agent's namespace and the box's stay apart: neither reaches that server.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { fenceDir, inside } from "../../src/durable/fence.ts";
import "../../src/durable/test-fence.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-shared-net-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
process.env.PI_HOST_CHAT_URL = "http://127.0.0.1:9";

const scratch = join(home, "scratch", "walk-home");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const tag = `${process.pid}-${Date.now()}`;
const unit = `p551-serve-${tag}`;
const port = 20_000 + (process.pid % 20_000);

let rlm: DurableRlm;
let threads: DurableThreads;
const ids = { a: "", b: "" };

type Step = { cell: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  return "cell" in step ? cell(step.cell) : call("bash", { command: step.bash });
}

async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

const curl = `curl -s -m 3 -o /dev/null -w "%{http_code}" http://127.0.0.1:${port}/`;

before(async () => {
  for (const path of [scratch, folder("net-a"), folder("net-b")]) mkdirSync(path, { recursive: true });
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
  ids.a = (await threads.create({ name: "net a job", cwd: scratch })).id;
  ids.b = (await threads.create({ name: "net b job", cwd: scratch })).id;
  // Agent ids of this run alone: a unit broker's socket is per agent id, and a run beside this one would answer its units.
  await threads.docPut(ids.a, "agent.ref", { agent: `ag_net-a-${tag}`, dir: folder("net-a"), role: "job", test: true });
  await threads.docPut(ids.b, "agent.ref", { agent: `ag_net-b-${tag}`, dir: folder("net-b"), role: "job", test: true });
});

after(async () => {
  spawnSync("systemctl", ["--user", "stop", `${unit}.service`], { encoding: "utf8" });
  await threads?.shutdown();
  await rlm?.shutdown();
  // The holders this file started, found by their agents' folders.
  const net = join(fenceDir(), "net");
  for (const name of readdirSync(net).filter(name => /^net-[0-9a-f]{12}\.json$/.test(name))) {
    try {
      const held = JSON.parse(readFileSync(join(net, name), "utf8")) as { pid: number; dir: string };
      if (!inside(held.dir, dir)) continue;
      // Its pid is bwrap's own process 1, which takes no SIGTERM from outside; SIGKILL ends its whole process table.
      process.kill(held.pid, "SIGKILL");
      rmSync(join(net, name), { force: true });
    } catch {
      // Gone already.
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("a test agent's server in a unit answers its bash tool and its kernel on 127.0.0.1, and another test agent and the box do not reach it", async () => {
  const started = (await run(ids.a, { bash: [
    `systemd-run --user --unit=${unit} --collect --quiet python3 -m http.server ${port} --bind 127.0.0.1 --directory ${scratch}; echo "start=$?"`,
    `for i in $(seq 50); do code=$(${curl}); [ "$code" = 200 ] && break; sleep 0.2; done; echo "bash=$code"`,
  ].join("\n") })).text;
  assert.match(started, /^start=0$/m, started);
  assert.match(started, /^bash=200$/m, started);
  const kernel = (await run(ids.a, { cell: `import subprocess\nr = subprocess.run(["sh", "-c", ${JSON.stringify(curl)}], capture_output=True, text=True)\nprint("kernel=" + r.stdout)` })).text;
  assert.match(kernel, /kernel=200/, kernel);
  const other = (await run(ids.b, { bash: `code=$(${curl}); echo "other=$code"` })).text;
  assert.match(other, /^other=000$/m, other);
  const box = spawnSync("sh", ["-c", curl], { encoding: "utf8" }).stdout;
  assert.equal(box, "000");
});
