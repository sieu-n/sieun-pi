// Owner 11-25 (#search-design p3): "is 5180 5174 staging prod in parity?" These cases pin the lights of 5180 designer's parity duty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { awayLights, withAwayLights } from "../scripts/duties/demo-parity-box.ts";
import { parityLights, walkReading, WALK_STALE_MS, type ParityWalk } from "../scripts/duties/demo-parity.ts";
import { boxPrecheck, macAwayItem } from "../scripts/duties/mac-reach.ts";

const NOW = Date.parse("2026-11-30T00:00:00Z");
const PIN = "f4a54401a88b17732440e0c365307c813693c3a5";
const walk = (ageMs: number, over: Partial<ParityWalk> = {}): ParityWalk => ({
  at: new Date(NOW - ageMs).toISOString(), pin: PIN.slice(0, 7), staging: "6e677c5d7f", screens: ["5180-shipped onboarding/about-you", "staging home"],
  onboardingProblems: [], shippedDifferences: [], ...over,
});
const lightsOf = (saved: ParityWalk | null, pinBehindH: number) => {
  const read = walkReading(saved, PIN, NOW);
  return parityLights({ pin_behind_h: pinBehindH, ...read.metrics }, read.n.shipped_differences);
};

test("a fresh walk with nothing wrong reads green, the differences first", () => {
  assert.deepEqual(lightsOf(walk(3_600_000), 17.6), [
    { label: "differences between 5180 and staging", value: 0, target: "at most 0", color: "green" },
    { label: "broken onboarding steps, 5180 and staging", value: 0, target: "at most 0", color: "green" },
    { label: "5180's app code behind staging", value: "17.6 h", target: "at most 96 h", color: "green" },
  ]);
});

test("a difference, a broken step and a pin over 96 h behind each read red", () => {
  const saved = walk(3_600_000, { onboardingProblems: [{ env: "staging", step: "plan", what: "the Continue button does nothing" }],
    shippedDifferences: [{ screen: "home", what: "5180 shows no quiet-day card" }, { screen: "onboarding", what: "the product step has no logo" }] });
  assert.deepEqual(lightsOf(saved, 120.5).map(one => [one.value, one.color]), [[2, "red"], [1, "red"], ["120.5 h", "red"]]);
});

test("a pin that lacks no staging land reads 0 h, green", () => {
  assert.deepEqual(lightsOf(walk(3_600_000), 0)[2], { label: "5180's app code behind staging", value: "0 h", target: "at most 96 h", color: "green" });
});

test("no walk, or a walk over 48 h old, leaves both walk lights amber and never green", () => {
  for (const saved of [null, walk(WALK_STALE_MS + 60_000)]) {
    assert.deepEqual(lightsOf(saved, 2).map(one => [one.value, one.color]), [["not measured", "amber"], ["not measured", "amber"], ["2 h", "green"]]);
    assert.ok(walkReading(saved, PIN, NOW).flagged.some(item => item.kind === "walk_due"));
  }
});

test("a run that cannot reach the Mac carries each light's last measured number, amber with its day", () => {
  const measured = { at: Date.parse("2026-11-29T02:30:00Z"), lights: lightsOf(walk(3_600_000), 17.6) };
  const away = { at: Date.parse("2026-11-29T21:05:00Z"), lights: awayLights([measured]) };
  assert.deepEqual(awayLights([away, measured]).map(one => [one.value, one.color]),
    [["0, read 2026-11-29", "amber"], ["0, read 2026-11-29", "amber"], ["17.6 h, read 2026-11-29", "amber"]]);
  assert.deepEqual(awayLights([]).map(one => [one.value, one.color]), [["not measured", "amber"], ["not measured", "amber"], ["not measured", "amber"]]);
});

test("the output of a run on a sleeping Mac has lights and promises no rerun", async () => {
  const status = JSON.stringify({ Peer: { mac: { TailscaleIPs: ["100.66.173.18"], Online: false, LastSeen: "2026-11-29T18:00:00Z" } } });
  const item = macAwayItem(status, "100.66.173.18", "5180's pin lag and the parity walk are", NOW)!;
  const { text } = await boxPrecheck({ away: async () => item, silent: async () => undefined, ssh: async () => { throw new Error("no ssh to a Mac that is away"); } });
  const output = JSON.parse(withAwayLights(text, [])) as { lights: { color: string }[]; flagged: { kind: string; excerpt: string }[] };
  assert.deepEqual(output.lights.map(one => one.color), ["amber", "amber", "amber"]);
  assert.equal(output.flagged[0]!.kind, "host_away");
  assert.match(output.flagged[0]!.excerpt, /not measured$/);
});

test("the Mac's own output passes through as it is", () => {
  const text = JSON.stringify({ lights: lightsOf(walk(3_600_000), 1), metrics: { pin_behind_h: 1 } });
  assert.equal(withAwayLights(text, []), text);
  assert.equal(withAwayLights("ssh: connect to host mac: timed out", []), "ssh: connect to host mac: timed out");
});
