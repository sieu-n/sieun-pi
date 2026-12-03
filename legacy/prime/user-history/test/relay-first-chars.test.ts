// Guards the 12-03 slow Mac full lists: over the Mac's DERP link the 30 min full list took 72 to 475 s, and on us-metal02 the same list of 13,082 rows was 117.0 MB, 107.0 MB of it firstMessage, of which the chat keeps 2,000 characters a row (FIRST_TASK_CHARS). The relay now cuts them before they cross the link.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { keptFirst } from "../src/first-task.ts";
import { FIRST_TASK_CHARS } from "../src/first-task-chars.ts";
import { HostBridge, type Host } from "../src/hosts.ts";

const RELAY = "../../../../components/prime-relay/relay.mjs";
const { createRelay } = await import(RELAY) as { createRelay: (config: { listen: string; port: number; daemonSocket: string; roots: string[]; token: string }) => Server };

const brief = (n: number) => `Fix job ${n}: ${"read the d7 numbers, find the cause, ship the fix with a test. ".repeat(250)}é🙂`;
const skill = `<skill name="poteto-mode" location="/x/SKILL.md">\n${"rule. ".repeat(3000)}\n</skill>\n\nship it`;
type Row = { id: string; sessionId: string; sessionFile?: string; firstMessage?: string; messageCount: number };
const rows: Row[] = [
  ...Array.from({ length: 40 }, (_, n) => ({ id: `row${n}`, sessionId: `s${n}`, sessionFile: `/Users/sieunpark/.prime/agent/sessions/s${n}.jsonl`, firstMessage: brief(n), messageCount: n })),
  { id: "skill", sessionId: "sk", sessionFile: "/x/sk.jsonl", firstMessage: skill, messageCount: 1 },
  { id: "short", sessionId: "sh", sessionFile: "/x/sh.jsonl", firstMessage: "hi", messageCount: 1 },
  { id: "none", sessionId: "no", messageCount: 0 },
];

test("a list answer through the bridge carries each firstMessage cut to the characters the catalog keeps, and every other line passes whole", async t => {
  const dir = await mkdtemp(join(tmpdir(), "relay-first-chars-"));
  const daemonSocket = join(dir, "daemon.sock");
  const hello = '{"type":"daemon_hello"}\n';
  const other = JSON.stringify({ id: "daemon_9", type: "response", command: "get_messages", success: true, data: { messages: [{ role: "user", firstMessage: brief(99) }] } }) + "\n";
  const daemon = createServer(client => {
    client.write(hello);
    let buffer = "";
    client.on("data", chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const command = JSON.parse(buffer.slice(0, end)) as { id: string };
        buffer = buffer.slice(end + 1);
        const answer = JSON.stringify({ id: command.id, type: "response", command: "list", success: true, data: { sessions: rows } }) + "\n";
        const all = answer + other;
        for (let at = 0; at < all.length; at += 4096) client.write(all.slice(at, at + 4096));
      }
    });
  });
  daemon.listen(daemonSocket);
  await once(daemon, "listening");
  const token = "t".repeat(40);
  await writeFile(join(dir, "token"), token + "\n");
  const relay = createRelay({ listen: "127.0.0.1", port: 0, daemonSocket, roots: [], token });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const host: Host = { name: "mac", hostname: "mac", address: "127.0.0.1", relayPort: (relay.address() as { port: number }).port, token: `file:${join(dir, "token")}`, daemonSocket, ssh: null, roles: {} };
  const bridge = new HostBridge({ version: 1, hosts: [host] }, { dir: join(dir, "bridge"), self: null });
  await bridge.start();
  t.after(async () => { await bridge.close(); relay.close(); daemon.close(); });

  const client = createConnection(bridge.socketPath("mac"));
  client.setEncoding("utf8");
  let got = "";
  client.on("data", (chunk: string) => { got += chunk; });
  const until = async (done: () => boolean) => { const end = Date.now() + 10_000; while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5)); return done(); };
  assert.ok(await until(() => got === hello));
  client.write(JSON.stringify({ type: "command", id: "daemon_1", command: { id: "daemon_1", type: "list", all: true } }) + "\n");
  assert.ok(await until(() => got.endsWith(other)), `the answers came through, ${got.length} characters`);
  const [, listLine, otherLine] = got.split("\n");
  assert.equal(otherLine + "\n", other, "a line that is no list answer passes byte for byte");
  const listed = (JSON.parse(listLine!) as { data: { sessions: Row[] } }).data.sessions;
  assert.equal(listed.length, rows.length);
  for (const [n, row] of listed.entries()) {
    const sent = rows[n]!;
    assert.deepEqual(keptFirst(row), keptFirst(sent), `row ${sent.id} reads the same in the catalog`);
    if (sent.id.startsWith("row")) assert.equal(row.firstMessage!.length, FIRST_TASK_CHARS, `row ${sent.id} crossed the link cut`);
  }
  assert.equal(listed.find(row => row.id === "skill")!.firstMessage, skill, "a skill block goes whole, since the catalog reads past it");
  assert.equal("firstMessage" in listed.find(row => row.id === "none")!, false);
});
