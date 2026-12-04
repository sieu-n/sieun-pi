// The owner, 12-05 (#1128-api-portal-v2-dev p388): "we should test for this, and monitor/daily check for these", on accounts suspended after 20 or more followers and following pages.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Death, type GraphDay, FEEDS, GRAPH_DAYS_SQL, graphDeathSplit, graphDaysOf, measure, report } from "../scripts/duties/engage-reads.ts";

const now = Date.parse("2026-12-05T00:00:00Z");
const day = "2026-12-04";
const death = (accountId: number, at: string, code = "account_suspended"): Death =>
  ({ accountId, at: Date.parse(at), status: "frozen", code, readBefore: true, pages24h: 40, transition: true });
const rows: GraphDay[] = [
  { day, accountId: 1, graph: 25 }, { day, accountId: 2, graph: 20 }, { day, accountId: 3, graph: 19 }, { day, accountId: 4, graph: 0 },
  { day: "2026-11-20", accountId: 5, graph: 30 }, { day: "2026-11-20", accountId: 6, graph: 3 },
];

test("the split counts account-days at 20 or more graph pages and under, with the Instagram kills of that UTC day", () => {
  const deaths = [death(1, "2026-12-04T10:00:00Z"), death(3, "2026-12-04T23:00:00Z"), death(5, "2026-11-20T05:00:00Z"),
    death(4, "2026-12-05T00:10:00Z"), death(2, "2026-12-04T12:00:00Z", "exit_unusable")];
  assert.deepEqual(graphDeathSplit(rows, deaths, row => row === day), { heavy: { days: 2, died: 1 }, light: { days: 2, died: 1 } });
  assert.deepEqual(graphDeathSplit(rows, deaths, () => true), { heavy: { days: 3, died: 2 }, light: { days: 3, died: 1 } });
});

test("a kill after 20 or more graph pages on the last full day is a handOff graph_heavy_deaths line with both splits", () => {
  const out = report({ now, errors: [], graphDays: rows, deaths: [death(1, "2026-12-04T10:00:00Z")] }, []);
  assert.equal(out.metrics.graph_heavy_ig_deaths, 1);
  const flag = out.flagged!.find(slice => slice.kind === "graph_heavy_deaths");
  assert.ok(flag);
  assert.equal(flag.handOff, true);
  assert.equal(flag.sig, day);
  assert.match(flag.excerpt, /Instagram killed 1 of the 2 prod accounts that sent 20 or more followers or following pages that day, and 0 of the 2 that sent fewer/);
  assert.match(flag.excerpt, /From 2026-11-05 to 2026-12-04: 1 of 3 account-days at 20 or more, 0 of 3 under it/);
});

test("no kill past 19 graph pages leaves graph_heavy_ig_deaths at 0 with a plain graph_deaths line", () => {
  const out = report({ now, errors: [], graphDays: rows, deaths: [death(3, "2026-12-04T23:00:00Z")] }, []);
  assert.equal(out.metrics.graph_heavy_ig_deaths, 0);
  assert.ok(!out.flagged!.some(slice => slice.kind === "graph_heavy_deaths"));
  const flag = out.flagged!.find(slice => slice.kind === "graph_deaths");
  assert.ok(flag && !flag.handOff);
  assert.match(flag.excerpt, /0 of the 2 prod accounts that sent 20 or more .* and 1 of the 2 that sent fewer/);
});

test("the read counts followers and following sends with an answer over 30 full UTC days, and a bad row or a failed read is loud", async () => {
  assert.match(GRAPH_DAYS_SQL, /route in \('following', 'followers'\) and l\.http_status is not null/);
  assert.match(GRAPH_DAYS_SQL, /interval '30 days'/);
  assert.deepEqual(graphDaysOf([{ day, account_id: "7", graph: "21" }]), [{ day, accountId: 7, graph: 21 }]);
  assert.throws(() => graphDaysOf([{ day, account_id: "7", graph: null }]), /graph reads: unexpected row/);
  assert.deepEqual(FEEDS["prod graph reads"], []);
  const query = async () => { throw new Error("grafana 502"); };
  const data = await measure(query as never, null, now, async () => "");
  assert.ok(data.errors.some(error => error.source === "prod graph reads"));
  assert.equal(report(data, []).metrics.graph_heavy_ig_deaths, undefined);
});
