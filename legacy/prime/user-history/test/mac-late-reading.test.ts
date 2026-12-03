// Guards d7's run at 05:43Z on 12-03: the Mac's relay reads at 05:31Z, 05:38Z and 05:42Z passed their 35 s abort and 05:34Z failed to connect
// over Tailscale's hkg DERP relay (0.2 to 4.6 s ping), while the Mac's pressure feed stayed fresh, and d7 counted each minute unknown, 25 of 30
// clean. The relay now keeps the Mac's own minute readings (relay.mjs usableRing), the next line that reaches it carries the missed ones
// (`late`), and d7 judges the minute from them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lateReading, measure } from "../scripts/duties/whole-system.ts";
import { hostWatchLine, isLinuxReading, sample, UNREAD_AT_STOP, type WatchLine, type WatchSource } from "../src/mac-usable-watch.ts";

const RUN = Date.parse("2026-12-03T05:43:28Z");
const box = { kind: "linux", memSomeAvg10: 0, memFullAvg10: 0, cpuSomeAvg10: 0, swapoutsPerS: 0, runnablePerCore: 0.4, allowedCpus: 80 } as const;
const mac = { pressureLevel: 1, swapoutsPerS: 0, kernelTaskPct: 25 };
const minuteAt = (minute: number): number => Math.floor(RUN / 60_000) * 60_000 - (30 - minute) * 60_000;
const feedAt = (at: number, level = 1) => ({ platform: "darwin", feed: { v: 1, ts: new Date(at - 4_000).toISOString(), pressure_level: level, swapouts_per_s: 0, kernel_task_cpu_pct: 25 } });
const line = (minute: number, read: "usable" | "timeout", late: { minute: number; usable: typeof mac }[] = []): WatchLine => ({ host: "us-metal02",
  at: new Date(minuteAt(minute) + 30_000).toISOString(), usable: box, workers: 0, workerGb: 0, top: [], live: 0, working: 0, queue: null,
  mac: { swapGb: null, pressureLevel: null }, cpuMs: 0,
  hosts: [{ name: "mac", usable: read === "usable" ? mac : null, workers: 0, workerGb: 0, top: [], live: 0, working: 0, swapGb: null,
    ...read === "timeout" ? { error: "The operation was aborted due to timeout" } : {},
    ...late.length ? { late: late.map(read => ({ at: new Date(minuteAt(read.minute) + 30_000).toISOString(), usable: read.usable })) } : {} }] } as WatchLine);
const run = (watch: WatchLine[]) => measure({ now: RUN, watch, log: { holds: [] }, chats: [], daemonFaults: [] });

test("a Mac minute the relay could not reach reads clean from the Mac's own reading in the next line", () => {
  const missed = new Set([1, 8, 12]);
  const watch = Array.from({ length: 30 }, (_, minute) => line(minute, missed.has(minute) ? "timeout" : "usable",
    missed.has(minute - 1) ? [{ minute: minute - 1, usable: mac }] : []));
  const out = run(watch);
  assert.equal(out.metrics.unknown_min_30, 0);
  assert.equal(out.metrics.clean_min_30, 30);
  assert.match((out.flagged ?? []).find(slice => slice.kind === "minutes")!.excerpt, /mac read usable in 30.*3 of them read from the box's own reading/);
});

test("a late reading that says the Mac was unusable makes the minute dirty, and a minute with none stays unknown", () => {
  const swapping = { pressureLevel: 4, swapoutsPerS: 9000, kernelTaskPct: 90 };
  const watch = Array.from({ length: 30 }, (_, minute) => line(minute, minute === 5 || minute === 9 ? "timeout" : "usable",
    minute === 6 ? [{ minute: 5, usable: swapping }] : []));
  const out = run(watch);
  assert.equal(out.metrics.unknown_min_30, 1, "9 has no late reading");
  assert.equal(out.metrics.clean_min_30, 28);
  const read = lateReading(watch, "mac", minuteAt(5), minuteAt(6));
  assert.equal(read && !isLinuxReading(read) ? read.pressureLevel : null, 4);
  assert.equal(lateReading(watch, "mac", minuteAt(9), minuteAt(10)), null);
});

test("the watch line after missed minutes carries the box's own readings of those minutes only", async () => {
  const now = minuteAt(13) + 30_000;
  let asked: number | undefined;
  const recent = async (since: number) => {
    asked = since;
    return [10, 11, 12, 13].map(minute => ({ at: minuteAt(minute) + 30_000, usable: feedAt(minuteAt(minute) + 30_000, minute === 12 ? 2 : 1) }));
  };
  const remote = { name: "mac", rows: [], read: async () => ({ usable: feedAt(now), footprints: { workers: {}, kernels: [], swap_used_bytes: 0, pressure_level: 1, cpu_s: 0 } }), recent };
  const read = await hostWatchLine(remote, { now, chats: new Set(), title: () => null, missedSince: minuteAt(11) + 30_000 });
  assert.equal(asked, minuteAt(11));
  assert.deepEqual(read.late?.map(late => [late.at, isLinuxReading(late.usable) ? null : late.usable.pressureLevel]),
    [[new Date(minuteAt(11) + 30_000).toISOString(), 1], [new Date(minuteAt(12) + 30_000).toISOString(), 2]]);
  const none = await hostWatchLine(remote, { now, chats: new Set(), title: () => null });
  assert.equal(none.late, undefined, "a box with no missed minute asks for nothing");
  const failing = await hostWatchLine({ ...remote, recent: async () => { throw new Error("fetch failed"); } }, { now, chats: new Set(), title: () => null, missedSince: minuteAt(11) });
  assert.equal(failing.late, undefined);
  assert.ok(failing.usable, "a failed late read keeps the minute's own reading");
});

test("the watch remembers the first missed minute and the next line that reaches the Mac carries its readings since", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "mac-late-"));
  try {
    let now = minuteAt(20) + 30_000;
    const asked: number[] = [];
    let reachable = false;
    const remote = { name: "mac", rows: [],
      read: async () => { if (!reachable) throw new Error("The operation was aborted due to timeout"); return { usable: feedAt(now), footprints: { workers: {}, kernels: [], swap_used_bytes: 0, pressure_level: 1, cpu_s: 0 } }; },
      recent: async (since: number) => { asked.push(since); return [20, 21, 22].map(minute => ({ at: minuteAt(minute) + 30_000, usable: feedAt(minuteAt(minute) + 30_000) })); } };
    const source: WatchSource = { dataDir, rows: () => [{ sessionId: "s", activeSessionId: "s", lifecycle: "live", activity: "idle", sessionName: "s" }], chats: async () => new Set<string>(), title: () => null,
      queue: async () => { throw new Error("no queue"); }, log: () => {}, now: () => now, footprints: async () => ({ workers: {}, kernels: [], swap_used_bytes: 0, pressure_level: null, cpu_s: 0 }), feed: async () => null,
      memory: async () => ({ groups: null }), services: async () => [], uplink: async () => false, remotes: () => [remote] };
    const missed = new Map<string, number>();
    const first = await sample(source, undefined, missed);
    now += 60_000;
    const second = await sample(source, undefined, missed);
    assert.equal(first?.hosts?.[0]?.usable, null);
    assert.equal(second?.hosts?.[0]?.usable, null);
    assert.deepEqual(asked, [], "no late read while the Mac stays unreached");
    reachable = true;
    now += 60_000;
    const third = await sample(source, undefined, missed);
    assert.deepEqual(asked, [minuteAt(20)]);
    assert.deepEqual(third?.hosts?.[0]?.late?.map(late => late.at), [20, 21].map(minute => new Date(minuteAt(minute) + 30_000).toISOString()));
    now += 60_000;
    const fourth = await sample(source, undefined, missed);
    assert.equal(fourth?.hosts?.[0]?.late, undefined, "a reached minute clears the missed mark");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// Guards d7's run at 06:43Z on 12-03: a stop at 06:34:04Z wrote the Mac unread for the 06:33:30Z sample and again in its own 06:34:04Z sample,
// the Mac read usable at 06:32:30Z and 06:34:30Z, and d7 counted 06:33Z unknown, 29 of 30 clean.
test("a minute a stop wrote unread reads usable when the box read usable around it, past the stop's own unread sample", () => {
  const watch = Array.from({ length: 30 }, (_, minute) => line(minute, "usable"));
  const stopped = (at: number): WatchLine => ({ ...watch[0]!, at: new Date(at).toISOString(),
    hosts: [{ ...watch[0]!.hosts![0]!, usable: null, error: UNREAD_AT_STOP }] });
  watch[20] = stopped(minuteAt(20) + 30_000);
  watch.splice(21, 0, stopped(minuteAt(21) + 4_000));
  const out = run(watch);
  assert.equal(out.metrics.unknown_min_30, 0);
  assert.equal(out.metrics.clean_min_30, 30);
});
