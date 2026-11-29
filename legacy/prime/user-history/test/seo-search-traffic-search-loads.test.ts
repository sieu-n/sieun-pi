// Guards the 11-25 site-wide drop: Google-referred loads fell from about 250 a day to 51 from 21:00 KST, and d1's runs of 11-26 and 11-27 read
// nothing wrong, since every Search Console read trails 2 to 3 days.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readSearchLoads, seoulYesterday, visitsOutput } from "../scripts/duties/seo-search-visits.ts";

const counts = [175, 205, 247, 281, 288, 267, 1063, 1036, 239, 277, 309, 304, 92, 47];
const days = counts.map((search, i) => ({ day: `2026-11-${String(14 + i).padStart(2, "0")}`, search, google: search - 20 }));
const NOW = Date.parse("2026-11-29T00:00:00Z");

test("the headline light reads yesterday's Seoul-day search-referred loads against half the usual day, and is red on the 11-28 drop", async () => {
  assert.equal(seoulYesterday(NOW), "2026-11-28");
  assert.equal(seoulYesterday(Date.parse("2026-11-28T14:59:00Z")), "2026-11-27");
  let sql = "";
  const read = await readSearchLoads(async query => {
    sql = String(query.rawSql);
    return [{ schema: { fields: [{ name: "day" }, { name: "search" }, { name: "google" }] },
      data: { values: [[...days.map(row => row.day), "2026-11-28"], [...counts, 56], [...days.map(row => row.google), 21]] } }];
  }, NOW);
  assert.match(sql, /toDateTime\('2026-08-30 00:00:00', 'Asia\/Seoul'\) AND hour < toDateTime\('2026-11-29 00:00:00', 'Asia\/Seoul'\)/);
  assert.match(sql, /SETTINGS max_threads = 2, log_comment = /);
  const output = visitsOutput({ searchLoads: read }, NOW);
  assert.equal(output.metrics.search_loads_share, 0.21);
  assert.equal(output.n.search_loads_share, counts.reduce((a, b) => a + b, 56));
  assert.match(output.flagged!.find(slice => slice.kind === "search_loads")!.excerpt, /2026-11-28 \(Seoul\): 56 \(Google 21, other engines 35\), 0.21 of the usual day 272, the highest 14-day median of the 90 days before \(2026-11-14\.\.2026-11-27\)/);
  assert.deepEqual(output.lights[0], { label: "page loads from search yesterday", value: "56 loads", target: "at least 136 loads", color: "red" });
});

// The loads of 11-26..11-29 were 92, 47, 56 and 88. Against the median of only the 14 days before, 10 more such days read on target.
test("a fall that lasts stays red, because the usual day is the highest 14-day median of the 90 days before", () => {
  const low = Array.from({ length: 10 }, (_, i) => ({ day: `2026-12-${String(1 + i).padStart(2, "0")}`, search: 80, google: 30 }));
  const output = visitsOutput({ searchLoads: { day: "2026-12-10", days: [...days, { day: "2026-11-28", search: 56, google: 21 }, { day: "2026-11-29", search: 88, google: 33 },
    { day: "2026-11-30", search: 80, google: 30 }, ...low] } }, Date.parse("2026-12-11T00:00:00Z"));
  assert.deepEqual(output.lights[0], { label: "page loads from search yesterday", value: "80 loads", target: "at least 136 loads", color: "red" });
  assert.equal(output.metrics.search_loads_share, 0.29);
});

test("search_loads_share counts a day with no row as 0, and its light is amber when no 14 days have a median above 0 or the read failed", () => {
  const gappy = visitsOutput({ searchLoads: { day: "2026-11-28", days: [{ day: "2026-11-27", search: 100, google: 90 }, { day: "2026-11-28", search: 40, google: 40 }] } }, NOW);
  assert.equal(gappy.metrics.search_loads_share, -999_999);
  assert.ok(gappy.flagged!.some(slice => slice.kind === "source_error" && /^Search-referred page loads .* no 14 days in the 90 before 2026-11-28 have a median above 0/.test(slice.excerpt)));
  const unmeasured = { label: "page loads from search yesterday", value: "not measured", target: "at least half the usual day", color: "amber" };
  assert.deepEqual(gappy.lights[0], unmeasured);
  const failed = visitsOutput({ searchLoads: { error: "Grafana HTTP 502" } }, NOW);
  assert.equal(failed.metrics.search_loads_share, -999_999);
  assert.deepEqual(failed.lights, [unmeasured, { label: "pages that lost their Google impressions", value: "not measured", target: "at most 0", color: "amber" }]);
});
