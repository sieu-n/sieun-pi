/**
 * A duty card's schedule line (web/src/pages/board/schedule.ts). On 11-29 agent factory's weekly duty d9 read "Every 10080 min" on its
 * Duties tab and its board, beside a check-in line that read "every 3 hours".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduleLabel } from "../../web/src/pages/board/schedule.ts";

test("a duty's interval reads in its largest whole unit", () => {
  assert.equal(scheduleLabel({ kind: "every", minutes: 10080 }), "Every 7 days");
  assert.equal(scheduleLabel({ kind: "every", minutes: 180 }), "Every 3 hours");
  assert.equal(scheduleLabel({ kind: "every", minutes: 60 }), "Every hour");
  assert.equal(scheduleLabel({ kind: "every", minutes: 1440 }), "Daily");
});

test("an interval no larger unit divides stays in minutes, and a daily duty keeps its time", () => {
  assert.equal(scheduleLabel({ kind: "every", minutes: 30 }), "Every 30 min");
  assert.equal(scheduleLabel({ kind: "every", minutes: 90 }), "Every 90 min");
  assert.equal(scheduleLabel({ kind: "daily", at: "06:53" }), "Daily at 06:53");
});
