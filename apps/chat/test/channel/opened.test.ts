import { test } from "node:test";
import assert from "node:assert/strict";

const { noteOpened, openedRooms, OPENED_FOR_MS, pickAhead, restoreOpened } = await import("../../web/src/lib/api/opened.ts");

const DAY = 24 * 3_600_000;
const rows = Array.from({ length: 44 }, (_, i) => ({ id: `ch_${String(i).padStart(2, "0")}`, unread: 0 }));

test("a page whose week of opens names N rooms reads ahead those N first, then the unread and starred ones, and the rows it showed, not every sidebar room", () => {
  const now = 100 * DAY;
  restoreOpened([
    { cache: "opened", key: "ch_05", at: now - 2 * DAY, value: true },
    { cache: "opened", key: "ch_09", at: now - 3_600_000, value: true },
    { cache: "opened", key: "6fad56ba-ba2b-466e-861c-5353feccb5c3", at: now - DAY, value: true },
    { cache: "opened", key: "ch_30", at: now - OPENED_FOR_MS - 1, value: true },
    { cache: "timeline", key: "ch_31", at: now, value: {} },
  ], now);
  const opened = openedRooms(now);
  assert.deepEqual(opened, ["ch_09", "6fad56ba-ba2b-466e-861c-5353feccb5c3", "ch_05"], "the newest open first, an open older than a week dropped");

  const sidebar = rows.map(row => (row.id === "ch_20" ? { ...row, unread: 2 } : row.id === "ch_30" ? { ...row, unreadFrom: "p4" } : row.id === "ch_40" ? { ...row, starred: true as const } : row));
  const picked = pickAhead(sidebar, opened, new Set(["ch_00", "ch_01", "ch_09"]), 60);
  assert.deepEqual(picked, ["ch_09", "6fad56ba-ba2b-466e-861c-5353feccb5c3", "ch_05", "ch_20", "ch_30", "ch_40", "ch_00", "ch_01"]);
  assert.ok(picked.length < sidebar.length / 4, `${picked.length} of ${sidebar.length} sidebar rooms`);
  assert.deepEqual(pickAhead(sidebar, opened, new Set(), 2), ["ch_09", "6fad56ba-ba2b-466e-861c-5353feccb5c3"], "at most the limit, the opened first");
});

test("a first open adds its room to the week's opens, and a second open within the week only moves it to the front", () => {
  const now = 200 * DAY;
  assert.equal(noteOpened("dm_vent", now), true);
  assert.equal(noteOpened("ch_12", now + 1000), true);
  assert.equal(noteOpened("dm_vent", now + 2000), false);
  assert.deepEqual(openedRooms(now + 3000).slice(0, 2), ["dm_vent", "ch_12"]);
  assert.equal(noteOpened("ch_12", now + OPENED_FOR_MS + 2000), true, "an open over a week after the last one is a first open again");
});
