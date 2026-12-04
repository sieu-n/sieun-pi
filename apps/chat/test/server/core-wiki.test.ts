/**
 * The d13 core wiki helper (scripts/duties/core-wiki.ts): the lights read the newest round's ledger against the live page list, a missing
 * or stale round reads not measured, a leftover still in the core wiki reads red, and a round's rows fold into the ledger.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/core-wiki.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkPaths, coreLights, FULL_PASS_DAYS, type Ledger, type LivePage, mergeRound, moverOf, planPaths, type Row, writerSlug } from "../../scripts/duties/core-wiki.ts";

const now = Date.parse("2026-12-06T00:00:00Z");
const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
const page = (path: string, updatedHoursAgo = 100, stub = false): LivePage => ({ path, title: path, updated: now - updatedHoursAgo * 3_600_000, stub });
const row = (path: string, verdict: Row["verdict"], readHoursAgo = 10, extra: Partial<Row> = {}): Row => ({
  path, title: path, writer: "api-portal", writer_raw: "api-portal (t:1)", last_change: null, verdict, kind: verdict === "leftover" ? "survey" : "current reference",
  why: "w.", move_to: verdict === "leftover" ? { where: "writer folder", path: "agents/api-portal/notes/x.html" } : null, cause_hint: null,
  read_at: iso(readHoursAgo), first_seen_leftover: verdict === "leftover" ? iso(readHoursAgo) : null, told_at: verdict === "leftover" ? iso(readHoursAgo) : null, mover: "api-portal", leftover_part: null, ...extra,
});
const ledger = (rows: Row[], hoursAgo = 10): Ledger => ({ at: iso(hoursAgo), pages: rows.length, round: { at: iso(hoursAgo), dir: "r", planned: rows.length, read: rows.length, missing: [] }, rows });

test("no round, a round over 36 h old or no live list reads not measured on every light, never green", () => {
  const live = [page("apps/a/x.html")];
  for (const [got, why] of [[coreLights(undefined, live, now), "no round yet"], [coreLights(ledger([row("apps/a/x.html", "current", 40)], 40), live, now), "newest round is 40 h old"], [coreLights(ledger([row("apps/a/x.html", "current")]), undefined, now), "the live page list did not load"]] as const) {
    assert.equal(got.lights.length, 3);
    for (const one of got.lights) { assert.equal(one.color, "amber"); assert.equal(one.value, `not measured, ${why}`); }
  }
});

test("a leftover still in the core wiki reads red with its writer, and one listed over 2 days ago counts as not tidied", () => {
  const live = [page("apps/a/x.html"), page("apps/a/study.html"), page("apps/a/old.html")];
  const got = coreLights(ledger([row("apps/a/x.html", "current"), row("apps/a/study.html", "leftover"), row("apps/a/old.html", "leftover", 10, { told_at: iso(60) })]), live, now);
  assert.deepEqual(got.lights[0], { label: "leftovers in the core wiki", value: "2: api-portal 2", target: "at most 0", color: "red" });
  assert.equal(got.lights[1]!.value, 1);
  assert.equal(got.lights[1]!.color, "red");
  assert.equal(got.lights[2]!.color, "green");
  assert.deepEqual(got.flagged.map(flag => flag.item), ["apps/a/study.html", "apps/a/old.html"]);
});

test("a leftover its writer moved out stops counting, a redirect stub is no page, and a page changed after its read has no verdict", () => {
  const live = [page("apps/a/x.html", 2), page("apps/a/moved.html", 1, true)];
  const got = coreLights(ledger([row("apps/a/x.html", "current", 10), row("apps/a/moved.html", "leftover")]), live, now);
  assert.equal(got.lights[0]!.value, 0);
  assert.equal(got.lights[0]!.color, "green");
  assert.equal(got.lights[2]!.value, 1, "x changed 2 h ago, after its read 10 h ago");
  assert.equal(got.info.stubs, 1);
});

test("a verdict older than the full pass counts as no verdict", () => {
  const got = coreLights(ledger([row("apps/a/x.html", "current", FULL_PASS_DAYS * 24 + 1)]), [page("apps/a/x.html", 500)], now);
  assert.equal(got.lights[2]!.value, 1);
});

test("plan reads every changed or unread page, then the oldest reads up to a seventh of the core wiki, and chunks hold 12 pages of one unit", () => {
  const live = Array.from({ length: 70 }, (_, i) => page(`apps/a/p${String(i).padStart(2, "0")}.html`, 400));
  const old = ledger(live.map((one, i) => row(one.path, "current", 50 + i)));
  old.rows[0]!.read_at = iso(200);
  const planned = planPaths(old, [...live, page("apps/b/new.html", 1)]);
  assert.equal(planned.length, 11, "one changed page plus the 10 read longest ago fill ceil(71 / 7)");
  assert.ok(planned.includes("apps/b/new.html") && planned.includes("apps/a/p00.html") && planned.includes("apps/a/p69.html"));
  const chunks = chunkPaths([...live.map(one => one.path), "apps/b/new.html", "apps/b/data/dump.txt"]);
  assert.deepEqual(chunks.map(chunk => [chunk.unit, chunk.pages.length, chunk.data.length]), [["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 10, 0], ["apps/b", 1, 1]]);
});

test("merge keeps a leftover's first-seen and told days, takes the reader's folder owner only when it is an agent, drops pages that left the core wiki and names planned paths with no row", () => {
  const before = ledger([row("apps/a/s.html", "leftover", 30, { first_seen_leftover: iso(30), told_at: iso(30) }), row("apps/a/gone.html", "current")], 30);
  const at = iso(0);
  const next = mergeRound(before, [
    { path: "apps/a/s.html", verdict: "leftover", writer: "api-portal (t:9)", kind: "survey", why: "w.", move_to: { where: "writer folder", path: "agents/api-portal/notes/s.html" } },
    { path: "apps/a/n.html", verdict: "leftover", writer: "unknown", kind: "job report", why: "w.", mover: "api-portal" },
    { path: "apps/a/o.html", verdict: "leftover", writer: "prime", kind: "survey", why: "w.", mover: "made-up" },
    { path: "apps/a/bad.html", verdict: "maybe" },
    { path: "apps/a/q.html", verdict: "current", writer: "api-portal (t:2)", kind: "current reference", why: "w.", leftover_part: "Changed since the 01:13Z review" },
  ], ["apps/a/s.html", "apps/a/n.html", "apps/a/q.html"], [page("apps/a/s.html"), page("apps/a/n.html"), page("apps/a/o.html"), page("apps/a/q.html")], at, "r2", new Set(["api-portal"]));
  assert.deepEqual(next.rows.map(one => [one.path, one.writer, one.mover, one.first_seen_leftover, one.told_at]), [["apps/a/n.html", "unknown", "api-portal", at, at], ["apps/a/o.html", "prime", "", at, at], ["apps/a/q.html", "api-portal", "api-portal", null, null], ["apps/a/s.html", "api-portal", "api-portal", iso(30), iso(30)]]);
  assert.equal(moverOf("api-portal", "crawler-guy", new Set(["api-portal", "crawler-guy"])), "api-portal", "a writer that is an agent moves its own page");
  assert.deepEqual(next.round!.missing, []);
  const part = next.rows.find(one => one.path === "apps/a/q.html")!;
  assert.deepEqual([part.verdict, part.leftover_part, part.mover], ["current", "Changed since the 01:13Z review", "api-portal"], "a current page's leftover part goes to its owner");
  assert.equal(writerSlug("wiki-dream"), "wiki-dream");
  assert.equal(writerSlug(null), "unknown");
});
