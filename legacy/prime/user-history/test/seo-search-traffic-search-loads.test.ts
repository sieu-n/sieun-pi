// Guards the 11-25 site-wide drop: Google-referred loads fell from about 250 a day to 51 from 21:00 KST, and d1's runs of 11-26 and 11-27 read
// nothing wrong, since every Search Console read trails 2 to 3 days.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readSearchLoads, seoulYesterday, visitsOutput } from "../scripts/duties/seo-search-visits.ts";

const counts = [175, 205, 247, 281, 288, 267, 1063, 1036, 239, 277, 309, 304, 92, 47];
const days = counts.map((search, i) => ({ day: `2026-11-${String(14 + i).padStart(2, "0")}`, search, google: search - 20 }));
const NOW = Date.parse("2026-11-29T00:00:00Z");

test("search_loads_share reads yesterday's Seoul-day search-referred loads against the median of the 14 days before, and misses on the 11-28 drop", async () => {
  assert.equal(seoulYesterday(NOW), "2026-11-28");
  assert.equal(seoulYesterday(Date.parse("2026-11-28T14:59:00Z")), "2026-11-27");
  let sql = "";
  const read = await readSearchLoads(async query => {
    sql = String(query.rawSql);
    return [{ schema: { fields: [{ name: "day" }, { name: "search" }, { name: "google" }] },
      data: { values: [[...days.map(row => row.day), "2026-11-28"], [...counts, 56], [...days.map(row => row.google), 21]] } }];
  }, NOW);
  assert.match(sql, /toDateTime\('2026-11-14 00:00:00', 'Asia\/Seoul'\) AND hour < toDateTime\('2026-11-29 00:00:00', 'Asia\/Seoul'\)/);
  assert.match(sql, /SETTINGS max_threads = 2, log_comment = /);
  const output = visitsOutput({ searchLoads: read }, NOW);
  assert.equal(output.metrics.search_loads_share, 0.21);
  assert.equal(output.n.search_loads_share, counts.reduce((a, b) => a + b, 56));
  assert.match(output.flagged!.find(slice => slice.kind === "search_loads")!.excerpt, /2026-11-28 \(Seoul\): 56 \(Google 21, other engines 35\), 0.21 of the median 272/);
});

test("search_loads_share counts a base day with no row as 0 and reads unmeasured when the base median is 0", () => {
  const gappy = visitsOutput({ searchLoads: { day: "2026-11-28", days: [{ day: "2026-11-27", search: 100, google: 90 }, { day: "2026-11-28", search: 40, google: 40 }] } }, NOW);
  assert.equal(gappy.metrics.search_loads_share, -999_999);
  assert.ok(gappy.flagged!.some(slice => slice.kind === "source_error" && /^Search-referred page loads .* no search-referred page load at all over 2026-11-14\.\.2026-11-27/.test(slice.excerpt)));
  assert.equal(visitsOutput({ searchLoads: { error: "Grafana HTTP 502" } }, NOW).metrics.search_loads_share, -999_999);
});
