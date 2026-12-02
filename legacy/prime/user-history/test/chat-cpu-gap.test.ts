// The chat's latency line splits the loop's longest gap by the main thread's schedstat. At 04:23:48Z on 12-02 the loop stalled 1,182 ms on
// us-metal02, the CPU profile held 1.09 s with no sample, and d7's line could not say whether the thread ran, waited for a CPU or was blocked.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { noteCpuTick, noteWork, takeLatency, timeRead } from "../src/chat-latency.ts";
import { harnessSlow, slowChat } from "../src/harness-slow.ts";

const box = { box: "us-metal02", own: true, from: 0, to: 1, misses: [], faults: [] };

test("the window keeps the longest gap between ticks and what the main thread did in it, and the next window starts without one", () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  const t0 = performance.now();
  noteCpuTick(t0, { run: 0, wait: 0 });
  takeLatency();
  noteCpuTick(t0 + 50, { run: 10e6, wait: 5e6 });
  noteCpuTick(t0 + 1250, { run: 100e6, wait: 1055e6 });
  noteCpuTick(t0 + 1300, { run: 140e6, wait: 1060e6 });
  const taken = takeLatency();
  assert.deepEqual([taken?.gapMs, taken?.gapRunMs, taken?.gapWaitMs], [1200, 90, 1050]);
  assert.equal(takeLatency()?.gapMs, undefined);
});

test("a main thread busy on its own code reads as run time in the gap", { skip: !existsSync("/proc/thread-self/schedstat") }, async () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  await sleep(120);
  takeLatency();
  const end = performance.now() + 400;
  while (performance.now() < end);
  await sleep(120);
  const taken = takeLatency();
  assert.ok((taken?.gapMs ?? 0) >= 400, `gap ${taken?.gapMs}`);
  assert.ok((taken?.gapRunMs ?? 0) + (taken?.gapWaitMs ?? 0) >= 380, `run ${taken?.gapRunMs} and wait ${taken?.gapWaitMs} hold the busy loop`);
});

test("the flag says what the main thread did in the stall, and a stall it spent running is the chat's own", () => {
  const waited = { readMs: 1, read: "api/agent/jobs", loopMs: 1182, gcMs: 137, gc: "minor", gapMs: 1200, gapRunMs: 90, gapWaitMs: 1050 };
  assert.deepEqual(harnessSlow({ ...box, latency: waited }),
    ["the chat's event loop stalled 1.2 s, its main thread running 0.1 s, waiting 1.1 s for a CPU and blocked 0.1 s"]);
  assert.equal(slowChat(true, waited), undefined, "run-queue wait stays with the cores");
  const ran = { ...waited, gapRunMs: 1100, gapWaitMs: 60 };
  assert.equal(slowChat(true, ran)?.loopMs, 1182);
  assert.deepEqual(harnessSlow({ ...box, latency: { ...waited, gapMs: 300 } }), ["the chat's event loop stalled 1.2 s"], "a gap shorter than half the stall is another one");
});

test("the longest gap names the work that started in it, and the flag says it", () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  const t0 = performance.now() + 10_000;
  noteCpuTick(t0, { run: 0, wait: 0 });
  takeLatency();
  noteWork("catalog projection", t0 + 20);
  noteCpuTick(t0 + 50, { run: 40e6, wait: 0 });
  noteWork("copy mac: full list", t0 + 60);
  noteWork("catalog index", t0 + 70);
  noteWork("catalog index", t0 + 80);
  noteCpuTick(t0 + 2400, { run: 2340e6, wait: 3e6 });
  const taken = takeLatency();
  assert.deepEqual(taken?.gapRan, ["copy mac: full list", "catalog index"]);
  assert.deepEqual(harnessSlow({ ...box, latency: { ...taken, loopMs: 2366, gcMs: 1069, gc: "minor" } }),
    ["the chat's event loop stalled 2.4 s (a minor GC took 1.1 s), its main thread running 2.3 s, waiting 0 s for a CPU and blocked 0 s, in copy mac: full list, catalog index"]);
});
