/**
 * The speed duty's Meilisearch busy minutes by hour (api-speed.ts indexBusy), and its flagged rows: over 20 min of an hour, or not measured.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/api-speed-index-busy.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apiSpeed, indexBusy, type MeiliTaskRow } from "../../scripts/duties/api-speed.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 15, 0) + minute * 60_000).toISOString();
const task = (batchUid: number, start: number, end: number, docs = 300): MeiliTaskRow =>
  ({ batchUid, type: "documentAdditionOrUpdate", startedAt: at(start), finishedAt: at(end), details: { receivedDocuments: docs } });

test("each batch counts once, and a batch across the hour splits its minutes between the two hours", () => {
  const from = Date.parse(at(-60));
  const busy = indexBusy([task(1, 10, 11), task(1, 10, 11), task(2, 59, 61), task(3, 70, 70.5, 1)], from, Date.parse(at(120)));
  assert.deepEqual(busy.hours, [
    { hour: "2026-12-04T15Z", busyMin: 2, docs: 900 },
    { hour: "2026-12-04T16Z", busyMin: 1.5, docs: 1 },
  ]);
});

test("the duty flags an hour Meilisearch indexed over 10 min, and a failed read as not measured, with no light", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-speed-index-"));
  try {
    const now = Date.parse(at(120));
    const tasks = Array.from({ length: 50 }, (_, i) => task(i, i, i + 0.8));
    const busy = apiSpeed(dir, now, 24 * 3600_000, [], [], undefined, [], indexBusy(tasks, now - 24 * 3600_000, now));
    assert.equal(busy.metrics.search_index_busy_min_max_hour, 40);
    assert.match(busy.flagged.find(f => f.kind === "search_index_busy")?.excerpt ?? "", /indexed 40 min of the hour from 2026-12-04T15Z \(15000 documents\)/);
    assert.equal(busy.lights.length, 4);
    assert.equal(busy.flagged.find(f => f.kind === "search_index_busy" && "color" in f && f.color === "red")?.kind, "search_index_busy");
    const quiet = apiSpeed(dir, now, 24 * 3600_000, [], [], undefined, [], indexBusy(tasks.slice(0, 12), now - 24 * 3600_000, now));
    assert.equal(quiet.metrics.search_index_busy_min_max_hour, 9.6);
    assert.equal(quiet.flagged.filter(f => f.kind.startsWith("search_index")).length, 0);
    const unread = apiSpeed(dir, now, 24 * 3600_000, [], [], undefined, [], null);
    assert.equal(unread.metrics.search_index_busy_min_max_hour, undefined);
    assert.equal(unread.flagged.find(f => f.kind === "search_index_not_measured")?.sig, "search_index_busy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
