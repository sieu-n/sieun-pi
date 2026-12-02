// Guards the 12-02 06:55Z stall: the Mac's 30 min full list made all 2,864 of its rows new objects, so the catalog's index, projections and
// the copy's save ran on every row, and its answer was parsed on the chat's main thread. The loop stalled 2.4 s with a 1.1 s minor GC.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary } from "prime-agent";
import type { DaemonClient } from "../src/daemon-sdk.ts";
import { HostCatalogs } from "../src/host-catalogs.ts";
import type { HostBridge, HostsRegistry } from "../src/hosts.ts";
import type { HostReach } from "../src/host-reach.ts";
import { SessionPeer } from "../src/session-peer.ts";

const HELLO = `${JSON.stringify({ type: "daemon_hello", protocol: { name: "prime-agent.daemon", version: 7 }, schemaRevision: 30, appVersion: "fixture", serverCapabilities: ["agent_roster"] })}\n`;

const row = (n: number, name = `session ${n}`): SessionSummary =>
  ({ sessionId: `s${n}`, cwd: "/w", sessionFile: `/w/s${n}.jsonl`, sessionName: name, messageCount: n, usage: { input: n, output: 2 * n }, sessionActions: ["a", "b"] }) as unknown as SessionSummary;

test("a full list keeps each unchanged row's object and place, so readers keyed on rows skip them", async (t: TestContext) => {
  let listed = [row(1), row(2), row(3), row(4)];
  const client = { onMessage: () => {}, onClose: () => {} } as unknown as DaemonClient;
  const peer = new SessionPeer({ name: "mac", client, fullList: () => Promise.resolve({ sessions: structuredClone(listed) }), file: null,
    deadlines: { socketMs: 1000, helloMs: 1000 }, changeMs: 10, reconnectMs: 1000, log: () => {}, onChange: () => {} });
  t.after(() => peer.close());
  await peer.sync(async () => {});
  const before = peer.list();
  assert.equal(before.length, 4);

  // Row 2 changes, row 3 leaves the box, and row 5 joins it.
  listed = [row(5), row(4), row(2, "renamed"), row(1)];
  await (peer as unknown as { full(): Promise<void> }).full();
  const after = peer.list();
  assert.deepEqual(after.map(entry => entry.sessionId), ["s1", "s2", "s4", "s5"], "the copy's order, with the new row after");
  assert.equal(after[0], before[0], "an unchanged row stays the same object");
  assert.equal(after[2], before[3], "an unchanged row stays the same object");
  assert.notEqual(after[1], before[1]);
  assert.equal(after[1]!.sessionName, "renamed");
});
/** A daemon on a socket that answers `list` with `rows` and records whether each list asked for all. */
async function daemon(t: TestContext, rows: SessionSummary[]): Promise<{ path: string; lists: boolean[] }> {
  const dir = await mkdtemp(join(tmpdir(), "host-full-list-"));
  const path = join(dir, "bridge.sock");
  const lists: boolean[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write(HELLO);
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = JSON.parse(buffer.slice(0, end)) as { id: string; type: string; command?: { type: string; all?: boolean }; all?: boolean };
        buffer = buffer.slice(end + 1);
        const command = line.command ?? line;
        if (command.type === "ack_result") continue;
        if (command.type === "list") lists.push(command.all === true);
        const data = command.type === "list" ? { sessions: command.all ? rows : [] } : {};
        socket.write(`${JSON.stringify({ type: "response", id: line.id, command: command.type, success: true, data })}\n`);
      }
    });
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { path, lists };
}

test("another box's full list runs in the worker, not on a main-thread client", async (t: TestContext) => {
  const rows = Array.from({ length: 30 }, (_, n) => row(n));
  const box = await daemon(t, rows);
  const host = (name: string) => ({ name, hostname: name, address: "127.0.0.1", relayPort: 1, token: "file:x", daemonSocket: "x", ssh: null, roles: {} });
  const registry: HostsRegistry = { version: 1, hosts: [host("box"), host("mac")] };
  const bridge = { socketPath: () => box.path } as unknown as HostBridge;
  const reach = { reach: async () => ({ online: true }) } as unknown as HostReach;
  const hosts = new HostCatalogs(registry, bridge, registry.hosts[0]!, () => {}, false, reach);
  hosts.listsInWorker = true;
  const onMainThread: string[] = [];
  hosts.fullListClient = h => { onMainThread.push(h.name); throw new Error("the full list went to a main-thread client"); };
  const peer = (hosts as unknown as { remotes: Map<string, { peer: SessionPeer; client: DaemonClient }> }).remotes.get("mac")!;
  t.after(() => { peer.peer.close(); peer.client.close(); });
  await peer.peer.sync();
  assert.deepEqual(onMainThread, []);
  assert.ok(box.lists.includes(true), "the daemon got a full list");
  assert.equal(peer.peer.list().length, 30);
});
