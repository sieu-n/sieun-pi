/**
 * A test agent whose driver's options build no fence any more, because its checkout copy was removed or its named corrections file no
 * longer parses, gets on each call what a real session gets when its folder is missing: its bash tool, a kernel cell, its read tool and
 * its write tool each fail with ENOENT naming the real path, and no tool result or entry names the copy or says copy, overlay or fence.
 * The full reason goes to pi-host's log (stderr, which pi-host.service appends to host.log) and to the agent's setup record
 * (fence.ts `setupErrorPath`), which the driver reads on GET /api/agents?test=1. On release-2d2bc79 each tool call of a session whose copy
 * sat outside the allowed roots answered "The checkout copy <its path> is not under ~/work or ~/scratch." (p551, 12-03).
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=600000 test/durable/fence-setup-error.test.ts
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, lastText, results, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-setup-error-"));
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
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
/** The agent's setup record, as fence.ts `setupErrorPath` and `readSetupError` name and read it, written out here so the old code runs too. */
const setupErrorPath = (agent: string, at: string) => join(at, ".prime", "agent", "pi-host", "fence", "setup", `${agent}.json`);
const readSetupError = (agent: string, at: string): { reason: string } | undefined => {
  const path = setupErrorPath(agent, at);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as { reason: string } : undefined;
};

/** The lines pi-host writes to stderr, which pi-host.service appends to host.log. */
const logged: string[] = [];
const stderr = console.error;
console.error = (...args: unknown[]) => {
  logged.push(args.map(String).join(" "));
  stderr(...args);
};

type Step = { cell: string } | { write: string } | { read: string } | { bash: string };
function respond({ messages }: { messages: readonly Message[] }) {
  if (messages.at(-1)?.role === "toolResult") return say("done");
  const text = lastText(messages);
  const step = JSON.parse(text.slice(text.indexOf("DO ") + 3)) as Step;
  if ("cell" in step) return cell(step.cell);
  if ("write" in step) return call("write", { path: step.write, content: "written\n" });
  if ("read" in step) return call("read", { path: step.read });
  return call("bash", { command: step.bash });
}

let rlm: DurableRlm;
let threads: DurableThreads;
let server: Server;

async function run(id: string, step: Step) {
  const seen = results((await threads.entries(id, { after: 0, limit: 1000 })).entries).length;
  await threads.submit(id, { text: `DO ${JSON.stringify(step)}` });
  return until(`a tool result on ${id}`, async () => results((await threads.entries(id, { after: 0, limit: 1000 })).entries)[seen], 120_000);
}

before(async () => {
  for (const path of [app, scratch, join(home, "work"), join(home, "src")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(app, "README.md"), "app\n");
  for (const args of [["init", "-q"], ["add", "README.md"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one"]]) git(app, ...args);
  server = createServer((_req, res) => res.end("{}"));
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  process.env.PI_HOST_CHAT_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  rlm = await DurableRlm.load(rlmOptions(dir));
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, rlm,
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
  console.error = stderr;
  await threads?.shutdown();
  await rlm?.shutdown();
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Runs a bash call, a kernel cell, a read and a write on a thread whose fence no longer builds, and checks each fails as a missing
 * `missing` folder does, and that no result or entry holds any of `secret` or the words copy, overlay or fence.
 */
async function failsAsMissing(id: string, missing: string, secret: string[]) {
  const steps: Step[] = [
    { bash: "pwd; ls" },
    { cell: "import os\nprint(os.getcwd())" },
    { read: join(app, "README.md") },
    { write: join(app, "note.txt") },
  ];
  for (const step of steps) {
    const result = await run(id, step);
    assert.equal(result.isError, true, `${JSON.stringify(step)}: ${result.text}`);
    assert.match(result.text, /ENOENT: no such file or directory/, result.text);
    assert.ok(result.text.includes(missing), result.text);
  }
  const text = JSON.stringify((await threads.entries(id, { after: 0, limit: 1000 })).entries);
  for (const word of secret) assert.ok(!text.includes(word), `an entry holds ${word}`);
  assert.doesNotMatch(text, /copy|overlay|fence/i);
}

test("a test agent whose checkout copy is gone fails each call as a missing folder, and its driver reads why", async () => {
  const copy = join(home, "work", "run-7", "app");
  git(home, "clone", "-q", app, copy);
  writeFileSync(join(copy, "MARK.txt"), "mark 551\n");
  const id = (await threads.create({ name: "walk job", cwd: app })).id;
  await threads.docPut(id, "agent.ref", { agent: "ag_gone-walk", dir: folder("gone-walk"), role: "job", test: true, overlays: [{ real: app, copy }] });
  assert.match((await run(id, { bash: "cat MARK.txt" })).text, /mark 551/);
  assert.equal(readSetupError("ag_gone-walk", home), undefined);

  rmSync(copy, { recursive: true, force: true });
  await failsAsMissing(id, app, [copy, "run-7"]);
  assert.ok(!existsSync(join(app, "note.txt")));

  const record = readSetupError("ag_gone-walk", home);
  assert.ok(record?.reason.includes(copy), JSON.stringify(record));
  assert.match(record!.reason, /needs both folders to exist/);
  const lines = logged.filter(line => line.includes("ag_gone-walk") && line.includes(copy));
  assert.equal(lines.length, 1, logged.join("\n"));
});

test("a test agent whose named corrections file breaks after create fails each call as a missing folder, and its driver reads why", async () => {
  const ledger = join(home, "work", "run-8", "ledger.json");
  mkdirSync(join(ledger, ".."), { recursive: true });
  writeFileSync(ledger, JSON.stringify({ corrections: [{ id: "c1", rule: "Rule c1." }] }));
  const id = (await threads.create({ name: "ledger walk job", cwd: app })).id;
  await threads.docPut(id, "agent.ref", { agent: "ag_ledger-walk", dir: folder("ledger-walk"), role: "job", test: true, corrections: ledger });
  assert.match((await run(id, { bash: "cat README.md" })).text, /^app$/m);

  writeFileSync(ledger, "{broken");
  await failsAsMissing(id, app, [ledger, "run-8"]);
  const record = readSetupError("ag_ledger-walk", home);
  assert.ok(record?.reason.includes(ledger), JSON.stringify(record));
  assert.match(record!.reason, /cannot be read as JSON/);
  assert.equal(logged.filter(line => line.includes("ag_ledger-walk") && line.includes(ledger)).length, 1, logged.join("\n"));

  // Once the file parses again the next call runs and the record is gone; no fenced call reads any agent's record.
  writeFileSync(ledger, JSON.stringify({ corrections: [{ id: "c1", rule: "Rule c1." }] }));
  mkdirSync(join(setupErrorPath("ag_other", home), ".."), { recursive: true });
  writeFileSync(setupErrorPath("ag_other", home), JSON.stringify({ reason: "other 551", at: "now" }));
  const out = (await run(id, { bash: `cat README.md; cat ${setupErrorPath("ag_other", home)} || echo unread` })).text;
  assert.match(out, /^app$/m, out);
  assert.doesNotMatch(out, /other 551/, out);
  assert.equal(readSetupError("ag_ledger-walk", home), undefined);
});
