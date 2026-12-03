// At 02:38Z on 12-03 the chat's event loop stalled 12.7 s on us-metal02 while its main thread ran 0.1 s, waited 0 s for a CPU and sat blocked
// 12.5 s in two TCP connects (src/fd-table.ts). CI led the box's cores, and d7 booked the minute on CI's side.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CpuSides, LinuxUsable } from "../../../../components/prime-relay/host-stats.ts";
import { measure } from "../scripts/duties/whole-system.ts";
import type { WatchLine } from "../src/mac-usable-watch.ts";

const RUN = Date.parse("2026-12-03T02:42:00Z");
const START = Date.parse("2026-12-03T02:12:00Z");
const cores: CpuSides = { harness: 19.3, apps: 10.63, owner: 0, ci: 47.47, system: 0.61 };
const box = (memFullAvg10: number): LinuxUsable => ({ kind: "linux", memSomeAvg10: 17.4, memFullAvg10, cpuSomeAvg10: 73.28, swapoutsPerS: 631,
  runnablePerCore: 9.68, allowedCpus: 80, cpuCores: cores });
const fast = { readMs: 90, read: "api/accounts", loopMs: 150 };
type Chat = NonNullable<WatchLine["chat"]>;
const stall = (gapRunMs: number, gapWaitMs: number): Chat => ({ readMs: 251, read: "api/accounts", loopMs: 12667, gcMs: 106, gc: "major", poolMs: 58,
  gapMs: 12696, gapRunMs, gapWaitMs, gapRan: ["catalog projection"] });
const watch = (chat: Chat, memFull = 3.52): WatchLine[] => Array.from({ length: 30 }, (_, minute) => ({
  at: new Date(START + minute * 60_000 + 30_000).toISOString(), host: "us-metal02", usable: box(minute === 26 ? memFull : 3.52),
  workers: 8, workerGb: 5.02, top: [], live: 10, working: 5, queue: null, mac: { swapGb: 0, pressureLevel: null }, cpuMs: 0,
  chat: minute === 26 ? chat : fast }));

test("a chat stall spent blocked off CPU is the harness's, though CI led the cores", () => {
  const { metrics, flagged } = measure({ now: RUN, watch: watch(stall(148, 15)), log: { holds: [] }, chats: [] });
  assert.equal(metrics.clean_min_30, 29);
  assert.equal(metrics.harness_unusable_min_30, 1);
  assert.equal(metrics.ci_unusable_min_30, 0);
  const dirty = flagged?.find(slice => slice.kind === "dirty_minutes")?.excerpt ?? "";
  assert.match(dirty, /02:38Z us-metal02 unusable \(cpu: the chat's event loop stalled 12\.7 s, its main thread running 0\.1 s, waiting 0 s for a CPU and blocked 12\.5 s/);
});

test("a chat stall spent waiting for a CPU keeps CI's side", () => {
  const { metrics } = measure({ now: RUN, watch: watch(stall(148, 12000)), log: { holds: [] }, chats: [] });
  assert.equal(metrics.harness_unusable_min_30, 0);
  assert.equal(metrics.ci_unusable_min_30, 1);
});

test("a blocked chat stall in a memory stall keeps the memory side", () => {
  const { metrics } = measure({ now: RUN, watch: watch(stall(148, 15), 30), log: { holds: [] }, chats: [] });
  assert.equal(metrics.harness_unusable_min_30, 0);
});
