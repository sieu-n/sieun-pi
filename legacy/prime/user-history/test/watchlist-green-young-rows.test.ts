// On 10-20 at 01:30:40Z d2 read staging_green_pct 98.1% for one tagged row 40 s old (a hosted e2e glossier watch, claimed at 01:31Z, deleted at
// 01:37Z); these cases pin that a row has its first 24 h to be read, as crawler health.py _NO_GOOD_READ gives it, and stays red after that.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type WatchRow, groupKeys, isClosed, parseRows, report, stopReason, watchGroupId } from "../scripts/duties/watchlist-green.ts";

const DAY = 24 * 3_600_000;
const NOW = 30 * DAY;
const metrics = [{ key: "staging_green_pct", target: 100, direction: "min" }] as never;

function row(over: Partial<WatchRow>): WatchRow {
  const r: WatchRow = { platform: "instagram", kind: "tagged", target: "a", paused: false, lastOutcome: "ok", lastRunAt: NOW - 3_600_000, lastStopReason: "",
    lastErrorCode: "", isPrivate: false, errStreak: 0, nextDueAt: NOW + DAY, running: false, firstWalk: false, lastOkAt: null, addedAt: NOW - 10 * DAY, renamed: false, ...over };
  return "lastOkAt" in over || r.lastOutcome !== "ok" ? r : { ...r, lastOkAt: r.lastRunAt };
}

function staging(rows: WatchRow[]) {
  const out = report({ now: NOW, errors: [], staging: rows }, metrics);
  return { pct: out.metrics.staging_green_pct, excerpt: (out.flagged ?? []).find(flag => flag.kind === "staging_monitor_rows")!.excerpt };
}

test("a tagged row added 40 s ago that never ran is green and named as not read yet", () => {
  const { pct, excerpt } = staging([row({ target: "b" }), row({ target: "glossier", lastOutcome: "", lastRunAt: null, addedAt: NOW - 40_000 })]);
  assert.equal(pct, 100);
  assert.match(excerpt, /2 of 2 unpaused staging monitor rows/);
  assert.match(excerpt, /1 added under 24 h ago and not read ok yet/);
});

test("a row added more than 24 h ago that never ran stays red", () => {
  const { pct, excerpt } = staging([row({ target: "b" }), row({ target: "c", lastOutcome: "", lastRunAt: null, addedAt: NOW - DAY - 1 })]);
  assert.equal(pct, 50);
  assert.match(excerpt, /1 tagged never ran/);
});

test("a young row the Watchlist reads Stopped stays red", () => {
  const { pct } = staging([row({ lastOutcome: "error", lastErrorCode: "permanent_error", errStreak: 3, nextDueAt: null, addedAt: NOW - 60_000 })]);
  assert.equal(pct, 0);
});

test("parseRows reads created_at as addedAt from the 13th column", () => {
  const [parsed] = parseRows(["instagram", "tagged", "glossier", "f", "", "", "", "", "f", "0", String(NOW + DAY), "", String(NOW - 40_000), "f", "f", "", "f"].join("\t"));
  assert.equal(parsed!.addedAt, NOW - 40_000);
  assert.equal(parsed!.lastRunAt, null);
});

test("a hidden row whose last run named a newer handle reads closed, as the screen's Removed on Instagram, and a plain hidden row stays Stopped", () => {
  const renamed = parseRows(["instagram", "posts", "haruna_kr", "f", "ok", String(NOW - 60_000), "hidden", "", "f", "0", String(NOW + DAY), "", String(NOW - 10 * DAY), "f", "f", "", "t"].join("\t"))[0]!;
  assert.equal(renamed.renamed, true);
  assert.equal(isClosed(renamed), true);
  assert.equal(stopReason(renamed, NOW), null);
  assert.equal(isClosed(row({ lastOutcome: "ok", lastStopReason: "hidden" })), false);
  assert.equal(stopReason(row({ lastOutcome: "ok", lastStopReason: "hidden" }), NOW), "Instagram hides this account");
});

test("staging_green_pct scores only the admitted workspaces' keys and lists another org's unpaused rows unscored", () => {
  const owner = row({ kind: "posts", target: "adapt_owned" });
  const leak = row({ kind: "posts", target: "ship_leak", lastOutcome: "error", lastErrorCode: "schema", errStreak: 3, lastRunAt: NOW - 3 * DAY });
  const out = report({ now: NOW, errors: [], staging: [owner, leak], stagingWorkspaces: [{ org: "org_adapt", keys: ["instagram:account:adapt_owned"] }] }, metrics);
  assert.equal(out.metrics.staging_green_pct, 100);
  assert.equal(out.metrics.staging_other_org_unpaused, 1);
  assert.match((out.flagged ?? []).find(flag => flag.kind === "staging_other_orgs")!.excerpt, /^1 unpaused staging monitor rows \(posts 1, collabs 0\)/);
  const unread = report({ now: NOW, errors: [], staging: [owner, leak] }, metrics);
  assert.equal(unread.metrics.staging_green_pct, 50, "no keys read: every row counts, as before");
});

test("the staging owner keys come from the crawler's group read of the owner org, every page", async () => {
  // Convex watchGroupId of the staging owner org; on 10-29 the group read named its 212 unpaused rows while d2's Convex keys named 1,458.
  assert.equal(watchGroupId("org_3FLEJTtegZpZqZPYYByywRFfDjI"), "b1fde6ad8c2c173e");
  const bodies: unknown[] = [];
  const pages = [{ rows: [{ key: "instagram:posts:a" }], next: "instagram:posts:a" }, { rows: [{ key: "instagram:tagged:a" }], next: null }];
  const fetcher = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ ok: true, data: pages.shift() }));
  }) as typeof fetch;
  const keys = await groupKeys(fetcher, "k", "b1fde6ad8c2c173e", AbortSignal.timeout(5_000));
  assert.deepEqual(keys, ["instagram:posts:a", "instagram:tagged:a"]);
  assert.deepEqual(bodies, [{ grp: "b1fde6ad8c2c173e", limit: 5000 }, { grp: "b1fde6ad8c2c173e", limit: 5000, after: "instagram:posts:a" }]);
});
