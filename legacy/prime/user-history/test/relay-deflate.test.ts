// Guards the 12-03 slow Mac full lists: from 04:06Z the Mac reached us-metal02 only through Tailscale's hkg DERP relay, and the chat service's 30 min full list of its 2,879 sessions took 72 to 475 s (256.8 s at 08:18Z) against 12 to 30 s on 12-02. us-metal02's own 117.0 MB full list went as 18.3 MB deflated.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HostBridge, type Host } from "../src/hosts.ts";

const RELAY = "../../../../components/prime-relay/relay.mjs";
const { createRelay } = await import(RELAY) as { createRelay: (config: { listen: string; port: number; daemonSocket: string; roots: string[]; token: string }) => Server };

/** Rows shaped like a full list: a job brief as firstMessage, the bulk of the bytes there (107.0 of 117.0 MB on us-metal02 on 12-03), and the usual fields. */
function rows(count: number): unknown[] {
  const briefs = [
    "You are a fix job of the chat AI harness developer environment VP for plan step p%d under goal p706, duty d7. Work in poteto-mode and follow unslop.",
    "Check each wiki page against the code it names, and send the list of pages that drifted with the file and line for each one, step %d.",
    "Build the landing page section %d as a real product landing page, and send a screenshot of the result with the commit link.",
  ];
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
  return Array.from({ length: count }, (_, n) => {
    const id = `01a${next().toString(16).padStart(8, "0")}-${next().toString(16).slice(0, 4)}-7${n.toString(16).padStart(3, "0")}-8000-${next().toString(16).padStart(12, "0")}`;
    const brief = briefs[n % briefs.length]!.replace("%d", String(next() % 2000));
    return { id, lifecycle: "saved", activity: "idle", isSessionActive: false, sessionId: id, sessionFile: `/Users/sieunpark/.prime/agent/sessions/${id}.jsonl`,
      sessionName: `job ${n}`, cwd: "/Users/sieunpark/Documents/Github/sieun-pi", isStreaming: false, isCompacting: false, attachedClients: 0, messageCount: next() % 400,
      created: new Date(1_790_000_000_000 + next()).toISOString(), modified: new Date(1_790_000_000_000 + next()).toISOString(),
      firstMessage: `${brief} ${"Owner's words for this duty, quoted as he wrote them, then the measurement and the done line. ".repeat(12)}${next()}`,
      usage: { input: next() % 900_000, output: next() % 90_000, cacheRead: next(), cost: (next() % 10_000) / 100 }, rlmDepth: n % 3 };
  });
}

test("a full list through the bridge reaches the daemon client byte for byte while the relay link carries under a quarter of its bytes, and a later event is not held back", async t => {
  const dir = await mkdtemp(join(tmpdir(), "relay-deflate-"));
  const daemonSocket = join(dir, "daemon.sock");
  const hello = '{"type":"daemon_hello"}\n';
  let answer = "";
  let daemonSide: Socket | undefined;
  const daemon = createServer(client => {
    daemonSide = client;
    client.write(hello);
    let buffer = "";
    client.on("data", chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const command = JSON.parse(buffer.slice(0, end)) as { id: string; command: { type: string } };
        buffer = buffer.slice(end + 1);
        answer = JSON.stringify({ type: "response", id: command.id, command: command.command.type, success: true, data: { sessions: rows(3000) } }) + "\n";
        for (let at = 0; at < answer.length; at += 65_536) client.write(answer.slice(at, at + 65_536));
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
  let wire = 0;
  // The link between the boxes: it counts every byte the relay sends toward the bridge.
  const link = createServer(box => {
    const far = createConnection((relay.address() as { port: number }).port, "127.0.0.1");
    far.on("data", (chunk: Buffer) => { wire += chunk.length; box.write(chunk); });
    box.on("data", (chunk: Buffer) => far.write(chunk));
    far.on("close", () => box.destroy());
    box.on("close", () => far.destroy());
    far.on("error", () => box.destroy());
    box.on("error", () => far.destroy());
  });
  link.listen(0, "127.0.0.1");
  await once(link, "listening");
  const host: Host = { name: "mac", hostname: "mac", address: "127.0.0.1", relayPort: (link.address() as { port: number }).port, token: `file:${join(dir, "token")}`, daemonSocket, ssh: null, roles: {} };
  const bridge = new HostBridge({ version: 1, hosts: [host] }, { dir: join(dir, "bridge"), self: null });
  await bridge.start();
  t.after(async () => { await bridge.close(); relay.close(); link.close(); daemon.close(); });

  const client = createConnection(bridge.socketPath("mac"));
  let got = "";
  client.setEncoding("utf8");
  client.on("data", (chunk: string) => { got += chunk; });
  const until = async (done: () => boolean, ms: number) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5)); return done(); };
  assert.ok(await until(() => got === hello, 5000), "the hello came through");
  client.write(JSON.stringify({ type: "command", id: "full", command: { id: "full", type: "list", all: true } }) + "\n");
  assert.ok(await until(() => answer.length > 0 && got.length >= hello.length + answer.length, 20_000), `the list came through, ${got.length} characters`);
  assert.equal(got, hello + answer, "the daemon client got the exact bytes the daemon sent");
  const sent = Buffer.byteLength(hello + answer);
  assert.ok(wire * 4 < sent, `the link carried ${wire} bytes for ${sent}`);

  const event = '{"type":"session_status","activeSessionId":"5f62f1841700"}\n';
  const before = got.length;
  daemonSide!.write(event);
  assert.ok(await until(() => got.length === before + event.length, 1000), "a lone event after the list reached the client within 1 s, with no more input behind it");
  assert.equal(got.slice(before), event);
});
