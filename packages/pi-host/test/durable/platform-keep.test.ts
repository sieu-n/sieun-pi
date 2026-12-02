/**
 * The platform agent a work or comm agent.ref write needs comes from apps/chat (GET /api/agents), which gives no answer for some seconds at
 * each chat release hand-over and restart, and before it starts on a cold box. pi-host keeps the last one it read in memory and in
 * `<durable dir>/platform-agent.json`, and uses it while apps/chat gives no answer. Before this, every such write in that window threw
 * "the agent.ref was not written", so an owner post that opens a comm thread got none.
 */
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { ChatNoAnswer, type PlatformAgent } from "../../src/durable/agent-profile.ts";
import { ChatApp } from "../../src/durable/chat-app.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { PLATFORM } from "./platform-fixture.ts";

const MODEL = { provider: "anthropic", modelId: "claude-opus-5-5" };
const root = mkdtempSync(join(tmpdir(), "pi-host-platform-keep-"));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = join(root, "agents", "vent");
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "brief.md"), "# Vent\n");
const cwd = join(root, "cwd");
mkdirSync(cwd, { recursive: true });

const down = async (): Promise<PlatformAgent> => { throw new ChatNoAnswer("the chat server at http://127.0.0.1:1 gave no answer to GET /api/agents: fetch failed"); };
const noHolder = async (): Promise<PlatformAgent> => { throw new Error("no agent holds the platform role in GET /api/agents"); };

function threadsOn(dir: string, platformAgent: () => Promise<PlatformAgent>, lines: string[]) {
  return new DurableThreads({
    dir: join(root, dir),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses([() => fauxAssistantMessage("ok")]);
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: cwd,
    platformAgent, log: line => lines.push(line),
  });
}

/** Writes a work agent.ref on a new thread of `threads`, as apps/chat does when it opens an agent's thread. */
async function writeRef(threads: DurableThreads): Promise<void> {
  const { id } = await threads.create({ name: "vent work" });
  await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: folder, role: "work" });
}

test("an agent.ref write while apps/chat gives no answer uses the platform agent read last, in the same run and after a restart", async () => {
  const lines: string[] = [];
  let answer: () => Promise<PlatformAgent> = async () => PLATFORM;
  const first = threadsOn("kept", () => answer(), lines);
  try {
    await writeRef(first);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "kept", "platform-agent.json"), "utf8")).id, PLATFORM.id);
    answer = down;
    await writeRef(first);
  } finally {
    await first.shutdown();
  }
  assert.equal(lines.filter(line => line.includes("using ag_agent-factory (agent factory), kept since")).length, 1, lines.join("\n"));

  const restarted: string[] = [];
  const second = threadsOn("kept", down, restarted);
  try {
    await writeRef(second);
  } finally {
    await second.shutdown();
  }
  assert.equal(restarted.filter(line => /platform agent: the chat server at .* gave no answer .*; using ag_agent-factory \(agent factory\)/.test(line)).length, 1, restarted.join("\n"));
});

test("an answer that names no platform agent fails the write even with one kept", async () => {
  const lines: string[] = [];
  let answer: () => Promise<PlatformAgent> = async () => PLATFORM;
  const threads = threadsOn("answered", () => answer(), lines);
  try {
    await writeRef(threads);
    answer = noHolder;
    await assert.rejects(writeRef(threads), /the agent\.ref was not written, since its role text needs the platform agent and none is known/);
    assert.ok(lines.some(line => line.includes("no agent holds the platform role")), lines.join("\n"));
  } finally {
    await threads.shutdown();
  }
});

test("a store that never read a platform agent fails the write loudly while apps/chat gives no answer, as on a fresh box", async () => {
  const lines: string[] = [];
  const threads = threadsOn("never", down, lines);
  try {
    await assert.rejects(writeRef(threads), /the agent\.ref was not written, since its role text needs the platform agent and none is known/);
    assert.ok(lines.some(line => line.includes("no platform agent: the chat server at http://127.0.0.1:1 gave no answer")), lines.join("\n"));
  } finally {
    await threads.shutdown();
  }
});

test("ChatApp.platformAgent throws ChatNoAnswer only when no HTTP answer came", async () => {
  await assert.rejects(new ChatApp("http://127.0.0.1:1").platformAgent(), (error: unknown) => error instanceof ChatNoAnswer && /gave no answer to GET \/api\/agents/.test(error.message));
  const server = createServer((_req, res) => { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "broken" })); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const port = (server.address() as { port: number }).port;
    await assert.rejects(new ChatApp(`http://127.0.0.1:${port}`).platformAgent(), (error: unknown) => !(error instanceof ChatNoAnswer) && /broken/.test((error as Error).message));
  } finally {
    await new Promise(done => server.close(done));
  }
});
