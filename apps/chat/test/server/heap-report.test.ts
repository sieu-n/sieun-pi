/**
 * The chat server's own memory report (server/heap-report.ts): its memory now, a line a minute beside the request log, the live bytes
 * of its heap by the code that allocated them (GET /api/debug/heap, for a caller on this box only), and the kind of GC and the memory
 * on a request line whose stall held 100 ms or more of GC (request-log.ts `LoopStalls`). Until 11-29 nothing but an attach, which c106
 * forbids, could say what held the live process's 1.2 GB.
 * Run: cd apps/chat && node --import tsx --expose-gc --test --test-force-exit --test-isolation=none test/server/heap-report.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { HeapSampler, MemoryLog, gcKind, memoryNow } from "../../server/heap-report.ts";
import { GC_NOTE_MS, LoopStalls } from "../../server/request-log.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  s.app.heapSampler?.stop();
  await s.close();
});

test("the memory now is in MB and adds up, and a memory line a minute goes beside the request log", async () => {
  const now = memoryNow();
  assert.ok(now.rss > now.heap && now.heap > 10 && now.heapTotal >= now.heap, JSON.stringify(now));
  assert.ok(now.old > 0 && now.old <= now.heap);
  const dir = mkdtempSync(join(tmpdir(), "memory-log-"));
  const log = new MemoryLog(dir, () => {}, 3_600_000);
  try {
    await log.write(Date.UTC(2026, 10, 29, 5, 0, 0));
    await log.write(Date.UTC(2026, 10, 29, 5, 1, 0));
    assert.deepEqual(readdirSync(dir), ["memory-2026-11-29.jsonl"]);
    const lines = readFileSync(join(dir, "memory-2026-11-29.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Record<string, number>);
    assert.equal(lines.length, 2);
    assert.deepEqual(Object.keys(lines[0]!), ["at", "up", "rss", "heap", "heapTotal", "old", "young", "large", "ext", "buffers"]);
    assert.ok(lines[1]!.rss! > 0 && lines[1]!.heap! > 0);
    // During a GC trace it writes a line each interval, and stops when the trace ends.
    log.closely(0.12, 30);
    await new Promise(resolve => setTimeout(resolve, 260));
    const close = readFileSync(join(dir, `memory-${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8").trim().split("\n").length;
    assert.ok(close >= 2 && close <= 6, String(close));
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(readFileSync(join(dir, `memory-${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8").trim().split("\n").length, close);
  } finally {
    log.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the heap sampler names the code that allocated what the heap still holds, by its source line", async () => {
  const sampler = new HeapSampler(8 * 1024);
  try {
    // 40 MB that stays alive, allocated in a function of this file.
    const held: string[][] = [];
    function holdsTheHeap(): void {
      for (let i = 0; i < 40; i++) {
        const row: string[] = [];
        for (let n = 0; n < 16_000; n++) row.push(`held ${i} ${n} ${"x".repeat(40)}`);
        held.push(row);
      }
    }
    holdsTheHeap();
    // And as much that does not: the sampler keeps no sample of a freed object.
    (function freed() { let gone: string[] = []; for (let i = 0; i < 40; i++) gone = Array.from({ length: 16_000 }, (_, n) => `gone ${i} ${n} ${"y".repeat(40)}`); return gone.length; })();
    (globalThis as { gc?: () => void }).gc?.();
    const top = await sampler.top(30);
    assert.equal(top.sampleBytes, 8 * 1024);
    const mine = top.byOurs.find(row => row.frame.startsWith("holdsTheHeap "));
    assert.ok(mine, `no holdsTheHeap in ${JSON.stringify(top.byOurs.slice(0, 6))}`);
    assert.match(mine.frame, /^holdsTheHeap apps\/chat\/test\/server\/heap-report\.test\.ts:\d+$/);
    assert.ok(mine.mb > 20, `holdsTheHeap holds ${mine.mb} MB`);
    assert.ok(top.byFile.some(row => row.file === "apps/chat/test/server/heap-report.test.ts"));
    assert.ok(top.sampledMb >= mine.mb);
    assert.ok(held.length === 40);

    // What is allocated in a window, alive or not: a function that keeps nothing shows there and not in the live view.
    const churn = setInterval(function churns() { let gone: string[] = []; for (let n = 0; n < 60_000; n++) gone.push(`gone ${n} ${"y".repeat(40)}`); gone = []; }, 20);
    const window = await sampler.allocated(0.5, 30);
    clearInterval(churn);
    assert.equal(window.seconds, 0.5);
    const churned = window.byOurs.find(row => row.frame.startsWith("churns "));
    assert.ok(churned && churned.mb > 20, `churns in the window: ${JSON.stringify(window.byOurs.slice(0, 4))}`);
    (globalThis as { gc?: () => void }).gc?.();
    const after = await sampler.top(30);
    assert.ok(!after.byOurs.some(row => row.frame.startsWith("churns ") && row.mb > 5), "the live view after the window holds none of it");

    // With `promoted`, what a minor GC collected stays out, and what lived through one is in: it is what fills the old space. A major GC
    // inside the window also collects the young space, so up to one young space of the churn may show; the plain window says how much
    // the churn made in all.
    let runs = 0;
    function churnsYoung(): number { runs += 1; let size = 0; for (let n = 0; n < 60_000; n++) size += `gone ${n} ${"y".repeat(40)}`.length; return size; }
    const kept: string[][] = [];
    function keepsAWhile(): void {
      const row: string[] = [];
      for (let n = 0; n < 20_000; n++) row.push(`kept ${n} ${"z".repeat(40)}`);
      kept.push(row);
    }
    const plainChurn = setInterval(churnsYoung, 10);
    const plain = await sampler.allocated(1, 30);
    clearInterval(plainChurn);
    const perRun = (plain.byOurs.find(row => row.frame.startsWith("churnsYoung "))?.mb ?? 0) / Math.max(runs, 1);
    assert.ok(perRun > 1, `churnsYoung made ${perRun} MB a run`);
    runs = 0;
    const young2 = setInterval(churnsYoung, 10);
    const keep = setInterval(keepsAWhile, 20);
    const old = await sampler.allocated(2, 30, true);
    clearInterval(young2);
    clearInterval(keep);
    assert.equal(old.promoted, true);
    const young = old.byOurs.find(row => row.frame.startsWith("churnsYoung "))?.mb ?? 0;
    const lived = old.byOurs.find(row => row.frame.startsWith("keepsAWhile "))?.mb ?? 0;
    const made = runs * perRun;
    assert.ok(lived > 5, `kept ${lived} MB: ${JSON.stringify(old.byOurs.slice(0, 4))}`);
    assert.ok(made > 40 && young < made / 3, `${young} MB of the ${Math.round(made)} MB that died young showed`);
  } finally {
    sampler.stop();
  }
});

test("GET /api/debug/heap answers a caller on this box and is no endpoint for a tailnet caller or a server with no sampler", async () => {
  assert.equal((await s.send("GET", "/api/debug/heap")).status, 404, "a server with no sampler has no such endpoint");
  s.app.heapSampler = new HeapSampler(64 * 1024);
  const local = await s.send("GET", "/api/debug/heap?top=5");
  assert.equal(local.status, 200, JSON.stringify(local.body));
  const body = local.body as { memory: { rss: number; heap: number }; byFrame: unknown[]; byOurs: unknown[]; byFile: unknown[]; sampleBytes: number; upMin: number };
  assert.ok(body.memory.rss > body.memory.heap && body.memory.heap > 0);
  assert.ok(body.byFrame.length <= 5 && Array.isArray(body.byOurs) && Array.isArray(body.byFile));
  assert.equal(body.sampleBytes, 64 * 1024);
  // ?traceGc has V8 log its GCs for that long; the answer is the same report, and with profile=0 the memory numbers alone.
  assert.equal((await s.send("GET", "/api/debug/heap?top=1&traceGc=1")).status, 200);
  const bare = (await s.send("GET", "/api/debug/heap?traceGc=1&profile=0")).body as { memory: { heap: number }; byFrame?: unknown };
  assert.ok(bare.memory.heap > 0);
  assert.equal(bare.byFrame, undefined);
  const tailnet = await fetch(`${s.base}/api/debug/heap`, { headers: { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.9" } });
  assert.equal(tailnet.status, 404, "a call from another node of the tailnet gets no heap report");
});

test("a line whose stall held 100 ms of GC or more names the GC's kind and the memory the stall ended with", async () => {
  assert.equal(gcKind(undefined), "gc");
  assert.equal(gcKind(4, 4), "major(forced)");
  assert.equal(gcKind(4, 0), "major");
  assert.equal(GC_NOTE_MS, 100);
  const stalls = new LoopStalls();
  try {
    const inner = stalls as unknown as { stalls: { end: number; ms: number; cpu: number; mem?: object }[]; gc: { start: number; ms: number; kind: string }[] };
    await new Promise(resolve => setTimeout(resolve, 60));
    const end = performance.now();
    // A stall of 400 ms that ended now, with a 300 ms major pause and a 9 ms minor one inside it; and one with 40 ms of GC before it.
    inner.stalls.push({ end: end - 2_000, ms: 200, cpu: 190, mem: { heap: 1, old: 1, ext: 1 } }, { end, ms: 400, cpu: 390, mem: { heap: 900, old: 800, ext: 30 } });
    inner.gc.push({ start: end - 2_150, ms: 40, kind: "minor" }, { start: end - 380, ms: 300, kind: "major" }, { start: end - 60, ms: 9, kind: "minor" });
    assert.deepEqual(stalls.behind(end - 100), { lateCpu: 390, lateGc: 309, gcKind: "major 300, minor 9", heap: 900, old: 800, ext: 30 });
    const worst = stalls.worst(end - 500);
    assert.deepEqual([worst.stallGc, worst.gcKind, worst.heap, worst.old, worst.ext], [309, "major 300, minor 9", 900, 800, 30]);
    const small = stalls.behind(end - 2_100);
    assert.deepEqual(small, { lateCpu: 190, lateGc: 40 }, "a stall with less GC carries no kind and no memory");
  } finally {
    stalls.stop();
  }
});
