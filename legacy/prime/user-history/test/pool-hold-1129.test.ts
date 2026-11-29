// Guards d7's queue_holds_30 2 at 19:06Z on 11-29. pi-durable:72ba1ed2, a high Fable 5.2 tree, parked from 17:55Z to 18:53:28Z, and all
// 2,036 of its parked lines had room [], while trees 1eb938ae, 412db11a and 81cfb175 entered claude16@slack.green from 17:59Z to 18:02Z.
// claude16's Fable window read 100%, so only an Opus tree could enter it, and d7 read 72ba1ed2 as passed for 55.9 min. The chat head
// 01a19f38, of tree 72ba1ed2, queued at 19:01:50Z and started after 102.8 s, while its tree held 30 working runs, the owner's
// tree_working_max, and pi-pool's admit pass skipped it as it should; d7 read it as a head passed by a job run. The fixture is pi-pool.log's
// lines d7 reads from 17:30Z to 19:06:23Z, from the 8 MB tail that run read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { HEAD_WAIT_S, HOLD_MS, poolTreeMax, readSmoothness } from "../scripts/duties/whole-system.ts";

const RUN = Date.parse("2026-11-29T19:06:23.388Z");
const FROM = RUN - 30 * 60_000;
const pool = gunzipSync(readFileSync(new URL("./fixtures/pool-smooth-1129-1906.jsonl.gz", import.meta.url))).toString().split("\n").filter(Boolean);

test("the 19:06Z replay reads no head passed by a job run and no park passed over 10 min", () => {
  const smooth = readSmoothness(pool, new Set(), FROM, RUN, undefined, 30);
  const head = smooth.headWaits.find(run => run.session.startsWith("01a19f38") && run.waitedS > HEAD_WAIT_S);
  assert.equal(head?.waitedS, 102.8);
  assert.equal(head?.passed, false);
  assert.deepEqual(smooth.headWaits.filter(run => run.waitedS > HEAD_WAIT_S && run.passed), []);
  const park = smooth.overtaken.find(entry => entry.session.startsWith("pi-durable:72ba1ed2"));
  assert.equal(park?.minutes, 0);
  assert.deepEqual(smooth.overtaken.filter(entry => entry.minutes * 60_000 > HOLD_MS), []);
});

test("with no tree_working_max read, the head held by its own tree keeps the old reading", () => {
  const head = readSmoothness(pool, new Set(), FROM, RUN).headWaits.find(run => run.session.startsWith("01a19f38") && run.waitedS > HEAD_WAIT_S);
  assert.equal(head?.passed, true);
});

const T0 = Date.parse("2026-11-29T17:00:00Z") / 1000;
const parked = (session: string, at: number, since: number, room?: string[]): string =>
  JSON.stringify({ ts: new Date((T0 + at) * 1000).toISOString().slice(0, 19), event: "parked", provider: "anthropic", session, at: T0 + at,
    account: "claude-virev3@slack.green", slot_at: T0 + at + 3600, since: T0 + since, priority: "high", ...room ? { room } : {} });
const unparked = (session: string, at: number, account: string): string =>
  JSON.stringify({ ts: new Date((T0 + at) * 1000).toISOString().slice(0, 19), event: "unparked", provider: "anthropic", session, at: T0 + at, account });
const PARK = "01a00001-0000-7000-8000-000000000001", LATER = "01a00002-0000-7000-8000-000000000002";
const parkLines = (room: string[] | undefined, entered: string): string[] => [
  parked(PARK, 0, 0, room), parked(LATER, 60, 60), parked(PARK, 120, 0, room), unparked(LATER, 180, entered), parked(PARK, 1500, 0, room),
  unparked(PARK, 1800, "claude-virev1@slack.green"),
];
const minutes = (lines: string[]): number | undefined =>
  readSmoothness(lines, new Set(), (T0 + 1700) * 1000, (T0 + 1900) * 1000).overtaken.find(entry => entry.session === PARK)?.minutes;

test("a later tree passed a park only when it entered an account in the park's room", () => {
  assert.equal(minutes(parkLines([], "claude16@slack.green")), 0);
  assert.equal(minutes(parkLines(["claude-virev1@slack.green"], "claude16@slack.green")), 0);
  assert.equal(minutes(parkLines(["claude16@slack.green"], "claude16@slack.green")), 27);
  // The parked lines wait for claude-virev3's cell, so a later tree that entered claude-virev3 took a cell the park could use.
  assert.equal(minutes(parkLines([], "claude-virev3@slack.green")), 27);
});

test("a parked line with no room field keeps the old reading", () => {
  assert.equal(minutes(parkLines(undefined, "claude16@slack.green")), 27);
});

const HEAD = "01a19f38-03ee-767c-abb6-d902a448eab1", TREE = "pi-durable:72ba1ed2-e04e-4284-a4da-3547edb6a3d9", OTHER = "pi-durable:0b000000-0000-4000-8000-000000000000";
const ts = (at: number): string => new Date((T0 + at) * 1000).toISOString().slice(0, 19);
const headLines = (jobs: number): string[] => [
  ...Array.from({ length: jobs }, (_, i) => JSON.stringify({ ts: ts(i), event: "turn_admitted", session: `01a0job${String(i).padStart(2, "0")}-0000-7000-8000-000000000000`, tree: TREE, kind: "slot", waited_s: 0 })),
  JSON.stringify({ ts: ts(100), event: "turn_queued", session: HEAD, tree: TREE, working: jobs, queued: 1, lead: true }),
  JSON.stringify({ ts: ts(120), event: "turn_admitted", session: "01a0other-0000-7000-8000-000000000000", tree: OTHER, kind: "slot", waited_s: 0 }),
  JSON.stringify({ ts: ts(150), event: "turn_released", session: "01a0job00-0000-7000-8000-000000000000", kind: "slot", held_s: 150 }),
  JSON.stringify({ ts: ts(150), event: "turn_admitted", session: HEAD, tree: TREE, kind: "slot", waited_s: 50, lead_s: 50 }),
];
const passed = (jobs: number): boolean | undefined =>
  readSmoothness(headLines(jobs), new Set(), (T0 + 60) * 1000, (T0 + 200) * 1000, undefined, 30).headWaits.find(run => run.session === HEAD)?.passed;

test("a job run that starts while the head's own tree holds tree_working_max runs does not pass the head", () => {
  assert.equal(passed(30), false);
  assert.equal(passed(29), true);
});

test("d7 reads tree_working_max from pi-pool's config.json", () => {
  assert.equal(poolTreeMax({ working_max: 60, tree_working_max: 30 }), 30);
  assert.equal(poolTreeMax({ working_max: 60 }), undefined);
  assert.equal(poolTreeMax(null), undefined);
});
