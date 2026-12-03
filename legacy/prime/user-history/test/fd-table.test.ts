// At 02:38Z on 12-03 the chat's main thread sat blocked 10.6 s and 2.0 s in two TCP connects while the kernel grew its fd table past 128 and
// 256 slots, each growth waiting for an RCU grace period on the loaded box (src/fd-table.ts). The serve now grows the table once at its start.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { test } from "node:test";
import { fdTableSize, growFdTable } from "../src/fd-table.ts";

const linux = fdTableSize() !== null;
const openFds = (): number => readdirSync("/proc/self/fd").length;

test("the fds taken to grow the table are closed again", { skip: !linux }, () => {
  const start = openFds();
  const grown = growFdTable(2048)!;
  assert.ok(grown.to >= 2048, `table ${grown.to}`);
  assert.equal(openFds(), start);
});

test("a grown table takes a burst of 300 connections (300 fds or more) without growing again", { skip: !linux }, async () => {
  const grown = growFdTable(1024)!;
  assert.ok(grown.to >= 1024, `table ${grown.to}`);
  const server = createServer(socket => socket.on("error", () => {}));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const sockets: Socket[] = [];
  try {
    await Promise.all(Array.from({ length: 300 }, () => new Promise(resolve => sockets.push(connect(port, "127.0.0.1", () => resolve(null))))));
    assert.ok(openFds() > 300, `only ${openFds()} fds open`);
    assert.equal(fdTableSize(), grown.to, "a socket past the table's end grew it");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test("serve grows the table before it loads the service", () => {
  const source = readFileSync(new URL("../src/chat-service.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function serve("));
  const grow = body.indexOf("growFdTable()");
  assert.ok(grow > 0 && grow < body.indexOf("loadService("), "src/chat-service.ts serve() must call growFdTable() before loadService");
});
