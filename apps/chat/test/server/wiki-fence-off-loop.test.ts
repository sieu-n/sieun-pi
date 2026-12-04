/**
 * A fenced reader's agent API list is parsed, pruned and written off the server's loop (wiki/fenced-list.ts). At 21:28:40Z 12-04 a real
 * agent's fenced wiki read held the loop 1,303 ms: the server parsed the engine's whole answer, pruned it and stringified it on the loop.
 * An unbounded grep for a common word answers 80 MB. This test serves a 37 MB grep answer from a stand-in engine and checks that no large
 * JSON text is parsed or written on the loop, and that each reader still gets exactly the rows it may see.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/wiki-fence-off-loop.test.ts
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import { WIKI_SPACES } from "../../server/config.ts";
import { FIXTURE_IDS } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

type Row = { path: string; title: string; match: { line: number; text: string; context: string[] } };

const ROWS = 60_000;
const BIG = 1_000_000;
const filler = "the quick brown fox jumps over the lazy dog and the wiki engine answers ".repeat(2);

let engine: Server;
let server: Running;
let testSlug: string;
let testHeaders: Record<string, string>;
let realHeaders: Record<string, string>;
let rows: Row[] = [];
let bytes = Buffer.alloc(0);

before(async () => {
  engine = createServer((req, res) => {
    if (req.url?.startsWith("/wiki/api/agent/grep")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(bytes);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Page not found" }));
  });
  await new Promise<void>(resolve => engine.listen(0, "127.0.0.1", resolve));
  const { port } = engine.address() as AddressInfo;
  server = await start({ wikiEngine: { origin: `http://127.0.0.1:${port}`, base: "/wiki", spaces: WIKI_SPACES } });
  const made = await server.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "wiki fence off loop", test: true });
  testSlug = server.app.agents.store.agents.agents.find(record => record.id === made.body.id)!.slug;
  testHeaders = { "x-pi-fence-agent": made.body.id };
  const node = server.app.threads.tree(FIXTURE_IDS.vent).find(n => n.parent === 1)!;
  realHeaders = { "x-pi-conversation": `${FIXTURE_IDS.vent}:${node.id}` };
  const folders = ["apps/big", `agents/${testSlug}`, "sessions/2026/12/04/0900-job"];
  rows = Array.from({ length: ROWS }, (_, i) => {
    const path = `${folders[i % folders.length]}/page-${i % 500}.md`;
    return { path, title: `Page ${i}`, match: { line: i, text: `${filler}${i}`, context: [filler, `${filler}${i}`, filler] } };
  });
  bytes = Buffer.from(JSON.stringify({ pattern: "the", count: rows.length, results: rows }));
});

after(async () => {
  await server?.close();
  await new Promise(resolve => engine?.close(resolve));
});

/** The longest JSON text the loop parsed or wrote, the ms the loop was busy and the longest gap between 5 ms ticks while `read` ran. */
async function onLoop<T>(read: () => Promise<T>): Promise<{ value: T; parsed: number; written: number; busyMs: number; gapMs: number }> {
  const { parse, stringify } = JSON;
  let parsed = 0;
  let written = 0;
  JSON.parse = ((text: string, reviver?: Parameters<typeof parse>[1]) => {
    parsed = Math.max(parsed, String(text).length);
    return parse(text, reviver);
  }) as typeof JSON.parse;
  JSON.stringify = ((...args: Parameters<typeof stringify>) => {
    const out = stringify(...args);
    written = Math.max(written, out?.length ?? 0);
    return out;
  }) as typeof JSON.stringify;
  let last = performance.now();
  let gapMs = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - last);
    last = now;
  }, 5);
  const begin = performance.eventLoopUtilization();
  try {
    const value = await read();
    const busyMs = performance.eventLoopUtilization(begin).active;
    return { value, parsed, written, busyMs, gapMs };
  } finally {
    clearInterval(tick);
    JSON.parse = parse;
    JSON.stringify = stringify;
  }
}

for (const who of ["a real agent's job", "a test agent's stamped call"] as const) {
  test(`${who}'s unbounded grep is parsed and pruned off the loop and keeps exactly its rows`, async t => {
    const headers = who === "a real agent's job" ? realHeaders : testHeaders;
    const hidden = who === "a real agent's job" ? `agents/${testSlug}/` : "sessions/";
    const { value, parsed, written, busyMs, gapMs } = await onLoop(async () => {
      const got = await fetch(`${server.base}/wiki/api/agent/grep?pattern=the`, { headers });
      return { status: got.status, type: got.headers.get("content-type"), body: Buffer.from(await got.arrayBuffer()) };
    });
    t.diagnostic(`engine answer ${bytes.length} bytes; largest JSON parsed on the loop ${parsed} chars, written ${written} chars; loop busy ${busyMs.toFixed(0)} ms, longest loop gap ${gapMs.toFixed(0)} ms`);
    assert.equal(value.status, 200);
    assert.equal(value.type, "application/json; charset=utf-8");
    const kept = rows.filter(row => !row.path.startsWith(hidden));
    assert.ok(kept.length < rows.length && kept.length > 0);
    assert.equal(value.body.toString("utf8"), JSON.stringify({ pattern: "the", count: kept.length, results: kept }));
    assert.ok(parsed < BIG, `the loop parsed a ${parsed} char JSON text`);
    assert.ok(written < BIG, `the loop wrote a ${written} char JSON text`);
  });
}

test("a fenced list cut short by max still holds that many visible rows, from the worker", async () => {
  const got = await fetch(`${server.base}/wiki/api/agent/grep?pattern=the&max=7`, { headers: realHeaders });
  // The stand-in engine ignores max and answers every row, so the reader gets the first 7 it may see.
  const body = await got.json() as { count: number; results: Row[] };
  const kept = rows.filter(row => !row.path.startsWith(`agents/${testSlug}/`)).slice(0, 7);
  assert.deepEqual(body, { pattern: "the", count: 7, results: kept });
});

test("a fenced list whose engine answers text gets that text with its status", async () => {
  const saved = bytes;
  bytes = Buffer.from("not json at all");
  try {
    const got = await fetch(`${server.base}/wiki/api/agent/grep?pattern=x`, { headers: realHeaders });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await got.text(), "not json at all");
  } finally {
    bytes = saved;
  }
});
