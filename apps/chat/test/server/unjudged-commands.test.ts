/**
 * The count of commands no auto-sns-agent repo rule judged, in agent factory's Area review (scripts/duties/unjudged-commands.ts), read from
 * log lines as packages/sieun-rules/src/unjudged.ts writes them.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cardLights } from "../../scripts/duties/area-review.ts";
import { linesSince, readLocal, unjudgedReview } from "../../scripts/duties/unjudged-commands.ts";

const NOW = Date.parse("2026-12-04T18:00:00Z");
const SINCE = NOW - 86_400_000;
const ERROR = "Cannot find module '/home/sieun/Documents/Github/auto-sns-agent/.cache/ci/import-specs.mjs'";
const line = (ts: string, layer: string, box = "us-metal02") =>
  JSON.stringify({ ts, box, layer, session: "72ba1ed2-e04e-4284-a4da-3547edb6a3d9", cwd: "/home/sieun/Documents/Github/auto-sns-agent", command: "git push origin HEAD:refs/probe/x", error: ERROR });
const LOG = [
  line("2026-12-03T17:00:00.000Z", "kernel"),
  line("2026-12-04T17:01:00.000Z", "kernel"),
  "{torn",
  line("2026-12-04T17:02:00.000Z", "tool_call"),
  line("2026-12-04T17:03:00.000Z", "kernel"),
  "",
].join("\n");

test("only the lines of the window count, and a torn line is skipped", () => {
  assert.deepEqual(linesSince(LOG, SINCE).map(one => one.ts), ["2026-12-04T17:01:00.000Z", "2026-12-04T17:02:00.000Z", "2026-12-04T17:03:00.000Z"]);
});

test("a log that is not there reads 0 with a green light, and one that cannot be read leaves the metric out", () => {
  const dir = mkdtempSync(join(tmpdir(), "unjudged-"));
  try {
    const missing = unjudgedReview("ag_agent-factory", [readLocal(SINCE, join(dir, "none.jsonl"), "us-metal02")]);
    assert.deepEqual(missing.metrics, { unjudged_commands_24h: 0 });
    assert.deepEqual(missing.flagged, []);
    assert.equal(missing.lights[0]!.color, "green");
    mkdirSync(join(dir, "folder.jsonl"));
    const unread = unjudgedReview("ag_agent-factory", [readLocal(SINCE, join(dir, "folder.jsonl"), "us-metal02")]);
    assert.deepEqual(unread.metrics, {});
    assert.equal(unread.lights[0]!.color, "amber");
    assert.equal(unread.lights[0]!.value, "not measured");
    assert.match(unread.flagged[0]!.excerpt, /did not read us-metal02's log: .*folder\.jsonl could not be read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a count above 0 is one red item with the count by box and layer and the first error; a Mac that did not answer is an item", () => {
  const dir = mkdtempSync(join(tmpdir(), "unjudged-"));
  try {
    writeFileSync(join(dir, "u.jsonl"), LOG);
    const mac = { box: "mac", lines: linesSince(line("2026-12-04T16:00:00.000Z", "kernel", "mac"), SINCE) };
    const review = unjudgedReview("ag_agent-factory", [readLocal(SINCE, join(dir, "u.jsonl"), "us-metal02"), mac]);
    assert.deepEqual(review.metrics, { unjudged_commands_24h: 4 });
    assert.equal(review.lights[0]!.color, "red");
    assert.equal(review.flagged.length, 1);
    const excerpt = review.flagged[0]!.excerpt;
    assert.match(excerpt, /^4 commands in the last 24 h ran with no auto-sns-agent repo rule judging them/);
    assert.match(excerpt, /2 on us-metal02 at the kernel layer, 1 on us-metal02 at the tool_call layer, 1 on mac at the kernel layer/);
    assert.match(excerpt, /The first, at 2026-12-04T16:00:00.000Z on mac, failed with: Cannot find module .*import-specs\.mjs/);
    const away = unjudgedReview("ag_agent-factory", [readLocal(SINCE, join(dir, "u.jsonl"), "us-metal02"), { box: "mac", notRead: "ssh mac failed: timed out" }]);
    assert.deepEqual(away.metrics, { unjudged_commands_24h: 3 });
    assert.deepEqual(away.flagged.map(flag => flag.kind), ["source_error", "unjudged_commands"]);
    assert.match(away.flagged[0]!.excerpt, /did not read mac's log: ssh mac failed: timed out/);
    const quiet = unjudgedReview("ag_agent-factory", [{ box: "us-metal02", lines: [] }, { box: "mac", notRead: "ssh mac failed: timed out" }]);
    assert.deepEqual(quiet.metrics, {});
    assert.equal(quiet.lights[0]!.value, "not measured");
    assert.equal(quiet.lights[0]!.color, "amber");
    assert.deepEqual(quiet.flagged.map(flag => flag.kind), ["source_error"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on the card a red count shows after the headline even when three other lights are red", () => {
  const red = (label: string) => ({ label, value: 1, target: "at most 0", color: "red" as const });
  const headline = { label: "corrections not in memory", value: 0, target: "at most 0", color: "green" as const };
  const review = unjudgedReview("ag_agent-factory", [{ box: "us-metal02", lines: linesSince(LOG, SINCE) }]);
  const shown = cardLights([headline, ...review.lights, red("spec files red"), red("test files red"), red("public files")]);
  assert.deepEqual(shown.map(one => one.label), ["corrections not in memory", "commands that ran with no repo guard, 24 h", "spec files red", "test files red"]);
});
