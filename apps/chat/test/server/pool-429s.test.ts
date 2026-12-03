/**
 * The Prime 429 count of agent factory's Area review (scripts/duties/pool-429s.ts), read from pi-pool's log lines as packages/pi-pool
 * pool/limited.py and pool/commands.py write them.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { countHeld429s, offsetAt, pool429Review, readPool429s } from "../../scripts/duties/pool-429s.ts";

const NOW = Date.parse("2026-12-03T06:00:00Z");
const DAY_MS = 86_400_000;
const PRIME = "01a23759-15a4-77a8-be75-7aa817284ba5";
const DURABLE = "pi-durable:e39b76ee-a090-42b6-b93a-fc731f1a5a09";
const line = (fields: Record<string, unknown>): string => JSON.stringify(fields).replaceAll('":', '": ').replaceAll(',"', ', "');
const limited = (ts: string, session: string, account: string, until: string, extra: Record<string, unknown> = {}): string =>
  line({ ts, event: "limited", provider: "anthropic", account, session, until, next: null, ...extra });
const LOG = [
  // A hold set two days before the window still stands in it.
  limited("2026-12-01T05:00:00", DURABLE, "virev14@example.com", "2026-12-06T16:00:00"),
  line({ ts: "2026-12-02T07:00:00", event: "vend", provider: "anthropic", account: "virev19@example.com", session: PRIME }),
  // The first report of a hold is the 429 that set it, and a second one 20 s later was already in flight.
  limited("2026-12-02T17:32:39", DURABLE, "virev19@example.com", "2026-12-02T21:59:59"),
  limited("2026-12-02T17:32:59", PRIME, "virev19@example.com", "2026-12-02T21:59:59"),
  // A Prime 429 two minutes into the hold is one the pool should not have sent.
  limited("2026-12-02T17:34:40", PRIME, "virev19@example.com", "2026-12-02T21:59:59"),
  // So is one on the hold from before the window, and its spooled report counts once, not again when it drains.
  line({ ts: "2026-12-02T18:00:00", event: "limited_spooled", provider: "anthropic", account: "virev14@example.com", session: PRIME, until: "2026-12-06T16:00:00", spool: "s1" }),
  limited("2026-12-02T18:00:05", PRIME, "virev14@example.com", "2026-12-06T16:00:00", { spool: "s1" }),
  // A pi-durable 429 on a held account is not a Prime one.
  limited("2026-12-02T19:00:00", DURABLE, "virev19@example.com", "2026-12-02T21:59:59"),
  // After the hold ends, by its until or by limit_dropped, a 429 sets a new hold and counts nothing.
  limited("2026-12-02T22:30:00", PRIME, "virev19@example.com", "2026-12-03T03:00:00"),
  line({ ts: "2026-12-03T00:27:53", event: "limit_dropped", provider: "anthropic", account: "virev14@example.com", reason: "unlimited" }),
  limited("2026-12-03T01:00:00", PRIME, "virev14@example.com", "2026-12-03T06:00:00"),
  "",
];

test("a Prime 429 counts when the pool held its account from a report more than 60 s before, once per spooled report", () => {
  const read = countHeld429s(LOG, NOW - DAY_MS);
  assert.deepEqual(read.onHeld.map(one => [new Date(one.at).toISOString(), one.account, new Date(one.heldSince).toISOString()]), [
    ["2026-12-02T17:34:40.000Z", "virev19@example.com", "2026-12-02T17:32:39.000Z"],
    ["2026-12-02T18:00:00.000Z", "virev14@example.com", "2026-12-01T05:00:00.000Z"],
  ]);
  assert.equal(read.lines, 10);
  const review = pool429Review("ag_agent-factory", read, "node pool-429s.ts");
  assert.deepEqual(review.metrics, { prime_429s_on_held_24h: 2 });
  assert.deepEqual(review.lights.map(one => [one.label, one.value, one.color]), [["Prime 429s on held accounts, 24 h", 2, "red"]]);
  assert.match(review.flagged[0]!.excerpt, /^2 Prime 429s in the last 24 h hit an account the pool already held as limited, .* In full: 2026-12-02T17:34:40\.000Z 01a23759-15a4-77a8-be75-7aa817284ba5 on virev19@example\.com, held since 2026-12-02T17:32:39\.000Z; .* `node pool-429s\.ts` prints every line\.$/);
});

test("a day with none reads 0 green with no item, and a box without pi-pool's log reads not measured", async () => {
  const quiet = pool429Review("ag_agent-factory", countHeld429s(LOG.slice(0, 4), NOW - DAY_MS));
  assert.deepEqual([quiet.metrics, quiet.flagged, quiet.lights.map(one => one.color)], [{ prime_429s_on_held_24h: 0 }, [], ["green"]]);
  const away = pool429Review("ag_agent-factory", await readPool429s(NOW, "/nonexistent/pi-pool.log"));
  assert.deepEqual([away.metrics, away.lights.map(one => [one.value, one.color]), away.flagged.map(flag => flag.kind)], [{}, [["not measured", "amber"]], ["source_error"]]);
});

test("the read starts at the first line of the lookback by binary search and counts the same as the whole text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-429s-"));
  try {
    const path = join(dir, "pi-pool.log");
    const filler = Array.from({ length: 4000 }, (_, i) => line({ ts: `2026-11-1${i < 2000 ? 0 : 5}T00:00:00`, event: "probe", account: "x", n: i }));
    writeFileSync(path, [...filler, ...LOG].join("\n"));
    const start = offsetAt(path, Date.parse("2026-11-20T00:00:00Z"));
    const text = (await import("node:fs")).readFileSync(path, "utf8");
    assert.ok(start > 0 && text.slice(start).includes(LOG[0]!), "the read starts before the window's lookback lines");
    assert.ok(!text.slice(start + 4096).includes('"2026-11-10T'), "and past the older lines");
    const read = await readPool429s(NOW, path);
    assert.equal(read.onHeld.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
