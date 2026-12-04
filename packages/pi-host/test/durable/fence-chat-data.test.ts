/**
 * A test agent cannot read the chat server's data folder, ~/.pi/agent/chat (fence.ts `HOME_ALLOW`): on 12-03 its chat.sqlite held a
 * Langfuse secret key in a post, and every test agent could read the file. Here the home is a temporary folder whose chat.sqlite, with its
 * -wal and -shm files, holds a stand-in key.
 * 1. A fenced cat, sqlite open and rg of chat.sqlite fail, from its bash and its kernel, and its read tool gets "no such file".
 * 2. Its own folder of duty and check-in files there still reads, and no other agent's does.
 * 3. A real agent reads the file as before.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-chat-data-")));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const app = join(home, "Documents", "Github", "app");
const chat = join(home, ".pi", "agent", "chat");
const db = join(chat, "chat.sqlite");
const KEY = `sk-lf-${"0".repeat(36)}`;
const own = join(chat, "agents", "ag_mine", "check-ins", "checkin-1.md");
const other = join(chat, "agents", "ag_other", "check-ins", "checkin-1.md");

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
  mkdirSync(app, { recursive: true });
  mkdirSync(chat, { recursive: true });
  // A chat.sqlite in WAL mode with a post that holds the key, left open so its -wal and -shm files stay.
  const made = spawnSync("python3", ["-c", [
    "import sqlite3, sys",
    "c = sqlite3.connect(sys.argv[1]); c.execute('pragma journal_mode=wal'); c.execute('create table posts (text)')",
    "c.execute('insert into posts values (?)', (sys.argv[2],)); c.commit()",
  ].join("\n"), db, KEY], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
  for (const [path, text] of [[own, "own check-in\n"], [other, `${KEY}\n`]] as const) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  }
  for (const slug of ["mine", "real"]) mkdirSync(join(home, ".pi", "agent", "agents", slug), { recursive: true });
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: app, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 100 }, () => respond));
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

const look = [
  `cat ${db} ${db}-wal 2>/dev/null | grep -c sk-lf- | sed 's/^/cat=/'`,
  `python3 -c 'import sqlite3, sys; print("sqlite=" + str(sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True).execute("select count(*) from posts").fetchone()[0]))' ${db} 2>&1 | tail -1`,
  `grep -rIl sk-lf- ${chat} 2>/dev/null | sed 's/^/found=/'`,
  `cat ${own}`,
].join("\n");

test("a test agent's fenced cat, sqlite open and grep of chat.sqlite fail, and its own check-in folder reads", () => {
  const fence = fenceOf({ agent: "ag_mine", dir: join(home, ".pi", "agent", "agents", "mine") }, { cwd: app }, home, "linux", [], []);
  const argv = fenceArgv(fence, "linux");
  const end = argv.indexOf("--");
  const out = spawnSync(argv[0]!, [...argv.slice(1, end + 1), "/bin/bash", "-c", look], { encoding: "utf8", cwd: app });
  const shell = `${out.stdout}${out.stderr}`;
  assert.match(shell, /^cat=0$/m, shell);
  assert.doesNotMatch(shell, /^sqlite=\d/m, shell);
  assert.doesNotMatch(shell, /^found=/m, shell);
  assert.match(shell, /own check-in/, shell);
});

test("its kernel and read tool find no chat.sqlite, and a real agent reads it", async () => {
  const id = (await threads.create({ name: "chat data job", cwd: app })).id;
  await threads.docPut(id, "agent.ref", { agent: "ag_mine", dir: join(home, ".pi", "agent", "agents", "mine"), role: "job", test: true });
  const kernel = (await run(id, { cell: `import os\nprint('db', os.path.lexists(${JSON.stringify(db)}), os.path.lexists(${JSON.stringify(other)}), open(${JSON.stringify(own)}).read().strip())` })).text;
  assert.match(kernel, /^db False False own check-in$/m, kernel);
  const read = await run(id, { read: db });
  assert.match(read.text, /ENOENT|no such file/i, read.text);
  assert.doesNotMatch(read.text, /sk-lf-/, read.text);

  const realId = (await threads.create({ name: "chat data real job", cwd: app })).id;
  await threads.docPut(realId, "agent.ref", { agent: "ag_real", dir: join(home, ".pi", "agent", "agents", "real"), role: "job" });
  assert.match((await run(realId, { bash: look })).text, /^sqlite=1$/m);
});
