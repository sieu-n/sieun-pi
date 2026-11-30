// AI harness 12-01 06:40 KST: d9 read stuck_duties 1 and prime_duties_green_pct 84.8%. The one stuck duty was metal-management's d1 "Box tools
// parity", whose tool_rows_off read 1 at 10:45Z on 11-30 (the box's claude 2.1.311 against the Mac's 2.1.332). The box was fixed and p290 closed,
// but every d1 run from 13:00Z ended in `verdict: error` with hostAway mac, since the Mac was off Tailscale and nothing could measure the row
// again. A red whose newest run waits on an offline box waits on that box, as a red of a chat that runs there does, and the Prime share's miss,
// whose five reds then all have an owner, asks for no new fix job.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatSystemOutput, followedReds, pushSettled, type RedDuty } from "../scripts/duties/chat-system.ts";
import { PRIME_GREEN } from "../scripts/duties/duty-fleet.ts";
import { awayRunHold, type PlanInputs, planCounts } from "../scripts/duties/whole-system.ts";
import { missLine } from "../src/chat-duty-job.ts";
import { judge, type DutyMetric, type DutyRunRecord } from "../src/shared/chat-duties.ts";
import { metricStreaks } from "../src/shared/duty-streak.ts";
import type { ChatBoard } from "../src/shared/types.ts";

const NOW = Date.parse("2026-11-30T21:40:54Z");
const METAL = "01a14d31-6ec0-7005-bbe8-c38b7ae73cfb";
const DESIGNER = "designer";
const HARNESS = "01a1164b-4a2d-742d-b27a-82f086ed0200";
const PROSPECT = "prospect";
const target = { target: 0, op: "<=" as const };
const run = (at: string, trigger: string, verdict: DutyRunRecord["verdict"], extra: Partial<DutyRunRecord> = {}): DutyRunRecord =>
  ({ duty: "d1", at: Date.parse(at), trigger, ms: 10_000, verdict, metrics: {}, summary: verdict, ...extra }) as DutyRunRecord;
const missed = (value: number) => ({ metrics: { tool_rows_off: { value, ...target, met: false } } });
const away = { hostAway: "mac", summary: "all 3 measured on target; not measured: the precheck gave no value for tool_rows_off (the Mac is offline on the tailnet)" };
// metal-management's d1 runs from 11-30 01:10Z to the d9 run, newest first, as its runs file holds them.
const runs: DutyRunRecord[] = [
  run("2026-11-30T01:10:40Z", "host-back", "missed", missed(2)),
  run("2026-11-30T03:11:04Z", "push", "skipped"),
  run("2026-11-30T05:17:00Z", "verify", "error", away),
  run("2026-11-30T10:45:10Z", "host-back", "missed", missed(1)),
  run("2026-11-30T13:00:25Z", "owner", "error", away),
  run("2026-11-30T13:03:25Z", "host-back", "error", away),
  run("2026-11-30T14:04:11Z", "verify", "error", away),
  run("2026-11-30T16:04:37Z", "push", "skipped"),
  run("2026-11-30T18:05:01Z", "push", "skipped"),
  run("2026-11-30T20:05:32Z", "push", "error", away),
  run("2026-11-30T20:48:15Z", "rerun", "error", { ...away, after: { at: Date.parse("2026-11-30T20:49:02Z"), verdict: "error", metrics: {}, summary: away.summary, hostAway: "mac" } }),
  run("2026-11-30T20:49:32Z", "push", "error", away),
].reverse();
const board = { v: 2, rev: 1, updatedAt: "2026-11-30T12:00:00Z", todos: [], plan: [] } as unknown as ChatBoard;
const inputs = (offline: string[], own: DutyRunRecord[] = runs): PlanInputs => ({ now: NOW, chats: [{ id: METAL, name: "metal-management", runs: own,
  everyMs: 86_400_000, paused: false, duties: [{ id: "d1", name: "Box tools parity" }] }], boards: new Map([[METAL, board]]), ownerActivity: new Map(),
  waking: new Set<string>(), poolWaiting: new Set<string>(), named: new Map(), hosts: new Map([[METAL, "us-metal02"]]), away: new Set(offline),
  holds: new Map(offline.map(host => [host, { host }])) }) as unknown as PlanInputs;

test("a red whose newest runs wait on an offline box is host-held, and counts as stuck once the box answers", () => {
  const held = planCounts(inputs(["mac"]));
  assert.deepEqual(held.redDuties, [], "stuck_duties leaves it out while the Mac is offline");
  assert.deepEqual(held.hostHeld.map(item => [item.chat.id, item.id, item.host, item.duty]), [[METAL, "d1", "mac", "Box tools parity"]]);
  const back = planCounts(inputs([]));
  assert.deepEqual(back.redDuties.map(duty => [duty.chat, duty.duty, duty.keys]), [[METAL, "d1", ["tool_rows_off"]]], "with the Mac back, nothing moves it");
  assert.deepEqual(back.hostHeld, []);
});

test("only a newest non-skipped run after the newest reading holds the red", () => {
  const holds = new Map([["mac", { host: "mac" }]]);
  assert.deepEqual(awayRunHold(runs, holds), { host: "mac" });
  const measuredLast = [run("2026-11-30T21:00:00Z", "push", "missed", missed(1)), ...runs];
  assert.equal(awayRunHold(measuredLast, holds), undefined, "a reading after the away runs is the duty's state now");
  const otherError = [run("2026-11-30T21:00:00Z", "push", "error", { summary: "precheck failed" }), ...runs];
  assert.equal(awayRunHold(otherError, holds), undefined, "an error that names no away box holds nothing");
  assert.equal(awayRunHold(runs, new Map()), undefined, "the box answers, so nothing holds the red");
  assert.equal(planCounts(inputs(["mac"], measuredLast)).redDuties.length, 1);
});

const red = (chat: string, duty: string, extra: Partial<RedDuty> = {}): RedDuty => ({ chat, duty, name: duty, green: false, misses: 3, stuck: false, ...extra });
// The run's five Prime reds: two wait on the Mac, three on the owner (d5 on his own sign-in, Prospect d1 and d5 on t44 and t46).
const primeReds: RedDuty[] = [
  red(DESIGNER, "d1"), red(METAL, "d1"), red(HARNESS, "d5", { held: "owner_fixes waits on the owner's sign-in" }),
  red(PROSPECT, "d1", { held: "p40 on t44" }), red(PROSPECT, "d5", { held: "p41 on t46" }),
];
const GREEN: DutyMetric = { key: PRIME_GREEN, label: "Duties green in the Prime chats", op: ">=", target: 100, unit: "%" };
const STUCK: DutyMetric = { key: "stuck_duties", label: "Red duties with no live fix job", op: "<=", target: 0 };

test("the replayed run reads stuck_duties 0 and asks for no new prime_duties_green_pct fix job", () => {
  const counted = planCounts(inputs(["mac"]));
  const hostHeld = [{ chat: DESIGNER, id: "d1", host: "mac", duty: "Demo sandbox works" },
    ...counted.hostHeld.map(item => ({ chat: item.chat.id, id: item.id, host: item.host, ...item.duty ? { duty: item.duty } : {} }))];
  const out = chatSystemOutput({ names: new Map([[METAL, "metal-management"], [DESIGNER, "designer bro"]]), stuck: [], upkeep: [],
    fleet: { pct: 65.7, primePct: 84.8, red: primeReds }, stuckDuties: counted.redDuties, idleGoals: [], followUps: [], detail: "/tmp/d9.md", hostHeld });
  assert.equal(out.metrics.stuck_duties, 0);
  assert.equal(out.metrics[PRIME_GREEN], 84.8, "a held red still counts red");
  assert.equal(out.redOwners?.[PRIME_GREEN]?.none, 0);
  assert.match(out.flagged!.find(slice => slice.kind === "host_held")!.excerpt, /^2 red duties wait on mac/);
  const judged = judge([GREEN, STUCK], out);
  const streak = metricStreaks([{ duty: "d9", at: NOW, trigger: "schedule", ms: 1, verdict: judged.verdict, metrics: judged.metrics, summary: judged.summary }])
    .find(entry => entry.key === PRIME_GREEN)!;
  assert.match(missLine("d9", streak, GREEN.label, GREEN.unit, NOW), /Start no job and add no plan step for it/);
});

test("a push about a duty held on an offline box needs no follow-up", () => {
  const hostHeld = [{ chat: METAL, id: "d1", host: "mac", duty: "Box tools parity" }];
  assert.deepEqual([...followedReds(primeReds, hostHeld, METAL)], []);
  assert.equal(pushSettled(board, ["d1"], followedReds(primeReds, hostHeld, METAL)), true);
  assert.deepEqual([...followedReds(primeReds, [], METAL)], ["d1"], "with the Mac back, the push waits on d1 again");
});
