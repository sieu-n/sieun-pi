/**
 * d7's quiet lights (duty-health.ts `quietLights`, counted by agent-boards.ts `agentPattern` as kind light_quiet): a light that read a number
 * in the last 7 days and reads not measured in its 2 newest runs puts its agent off the pattern; a renamed light and a light that never read
 * a number do not (p569).
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/agent-boards-quiet.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentPattern } from "../../scripts/duties/agent-boards.ts";
import { helperScript, lightHistory, quietLights } from "../../scripts/duties/duty-health.ts";
import type { DutyRow, DutyRun, Light } from "../../web/src/lib/api/shared/duty.ts";

const NOW = Date.parse("2026-12-04T03:00:00Z");
const DAY = 86_400_000;
const lit = (label: string, value: Light["value"], color: Light["color"] = "green"): Light => ({ label, value, color });
const gone = (label: string): Light => lit(label, "not measured", "amber");
/** Daily runs, newest first, the newest a day before NOW. */
const runs = (...lights: Light[][]): DutyRun[] => lights.map((each, i) => ({ at: NOW - (i + 1) * DAY, trigger: "schedule", ms: 1, lights: each }));
const row = (id: string, list: DutyRun[], status: "active" | "paused" = "active"): DutyRow => ({
  duty: { id, name: `duty ${id}`, text: "", schedule: { kind: "daily", at: "06:00" }, status, helper: "node scripts/duties/x.mjs", createdAt: 0, updatedAt: 0 } as DutyRow["duty"],
  nextAt: NOW + DAY, running: false, runs: list,
});

test("a light with a number and then two runs not measured is counted, with its last number and the helper's commits", () => {
  const duty = row("d1", runs([gone("customer tool calls")], [gone("customer tool calls")], [lit("customer tool calls", "91.3%", "red")]));
  assert.deepEqual(quietLights(duty, NOW).map(each => [each.label, each.lastValue, each.lastAt]), [["customer tool calls", "91.3%", NOW - 3 * DAY]]);
  const out = agentPattern([{ agent: { id: "ag_mcp", name: "mcp" }, duties: [duty], brief: "Prod MCP" }], [], NOW, undefined,
    () => ({ script: "/repo/scripts/duties/x.mjs", commits: ["b5b28b76fc"] }));
  assert.equal(out.counts.lights_quiet, 1);
  assert.equal(out.counts.agents_off_pattern, 1);
  assert.deepEqual(out.flagged.filter(flag => flag.kind === "light_quiet").map(flag => flag.excerpt), [
    `mcp: d1 "duty d1": the light "customer tool calls" last read 91.3% at 12-01 12:00 KST and reads "not measured" in its 2 newest runs; commits to /repo/scripts/duties/x.mjs since: b5b28b76fc`,
  ]);
});

test("one run not measured, a failed run between, and amber with no number", () => {
  assert.deepEqual(quietLights(row("d1", runs([gone("uptime")], [lit("uptime", "100%")])), NOW), []);
  const failed: DutyRun[] = runs([gone("calls")], [], [gone("calls")], [lit("calls", "92%")]);
  failed[1] = { ...failed[1]!, error: "exit 1" };
  assert.equal(quietLights(row("d1", failed), NOW).length, 1);
  assert.equal(quietLights(row("d1", runs([lit("sent", "its job has sent nothing yet", "amber")], [lit("sent", "nothing yet", "amber")], [lit("sent", "0 reports")])), NOW).length, 1);
  assert.equal(quietLights(row("d1", runs([gone("calls")], [gone("calls")], [lit("calls", "92%")]), "paused"), NOW).length, 0);
});

test("a renamed light that reads a number is not counted, and one that went quiet is matched to its old label", () => {
  const renamed = row("d1", runs([lit("prod checks failing", "0")], [lit("prod checks failing", "1", "red")], [lit("prod checks failing now", "1", "red")]));
  assert.deepEqual(quietLights(renamed, NOW), []);
  assert.deepEqual(lightHistory(renamed.runs, 0).map(read => read.light.label), ["prod checks failing", "prod checks failing", "prod checks failing now"]);
  const quiet = row("d6", runs(
    [lit("units", "0"), gone("proxy jobs over 5x")], [lit("units", "0"), gone("proxy jobs over 5x")], [lit("units", "0"), lit("approved proxy lines over", "2", "red")],
  ));
  assert.deepEqual(quietLights(quiet, NOW).map(each => [each.label, each.lastLabel, each.lastValue]), [["proxy jobs over 5x", "approved proxy lines over", "2"]]);
});

test("a light that was never measured, or last read a number over 7 days ago, is not counted", () => {
  assert.deepEqual(quietLights(row("d12", runs([gone("Mac servers")], [gone("Mac servers")], [gone("Mac servers")])), NOW), []);
  const old = runs([gone("pace")], [gone("pace")], ...Array.from({ length: 6 }, () => [gone("pace")]), [lit("pace", "39 GB")]);
  assert.deepEqual(quietLights(row("d4", old), NOW), []);
  const out = agentPattern([{ agent: { id: "ag_dev", name: "devops guy" }, duties: [row("d12", runs([gone("Mac servers")], [gone("Mac servers")]))], brief: "boxes" }], [], NOW);
  assert.equal(out.counts.lights_quiet, 0);
});

test("the helper script is the last script word, in the folder its cd names or the agent's home", () => {
  assert.equal(helperScript("node scripts/duties/search/prod-mcp.mjs", "/home/sieun/Documents/Github/auto-sns-agent"), "/home/sieun/Documents/Github/auto-sns-agent/scripts/duties/search/prod-mcp.mjs");
  assert.equal(helperScript("cd /opt/app/legacy && node --import tsx scripts/duties/portal-uptime.ts", "/home/x"), "/opt/app/legacy/scripts/duties/portal-uptime.ts");
  assert.equal(helperScript("echo hi", "/home/x"), null);
});
