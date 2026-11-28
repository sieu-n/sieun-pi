// us-metal02 from 18:11Z to 18:14Z on 11-28: swap-outs rose from 137 to 16,412 a second while CI started 10 guests and a job's cells.py grew to
// 28.7 GB, memory full stall stayed at 6.98% or under, Prime worker 9968c8abfffb stalled 17.2 s and the chat's event loop 24.3 s. d7 named the
// 18:12Z minute "Prime stall" alone, since a memory cause needed a memory full stall of 10% or more.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LinuxUsable } from "../../../../components/prime-relay/host-stats.ts";
import { agentLine, type AgentLine, type GroupLine, type WatchLine } from "../src/mac-usable-watch.ts";
import { measure } from "../scripts/duties/whole-system.ts";

const RUN = Date.parse("2026-11-28T18:20:10Z");
const linux = (swapoutsPerS: number, memFullAvg10: number, runnablePerCore: number, ci: number): LinuxUsable => ({ kind: "linux", memSomeAvg10: memFullAvg10,
  memFullAvg10, cpuSomeAvg10: 4, swapoutsPerS, runnablePerCore, allowedCpus: 80, cpuCores: { harness: 31.75, apps: 6.06, owner: 0, ci, system: 1.23 } });
const agents = (gb: number, swapGb: number, cacheGb: number, groups?: GroupLine[]): AgentLine =>
  ({ gb, swapGb, cacheGb, largest: "jobs", working: 22, children: 1, retry: 1, idle: 23, hung: 0, ...groups ? { groups } : {} });
// The watch's readings at hh:mm:30 from 18:10Z to 18:14Z on 11-28 (~/.prime/agent/browser-chat/mac-usable/2026-11-29.jsonl), calm before and after.
const READ: Record<string, { usable: LinuxUsable; agents: AgentLine; loopMs: number }> = {
  "18:10": { usable: linux(0, 0, 0.71, 2.13), agents: agents(15.07, 0.04, 67.9), loopMs: 107 },
  "18:11": { usable: linux(137, 1.3, 1.23, 13.03), agents: agents(19.32, 0.78, 53.24), loopMs: 158 },
  "18:12": { usable: linux(16412, 6.98, 2.06, 36.4), agents: agents(22.95, 8.44, 37.42), loopMs: 403 },
  "18:13": { usable: linux(12465, 2.81, 2.05, 47.63), agents: agents(24.5, 9.59, 29.33), loopMs: 24260 },
  "18:14": { usable: linux(733, 0.76, 2.41, 38.38), agents: agents(29.18, 8.1, 27.62), loopMs: 162 },
};
const line = (minute: number, groups?: Record<string, GroupLine[]>): WatchLine => {
  const at = new Date(RUN - 10_000 - (30 - minute) * 60_000 + 30_000).toISOString();
  const read = READ[at.slice(11, 16)] ?? { usable: linux(0, 0, 0.5, 1), agents: agents(15, 0.04, 60), loopMs: 120 };
  const minuteGroups = groups?.[at.slice(11, 16)];
  const withGroups: AgentLine = minuteGroups ? { ...read.agents, groups: minuteGroups } : read.agents;
  return { at, host: "us-metal02", usable: read.usable, workers: 6, workerGb: 10.61, top: [], live: 45, working: 22, queue: null, mac: { swapGb: null, pressureLevel: null },
    cpuMs: 0, agents: withGroups, chat: { readMs: 0, loopMs: read.loopMs, gcMs: 0, gc: "minor" } };
};
const stall = { kind: "stall" as const, src: "worker" as const, source: "worker-ee92e1d8c39e-9968c8abfffb.sock.924ade8b.calls.jsonl",
  from: Date.parse("2026-11-28T18:12:52.103Z"), to: Date.parse("2026-11-28T18:13:09.511Z"), ms: 17158 };
const run = (groups?: Record<string, GroupLine[]>) => measure({ now: RUN, watch: Array.from({ length: 30 }, (_, minute) => line(minute, groups)), log: { holds: [] },
  chats: [], prime: { host: "us-metal02", events: [stall] } });
const dirtyAt = (groups: Record<string, GroupLine[]> | undefined, minute: string) =>
  (run(groups).flagged?.find(slice => slice.kind === "dirty_minutes")?.excerpt ?? "").split(/; (?=\d\d:\d\dZ )/).find(part => part.startsWith(minute)) ?? "";

test("a Prime stall in a swap storm under the memory stall line names the storm, from a line with no groups by the agents' swap and the file cache", () => {
  const at1812 = dirtyAt(undefined, "18:12Z");
  assert.match(at1812, /^18:12Z us-metal02 Prime event loops stalled 5 s or more \(worker [^)]+ 17\.2 s\)/);
  assert.match(at1812, /us-metal02 read a swap storm of 16412 swap-outs a second since 18:11Z, the agents' swap 0\.78 to 8\.44 GB and the file cache 53\.24 to 37\.42 GB, with no memory groups in the line to name what grew/);
  assert.match(dirtyAt(undefined, "18:13Z"), /the chat's event loop stalled 24\.3 s.*; a swap storm of 12465 swap-outs a second since 18:12Z/);
});

test("a swap storm names the two groups that grew the most since the line before and the holder in each that grew the most", () => {
  const groups: Record<string, GroupLine[]> = {
    "18:11": [{ id: "jobs", gb: 67.5, top: [{ label: "60868f4f", gb: 52.6 }, { label: "7850f13e", gb: 3.1 }] },
      { id: "ci", gb: 40.2, top: [{ label: "ci-g1", gb: 15.9 }, { label: "ci-g14", gb: 16.6 }] }, { id: "agents", gb: 19.32, top: [{ label: "Prime kernels", gb: 14.1 }] }],
    "18:12": [{ id: "jobs", gb: 92.9, top: [{ label: "60868f4f", gb: 52.6 }, { label: "7850f13e", gb: 28.4 }] },
      { id: "ci", gb: 55.1, top: [{ label: "ci-g1", gb: 15.9 }, { label: "ci-g14", gb: 16.6 }, { label: "ci-g10", gb: 6.4 }] }, { id: "agents", gb: 22.95, top: [{ label: "Prime kernels", gb: 17.2 }] }],
  };
  assert.match(dirtyAt(groups, "18:12Z"),
    /us-metal02 read a swap storm of 16412 swap-outs a second, the groups that grew since 18:11Z jobs \+25\.4 GB to 92\.9 GB \(chat 7850f13e \+25\.3 GB to 28\.4 GB\) and ci \+14\.9 GB to 55\.1 GB \(ci-g10 \+6\.4 GB to 6\.4 GB\)/);
});

test("swap-outs under the 4,000 a second storm line add nothing, and a minute with no other cause stays clean", () => {
  const quiet = measure({ now: RUN, watch: Array.from({ length: 30 }, (_, minute) => line(minute)), log: { holds: [] }, chats: [] });
  assert.doesNotMatch(quiet.flagged?.find(slice => slice.kind === "dirty_minutes")?.excerpt ?? "", /18:12Z.*swap storm/);
  assert.doesNotMatch(dirtyAt(undefined, "18:11Z"), /swap storm/);
});

test("the watch line keeps every memory group with its largest holders", () => {
  const groups = [{ id: "ci" as const, label: "CI", bytes: 66.23 * 2 ** 30, swapBytes: 2.36 * 2 ** 30, top: [{ label: "ci-g14", bytes: 17.91 * 2 ** 30 }] },
    { id: "agents" as const, label: "Agent sessions", bytes: 18.68 * 2 ** 30, top: [] }];
  assert.deepEqual(agentLine({ groups }, []).groups, [{ id: "ci", gb: 66.23, top: [{ label: "ci-g14", gb: 17.91 }] }, { id: "agents", gb: 18.68, top: [] }]);
  assert.equal(agentLine({ groups: null }, []).groups, undefined);
  assert.equal(agentLine({ groups: [groups[1]!] }, []).groups, undefined, "a Mac relay line's agents-only group names no holder");
});
