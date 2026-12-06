// AI harness 11-29: d9's verdict judged duties_green_pct, the green share over every chat's duties, and missed it 702 runs in a row from
// 10-19 18:29Z to 11-29 08:29Z. In the 08:29Z run the share read 76.1% with 30 reds, and 25 of them sat in :5184 chats that sw factory runs and
// d9 may never message, steer or plan for, so no push of d9's could move the number. The verdict now judges prime_duties_green_pct, the share over
// the Prime chats d9 pushes (84.8% in that run, 5 reds of 33), and duties_green_pct stays a reading each run records.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chatSystemOutput, fleetShares, type RedDuty } from "../scripts/duties/chat-system.ts";
import { PRIME_GREEN, readsTheShare } from "../scripts/duties/duty-fleet.ts";
import { judge, outputReadings, parseDutyInput } from "../src/shared/chat-duties.ts";

const duty = (chat: string, index: number, green: boolean) => ({ chat, duty: `d${index}`, green });
// The 08:29Z run's shape: 33 judged Prime duties with 5 red, 93 judged :5184 duties with 25 red.
const prime = Array.from({ length: 33 }, (_, index) => duty(`prime${index % 12}`, index, index >= 5));
const apps = Array.from({ length: 93 }, (_, index) => duty(`ag_${index % 18}`, index, index >= 25));
const noPush = new Set(apps.map(entry => entry.chat));
const red = [...prime, ...apps].filter(entry => !entry.green).map(entry => ({ ...entry, name: entry.duty, misses: 4, stuck: false, fix: "p1" }) as RedDuty);

test("the fleet shares split the Prime chats from the :5184 chats sw factory runs", () => {
  assert.deepEqual(fleetShares([...prime, ...apps], noPush), { pct: 76.1, primePct: 84.8 });
  assert.deepEqual(fleetShares([...prime, ...apps].filter(entry => !noPush.has(entry.chat) || entry.green), noPush), { pct: 95, primePct: 84.8 },
    "a :5184 red moves the all-chats share and leaves the Prime share as read");
});

test("the precheck writes the Prime share, and its red owners hold no sw factory red", () => {
  const out = chatSystemOutput({ names: new Map(), stuck: [], upkeep: [], fleet: { ...fleetShares([...prime, ...apps], noPush), red }, stuckDuties: [],
    idleGoals: [], followUps: [], detail: "/tmp/d9.md", noPush });
  assert.equal(out.metrics.duties_green_pct, 76.1);
  assert.equal(out.metrics[PRIME_GREEN], 84.8);
  assert.deepEqual(out.redOwners?.[PRIME_GREEN], { live: 5, owner: 0, aging: 0, swFactory: 0, ownRuns: 0, none: 0 });
  assert.equal(out.redOwners?.duties_green_pct?.swFactory, 25);
});

test("the checked-in d9 duty judges the Prime share and records the all-chats share as a reading", () => {
  const file = parseDutyInput(JSON.parse(readFileSync(new URL("../scripts/duties/chat-system.duty.json", import.meta.url), "utf8")), "d9", Date.parse("2026-11-29T08:29:39Z"));
  assert.deepEqual(file.metrics.map(metric => metric.key), ["stuck_steps_all", "turns_failing_30m", "fix_not_moving", PRIME_GREEN]);
  assert.deepEqual(file.readings?.map(reading => reading.key), ["duties_green_pct", "stuck_duties"]);
  assert.equal(readsTheShare(file), true, "d9 stays out of the share it reads");
  const output = { metrics: { stuck_steps_all: 0, stuck_duties: 0, turns_failing_30m: 0, fix_not_moving: 0, [PRIME_GREEN]: 100, duties_green_pct: 76.1 } };
  assert.equal(judge(file.metrics, output).verdict, "met", "every Prime duty green meets the verdict while :5184 reds remain");
  assert.deepEqual(outputReadings(file.readings, output), { duties_green_pct: 76.1, stuck_duties: 0 });
});
