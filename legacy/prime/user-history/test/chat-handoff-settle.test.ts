// Guards d7's minutes around a chat release on us-metal02 on 12-05. At 02:06:37Z the chat handing over to release-c7c36d5 read the stat of all
// 3,496 processes on the box in its fence and held its main thread 1.6 s while it still answered reads (02:07Z dirty). At 02:16:31Z the first
// line of release-23481fe read a 2.6 s gap from icons it drew and a full GC it ran before it took the port, while the running chat answered.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { descendants, processParents, settleBeforeTakeover } from "../src/chat-handoff.ts";
import { foldLatency, peekLatency } from "../src/chat-latency.ts";

const busy = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* the run before the take-over */ } };
const pause = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });

test("the take-over's latency window starts after its GC and the run that led into it", { timeout: 30_000 }, async () => {
  foldLatency({ readMs: 0, loopMs: 0 });
  // The loop monitor records a delay only from its second tick.
  await pause(100);
  busy(400);
  await settleBeforeTakeover(() => { busy(400); });
  await pause(150);
  const latency = peekLatency();
  assert.ok(latency, "the window is open");
  assert.ok(latency.loopMs < 400, `the first window after the take-over read the ${latency.loopMs} ms the successor held before it`);
  assert.ok((latency.gapMs ?? 0) < 400, `the first window after the take-over read a ${latency.gapMs} ms CPU probe gap from before it`);
});

test("the fence reads the parents of its own cgroup's processes only", { skip: !existsSync("/proc/self/cgroup") }, async t => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); });
  await new Promise(resolve => child.once("spawn", resolve));
  const path = readFileSync("/proc/self/cgroup", "utf8").split("\n").find(line => line.startsWith("0::"))!.slice(3);
  const members = new Set(readFileSync(`/sys/fs/cgroup${path === "/" ? "" : path}/cgroup.procs`, "utf8").split("\n").filter(Boolean).map(Number));
  const table = processParents();
  assert.equal(table.get(child.pid!), process.pid);
  assert.deepEqual([...table.keys()].filter(pid => !members.has(pid)), [], "every process read is in this cgroup");
  assert.ok(table.size < readdirSync("/proc").filter(name => /^\d+$/.test(name)).length, "it reads fewer processes than the box runs");
  assert.ok(descendants(process.pid, -1, table).includes(child.pid!));
});
