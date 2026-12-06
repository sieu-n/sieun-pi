// Owner 11-25 (#search-design p3): "is 5180 5174 staging prod in parity?" These cases pin the lights of 5180 designer's parity duty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { awayLights, withAwayLights } from "../scripts/duties/demo-parity-box.ts";
import { parityLights, signUpItem, walkReading, type ParityWalk, type StagingLands } from "../scripts/duties/demo-parity.ts";
import { boxPrecheck, macAwayItem } from "../scripts/duties/mac-reach.ts";

const NOW = Date.parse("2026-11-30T00:00:00Z");
const PIN = "f4a54401a88b17732440e0c365307c813693c3a5";
const walk = (ageMs: number, over: Partial<ParityWalk> = {}): ParityWalk => ({
  at: new Date(NOW - ageMs).toISOString(), pin: PIN.slice(0, 7), staging: "6e677c5d7f", screens: ["5180-shipped onboarding/about-you", "staging home"],
  onboardingProblems: [], shippedDifferences: [], ...over,
});
const UNCHANGED: StagingLands = { since: "6e677c5d7f495f3a3aa3d686b6db2ef70c9ba0b3", onboarding: [], home: [] };
const lightsOf = (saved: ParityWalk | null, pinBehindH: number, staging = UNCHANGED, livePin = PIN) => {
  const read = walkReading(saved, livePin, NOW, staging);
  return parityLights({ pin_behind_h: pinBehindH, ...read.metrics }, read.n.shipped_differences, read.dueWalk);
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

test("no walk leaves both walk lights amber and never green", () => {
  assert.deepEqual(lightsOf(null, 2).map(one => [one.value, one.color]), [["not measured", "amber"], ["not measured", "amber"], ["2 h", "green"]]);
  assert.ok(walkReading(null, PIN, NOW, { since: "", onboarding: [], home: [] }).flagged.some(item => item.kind === "walk_due"));
});

test("a 10-day-old walk on the same pin with no staging change on onboarding or Home is not due and keeps its numbers", () => {
  const saved = walk(10 * 24 * 3_600_000, { shippedDifferences: [{ screen: "home", what: "5180 shows no quiet-day card" }] });
  const read = walkReading(saved, PIN, NOW, UNCHANGED);
  assert.equal(read.flagged.some(item => item.kind === "walk_due"), false);
  assert.deepEqual(lightsOf(saved, 2).map(one => [one.value, one.color]), [[1, "red"], [0, "green"], ["2 h", "green"]]);
});

test("a new pin makes the walk due, names both pins, and turns both walk lights amber", () => {
  const moved = "9a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  const due = walkReading(walk(3_600_000), moved, NOW, UNCHANGED).flagged.find(item => item.kind === "walk_due");
  assert.match(due!.excerpt, /^5180's pin moved from f4a5440 to 9a1b2c3d4e;/);
  assert.deepEqual(lightsOf(walk(3_600_000), 2, UNCHANGED, moved).map(one => one.color), ["amber", "amber", "green"]);
});

test("a staging land on Home makes the walk due and names its sha, while onboarding stays unchanged", () => {
  const staging = { ...UNCHANGED, home: ["97e2d82158aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "1d6d036d68bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] };
  const due = walkReading(walk(3_600_000), PIN, NOW, staging).flagged.find(item => item.kind === "walk_due");
  assert.match(due!.excerpt, /^staging landed 2 commits on Home since the saved walk's staging 6e677c5d7f, the newest 97e2d82158;/);
  assert.deepEqual(lightsOf(walk(3_600_000), 2, staging).map(one => one.color), ["amber", "amber", "green"]);
  assert.equal(signUpItem(walk(3_600_000), staging, NOW).kind, "onboarding_unchanged");
});

test("a due walk shows the saved walk's numbers amber with its day, never 'not measured'", () => {
  const staging = { ...UNCHANGED, home: ["63eea2958faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] };
  const saved = walk(600_000, { onboardingProblems: [{ env: "staging", step: "brand", what: "no store products" }, { env: "staging", step: "brand-accounts", what: "wrong TikTok" }] });
  assert.deepEqual(lightsOf(saved, 2, staging).map(one => [one.value, one.color]), [["0, read 2026-11-29", "amber"], ["2, read 2026-11-29", "amber"], ["2 h", "green"]]);
});

test("a staging land on onboarding makes the walk due and asks for a fresh sign-up with its sha", () => {
  const staging = { ...UNCHANGED, onboarding: ["ab3017162ecccccccccccccccccccccccccccccc"] };
  const due = walkReading(walk(3_600_000), PIN, NOW, staging).flagged.find(item => item.kind === "walk_due");
  assert.match(due!.excerpt, /^staging landed 1 commit on onboarding since .*, the newest ab3017162e;/);
  assert.match(signUpItem(walk(3_600_000), staging, NOW).excerpt, /changeSet 'ab3017162e'/);
});

test("a run that cannot reach the Mac carries each light's last measured number, amber with its day", () => {
  const measured = { at: Date.parse("2026-11-29T02:30:00Z"), lights: lightsOf(walk(3_600_000), 17.6) };
  const away = { at: Date.parse("2026-11-29T21:05:00Z"), lights: awayLights([measured]) };
  assert.deepEqual(awayLights([away, measured]).map(one => [one.value, one.color]),
    [["0, read 2026-11-29", "amber"], ["0, read 2026-11-29", "amber"], ["17.6 h, read 2026-11-29", "amber"]]);
  assert.deepEqual(awayLights([]).map(one => [one.value, one.color]), [["not measured", "amber"], ["not measured", "amber"], ["not measured", "amber"]]);
});

test("the output of a run on a sleeping Mac has lights and says the duty reruns once the Mac is back", async () => {
  const status = JSON.stringify({ Peer: { mac: { TailscaleIPs: ["100.66.173.18"], Online: false, LastSeen: "2026-11-29T18:00:00Z" } } });
  const item = macAwayItem(status, "100.66.173.18", "5180's pin lag and the parity walk are", NOW)!;
  const { text } = await boxPrecheck({ away: async () => item, silent: async () => undefined, ssh: async () => { throw new Error("no ssh to a Mac that is away"); } });
  const output = JSON.parse(withAwayLights(text, [])) as { lights: { color: string }[]; flagged: { kind: string; excerpt: string }[] };
  assert.deepEqual(output.lights.map(one => one.color), ["amber", "amber", "amber"]);
  assert.equal(output.flagged[0]!.kind, "host_away");
  assert.match(output.flagged[0]!.excerpt, /not measured; the duty reruns once the Mac is back$/);
});

test("a run on a sleeping Mac reads the pin light from the box's own checkout and carries only the walk lights", async () => {
  const status = JSON.stringify({ Peer: { mac: { TailscaleIPs: ["100.66.173.18"], Online: false, LastSeen: "2026-12-04T19:00:00Z" } } });
  const item = macAwayItem(status, "100.66.173.18", "5180's pin lag and the parity walk are", NOW)!;
  const { text } = await boxPrecheck({ away: async () => item, silent: async () => undefined, ssh: async () => { throw new Error("no ssh to a Mac that is away"); } });
  const measured = { at: Date.parse("2026-11-29T02:30:00Z"), lights: lightsOf(walk(3_600_000), 34.8) };
  const pin = { metrics: { pin_behind_h: 7.8, commits_behind: 2 }, flagged: [{ at: NOW, kind: "pin_from_branch", excerpt: "the Mac is away" }] };
  const output = JSON.parse(withAwayLights(text, [measured], pin)) as { lights: { value: unknown; color: string }[]; metrics: Record<string, number>; flagged: { kind: string }[] };
  assert.deepEqual(output.lights.map(one => [one.value, one.color]), [["0, read 2026-11-29", "amber"], ["0, read 2026-11-29", "amber"], ["7.8 h", "green"]]);
  assert.equal(output.metrics.pin_behind_h, 7.8);
  assert.deepEqual(output.flagged.map(one => one.kind), ["host_away", "pin_from_branch"]);
});

test("the Mac's own output passes through as it is", () => {
  const text = JSON.stringify({ lights: lightsOf(walk(3_600_000), 1), metrics: { pin_behind_h: 1 } });
  assert.equal(withAwayLights(text, []), text);
  assert.equal(withAwayLights("ssh: connect to host mac: timed out", []), "ssh: connect to host mac: timed out");
});
