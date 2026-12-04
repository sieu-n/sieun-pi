/**
 * A duty run whose helper could not reach a box, a `host_away` row naming it, reruns once that box's link says hello after the run, once per
 * missed run. Until 12-05 sw factory's runner started no such rerun: devops guy's d12 runs at 08:08 KST, the owner's Mac slept at all 8 runs
 * from 11-28 to 12-04, and its Mac light read "not measured" for a week.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-host-back.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Duty, DutyRun, Light } from "../../web/src/lib/api/shared/duty.ts";
import { hostBackDue, type DutyFile } from "../../server/boards.ts";
import type { LinkState } from "../../server/host/relay-host.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";

const HOUR = 3_600_000;
let s: Running;
const now = Date.now();
const runsOf = (duty: string): DutyRun[] => s.app.boards.dutyFile(agents.vent).runs[duty] ?? [];
const AMBER: Light = { label: "Mac dev servers not answering", value: "not measured", color: "amber" };
const GREEN: Light = { label: "Mac dev servers not answering", value: 0, color: "green" };
const AWAY_ROW = { kind: "host_away", host: "mac", excerpt: "the Mac is offline on the tailnet, so its dev servers are not measured" };
const writes = (output: unknown): string => `node -e 'require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify(${JSON.stringify(output)}))'`;
/** A daily duty whose next slot is a day off, so only a rerun runs it in this test. */
const duty = (id: string, helper: string): Duty => ({
  id, name: `Duty ${id}`, text: `"keep the Mac's dev servers up" (owner)`, schedule: { kind: "every", minutes: 24 * 60 }, helper,
  status: "active", createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now - HOUR, runCount: 3,
});
const missed: DutyRun = { at: now - HOUR, trigger: "schedule", ms: 900, lights: [AMBER], away: "mac" };
let link: LinkState = { state: "away", since: now - 2 * HOUR };

before(async () => {
  s = await start();
  s.app.boards.boxLink = box => (box === "mac" ? link : undefined);
  await s.app.boards.saveDuties(agents.vent, {
    // d1's Mac is awake on the rerun; d2's Mac dark-wakes and reads away again; d3's last run reached its box.
    duties: [duty("d1", writes({ lights: [GREEN] })), duty("d2", writes({ lights: [AMBER], flagged: [AWAY_ROW] })), duty("d3", writes({ lights: [GREEN] }))],
    runs: { d1: [missed], d2: [missed], d3: [{ ...missed, away: undefined, lights: [GREEN] }] },
  } satisfies DutyFile);
});
after(async () => {
  await s.close();
});

test("hostBackDue names the missed run only when the box's link came up after it", () => {
  const older: DutyRun = { at: now - 3 * HOUR, trigger: "schedule", ms: 1, lights: [], away: "mac" };
  assert.equal(hostBackDue([missed, older], () => ({ state: "up", since: now })), missed.at);
  assert.equal(hostBackDue([older, missed], () => ({ state: "up", since: now })), missed.at, "the newest run counts, in any order");
  assert.equal(hostBackDue([missed], () => ({ state: "up", since: now - 2 * HOUR })), undefined, "a link up since before the run is the link that failed it");
  assert.equal(hostBackDue([missed], () => ({ state: "away", since: now })), undefined);
  assert.equal(hostBackDue([missed], () => undefined), undefined, "a box this server does not relay to");
  assert.equal(hostBackDue([{ ...missed, away: undefined }, older], () => ({ state: "up", since: now })), undefined, "a newer run reached the box");
  assert.equal(hostBackDue([], () => ({ state: "up", since: now })), undefined);
});

test("a run that could not reach the Mac records the box, and reruns once when the Mac's link comes back", async () => {
  await s.app.boards.tick(now);
  assert.equal(runsOf("d1").length, 1, "no rerun while the Mac is away");
  link = { state: "up", since: now - HOUR / 2 };
  await s.app.boards.tick(now);
  const [rerun, old] = await until(() => Promise.resolve(runsOf("d1")), runs => runs.length === 2 && runs[0]!.job !== undefined);
  assert.equal(old!.at, missed.at);
  assert.equal(rerun!.rerunOf, missed.at);
  assert.equal(rerun!.away, undefined);
  assert.deepEqual(rerun!.lights, [GREEN]);
  assert.equal(runsOf("d3").length, 1, "a run that reached its box gets no rerun");
  await s.app.boards.tick(now + 60_000);
  assert.equal(runsOf("d1").length, 2, "one rerun per missed run");
});

test("a rerun that finds the box away again records it with no job, and waits for the next time the link comes up", async () => {
  const [rerun] = await until(() => Promise.resolve(runsOf("d2")), runs => runs.length === 2);
  assert.equal(rerun!.rerunOf, missed.at);
  assert.equal(rerun!.away, "mac");
  assert.equal(rerun!.job, undefined);
  await s.app.boards.tick(now + 60_000);
  assert.equal(runsOf("d2").length, 2, "the link that came up before the rerun reruns it no second time");
  link = { state: "up", since: Date.now() + 1 };
  await s.app.boards.tick(now + 120_000);
  await until(() => Promise.resolve(runsOf("d2")), runs => runs.length === 3);
});
