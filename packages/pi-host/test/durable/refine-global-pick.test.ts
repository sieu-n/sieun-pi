/**
 * `nearestGlobal` (`prime-harness.ts`), the global entries a refine plan shows:
 * 1. For a given turn it answers the global entries that hold the turn's words, best match first, across kinds, cut at the limit.
 * 2. An entry of the conversation's own store is never in the list, whatever it matches.
 * 3. A turn that matches nothing, and a turn with no word, answer an empty list.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { nearestGlobal } from "../../src/durable/prime-harness.ts";
import { mergeHarnessStates, type HarnessEntry, type HarnessState, type RefinementKind } from "../../src/durable/vendor/prime-harness.ts";

const entry = (kind: RefinementKind, id: string, scope: "global" | "local", title: string, content: string): HarnessEntry =>
  ({ id, kind, title, content, path: "general", scope, reference: {}, arguments: {}, metadata: {}, source: "agent", created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z", version: 1 });

function store(entries: readonly HarnessEntry[]): HarnessState {
  const state: HarnessState = { schema: 1, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} }, refinements: [] };
  for (const e of entries) state.entries[e.kind][e.id] = e;
  return state;
}

const global = store([
  entry("prompt", "ask_before_prod", "global", "A prod release waits for the owner", "Nothing ships to production until the owner says go."),
  entry("memory", "calcom_hook", "global", "Cal.com booking webhooks go through Vent to #sales", "The Cal.com webhook posts each booking to the Slack channel #sales through Vent /hooks/calcom."),
  entry("memory", "calcom_event_ids", "global", "Cal.com event type ids", "The demo event is 4127 and the onboarding event is 4130."),
  entry("memory", "geonode_meter", "global", "GeoNode meter reads", "Read the GeoNode minute meter with the proxy login."),
  entry("memory", "clickhouse_grants", "global", "Staging ClickHouse grants", "grafana_ro reads system.tables on staging ClickHouse."),
]);
const state = mergeHarnessStates(global, store([
  entry("memory", "own_calcom_note", "local", "Cal.com booking webhook is dead", "The old Cal.com Slack webhook to #sales answers 404."),
]));

test("the pick for a turn is the global entries that hold its words, best first, cut at the limit", () => {
  const turn = ["The old Cal.com Slack webhook to #sales is dead, and the booking alerts moved to another channel."];
  assert.deepEqual(nearestGlobal(state, turn, 20), ["memory:calcom_hook", "memory:calcom_event_ids"]);
  assert.deepEqual(nearestGlobal(state, turn, 1), ["memory:calcom_hook"]);
  // A prompt note and a memory rank in one list.
  const mixed = ["The owner must say go before a production release, whatever the GeoNode meter shows."];
  assert.deepEqual(nearestGlobal(state, mixed, 20).sort(), ["memory:geonode_meter", "prompt:ask_before_prod"]);
});

test("an entry of the conversation's own store is never picked", () => {
  for (const key of nearestGlobal(state, ["Cal.com booking webhook is dead, #sales answers 404"], 20)) assert.notEqual(key, "memory:own_calcom_note");
});

test("a turn that matches nothing, or has no word, picks nothing", () => {
  assert.deepEqual(nearestGlobal(state, ["Kubernetes ingress annotations for the billing cluster"], 20), []);
  assert.deepEqual(nearestGlobal(state, ["", "ok"], 20), []);
  assert.deepEqual(nearestGlobal(state, [], 20), []);
  assert.deepEqual(nearestGlobal(store([]), ["Cal.com booking webhook"], 20), []);
});
