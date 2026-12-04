/**
 * d11's light no_maker_spend (scripts/duties/no-maker-spend.ts): the spend of test agents with no known maker over 24 h. These tests read a
 * stub store, so they send no query to ClickHouse.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/no-maker-spend.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { merged, output, readNoMaker, unmadeOf } from "../../scripts/duties/no-maker-spend.ts";

const NOW = Date.parse("2026-12-05T04:00:00Z");

test("a test agent with no maker counts, and one with a maker or a real agent's thread does not", () => {
  const costs = new Map([["t-made", { usd: 2, calls: 3 }], ["t-lost", { usd: 1.25, calls: 2 }], ["t-lost-comm", { usd: 0.5, calls: 1 }], ["t-real", { usd: 9, calls: 9 }]]);
  const answer = { agents: { "t-made": "agent factory", "t-real": "vent" }, tests: { "t-made": "Birch Ember 568", "t-lost": "Nettle Garnet 259", "t-lost-comm": "Nettle Garnet 259" } };
  assert.deepEqual(unmadeOf(costs, answer), [{ name: "Nettle Garnet 259", usd: 1.75, calls: 3 }]);
});

test("prod's answer gives the light its dollars, and a store that fails for another reason leaves the key out", async () => {
  const prod = await readNoMaker(NOW, { query: async () => ({ name: ["Nettle Garnet 259", "Birch Ember 568"], unmade: [1, 0], usd: [1.234, 5], calls: [4, 9] }) });
  assert.deepEqual(output(prod).metrics, { no_maker_spend: 1.23 });
  assert.match(output(prod).flagged[0]!.excerpt, /^1 of 2 test agents/);
  const made = output(await readNoMaker(NOW, { query: async () => ({ name: ["Birch Ember 568"], unmade: [0], usd: [5], calls: [9] }) }));
  assert.deepEqual([made.metrics, made.flagged], [{ no_maker_spend: 0 }, []], "every test agent that ran has a maker: 0, green, no row");
  const down = output(await readNoMaker(NOW, { query: async () => { throw new Error("connect ECONNREFUSED"); } }));
  assert.deepEqual(down.metrics, {}, "a failed read is amber, never 0");
  assert.match(down.flagged[0]!.excerpt, /not measured/);
});

test("a day on which no test agent ran reads as not measured, never as 0, with no red row", async () => {
  const quiet = output(await readNoMaker(NOW, { query: async () => ({ name: [], unmade: [], usd: [], calls: [] }) }));
  assert.deepEqual(quiet.metrics, {});
  assert.deepEqual(quiet.flagged, []);
  assert.equal(quiet.notMeasured, "no test agent ran in the last 24 h");
});

test("--merge keeps fence-places' metrics and rows and adds its own", () => {
  const before = { metrics: { fence_places: 0, scan_hits: 0 }, flagged: [{ kind: "scan hit" }], scan: { trees: {} } };
  const out = merged(before, output({ source: "local", usd: 0, ran: 1, agents: [] }));
  assert.deepEqual(out.metrics, { fence_places: 0, scan_hits: 0, no_maker_spend: 0 });
  assert.deepEqual(out.flagged, [{ kind: "scan hit" }]);
  assert.deepEqual(out.scan, { trees: {} });
});
