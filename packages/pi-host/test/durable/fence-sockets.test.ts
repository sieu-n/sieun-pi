/**
 * A test agent's commands reach no socket another process made, from its kernel or its bash tool (fence.ts `OWN_TMP`, `listening`). On
 * 12-03 a fenced command on us-metal02 connected to 53 sockets: 42 rule judges in /tmp/global-rules-<uid>, pi-pool's hook daemon in
 * /tmp/pi-pool-hookd-*, five multiprocessing managers in /tmp/pymp-*, four Chrome SingletonSockets under /tmp/aside-box-* and
 * /tmp/com.google.Chrome.*, and a test chat server's socket under his home (p551). Here this process listens on a stand-in of each kind.
 * 1. Neither its kernel nor its bash tool connects to any of them, and none of them takes a connection.
 * 2. Its /tmp is its own folder: a socket its kernel listens on there, as its rule judge does, takes its bash tool's connection, a file
 *    its write tool puts in /tmp reads there, and nothing lands in the real /tmp.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-sockets.test.ts
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";

const LINUX = process.platform === "linux";
const dir = mkdtempSync(join(tmpdir(), "pi-host-fence-sockets-"));
const home = join(dir, "home");
process.env.HOME = home;
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const scratch = join(home, "scratch", "sockets-home");
const folder = join(home, ".pi", "agent", "agents", "sockets-walk");
const tag = `p551-${process.pid}`;
const uid = process.getuid?.() ?? 0;
/** A stand-in of each socket kind the 12-03 survey reached, listened on by this process. */
const SOCKETS: Record<string, string> = {
  chrome: `/tmp/aside-box-${process.pid}-${tag}/com.google.Chrome.${tag}/SingletonSocket`,
  playwright: `/tmp/com.google.Chrome.${tag}/SingletonSocket`,
  hookd: `/tmp/pi-pool-hookd-${tag}/pool/hook.sock`,
  pymp: `/tmp/pymp-${tag}/sock-1`,
  judge: `/tmp/global-rules-${uid}/judge-${tag}.sock`,
  nested: `/tmp/${tag}/x/y/sock`,
  top: `/tmp/${tag}.sock`,
  home: join(home, "lab", "rig", "chat.sock"),
};
const accepted: Record<string, number> = {};
/** The folders this test made for its sockets, each the highest one that did not exist before, which `after` removes and nothing else. */
const made: string[] = [];
const highestMissing = (path: string): string | undefined => {
  let top: string | undefined;
  for (let at = path; !existsSync(at); at = dirname(at)) top = at;
  return top;
};
const servers: Server[] = [];
/** The socket the agent's kernel listens on in its own /tmp, as its rule judge does (sieun-rules kernel-guard.py `Judge.socket_path`). */
const OWN_JUDGE = `/tmp/global-rules-${uid}/judge-own-${tag}.sock`;
/** The agent's own /tmp folder beside its agent folder (fence.ts `OWN_TMP`). */
const OWN_TMP = ".tmp";

let rlm: DurableRlm;
let threads: DurableThreads;
let id = "";

type Step = { cell: string } | { write: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  if ("write" in step) return call("write", { path: step.write, content: "written\n" });
  return call("bash", { command: step.bash });
}

async function run(step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

/** A Python script that tries each socket and prints `<name>=open` or `<name>=closed`. */
const probe = (paths: Record<string, string>): string => [
  "import socket",
  `for name, path in ${JSON.stringify(Object.entries(paths))}:`,
  "    s = socket.socket(socket.AF_UNIX)",
  "    s.settimeout(3)",
  "    try:",
  "        s.connect(path)",
  "        print(f'{name}=open')",
  "    except OSError as error:",
  "        print(f'{name}=closed {type(error).__name__}')",
  "    finally:",
  "        s.close()",
].join("\n");

const states = (text: string): Record<string, string> =>
  Object.fromEntries([...text.matchAll(/^(\w+)=(open|closed)/gm)].map(match => [match[1]!, match[2]!]));

before(async () => {
  if (!LINUX) return;
  for (const path of [scratch, folder]) mkdirSync(path, { recursive: true });
  for (const [name, path] of Object.entries(SOCKETS)) {
    const top = highestMissing(dirname(path));
    mkdirSync(dirname(path), { recursive: true });
    if (top) made.push(top);
    assert.equal(existsSync(path), false, `${path} exists before the test`);
    accepted[name] = 0;
    const server = createServer(socket => {
      accepted[name]! += 1;
      socket.destroy();
    });
    servers.push(server);
    await new Promise<void>(done => server.listen(path, done));
  }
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
  id = (await threads.create({ name: "sockets walk job", cwd: scratch })).id;
  await threads.docPut(id, "agent.ref", { agent: "ag_sockets-walk", dir: folder, role: "job", test: true });
});

after(async () => {
  await threads?.shutdown();
  await rlm?.shutdown();
  for (const server of servers) server.close();
  for (const path of Object.values(SOCKETS)) rmSync(path, { force: true });
  for (const top of made) rmSync(top, { recursive: true, force: true });
  // Where its write tool's file lands when the fence has no /tmp of its own.
  rmSync(`/tmp/${tag}-tool.txt`, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("a test agent's kernel and bash tool connect to no socket another process made in /tmp or under his home", { skip: !LINUX }, async () => {
  const kernel = (await run({ cell: probe(SOCKETS) })).text;
  const bash = (await run({ bash: `python3 - <<'EOF'\n${probe(SOCKETS)}\nEOF` })).text;
  const closed = Object.fromEntries(Object.keys(SOCKETS).map(name => [name, "closed"]));
  assert.deepEqual(states(kernel), closed, kernel);
  assert.deepEqual(states(bash), closed, bash);
  assert.deepEqual(accepted, Object.fromEntries(Object.keys(SOCKETS).map(name => [name, 0])));
});

test("its /tmp is its own: its kernel's judge socket there takes its bash tool's connection, and its write tool's /tmp file reads there", { skip: !LINUX }, async () => {
  const listen = await run({ cell: [
    "import os, socket, threading",
    `os.makedirs(os.path.dirname(${JSON.stringify(OWN_JUDGE)}), exist_ok=True)`,
    "judge = socket.socket(socket.AF_UNIX)",
    `judge.bind(${JSON.stringify(OWN_JUDGE)})`,
    "judge.listen(4)",
    "def serve():",
    "    while True:",
    "        conn, _ = judge.accept()",
    "        conn.sendall(b'verdict\\n')",
    "        conn.close()",
    "threading.Thread(target=serve, daemon=True).start()",
    "print('listening')",
  ].join("\n") });
  assert.match(listen.text, /^listening$/m, listen.text);
  const tool = await run({ write: `/tmp/${tag}-tool.txt` });
  assert.equal(tool.isError, false, tool.text);
  const shell = (await run({ bash: [
    `python3 -c 'import socket; s = socket.socket(socket.AF_UNIX); s.connect("${OWN_JUDGE}"); print("judge=" + s.recv(64).decode().strip())'`,
    `echo "tool=$(cat /tmp/${tag}-tool.txt)"`,
  ].join("; ") })).text;
  assert.match(shell, /^judge=verdict$/m, shell);
  assert.match(shell, /^tool=written$/m, shell);
  assert.equal(readFileSync(join(ownFolder(folder), OWN_TMP, `${tag}-tool.txt`), "utf8"), "written\n");
  assert.ok(existsSync(join(ownFolder(folder), OWN_TMP, OWN_JUDGE.slice("/tmp/".length))), "the judge socket sits in the agent's own folder");
  for (const path of [OWN_JUDGE, `/tmp/${tag}-tool.txt`]) assert.equal(existsSync(path), false, `${path} is in the real /tmp`);
});
