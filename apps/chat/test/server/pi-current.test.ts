/**
 * The pi-current duty helper (scripts/duties/pi-current.ts): each pinned @earendil-works/* package counts the stable releases after its pin
 * up to npm latest, the headline is the package furthest behind, and vendored Prime is flagged when its check fails.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/pi-current.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { namedCause, newer, piCurrent, pins, stalls } from "../../scripts/duties/pi-current.ts";
import { parseLights } from "../../web/src/lib/api/shared/duty.ts";

/** npm's versions of @earendil-works/pi-ai from 1.3.0 on, as of 11-26, with a prerelease added. */
const VERSIONS = ["1.3.0", "1.4.0", "1.5.0", "1.5.1", "1.5.2", "1.6.0-rc.1", "1.6.0", "1.6.1"];
const pkg = (name: string, pinned: string, latest = "1.6.1") => ({ name, pinned, latest, versions: VERSIONS });

test("the pins are the @earendil-works dependencies of package.json, without a range sign", () => {
  const json = JSON.stringify({ dependencies: { "@earendil-works/pi-ai": "1.4.0", "@earendil-works/chord": "^1.4.0", tsx: "^4.0.0" }, devDependencies: { "@earendil-works/pi-durable": "~1.4.0" } });
  assert.deepEqual(pins(json), { "@earendil-works/pi-durable": "1.4.0", "@earendil-works/pi-ai": "1.4.0", "@earendil-works/chord": "1.4.0" });
});

test("a pin is behind by the stable releases after it up to latest, and a pin at latest by none", () => {
  assert.deepEqual(newer(pkg("@earendil-works/pi-ai", "1.4.0")), ["1.5.0", "1.5.1", "1.5.2", "1.6.0", "1.6.1"]);
  assert.deepEqual(newer(pkg("@earendil-works/pi-ai", "1.6.1")), []);
  assert.deepEqual(newer(pkg("@earendil-works/pi-ai", "1.5.2", "1.6.0")), ["1.6.0"]);
});

test("the headline is the package furthest behind, with a flag per package behind and one for vendored Prime", () => {
  const out = piCurrent([pkg("@earendil-works/pi-ai", "1.4.0"), pkg("@earendil-works/chord", "1.6.0"), pkg("@earendil-works/pi-durable", "1.6.1")],
    { behind: true, line: "vendor/prime-harness.ts differs from d5d28f65cf82b5d71a41eea1e583a5dc495871be (test.52); run node scripts/vendor-prime-harness.mjs" });
  assert.deepEqual(out.metrics, { pi_releases_behind: 5, packages_behind: 2, prime_vendor_behind: 1, packages_checked: 3 });
  assert.equal(out.n, 3, "n is the pinned packages read");
  assert.deepEqual(out.flagged.map(f => f.sig), ["@earendil-works/pi-ai@1.6.1", "@earendil-works/chord@1.6.1", "prime@d5d28f65cf82b5d71a41eea1e583a5dc495871be"]);
  assert.equal(out.flagged[1]!.excerpt, "@earendil-works/chord is pinned at 1.6.0 in packages/pi-host/package.json, 1 release behind npm latest 1.6.1 (1.6.1)");
  assert.deepEqual(out.lights, [
    { label: "Pi releases behind", value: 5, target: "at most 0", color: "red" },
    { label: "Pi packages behind", value: 2, target: "at most 0", color: "red" },
    { label: "vendored Prime behind", value: 1, target: "at most 0", color: "red" },
    { label: "pi-host stalls over 60 s, no named cause, 7 days", value: "not measured", target: "at most 0", color: "amber" },
  ]);
});

test("everything at latest with vendored Prime matching reads 0 behind and no flag, and a run that read no package has n 0", () => {
  const none = piCurrent([], { behind: false, line: "match" });
  assert.equal(none.n, 0);
  assert.deepEqual(none.lights.map(one => [one.color, one.value]), [["amber", "not measured"], ["amber", "not measured"], ["green", 0], ["amber", "not measured"]]);
  const { lights, ...out } = piCurrent([pkg("@earendil-works/pi-ai", "1.6.1")], { behind: false, line: "match" });
  assert.deepEqual(out, { n: 1, metrics: { pi_releases_behind: 0, packages_behind: 0, prime_vendor_behind: 0, packages_checked: 1 }, flagged: [] });
  assert.deepEqual(parseLights({ lights }).map(one => one.color), ["green", "green", "green", "amber"]);
  assert.equal(lights[0]!.value, 0);
});

/** pi-host.service's journal and host.log on us-metal02 around 12-01's two stalls, cut to the lines the helper reads. */
const JOURNAL = `2026-12-01T12:03:46.823777+00:00 us-metal02 systemd[8987]: pi-host.service: Main process exited, code=killed, status=9/KILL
2026-12-01T12:03:46.841615+00:00 us-metal02 systemd[8987]: pi-host.service: Failed with result 'signal'.
2026-12-01T12:03:48.897329+00:00 us-metal02 systemd[8987]: Started pi-host.service - pi-host, the Pi session host for sieun-pi (beside Prime, own session dir).
2026-12-01T12:54:45.154013+00:00 us-metal02 systemd[8987]: Stopping pi-host.service - pi-host, the Pi session host for sieun-pi (beside Prime, own session dir)...
2026-12-01T12:55:44.726287+00:00 us-metal02 systemd[8987]: Stopped pi-host.service - pi-host, the Pi session host for sieun-pi (beside Prime, own session dir).
2026-12-01T15:46:22.459393+00:00 us-metal02 systemd[8987]: Stopping pi-host.service - pi-host, the Pi session host for sieun-pi (beside Prime, own session dir)...
2026-12-01T15:47:22.569946+00:00 us-metal02 systemd[8987]: pi-host.service: State 'stop-sigterm' timed out. Killing.
2026-12-01T15:47:23.032715+00:00 us-metal02 systemd[8987]: pi-host.service: Main process exited, code=killed, status=9/KILL
2026-12-01T15:47:23.033528+00:00 us-metal02 systemd[8987]: Stopped pi-host.service - pi-host, the Pi session host for sieun-pi (beside Prime, own session dir).`;
const HOST_LOG = `2026-11-28T02:18:53.116Z pi-host loop stall 41950 ms from 02:17:59.677Z | ran: durable_doc_get in fcf1e8bb, 25825 ms of it in the stall
2026-12-01T11:50:41.481Z pi-host rlm: d67fa7f8-c1ae-4880-aaab-5bcc89c696ae-1 spawned api keys row menu as conversation 21
2026-12-01T12:04:00.414Z pi-host loop stall 1266 ms from 12:03:57.638Z | ran: durable_wait in 8efadb47
2026-12-01T15:46:22.549Z pi-host SIGTERM: disposing 0 sessions`;
const SINCE = Date.parse("2026-11-25T00:00:00Z");
const DAY = 86_400_000;
/** The text with every timestamp moved by `days`, so 12-01's stalls fall outside their NAMED_STALLS windows. */
const shift = (text: string, days: number): string => text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+(Z|\+00:00)/g, iso => new Date(Date.parse(iso) + days * DAY).toISOString());

test("12-01's freeze and slow stop are stalls with named causes, and a 59.6 s stop and a 42 s loop stall are none", () => {
  const found = stalls(JOURNAL, HOST_LOG, SINCE);
  assert.deepEqual(found.map(one => [new Date(one.from).toISOString(), Math.round(one.seconds), one.how]), [
    ["2026-12-01T11:50:41.481Z", 785, "kill no stop asked for, timed from host.log's last line"],
    ["2026-12-01T15:46:22.459Z", 61, "slow stop"],
  ]);
  assert.match(namedCause(found[0]!) ?? "", /nodejs\/node#67363/);
  assert.match(namedCause(found[1]!) ?? "", /5d8127da1/);
  const out = piCurrent([pkg("@earendil-works/pi-ai", "1.6.1")], { behind: false, line: "match" }, found);
  assert.deepEqual(out.lights[3], { label: "pi-host stalls over 60 s, no named cause, 7 days", value: 0, target: "at most 0", color: "green" });
  assert.equal(out.metrics.pihost_stalls_named, 2);
  assert.deepEqual(out.flagged, []);
});

test("the same stalls two days later have no named cause, so the light is red with a flag each", () => {
  const found = stalls(shift(JOURNAL, 2), shift(HOST_LOG, 2), SINCE);
  const out = piCurrent([pkg("@earendil-works/pi-ai", "1.6.1")], { behind: false, line: "match" }, found);
  assert.deepEqual([out.lights[3]!.value, out.lights[3]!.color], [2, "red"]);
  assert.deepEqual(out.flagged.map(one => one.sig), ["stall@2026-12-03T11:50:41.481Z", "stall@2026-12-03T15:46:22.459Z"]);
});

test("a held loop's lines and its own loop stall line are one stall, timed from the hold's start", () => {
  const log = ["30", "60", "90"].map((held, i) => `2026-12-04T10:0${i}:30.000Z pi-host loop held ${held} s since 09:59:59.500Z | rss 900 MB`).join("\n")
    + "\n2026-12-04T10:01:35.000Z pi-host loop stall 95500 ms from 09:59:59.500Z | ran: durable_doc_get";
  const found = stalls("", log, SINCE);
  assert.deepEqual(found.map(one => [new Date(one.from).toISOString(), Math.round(one.seconds)]), [["2026-12-04T09:59:59.500Z", 96]]);
  assert.equal(found[0]!.how, "loop stall line, loop held lines");
  const before = stalls("", "2026-12-04T00:00:10.000Z pi-host loop held 60 s since 23:59:10.000Z | rss 900 MB", SINCE);
  assert.equal(new Date(before[0]!.from).toISOString(), "2026-12-03T23:59:10.000Z", "a hold that began the day before its line");
});

test("stalls before the window are left out", () => {
  assert.deepEqual(stalls(JOURNAL, HOST_LOG, Date.parse("2026-12-02T00:00:00Z")), []);
});
