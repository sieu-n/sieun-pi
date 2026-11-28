// Guards d7's queue_holds_30 1 at 01:22Z on 10-30: sep launch!! (01a15427), a chat on the owner's Mac, parked at 00:43:52Z in a dark wake, the
// Mac slept until 01:13:42Z, when its tree asked again and got claude-virev14, and d7 read the park as passed for 27.9 min by a later tree.
// Tailscale read the Mac offline in every watch line of that span, and tailscaled got packets from it only at 00:43:47Z, 01:00:08Z and 01:13:42Z.
import assert from "node:assert/strict";
import { test } from "node:test";
import { measure, offlineMs, poolHosts, readSmoothness, treeOffline } from "../scripts/duties/whole-system.ts";
import type { WatchLine } from "../src/mac-usable-watch.ts";

// readSmoothness dates each entry (`end`, `at`) for queue_holds_30's lastEventAt; these checks compare the rest.
const bare = (value: unknown): unknown => Array.isArray(value) ? value.map(bare) : value !== null && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "end" && key !== "at")) : value;

const RUN = Date.parse("2026-10-30T01:22:00Z");
const FROM = RUN - 30 * 60_000;
const SEP = "01a15427-145f-751d-ba15-d27b6c30f65f";
const at = (clock: string): number => Date.parse(`2026-10-30T${clock}Z`) / 1000;
const parked = (session: string, clock: string, slot = at(clock) + 8): string =>
  JSON.stringify({ ts: "local", event: "parked", provider: "anthropic", session, at: at(clock), account: "claude-virev13@slack.green", slot_at: slot, priority: "high", room: [] });
const unparked = (session: string, clock: string): string =>
  JSON.stringify({ ts: "local", event: "unparked", provider: "anthropic", session, at: at(clock), account: "claude-virev14@slack.green" });
const box = { kind: "linux", memSomeAvg10: 0, memFullAvg10: 0, cpuSomeAvg10: 0, swapoutsPerS: 0, runnablePerCore: 0.4, allowedCpus: 80 } as const;
const watchLine = (clock: string, macOffline: boolean): WatchLine => ({ host: "us-metal02", at: `2026-10-30T${clock}.000Z`, usable: box, workers: 0, workerGb: 0,
  top: [], live: 0, working: 0, queue: null, mac: { swapGb: null, pressureLevel: null }, cpuMs: 0,
  hosts: [{ name: "mac", usable: macOffline ? null : { pressureLevel: 1, swapoutsPerS: 0, kernelTaskPct: 25 }, workers: 0, workerGb: 0, top: [], live: 0, working: 0, swapGb: null,
    ...macOffline ? { offline: true, error: "offline, Tailscale last seen 15 min ago" } : {} }] } as WatchLine);
const minutes = (first: string, last: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`2026-10-30T${first}Z`); t <= Date.parse(`2026-10-30T${last}Z`); t += 60_000) out.push(new Date(t).toISOString().slice(11, 19));
  return out;
};
const pool = [parked(SEP, "00:43:52"), parked(SEP, "00:43:56"), parked("01a18a1d-0d8c-7399-8bf1-3ce0cbb5d1d1", "00:44:20"),
  unparked("01a18a1d-0d8c-7399-8bf1-3ce0cbb5d1d1", "00:45:48"), unparked(SEP, "01:13:42")];
// The same park with SEP's last refusal naming a cell after its entry, so SEP never sleeps past its own cell (test/pool-park-asleep.test.ts).
const waiting = [parked(SEP, "00:43:52"), parked(SEP, "00:43:56", at("01:20:00")), ...pool.slice(2)];
const hosts = new Map([[SEP, "mac"]]);

test("a park of a tree whose box Tailscale read offline the whole time it was passed counts no minutes", () => {
  const watch = minutes("00:40:30", "01:21:30").map(clock => watchLine(clock, true));
  const smooth = readSmoothness(pool, new Set(), FROM, RUN, treeOffline(watch, hosts));
  assert.deepEqual(bare(smooth.overtaken.find(park => park.session === SEP)), { session: SEP, minutes: 0, offline: 27.9 });
  const { metrics, flagged } = measure({ now: RUN, watch: [], log: { holds: [] }, chats: [], smooth });
  assert.equal(metrics.parked_overtaken_over_10min, 0);
  assert.equal(metrics.queue_holds_30, 0);
  assert.match(flagged?.find(slice => slice.kind === "smoothness")?.excerpt ?? "", /Left out as their box read offline: 01a15427 27\.9 min\./);
});

test("only the minutes the box read online count, so a park held while its box was up is still a hold", () => {
  const watch = minutes("00:40:30", "01:21:30").map(clock => watchLine(clock, clock < "00:58:00"));
  const smooth = readSmoothness(waiting, new Set(), FROM, RUN, treeOffline(watch, hosts));
  const park = smooth.overtaken.find(entry => entry.session === SEP);
  // Offline from 00:45:48Z to the 00:58:30Z line, online from there to 01:13:42Z.
  assert.equal(park?.minutes, 15.2);
  assert.equal(measure({ now: RUN, watch: [], log: { holds: [] }, chats: [], smooth }).metrics.queue_holds_30, 1);
});

test("a tree on a box with no offline reading, or on no listed box, keeps its passed minutes", () => {
  const watch = minutes("00:40:30", "01:21:30").map(clock => watchLine(clock, true));
  assert.equal(readSmoothness(waiting, new Set(), FROM, RUN, treeOffline(watch, new Map())).overtaken.find(park => park.session === SEP)?.minutes, 27.9);
  assert.equal(offlineMs(watch, "us-metal02", Date.parse("2026-10-30T00:45:48Z"), Date.parse("2026-10-30T01:13:42Z")), 0);
});

test("each watch line covers the time to the next, so a stopped service's extra line adds nothing", () => {
  const watch = [watchLine("01:00:30", true), watchLine("01:01:12", true), watchLine("01:01:30", true)];
  assert.equal(offlineMs(watch, "mac", Date.parse("2026-10-30T01:00:30Z"), Date.parse("2026-10-30T01:02:30Z")), 2 * 60_000);
  assert.equal(offlineMs([watchLine("01:00:30", true), watchLine("01:20:30", true)], "mac", Date.parse("2026-10-30T01:00:30Z"), Date.parse("2026-10-30T01:20:30Z")), 2 * 60_000);
});


// Guards d7's queue_holds_30 1 at 18:12Z on 11-28: pi-durable:4f9dad47, a tree on the owner's Mac, read as passed for 55.5 min by
// pi-durable:c4de6e7f, which entered claude-virev1 at 16:40:00Z. No catalog copy lists a pi-durable tree, so d7 mapped it to no box, while pi-pool's
// state.json gives its address, 100.66.173.18, the Mac's in hosts.json, and the watch read the Mac offline from 16:37:30Z to 18:11:30Z but
// for the 17:15:30Z line. These are its pi-pool.log lines from that day, with the passer's last refusal and entry.
const TREE = "pi-durable:4f9dad47-ee36-446b-a689-7611335e0354";
const PASSER = "pi-durable:c4de6e7f-4a36-48bc-9d06-3f98d24fc8e7";
const RUN_1128 = Date.parse("2026-11-28T18:12:00Z");
const line = (fields: Record<string, unknown>): string => JSON.stringify({ provider: "anthropic", ...fields });
const refusal = (ts: string, at: number, account: string, slot: number, room: string[]) =>
  line({ ts: `2026-11-28T${ts}`, event: "parked", session: TREE, at, account, slot_at: slot, since: 1795865405.4, priority: "normal", room });
const wait = (ts: string, account: string, slot: string, vend: string | null) =>
  line({ ts: `2026-11-28T${ts}`, event: "wait", session: TREE, account, slot_at: `2026-11-28T${slot}`, priority: "normal", vend, left: "budget_overrun" });
const pool1128 = [
  refusal("16:34:51", 1795883691.8, "claude-virev1@slack.green", 1795883760, ["claude-virev1@slack.green"]),
  wait("16:34:51", "claude-virev1@slack.green", "16:36:00", null),
  line({ ts: "2026-11-28T16:39:32", event: "parked", session: PASSER, at: 1795883972.6, account: "claude-virev1@slack.green", slot_at: 1795884000, since: 1795865488.0,
    priority: "normal", room: ["claude-virev1@slack.green"] }),
  line({ ts: "2026-11-28T16:40:00", event: "unparked", session: PASSER, at: 1795884000.0, account: "claude-virev1@slack.green" }),
  line({ ts: "2026-11-28T16:40:00", event: "vend", session: PASSER, account: "claude-virev1@slack.green", source: "store", reason: "new" }),
  refusal("16:52:03", 1795884723.6, "claude-virev1@slack.green", 1795884840, ["claude-virev1@slack.green"]),
  wait("16:52:03", "claude-virev1@slack.green", "16:54:00", null),
  refusal("17:08:54", 1795885734.3, "claude16@slack.green", 1795888950, []),
  wait("17:08:54", "claude16@slack.green", "18:02:30", "claude-virev1@slack.green"),
  line({ ts: "2026-11-28T18:06:00", event: "unparked", session: TREE, at: 1795889160.7, account: "claude16@slack.green" }),
  line({ ts: "2026-11-28T18:06:00", event: "vend", session: TREE, account: "claude16@slack.green", source: "store", reason: "switch" }),
];
const watch1128 = (): WatchLine[] => {
  const out: WatchLine[] = [];
  for (let t = Date.parse("2026-11-28T16:30:30Z"); t <= Date.parse("2026-11-28T18:11:30Z"); t += 60_000) {
    const clock = new Date(t).toISOString().slice(11, 19);
    out.push({ ...watchLine(clock, !(clock < "16:37:30" || clock === "17:15:30")), at: new Date(t).toISOString() });
  }
  return out;
};
const state1128 = { sessions: { [TREE]: { uuid: TREE, host: "100.66.173.18" }, [PASSER]: { uuid: PASSER } } };
const boxes = [{ name: "us-metal02", address: "100.83.139.73" }, { name: "mac", address: "100.66.173.18" }];

test("a pi-durable tree takes its box from pi-pool's state, so the Mac's offline minutes leave its park", () => {
  const hosts = poolHosts(state1128, boxes);
  assert.deepEqual([...hosts], [[TREE, "mac"]]);
  const before = readSmoothness(pool1128, new Set(), RUN_1128 - 30 * 60_000, RUN_1128, treeOffline(watch1128(), new Map()));
  assert.equal(before.overtaken.find(park => park.session === TREE)?.minutes, 55.5);
  const smooth = readSmoothness(pool1128, new Set(), RUN_1128 - 30 * 60_000, RUN_1128, treeOffline(watch1128(), hosts));
  const park = smooth.overtaken.find(entry => entry.session === TREE);
  assert.ok(park && park.minutes < 10, JSON.stringify(park));
  assert.equal(park?.offline, 85);
  const { metrics, flagged } = measure({ now: RUN_1128, watch: [], log: { holds: [] }, chats: [], smooth });
  assert.equal(metrics.parked_overtaken_over_10min, 0);
  assert.match(flagged?.find(slice => slice.kind === "smoothness")?.excerpt ?? "", /Left out as their box read offline: 4f9dad47 85 min\./);
});

test("pi-pool's state with no address, or an address no box has, maps no tree", () => {
  assert.equal(poolHosts({ sessions: { [TREE]: { host: "100.1.2.3" }, [PASSER]: {} } }, boxes).size, 0);
  assert.equal(poolHosts(null, boxes).size, 0);
});
