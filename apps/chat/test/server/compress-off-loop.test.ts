/**
 * `sendCompressed` (server/compress.ts) compresses a large body off the event loop and keeps its bytes for a repeat of the same body.
 * Until 11-29 every answer was compressed on the loop: a burst of an agent page's panels held it 311 ms at 00:40:53Z, 108 ms of it brotli.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/compress-off-loop.test.ts
 */
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { answering, OFF_LOOP_BYTES, sendCompressed, sent } from "../../server/compress.ts";

/** A JSON body of about `bytes` bytes that compresses, as a list of rows does. */
const body = (bytes: number, salt: string): string => JSON.stringify(Array.from({ length: Math.ceil(bytes / 60) }, (_, at) => ({ id: `${salt}-${at}`, name: `row ${at} of ${salt}`, status: "idle" })));

let server: Server;
let base: string;
/** What the handler of the next request sends, and what it saw right after `sendCompressed` returned. */
let next = "";
const seen: { ended: boolean; headersSent: boolean; answering: boolean }[] = [];

before(async () => {
  server = createServer((req, res) => {
    if (req.url === "/hangup") {
      sendCompressed(res, 200, { "content-type": "application/json" }, next);
      res.destroy();
      return;
    }
    sendCompressed(res, 200, { "content-type": "application/json" }, next);
    seen.push({ ended: res.writableEnded, headersSent: res.headersSent, answering: answering(res) });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

function get(path: string, accept?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { headers: accept === undefined ? {} : { "accept-encoding": accept } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("a large answer is compressed off the loop, a repeat of the same body is sent from the kept bytes, and a small one stays on the loop", async () => {
  const large = body(400_000, "a");
  assert.ok(Buffer.byteLength(large) >= OFF_LOOP_BYTES);
  const before = { ...sent };
  next = large;
  const first = await get("/", "br");
  assert.deepEqual(seen.at(-1), { ended: false, headersSent: false, answering: true }, "the handler returned before the body was compressed");
  assert.equal(first.headers["content-encoding"], "br");
  assert.equal(Number(first.headers["content-length"]), first.bytes.length);
  assert.equal(first.headers.vary, "accept-encoding");
  assert.equal(brotliDecompressSync(first.bytes).toString(), large);
  assert.deepEqual([sent.offLoop - before.offLoop, sent.kept - before.kept, sent.onLoop - before.onLoop], [1, 0, 0]);

  // The same body again, and three at once: none is compressed again.
  const again = await Promise.all([get("/", "br"), get("/", "br"), get("/", "br, gzip"), get("/", "br")]);
  for (const answer of again) assert.ok(answer.bytes.equals(first.bytes));
  assert.deepEqual([sent.offLoop - before.offLoop, sent.kept - before.kept], [1, 4]);
  assert.deepEqual(seen.at(-1), { ended: true, headersSent: true, answering: false }, "kept bytes go at once");

  // Another encoding and another body are their own bytes; many of one new body at once compress it once.
  const zipped = await get("/", "gzip");
  assert.equal(zipped.headers["content-encoding"], "gzip");
  assert.equal(gunzipSync(zipped.bytes).toString(), large);
  next = body(400_000, "b");
  const burst = await Promise.all(Array.from({ length: 6 }, () => get("/", "br")));
  for (const answer of burst) assert.equal(brotliDecompressSync(answer.bytes).toString(), next);
  assert.deepEqual([sent.offLoop - before.offLoop, sent.kept - before.kept], [3, 9]);

  // No encoding asked, and a body under the line: sent as before, on the loop.
  const plain = await get("/");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(plain.bytes.toString(), next);
  next = body(5_000, "c");
  const small = await get("/", "br");
  assert.equal(brotliDecompressSync(small.bytes).toString(), next);
  assert.deepEqual(seen.at(-1), { ended: true, headersSent: true, answering: false });
  assert.deepEqual([sent.offLoop - before.offLoop, sent.kept - before.kept, sent.onLoop - before.onLoop], [3, 9, 2]);
});

test("a caller that hung up while its answer was compressed gets nothing, and the server goes on", async () => {
  next = body(300_000, "d");
  await assert.rejects(get("/hangup", "br"));
  // The compress of the hung-up call ends a moment later and must not write to the closed response.
  await new Promise(resolve => setTimeout(resolve, 200));
  const answer = await get("/", "br");
  assert.equal(brotliDecompressSync(answer.bytes).toString(), next);
});
