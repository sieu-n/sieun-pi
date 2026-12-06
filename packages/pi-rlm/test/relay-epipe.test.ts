/**
 * A relay that closes its socket while this process's loop is busy (`socketLink` in src/core/kernel.ts). In the test stage of pi-host
 * release-8531cc7 on 12-06, at box load 350 to 450, the shutdown's kill after its grace wrote to a relay socket whose far end had closed,
 * the readline over that socket re-emitted the EPIPE with no listener, and restart-units.test.ts failed on an uncaught "write EPIPE".
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { Kernel } from "../src/core/kernel.ts";

const RELAY = `
const { createServer } = require("node:net");
const { parentPort, workerData } = require("node:worker_threads");
const closed = new Int32Array(workerData.flag);
createServer(socket => socket.once("data", () => {
  socket.destroy();
  Atomics.store(closed, 0, 1);
  Atomics.notify(closed, 0);
})).listen(workerData.socket, () => parentPort.postMessage("listening"));
`;

test("a write to a relay whose far end closed before this loop saw it raises no uncaught EPIPE, and the shutdown ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rlm-epipe-"));
  const flag = new SharedArrayBuffer(4);
  const relay = new Worker(RELAY, { eval: true, workerData: { socket: join(dir, "k.sock"), flag } });
  try {
    await new Promise(resolve => relay.once("message", resolve));
    const kernel = (await Kernel.relay({ python: "python3", cwd: dir, onHostRequest: async () => ({}) }, { socket: join(dir, "k.sock"), logPath: join(dir, "relay.log"), wakeSession: "s1", unit: "unused" }, false))!;
    kernel.ready.catch(() => {});
    // Blocks this loop until the relay has closed its end, so the next write meets the closed socket before its close event runs.
    assert.equal(Atomics.wait(new Int32Array(flag), 0, 0, 30_000), "ok");
    await kernel.shutdown(0);
    assert.equal(kernel.alive, false);
  } finally {
    await relay.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});
