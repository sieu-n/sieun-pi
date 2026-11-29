// 11-30 04:01 KST: sw factory release-ea8ebd0 (c258) gave each :5184 duty run lights in place of a verdict, and d9 read every :5184 duty as
// pending, so duties_green_pct counted the Prime chats alone. d9 reads a :5184 duty's colour as its card does, the worst light of the newest
// run, counts a green or red one in duties_green_pct and leaves prime_duties_green_pct to the Prime chats.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DutyRow, DutyRun, Light, LightColor } from "../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { appsFleetDuties, readAppsChats } from "../scripts/duties/chat-system-apps.ts";
import { chatSystemOutput, fleetShares, type RedDuty } from "../scripts/duties/chat-system.ts";

const now = Date.parse("2026-11-30T00:00:00Z");
const hour = 3_600_000;
const light = (label: string, color: LightColor): Light => ({ label, value: color === "amber" ? "not measured" : 1, target: "at most 0", color });
const run = (ago: number, lights: Light[], extra: Partial<DutyRun> = {}): DutyRun => ({ at: now - ago * hour, trigger: "schedule", ms: 900, lights, ...extra });
const row = (id: string, name: string, runs: DutyRun[], status: "active" | "paused" = "active"): DutyRow => ({
  duty: { id, name, text: `${name}, in his words.`, schedule: { kind: "daily", at: "06:30" }, helper: "node check.mjs", status,
    createdAt: now - 72 * hour, updatedAt: now - 72 * hour, runCount: runs.length, ...runs[0] ? { lastRunAt: runs[0].at } : {} },
  nextAt: status === "paused" ? null : now + hour, running: false, runs });

const FIXTURE: Record<string, unknown> = {
  "/api/agents": [{ id: "ag_api-portal", name: "API portal", kind: "chat" }],
  "/api/agents/ag_api-portal/duties": { duties: [
    row("d1", "Portal stays up", [run(1, [light("uptime", "green"), light("probes down", "green")])]),
    row("d2", "Portal matches crawler", [run(1, [light("routes off", "green"), light("drift", "red")]), run(25, [light("routes off", "red")]), run(49, [light("routes off", "green")])]),
    row("d3", "DM outreach works", [run(1, [light("sends", "amber"), light("errors", "green")])]),
    row("d4", "Customer API failures", [run(1, [], { error: "exit 1: Error: fetch failed" }), run(25, [light("failures", "green")])]),
    row("d5", "Portal architecture", []),
    row("d6", "API status board", [run(1, [light("broken panels", "red")])], "paused"),
  ] },
};
const get = async (url: string): Promise<unknown> => FIXTURE[url.replace("http://chat.test", "")];

test("a :5184 duty reads its card's colour: green or red by the worst light of its newest run, else pending", async () => {
  const { chats, error } = await readAppsChats("http://chat.test", get);
  assert.equal(error, undefined);
  const duties = chats.flatMap(chat => appsFleetDuties(chat));
  assert.deepEqual(duties.map(duty => [duty.duty, duty.green, duty.pending ?? false, duty.misses]), [
    ["d1", true, false, 0],
    ["d2", false, false, 2],
    ["d3", false, true, 0],
    ["d4", false, true, 0],
    ["d5", false, true, 0],
  ], "an amber light reads not measured, a failed helper and a duty with no run read nothing, and a paused duty is not counted");
  const out = chatSystemOutput({ names: new Map([["ag_api-portal", "API portal (:5184)"]]), stuck: [], upkeep: [], idleGoals: [], followUps: [], stuckDuties: [],
    detail: "/tmp/d9.md", noPush: new Set(["ag_api-portal"]),
    fleet: { ...fleetShares(duties, new Set(["ag_api-portal"])), red: duties.filter(duty => !duty.green && !duty.pending) as RedDuty[] } });
  assert.equal(out.metrics.duties_green_pct, 50);
  assert.equal(out.metrics.prime_duties_green_pct, 100);
  assert.deepEqual(out.flagged!.map(slice => slice.kind), ["sw_factory_red"]);
  assert.match(out.flagged![0]!.excerpt, /^API portal \(:5184\) d2 is red in :5184 chats/);
});
