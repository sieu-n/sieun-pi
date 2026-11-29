import assert from "node:assert/strict";
import { test } from "node:test";
import {
  due, gapMs, isDuty, isDutyRun, morningTime, nextDutyId, nextRun, nextRunAt, parseDutyInput, parseDutyRecords, parseLights, parseSchedule, upsertDuty, worst,
  type Duty, type Light,
} from "../../web/src/lib/api/shared/duty.ts";

const kst = (text: string): number => Date.parse(`${text}+09:00`);
const light = (color: Light["color"], label = "api p90 ms"): Light => ({ label, value: 1, color });
const duty = (patch: Partial<Duty> = {}): Duty => ({
  id: "d1", name: "Relay uptime", text: "Keep the relay up.", schedule: { kind: "daily", at: "06:30" }, status: "active",
  createdAt: kst("2026-11-29T12:00:00"), updatedAt: kst("2026-11-29T12:00:00"), runCount: 0, ...patch,
});

test("the card's colour is the worst light, and null with no lights", () => {
  assert.equal(worst([]), null);
  assert.equal(worst([light("green"), light("green")]), "green");
  assert.equal(worst([light("green"), light("amber")]), "amber");
  assert.equal(worst([light("amber"), light("red"), light("green")]), "red");
});

test("a helper's lights are read from its output, and a bad light names what is wrong", () => {
  const output = { lights: [{ label: " slowest api p90 ms ", value: 1305, target: "at most 1000", color: "red" }, { label: "state", value: "up", color: "green" }], n: 12 };
  assert.deepEqual(parseLights(output), [{ label: "slowest api p90 ms", value: 1305, target: "at most 1000", color: "red" }, { label: "state", value: "up", color: "green" }]);
  assert.deepEqual(parseLights({ lights: [] }), []);
  assert.throws(() => parseLights({ metrics: { a: 1 } }), /no lights list/);
  assert.throws(() => parseLights({ lights: [{ value: 1, color: "red" }] }), /lights\[0\] has no label/);
  assert.throws(() => parseLights({ lights: [{ label: "a", value: null, color: "red" }] }), /lights\[0\] \(a\): value/);
  assert.throws(() => parseLights({ lights: [{ label: "a", value: 1, target: 5, color: "red" }] }), /target is the target in words/);
  assert.throws(() => parseLights({ lights: [light("green"), { label: "b", value: 1, color: "yellow" }] }), /lights\[1\] \(b\): color is red, amber or green/);
});

test("a daily duty runs next when his clock reads its time, and an every duty its minutes after the last run", () => {
  const daily = { kind: "daily", at: "06:30" } as const;
  assert.equal(nextRun(daily, kst("2026-11-30T05:00:00")), kst("2026-11-30T06:30:00"));
  assert.equal(nextRun(daily, kst("2026-11-30T06:30:00")), kst("2026-12-01T06:30:00"));
  assert.equal(nextRun(daily, kst("2026-11-30T23:59:00")), kst("2026-12-01T06:30:00"));
  assert.equal(nextRun({ kind: "every", minutes: 180 }, 1000), 1000 + 180 * 60_000);
  assert.equal(gapMs(daily), 86_400_000);
  assert.equal(gapMs({ kind: "every", minutes: 180 }), 180 * 60_000);
});

test("a duty is due from its next run on, counted from its last run or from when it was made, and never while paused", () => {
  const made = duty();
  assert.equal(nextRunAt(made), kst("2026-11-30T06:30:00"));
  assert.equal(due(made, kst("2026-11-30T06:29:59")), false);
  assert.equal(due(made, kst("2026-11-30T06:30:00")), true);
  const ran = duty({ lastRunAt: kst("2026-11-30T06:30:10") });
  assert.equal(due(ran, kst("2026-11-30T23:00:00")), false);
  assert.equal(due(ran, kst("2026-12-01T06:30:00")), true);
  const paused = duty({ status: "paused" });
  assert.equal(nextRunAt(paused), null);
  assert.equal(due(paused, kst("2026-12-05T00:00:00")), false);
});

test("a new duty's time is a free minute from 06:00 to 07:39, then the first free minute after it", () => {
  assert.equal(morningTime(new Set(), () => 0), "06:00");
  assert.equal(morningTime(new Set(), () => 0.999), "07:39");
  assert.equal(morningTime(new Set(["06:00", "06:01"]), () => 0), "06:02");
  const window = new Set(Array.from({ length: 100 }, (_, index) => `0${6 + Math.floor(index / 60)}:${String(index % 60).padStart(2, "0")}`));
  assert.equal(morningTime(window, () => 0.5), "07:40");
  assert.equal(morningTime(new Set([...window, "07:40"]), () => 0.5), "07:41");
});

test("a schedule is daily at HH:MM or every whole number of minutes", () => {
  assert.deepEqual(parseSchedule({ kind: "daily", at: "06:30" }), { kind: "daily", at: "06:30" });
  assert.deepEqual(parseSchedule({ kind: "every", minutes: 180 }), { kind: "every", minutes: 180 });
  for (const bad of [{ kind: "daily", at: "6:30" }, { kind: "daily", at: "24:00" }, { kind: "every", minutes: 0 }, { kind: "every", minutes: 1.5 }, { kind: "weekly" }, null, "daily"]) {
    assert.throws(() => parseSchedule(bad), /schedule:/);
  }
});

test("a set body is a name, a text, and when given a schedule and a helper", () => {
  assert.deepEqual(parseDutyInput({ name: " Relay uptime ", text: " Keep the relay up.\nHe would open #general. ", helper: " node relay.mjs " }),
    { name: "Relay uptime", text: "Keep the relay up.\nHe would open #general.", helper: "node relay.mjs" });
  assert.deepEqual(parseDutyInput({ id: "d2", name: "a", text: "b", schedule: { kind: "every", minutes: 60 }, helper: "  " }), { id: "d2", name: "a", text: "b", schedule: { kind: "every", minutes: 60 } });
  assert.throws(() => parseDutyInput({ text: "b" }), /name:/);
  assert.throws(() => parseDutyInput({ name: "a" }), /text:/);
  assert.throws(() => parseDutyInput({ name: "a", text: "b", helper: ["node", "x.mjs"] }), /helper: one shell command line/);
  assert.throws(() => parseDutyInput({ name: "a", text: "b", firingCall: "node verdict.mjs" }), /firingCall:.*<key>/);
  assert.throws(() => parseDutyInput({ name: "a", text: "b", metrics: [], onMiss: "fix it" }), /it has no metrics, onMiss/);
  assert.throws(() => parseDutyInput({ id: "relay", name: "a", text: "b" }), /id:/);
});

test("a set of a duty read from the API hands its run state back, which the parse drops", () => {
  const stored = duty({ helper: "node relay.mjs", lastRunAt: 5, runCount: 3 });
  assert.deepEqual(parseDutyInput(stored), { id: "d1", name: "Relay uptime", text: "Keep the relay up.", schedule: { kind: "daily", at: "06:30" }, helper: "node relay.mjs" });
});

test("a set adds a duty at the morning time, updates it by name and keeps its run state, and the same set twice changes nothing", () => {
  const duties: Duty[] = [];
  assert.equal(upsertDuty(duties, { name: "Relay uptime", text: "Keep the relay up.", helper: "node relay.mjs" }, 100, "06:12"), "added d1");
  assert.deepEqual(duties[0], { id: "d1", name: "Relay uptime", text: "Keep the relay up.", schedule: { kind: "daily", at: "06:12" }, helper: "node relay.mjs", status: "active", createdAt: 100, updatedAt: 100, runCount: 0 });
  duties[0]!.runCount = 4;
  duties[0]!.lastRunAt = 150;
  duties[0]!.status = "paused";
  assert.equal(upsertDuty(duties, { name: "Relay uptime", text: "Keep the relay up.", helper: "node relay.mjs" }, 200, "07:00"), "unchanged d1");
  assert.equal(duties[0]!.updatedAt, 100);
  assert.equal(upsertDuty(duties, { name: "Relay uptime", text: "Keep the relay and its posts up." }, 300, "07:00"), "updated d1");
  assert.deepEqual(duties[0], { id: "d1", name: "Relay uptime", text: "Keep the relay and its posts up.", schedule: { kind: "daily", at: "06:12" }, status: "paused", createdAt: 100, updatedAt: 300, runCount: 4, lastRunAt: 150 });
  assert.equal(upsertDuty(duties, { name: "Search freshness", text: "Search finds a new post.", schedule: { kind: "every", minutes: 180 } }, 400, "07:00", 6), "added d7");
  assert.deepEqual(duties[1]!.schedule, { kind: "every", minutes: 180 });
});

test("a set with an id renames that duty, and refuses a name another duty has or an id the board lacks", () => {
  const duties = [duty(), duty({ id: "d2", name: "Search freshness" })];
  assert.equal(upsertDuty(duties, { id: "d1", name: "Relay stays up", text: "Keep the relay up." }, 500, "07:00"), "updated d1");
  assert.equal(duties[0]!.name, "Relay stays up");
  assert.throws(() => upsertDuty(duties, { id: "d1", name: "Search freshness", text: "x" }, 600, "07:00"), /d2 already has the name "Search freshness"/);
  assert.throws(() => upsertDuty(duties, { id: "d9", name: "New", text: "x" }, 600, "07:00"), /No duty d9/);
  assert.equal(duties.length, 2);
});

test("a new duty's id is above every id the board has and ever gave", () => {
  assert.equal(nextDutyId([]), "d1");
  assert.equal(nextDutyId([{ id: "d2" }, { id: "d5" }]), "d6");
  assert.equal(nextDutyId([{ id: "d2" }], 9), "d10");
});

test("a stored duties file is read as this model's duties and runs, and one of another shape is refused", () => {
  const run = { at: 5, trigger: "schedule", ms: 12, lights: [light("red")], detail: "/tmp/d1.json", job: { id: "t1", name: "Relay uptime duty 261130-063000", submission: 1 } };
  const stored = { duties: [duty()], runs: { d1: [run, { at: 4, trigger: "hand", ms: 3, lights: [], error: "exit 1" }] }, checkIn: { everyMs: 1, pausedUntil: null, lastAt: null } };
  assert.deepEqual(parseDutyRecords(stored), { duties: stored.duties, runs: stored.runs });
  assert.deepEqual(parseDutyRecords({ duties: [] }), { duties: [], runs: {} });
  const old = { id: "d1", name: "Relay uptime", ownerWords: "keep it up", goal: "up", metrics: [], precheck: { command: ["node"], cwd: "/" }, onMiss: "fix", schedule: { kind: "daily", at: "06:30" }, status: "active", createdAt: 1, updatedAt: 1, runCount: 0 };
  assert.equal(isDuty(old), false);
  assert.throws(() => parseDutyRecords({ duties: [old], runs: {} }), /The duty d1 is no duty of this model/);
  const oldRun = { duty: "d1", at: 5, trigger: "push", ms: 1, verdict: "missed", metrics: {}, summary: "" };
  assert.equal(isDutyRun(oldRun), false);
  assert.throws(() => parseDutyRecords({ duties: [duty()], runs: { d1: [oldRun] } }), /The runs of d1 are no runs of this model/);
});
