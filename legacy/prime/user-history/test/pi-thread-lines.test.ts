// Guards the alert bridge's 30 s read of pi-host's thread list (1.36 MB for 3,106 threads on us-metal02 on 11-30): the line reader in
// src/pi-thread-message.ts searched the whole buffer again at each chunk, 606 ms for that answer in 1 KB chunks against 18 ms in 64 KB, and
// it decoded each chunk on its own, so a "·" split across two chunks came out as two replacement characters.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hostCall, splitLines } from "../src/pi-thread-message.ts";

const answer = Buffer.from(JSON.stringify({ type: "response", id: "x", success: true, data: { threads: Array.from({ length: 3100 }, (_, i) =>
  ({ id: `5a1c0d2e-0000-4000-8000-${String(i).padStart(12, "0")}`, name: `API portal · thread ${i}`, preview: "p".repeat(300) })) } }) + "\n");

/** The best of three reads of `answer` fed in `size`-byte chunks, in ms. */
function readMs(size: number): number {
  let best = Infinity;
  for (let run = 0; run < 3; run++) {
    const lines: string[] = [];
    const feed = splitLines(line => { lines.push(line); });
    const at = performance.now();
    for (let from = 0; from < answer.length; from += size) feed(answer.subarray(from, from + size));
    best = Math.min(best, performance.now() - at);
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0]!) as { data: { threads: unknown[] } }).data.threads.length, 3100);
  }
  return best;
}

test("reading pi-host's thread list in 1 KB chunks costs about what 64 KB chunks cost", () => {
  const large = readMs(65_536);
  const small = readMs(1024);
  assert.ok(small < Math.max(5 * large, 50), `1 KB chunks took ${Math.round(small)} ms against ${Math.round(large)} ms in 64 KB chunks`);
});

test("a thread name whose UTF-8 bytes arrive in two chunks reads whole", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-thread-lines-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, "host.sock");
  const server = createServer(client => {
    client.write(`${JSON.stringify({ type: "daemon_hello" })}\n`);
    client.once("data", chunk => {
      const { id } = JSON.parse(String(chunk)) as { id: string };
      const line = Buffer.from(`${JSON.stringify({ type: "response", id, success: true, data: { name: "API portal · v2" } })}\n`);
      const cut = line.indexOf(Buffer.from("·")) + 1;
      client.write(line.subarray(0, cut));
      setTimeout(() => client.write(line.subarray(cut)), 50);
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  t.after(() => server.close());
  assert.deepEqual(await hostCall({ box: "test", socket }, { type: "durable_threads" }), { name: "API portal · v2" });
});
