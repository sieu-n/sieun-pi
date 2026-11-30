/**
 * The search filter state (web/src/pages/search/filters.ts) that the chips, the typed operators and the results page's address share.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Hit } from "../../web/src/pages/search/hit-view.ts";
import {
  dateLabel, dateRanges, filterParams, filterQuery, hasFilters, hitPlace, MENU_PLACES, NO_FILTERS, passes, PLACES, readFilters, ROW_PLACES, searchPlaces, toggleFrom, togglePlace,
  withoutLast, withoutMenuPlaces, type Filters,
} from "../../web/src/pages/search/filters.ts";

test("From and the places are multi-select, kept in the bar's order: Channels and DMs in the row, Solo, Jobs and Tool calls in the menu", () => {
  let filters = toggleFrom(toggleFrom(NO_FILTERS, "owner"), "ag_vent");
  assert.deepEqual(filters.from, ["owner", "ag_vent"]);
  assert.deepEqual(toggleFrom(filters, "owner").from, ["ag_vent"]);
  filters = togglePlace(togglePlace(filters, "jobs"), "channels");
  assert.deepEqual(filters.place, ["channels", "jobs"]);
  assert.deepEqual(togglePlace(filters, "jobs").place, ["channels"]);
  const all = PLACES.reduce((next, place) => togglePlace(next, place.id), NO_FILTERS);
  assert.deepEqual(all.place, ["channels", "dms", "solo", "jobs", "tools"]);
  assert.deepEqual(ROW_PLACES.map(place => place.label), ["Channels", "DMs"]);
  assert.deepEqual(MENU_PLACES.map(place => place.label), ["Solo", "Jobs", "Tool calls"]);
  assert.deepEqual(withoutMenuPlaces(all).place, ["channels", "dms"], "the x on the menu's chip");
  assert.equal(hasFilters(NO_FILTERS), false);
  assert.equal(hasFilters(filters), true);
});

test("a search looks in the lit places, in one conversation whole when In names it, and in channels and DMs otherwise", () => {
  // Owner, #sw-factory-build p284: "i usually only want to search from either DM or Channel".
  assert.deepEqual(searchPlaces(NO_FILTERS), ["channels", "dms"]);
  assert.deepEqual(searchPlaces({ ...NO_FILTERS, from: ["owner"] }), ["channels", "dms"]);
  assert.deepEqual(searchPlaces({ ...NO_FILTERS, in: "t:4" }), [], "a job opened with Search in this conversation");
  assert.deepEqual(searchPlaces({ ...NO_FILTERS, place: ["tools"] }), ["tools"]);
  assert.deepEqual(searchPlaces({ ...NO_FILTERS, place: ["channels"], in: "ch_cut" }), ["channels"]);
  // The request carries the scope; the address and "is anything lit" carry only what he lit.
  assert.deepEqual(filterQuery(NO_FILTERS), { place: ["channels", "dms"] });
  assert.deepEqual(filterQuery({ ...NO_FILTERS, in: "t:4" }), { in: "t:4" });
  assert.deepEqual(filterQuery({ ...NO_FILTERS, place: ["dms", "tools"], from: ["owner"] }), { from: ["owner"], place: ["dms", "tools"] });
  assert.deepEqual(filterParams(NO_FILTERS), {});
  assert.equal(hasFilters(NO_FILTERS), false);
});

test("each hit sits in the one place the server files it under, a reply in its room's", () => {
  const hit = (over: Partial<Hit>) => ({ where: "root", kind: "post", conversation: { id: "c", kind: "channel", name: "c" }, ...over }) as Hit;
  assert.equal(hitPlace(hit({})), "channels");
  assert.equal(hitPlace(hit({ where: "thread" })), "channels");
  assert.equal(hitPlace(hit({ conversation: { id: "dm_vent", kind: "dm", name: "Vent" } })), "dms");
  assert.equal(hitPlace(hit({ where: "thread", conversation: { id: "dm_vent", kind: "dm", name: "Vent" } })), "dms");
  assert.equal(hitPlace(hit({ conversation: { id: "so_1", kind: "solo", name: "Relay" } })), "solo");
  assert.equal(hitPlace(hit({ where: "thread", conversation: { id: "so_1", kind: "solo", name: "Relay" } })), "solo");
  assert.equal(hitPlace(hit({ kind: "message", conversation: { id: "t:1", kind: "solo", name: "chat" } })), "solo");
  assert.equal(hitPlace(hit({ where: "tool", kind: "turn", conversation: { id: "t:4", kind: "job", name: "job" } })), "jobs");
  assert.equal(hitPlace(hit({ where: "tool", kind: "tool", conversation: { id: "t:1", kind: "solo", name: "chat" } })), "tools");
});

test("the page's own rows pass by the places the request asks for", () => {
  const hit = (over: Partial<Hit>) => ({ where: "root", kind: "post", at: 1, author: { id: "owner", name: "You", kind: "owner" }, conversation: { id: "c", kind: "channel", name: "c" }, ...over }) as Hit;
  const reply = hit({ where: "thread" });
  const tool = hit({ where: "tool", kind: "tool", conversation: { id: "t:4", kind: "job", name: "job" } });
  assert.deepEqual([reply, tool].map(one => passes(one, NO_FILTERS)), [true, false], "channels and DMs with nothing lit");
  assert.deepEqual([reply, tool].map(one => passes(one, { ...NO_FILTERS, place: ["tools"] })), [false, true]);
  assert.deepEqual([reply, tool].map(one => passes(one, { ...NO_FILTERS, in: "t:4" })), [false, true], "one conversation whole");
});

test("the address holds the filters as comma lists and reads back the same filters", () => {
  const filters: Filters = { from: ["owner", "ag_vent"], place: ["channels", "jobs"], in: "ch_cut", after: "2026-11-01", before: "2026-11-20", has: ["link", "saved"] };
  const params = filterParams(filters);
  assert.deepEqual(params, { from: "owner,ag_vent", place: "channels,jobs", in: "ch_cut", after: "2026-11-01", before: "2026-11-20", has: "link,saved" });
  assert.deepEqual(readFilters(params), filters);
  assert.deepEqual(readFilters({ place: "jobs,nowhere,channels", after: "yesterday", from: "a,,a", has: "saved,file,link" }), { from: ["a"], place: ["channels", "jobs"], has: ["link", "saved"] });
  assert.deepEqual(readFilters({ place: "threads,dms" }).place, ["dms"], "an address or a stored recent search that names the server's threads place drops it");
  assert.deepEqual(filterParams(NO_FILTERS), {});
});

test("Backspace takes back the rightmost filter first: the menu's places, Has, Date, In, the last person in From, then the last lit pill", () => {
  let filters: Filters = { from: ["owner", "ag_vent"], place: ["channels", "dms", "jobs", "tools"], in: "c1", after: "2026-11-01", has: ["link"] };
  const steps: string[] = [];
  while (hasFilters(filters)) {
    filters = withoutLast(filters);
    steps.push(JSON.stringify(filterParams(filters)));
  }
  assert.deepEqual(steps, [
    '{"from":"owner,ag_vent","place":"channels,dms,jobs","in":"c1","after":"2026-11-01","has":"link"}',
    '{"from":"owner,ag_vent","place":"channels,dms","in":"c1","after":"2026-11-01","has":"link"}',
    '{"from":"owner,ag_vent","place":"channels,dms","in":"c1","after":"2026-11-01"}',
    '{"from":"owner,ag_vent","place":"channels,dms","in":"c1"}',
    '{"from":"owner,ag_vent","place":"channels,dms"}',
    '{"from":"owner","place":"channels,dms"}',
    '{"place":"channels,dms"}',
    '{"place":"channels"}',
    "{}",
  ]);
});

test("the Date chip names a preset or the days of a custom range", () => {
  const now = new Date(2026, 10, 20, 15);
  assert.equal(dateRanges(now).find(range => range.id === "7d")!.after, "2026-11-14");
  assert.equal(dateLabel({ after: "2026-11-14" }, now), "Last 7 days");
  assert.equal(dateLabel({ after: "2026-11-19", before: "2026-11-20" }, now), "Yesterday");
  assert.equal(dateLabel({ after: "2026-11-01", before: "2026-11-05" }, now), "Nov 1 to Nov 5");
  assert.equal(dateLabel({ after: "2025-12-30" }, now), "On or after Dec 30, 2025");
  assert.equal(dateLabel({ before: "2026-11-05" }, now), "Before Nov 5");
  assert.equal(dateLabel({}, now), undefined);
});
