// Slack green guy (01a11b0b) on 12-02: its goal p177 "Trial users start paying" read 3.29 of 11.46%, last measured 11-27, and its one job "paid push
// 10-20" slept on a board.wake until 12-05 on p166 under it. A goal with no push step whose open steps all sleep on a wake counted as waiting
// however far off the wake was, so no check-in flagged p177 after 11-14. A goal behind its target that nobody read in the last day now waits only
// on a wake due within a day, and the check-in steers its owner with the gap.
import assert from "node:assert/strict";
import { test } from "node:test";
import { convergenceMisses, type BoardFindings } from "../src/chat-checkin.ts";
import { withWakes } from "../src/checkin-load.ts";
import { goalPushes } from "../src/checkin-goals.ts";
import { classifyBoard, type JobFact } from "../src/checkin-steps.ts";
import type { ChatBoard, PlanItem } from "../src/shared/types.ts";
import type { Wake } from "../src/wakes.ts";

const NOW = Date.parse("2026-12-02T05:00:00Z");
const HOUR = 60 * 60_000;
const SESSION = "01a154a2-1c90-7308-91b8-f7890af54836";

function board(measuredAt: string): ChatBoard {
  const p166: PlanItem = { id: "p166", text: "Signups who pay within 16 days in duty d1 reach 10%", status: "doing", job: "paid push 10-20", sessionId: SESSION, children: [] };
  const p177: PlanItem = { id: "p177", text: "Trial users start paying: 11.46% of trial users pay within 14 days after the trial ends", status: "doing", children: [p166],
    target: { metric: "trial users who pay within 14 days after the trial ends", target: 11.46, unit: "%", current: 3.29, measuredAt, source: "Supabase plus Stripe", cadence: "daily" } };
  return { v: 2, rev: 1, updatedAt: measuredAt, plan: [p177], todos: [] } as unknown as ChatBoard;
}

/** p177's push with its one job asleep on a time wake at `wakeAt`, the goal last measured at `measuredAt`. */
function p177(wakeAt: string, measuredAt = "2026-11-27T06:00:00Z") {
  const wakes: Wake[] = [{ session: SESSION, on: { kind: "time", at: Date.parse(wakeAt) }, note: "read the paid tests", since: NOW - 5 * 24 * HOUR }];
  const facts = withWakes([{ key: `thread:${SESSION}`, name: "paid push 10-20", state: "ended", activityAt: NOW - 5 * 24 * HOUR }], wakes, () => undefined);
  const b = board(measuredAt);
  const views = classifyBoard(b, facts, () => NOW - HOUR, new Set(["slack green guy"]), [], NOW, new Set());
  const { pushes } = goalPushes(b, views, undefined, 2 * HOUR, NOW);
  const findings: BoardFindings = { scope: [], gates: [], stalled: [], goals: pushes, blocked: [], done: [], loose: [], extra: [], underClosed: [], held: [],
    waitsMet: [], noProgress: null, stale: [], fold: [] };
  const { metrics, flagged } = convergenceMisses("chat", [], findings, {}, 2 * HOUR, NOW);
  return { facts, push: pushes.find(push => push.goal.id === "p177")!, metrics, flagged };
}

test("withWakes gives a sleeper the due time of its earliest time wake", () => {
  assert.equal(p177("2026-12-05T00:00:00Z").facts[0]!.wakeDue, Date.parse("2026-12-05T00:00:00Z"));
});

test("a goal behind its target, unread for 5 days, with its job asleep until 12-05 is steered with its gap", () => {
  const { push, metrics, flagged } = p177("2026-12-05T00:00:00Z");
  assert.equal(push.act, "steer");
  assert.equal(push.waits, undefined);
  assert.equal(push.owner?.name, "paid push 10-20");
  assert.equal(metrics.goals_off_pace, 1);
  assert.match(flagged.find(slice => slice.item === "p177")?.excerpt ?? "", /3\.29 of 11\.46%/);
});

test("the same goal waits when its job's wake is due within a day", () => {
  const { push, metrics } = p177("2026-12-02T20:00:00Z");
  assert.equal(push.act, "waiting");
  assert.match(push.waits ?? "", /paid push 10-20's board\.wake/);
  assert.equal(metrics.goals_off_pace, 0);
});

test("the same goal waits on a long wake when its number was read in the last day", () => {
  const { push } = p177("2026-12-05T00:00:00Z", "2026-12-02T03:00:00Z");
  assert.equal(push.act, "waiting");
});
