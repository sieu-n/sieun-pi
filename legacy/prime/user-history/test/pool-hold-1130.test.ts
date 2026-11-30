// Guards d7's queue_holds_30 5 at 20:57Z on 11-30. 01a2291c, 01a2291e, 01a22caa, 01a22c4e and 01a22cc1 had no live model record, so pi-pool
// kept the Fable cap on them (registry.session_models), and their refusals from 19:46Z to 20:48Z read room []. Opus trees entered
// claude-virev14 and claude-virev5, whose Fable windows read 100%, at 19:50:04Z and 20:10:00Z, and d7 read the five as passed for 38.2 to
// 59.9 min, since their last refusal before each entry was over ROOM_FRESH_MS old. The fixture is the parked, unparked, vend, wait, limited,
// priority and cell_opened lines from 19:45Z to 20:57:04Z of the 8 MB pi-pool.log tail that run read.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { HOLD_MS, readSmoothness } from "../scripts/duties/whole-system.ts";

const RUN = Date.parse("2026-11-30T20:57:04.546Z");
const pool = gunzipSync(readFileSync(new URL("./fixtures/pool-smooth-1130-2057.jsonl.gz", import.meta.url))).toString().split("\n").filter(Boolean);

test("the 20:57Z replay reads no park passed over 10 min", () => {
  const smooth = readSmoothness(pool, new Set(), RUN - 30 * 60_000, RUN);
  for (const id of ["01a2291c", "01a2291e", "01a22caa", "01a22c4e", "01a22cc1"]) {
    assert.equal(smooth.overtaken.find(entry => entry.session.startsWith(id))?.minutes, 0, id);
  }
  assert.deepEqual(smooth.overtaken.filter(entry => entry.minutes * 60_000 > HOLD_MS), []);
});

const T0 = Date.parse("2026-11-30T19:00:00Z") / 1000;
const ts = (at: number): string => new Date((T0 + at) * 1000).toISOString().slice(0, 19);
const parked = (session: string, at: number, since: number, room: string[]): string =>
  JSON.stringify({ ts: ts(at), event: "parked", provider: "anthropic", session, at: T0 + at, account: "claude-virev7@slack.green",
    slot_at: T0 + 7200, since: T0 + since, priority: "low", room });
const unparked = (session: string, at: number, account: string): string =>
  JSON.stringify({ ts: ts(at), event: "unparked", provider: "anthropic", session, at: T0 + at, account });
const PARK = "01a00001-0000-7000-8000-000000000001", LATER = "01a00002-0000-7000-8000-000000000002";
const ENTERED = "claude-virev14@slack.green";
const minutes = (after: string[] | undefined): number | undefined => readSmoothness([
  parked(PARK, 0, 0, []), parked(LATER, 60, 60, [ENTERED]), unparked(LATER, 300, ENTERED),
  ...after ? [parked(PARK, 1500, 0, after)] : [], unparked(PARK, 1800, "claude-virev16@slack.green"),
], new Set(), (T0 + 1700) * 1000, (T0 + 1900) * 1000).overtaken.find(entry => entry.session === PARK)?.minutes;

test("an old refusal settles the room only when the park's next refusal leaves the account out too", () => {
  assert.equal(minutes([]), 0);
  assert.equal(minutes(["claude-virev16@slack.green"]), 0);
  assert.equal(minutes([ENTERED]), 25);
  assert.equal(minutes(undefined), 25);
});
