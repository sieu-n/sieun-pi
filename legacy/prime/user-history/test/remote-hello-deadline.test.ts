// Guards the 12-03 08:16:59Z d7 dirty minute: opening a Mac thread failed with "Timed out after 3000ms waiting for the Prime Agent daemon handshake" while the Mac reached us-metal02 only through a Tailscale DERP relay, and the retry answered its hello in 1.1 s. From 11-03 to 12-03, 50 of 2,714 Mac hellos took over 3 s, the slowest 9.9 s.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DAEMON_PROTOCOL_NAME, DAEMON_PROTOCOL_VERSION } from "prime-agent";
import type { Catalog } from "../src/chat-catalog.ts";
import { ThreadHub } from "../src/chat-threads.ts";
import { REMOTE_HELLO_MS } from "../src/hosts.ts";

const ID = "01a11ba8-0000-7000-8000-000000000002";
const ACTIVE = "5f62f1841700";
/** The 12-03 Mac hellos over the DERP link took up to 8.1 s; 4 s is past the old 3 s deadline. */
const HELLO_AFTER_MS = 4000;

test("a Mac thread opens when the Mac's hello takes 4 s over a slow link", async t => {
  assert.ok(REMOTE_HELLO_MS >= 9900, `another box's hello waits ${REMOTE_HELLO_MS} ms, under the slowest Mac hello of 9.9 s`);
  const dir = await mkdtemp(join(tmpdir(), "remote-hello-"));
  const file = join(dir, ID + ".jsonl");
  await writeFile(file, JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-12-03T08:16:56.000Z", cwd: dir }) + "\n");
  const state = { sessionId: ID, sessionFile: file, cwd: dir, model: null, thinkingLevel: "off", isStreaming: false, isCompacting: false, isBashRunning: false,
    retryAttempt: 0, messageCount: 1, availableThinkingLevels: ["off"], sessionActions: { queuedCount: 0 } };
  const snapshot = { activeSessionId: ACTIVE, summary: { sessionId: ID, activeSessionId: ACTIVE, sessionFile: file, cwd: dir, messageCount: 1 }, state,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }], lastEventSequence: 1, lastEventCursor: { generation: "g1", sequence: 1 } };
  const socketPath = join(dir, "mac.sock");
  const daemon = createServer(socket => {
    socket.on("error", () => {});
    const hello = setTimeout(() => socket.write(JSON.stringify({ type: "daemon_hello", protocol: { name: DAEMON_PROTOCOL_NAME, version: DAEMON_PROTOCOL_VERSION }, schemaRevision: 30,
      serverCapabilities: [], appVersion: "0.9.8" }) + "\n"), HELLO_AFTER_MS);
    socket.on("close", () => clearTimeout(hello));
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const wire = JSON.parse(buffer.slice(0, newline)) as { id: string; type: string; command?: { type: string } };
        buffer = buffer.slice(newline + 1);
        const type = (wire.type === "command" ? wire.command! : wire as { type: string }).type;
        if (type === "ack_result") continue;
        const data = type === "attach" ? { activeSessionId: ACTIVE, snapshot, lastEventSequence: 1, lastEventCursor: { generation: "g1", sequence: 1 } }
          : type === "get_queue" ? { steering: [], followUp: [] } : state;
        socket.write(JSON.stringify({ type: "response", id: wire.id, command: type, success: true, data }) + "\n");
      }
    });
  });
  await new Promise<void>(resolve => daemon.listen(socketPath, resolve));
  const catalog = { summary: async (id: string) => ({ sessionId: id, activeSessionId: ACTIVE, workerState: "ready", sessionFile: file, cwd: dir, lifecycle: "live", messageCount: 1 }),
    hostOf: () => "mac", localFile: async (summary: { sessionFile: string }) => summary.sessionFile, socketPathFor: () => socketPath, refresh: async () => {} } as unknown as Catalog;
  const hub = new ThreadHub(join(dir, "daemon.sock"), catalog, () => ({ provider: null, modelId: null, thinkingLevel: null }));
  t.after(async () => { await hub.close(); daemon.close(); });

  const thread = await hub.open(ID);
  assert.ok(thread.live, "the thread attached to the Mac daemon after its 4 s hello");
});
