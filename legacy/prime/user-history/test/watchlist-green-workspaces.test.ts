// Owner 12-02 (#dev-app-search-prospect p95 "what the FUCKK", mx677srs "아오 이런 병신같은 로직 전부 검사해서 없애", c281): d2 scored one workspace typed in
// as OWNER_ORG and STAGING_OWNER_ORG. These cases pin that it scores every workspace the crawl gate admits whose watch group wants targets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type WatchRow, liveWorkspaces, measure, report, watchGroupId } from "../scripts/duties/watchlist-green.ts";

const DAY = 24 * 3_600_000;
const NOW = 30 * DAY;
const metrics = [{ key: "owner_green_pct", op: ">=", target: 100 }, { key: "staging_green_pct", op: ">=", target: 100 }] as never;

function row(target: string, over: Partial<WatchRow> = {}): WatchRow {
  return { platform: "instagram", kind: "posts", target, paused: false, lastOutcome: "ok", lastRunAt: NOW - 3_600_000, lastStopReason: "",
    lastErrorCode: "", isPrivate: false, errStreak: 0, nextDueAt: NOW + DAY, running: false, firstWalk: false, lastOkAt: NOW - 3_600_000,
    addedAt: NOW - 10 * DAY, renamed: false, ...over };
}

test("liveWorkspaces keeps the gate's orgs whose watch group has demand rows, most targets first, and no group the gate leaves out", () => {
  const demand = [
    { grp: watchGroupId("org_small"), targets: "3" },
    { grp: watchGroupId("org_big"), targets: "18780" },
    { grp: watchGroupId("org_dogfeeding"), targets: "352" },
  ];
  const live = liveWorkspaces({ org_ids: ["org_big", "org_idle", "org_small"], org_prefixes: [] }, demand);
  assert.deepEqual(live.map(ws => [ws.org, ws.targets]), [["org_big", 18780], ["org_small", 3]]);
  assert.equal(live[0]!.grp, watchGroupId("org_big"));
});

test("report sums every workspace's accounts and names each workspace that is not all green", () => {
  const rows = [row("a"), row("b"), row("c", { lastOutcome: "error", lastErrorCode: "schema", errStreak: 3, nextDueAt: null, lastOkAt: null })];
  const out = report({ now: NOW, errors: [], rows, staging: [row("s1"), row("s2", { lastOutcome: "", lastRunAt: null, lastOkAt: null, addedAt: NOW - 2 * DAY }), row("leak")],
    workspaces: [{ org: "org_big", keys: ["instagram:account:a", "instagram:account:b"] }, { org: "org_small", keys: ["instagram:account:a", "instagram:account:c"] }],
    stagingWorkspaces: [{ org: "org_s", keys: ["instagram:account:s1"] }, { org: "org_t", keys: ["instagram:account:s2"] }] }, metrics);
  assert.equal(out.metrics.owner_green_pct, 75, "an account two workspaces watch counts once for each: 3 of 4");
  assert.equal(out.metrics.workspaces_scored, 2);
  assert.equal(out.metrics.workspaces_all_green, 1);
  const lines = (out.flagged ?? []).filter(flag => flag.kind === "workspace_watchlist").map(flag => flag.excerpt);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^org_small: 1 of 2 accounts green on prod/);
  assert.match((out.flagged ?? []).find(flag => flag.kind === "owner_watchlist")!.excerpt, /^3 of 4 accounts green on prod, summed over the 2 workspaces/);
  assert.equal(out.metrics.staging_green_pct, 50);
  assert.equal(out.metrics.staging_other_org_unpaused, 1);
  assert.match((out.flagged ?? []).find(flag => flag.kind === "staging_monitor_rows")!.excerpt, /\(org_s 1 of 1, org_t 0 of 1\)/);
});

test("measure reads every workspace's keys and the group pages of the workspace with the most targets", async () => {
  const read: string[] = [];
  let grouped = "";
  const data = await measure({
    query: null, authError: "no Grafana login in this test", now: NOW,
    live: async () => [{ org: "org_big", grp: watchGroupId("org_big"), targets: 9 }, { org: "org_small", grp: watchGroupId("org_small"), targets: 1 }],
    keys: async ws => { read.push(ws.org); return [`instagram:account:${ws.org}`]; },
    group: async biggest => { grouped = biggest.org; return { org: biggest.org, first: [{ keys: 1, status: 200, ms: 5 }], warm: [{ keys: 1, status: 200, ms: 5 }] }; },
    rows: async () => "", receipts: async () => "", staging: async () => "", stagingWorkspaces: async () => [], screen: async () => [],
  });
  assert.deepEqual(read, ["org_big", "org_small"]);
  assert.equal(grouped, "org_big");
  assert.deepEqual(data.workspaces?.map(ws => ws.org), ["org_big", "org_small"]);
});
