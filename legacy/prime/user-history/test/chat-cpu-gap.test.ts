// The chat's latency line splits the loop's longest gap by the main thread's schedstat. At 04:23:48Z on 12-02 the loop stalled 1,182 ms on
// us-metal02, the CPU profile held 1.09 s with no sample, and d7's line could not say whether the thread ran, waited for a CPU or was blocked.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { kernelNs, majorFaults, noteCpuTick, startCpuWindow, noteWork, takeLatency, timeRead } from "../src/chat-latency.ts";
import { harnessSlow, slowChat } from "../src/harness-slow.ts";

const box = { box: "us-metal02", own: true, from: 0, to: 1, misses: [], faults: [] };

test("the window keeps the longest gap between ticks and what the main thread did in it, and the next window starts without one", () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  const t0 = performance.now();
  takeLatency();
  startCpuWindow(t0, { run: 0, wait: 0 });
  noteCpuTick(t0 + 50, { run: 10e6, wait: 5e6 });
  noteCpuTick(t0 + 1250, { run: 100e6, wait: 1055e6 });
  noteCpuTick(t0 + 1300, { run: 140e6, wait: 1060e6 });
  const taken = takeLatency();
  assert.deepEqual([taken?.gapMs, taken?.gapRunMs, taken?.gapWaitMs], [1200, 90, 1050]);
  assert.equal(takeLatency()?.gapMs, undefined);
});

test("a main thread busy on its own code reads as run time in the gap", { skip: !existsSync("/proc/thread-self/schedstat") }, async () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  const cpuMs = () => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
  const before = cpuMs();
  await sleep(120);
  takeLatency();
  const end = cpuMs() + 400;
  while (cpuMs() < end);
  await sleep(1);
  const taken = takeLatency();
  const ran = cpuMs() - before;
  assert.ok((taken?.gapMs ?? 0) >= 400, `gap ${taken?.gapMs}`);
  assert.ok((taken?.gapRunMs ?? 0) >= 400 && (taken?.gapRunMs ?? 0) <= ran + 1,
    `run ${taken?.gapRunMs} and wait ${taken?.gapWaitMs} for a loop that ran 400 ms of the thread's ${ran.toFixed(0)} ms on a CPU`);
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
  takeLatency();
  startCpuWindow(t0, { run: 0, wait: 0 });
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

test("the longest gap counts the main thread's major page faults in it, and the flag says how many pages it read back", () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  const t0 = performance.now() + 20_000;
  takeLatency();
  startCpuWindow(t0, { run: 0, wait: 0, faults: 7299 });
  noteCpuTick(t0 + 50, { run: 4e6, wait: 0, faults: 7300 });
  noteCpuTick(t0 + 2103, { run: 12e6, wait: 3e6, faults: 8112 });
  const taken = takeLatency();
  assert.deepEqual([taken?.gapMs, taken?.gapRunMs, taken?.gapWaitMs, taken?.gapFaults], [2053, 8, 3, 812]);
  assert.deepEqual(harnessSlow({ ...box, latency: { ...taken, loopMs: 2045, gcMs: 2043, gc: "minor" } }),
    ["the chat's event loop stalled 2 s (a minor GC took 2 s), its main thread running 0 s, waiting 0 s for a CPU and blocked 2 s with 812 pages read back from swap or a file"]);
});

test("the major fault count is the 10th field after the command, also when the command holds a space and a parenthesis", () => {
  assert.equal(majorFaults("1612588 (node (main) x) S 8987 2154811 2154811 0 -1 4194304 2048908 571 7299 0 21381"), 7299);
});

test("this thread's own stat gives a major fault count", { skip: !existsSync("/proc/thread-self/stat") }, () => {
  assert.ok(Number.isInteger(majorFaults(readFileSync("/proc/thread-self/stat", "utf8"))));
});

// 01:03Z on 12-06: the main thread ran 1.3 s of a 1.25 s gap with no CPU profile sample while the box had 41 GB in swap, and the line could
// not say whether the chat's code ran or the kernel reclaimed pages for its faults.
test("the longest gap splits the main thread's run time into its kernel part, and the flag says it", () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  const t0 = performance.now() + 30_000;
  takeLatency();
  startCpuWindow(t0, { run: 0, wait: 0, kernel: 0 });
  noteCpuTick(t0 + 50, { run: 40e6, wait: 0, kernel: 10e6 });
  noteCpuTick(t0 + 1300, { run: 1290e6, wait: 2e6, kernel: 1180e6 });
  const taken = takeLatency();
  assert.deepEqual([taken?.gapMs, taken?.gapRunMs, taken?.gapKernelMs], [1250, 1250, 1170]);
  assert.deepEqual(harnessSlow({ ...box, latency: { ...taken, loopMs: 1300 } }),
    ["the chat's event loop stalled 1.3 s, its main thread running 1.3 s (1.2 s of it in the kernel), waiting 0 s for a CPU and blocked 0 s"]);
});

test("the system time is the 13th field after the command, in ns", () => {
  assert.equal(kernelNs("1612588 (node (main) x) S 8987 2154811 2154811 0 -1 4194304 2048908 571 7299 0 21381 9119 0 0 20"), 9119e7);
});

// 02:57:31Z on 12-06: the first line after a take-over read a 1,071 ms gap that began before its window started over, beside a 116 ms loop stall.
test("a new window counts its gaps from its own start, not from the probe's tick before it", { skip: !existsSync("/proc/thread-self/schedstat") }, async () => {
  timeRead({ method: "POST" } as IncomingMessage, {} as ServerResponse, "/");
  noteCpuTick(performance.now() - 60_000, { run: 0, wait: 0 });
  takeLatency();
  await sleep(120);
  const taken = takeLatency();
  assert.ok((taken?.gapMs ?? 0) < 30_000, `the window read a ${taken?.gapMs} ms gap from before it started`);
});
