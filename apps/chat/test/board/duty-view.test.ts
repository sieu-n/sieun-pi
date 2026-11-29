import assert from "node:assert/strict";
import { test } from "node:test";
import type { DutyRow, DutyRun, Light } from "../../web/src/lib/api/shared/duty.ts";
import { cardTone, dutiesCount, headline, lightRows, valueText } from "../../web/src/pages/board/duty-view.ts";

/** Run: cd apps/chat && node --import tsx --test --test-force-exit test/board/duty-view.test.ts */
const light = (label: string, value: Light["value"], color: Light["color"], target = "at most 1,000 ms"): Light => ({ label, value, target, color });
const run = (at: number, lights: Light[], extra: Partial<DutyRun> = {}): DutyRun => ({ at, trigger: "schedule", ms: 900, lights, ...extra });
const row = (runs: DutyRun[], name = "sw factory stays snappy"): DutyRow => ({
  duty: { id: "d2", name, text: "Every call answers fast.", schedule: { kind: "daily", at: "06:30" }, status: "active", createdAt: 1, updatedAt: 1, runCount: runs.length },
  nextAt: 10, running: false, runs,
});

test("the card takes the worst light of the newest run, and its headline is that run's first light", () => {
  const snappy = row([
    run(3, [light("slowest api p90", "1,305 ms", "green"), light("search p90", 228, "amber"), light("failed sends", 0, "green")]),
    run(2, [light("slowest api p90", "900 ms", "red")]),
  ]);
  assert.equal(cardTone(snappy), "amber");
  assert.deepEqual(headline(snappy), light("slowest api p90", "1,305 ms", "green"));
  assert.equal(cardTone(row([run(3, [light("a", 1, "green"), light("b", 2, "red"), light("c", 3, "amber")])])), "red");
});

test("a duty with no run, a run with no lights and a failed helper all show no colour", () => {
  assert.equal(cardTone(row([])), "none");
  assert.equal(headline(row([])), null);
  assert.equal(cardTone(row([run(3, [])])), "none");
  const failed = row([run(3, [], { error: "exit 1: Cannot find module api-speed.ts" }), run(2, [light("slowest api p90", 1305, "red")])]);
  assert.equal(cardTone(failed), "none");
  assert.deepEqual(lightRows(failed), []);
});

test("the lights table has one row per light of the newest run, 4 at most, each with its last 7 runs oldest first", () => {
  const runs = [
    run(9, [light("slowest api p90", 1305, "red"), light("search p90", 228, "green"), light("thread open p90", 142, "green"), light("failed sends", 0, "green"), light("fifth", 5, "amber")]),
    run(8, [], { error: "exit 1" }),
    run(7, [light("slowest api p90", 980, "amber")]),
    ...[6, 5, 4, 3, 2, 1].map(at => run(at, [light("slowest api p90", 700 + at, "green"), light("search p90", 200, "green")])),
  ];
  const rows = lightRows(row(runs));
  assert.deepEqual(rows.map(entry => entry.label), ["slowest api p90", "search p90", "thread open p90", "failed sends"]);
  assert.deepEqual({ value: rows[0]!.value, target: rows[0]!.target, tone: rows[0]!.tone }, { value: "1,305", target: "at most 1,000 ms", tone: "red" });
  assert.deepEqual(rows[0]!.bars.map(bar => bar.at), [3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(rows[0]!.bars.map(bar => bar.tone), ["green", "green", "green", "green", "amber", "none", "red"]);
  assert.deepEqual(rows[0]!.bars.map(bar => bar.value), ["703", "704", "705", "706", "980", null, "1,305"]);
  assert.deepEqual(rows[1]!.bars.map(bar => bar.tone), ["green", "green", "green", "green", "none", "none", "green"]);
  assert.deepEqual(rows[2]!.bars.map(bar => bar.tone), ["none", "none", "none", "none", "none", "none", "green"]);
});

test("a light with no target has an empty target cell, and a value reads as the helper wrote it", () => {
  const rows = lightRows(row([run(1, [{ label: "open asks", value: 3, color: "amber" }])]));
  assert.equal(rows[0]!.target, "");
  assert.equal(valueText(1305.456), "1,305.46");
  assert.equal(valueText("1,305 ms"), "1,305 ms");
});

test("the heading counts the duties and how many show red and amber", () => {
  const green = row([run(1, [light("a", 1, "green")])]);
  const amber = row([run(1, [light("a", 1, "amber")])]);
  const red = row([run(1, [light("a", 1, "red")])]);
  assert.equal(dutiesCount([]), "");
  assert.equal(dutiesCount([green]), "1 duty");
  assert.equal(dutiesCount([green, row([])]), "2 duties");
  assert.equal(dutiesCount([green, red, red, amber]), "4 duties, 2 red, 1 amber");
});
