/**
 * Every new agent gets the two common duties of c249 (#sw-factory-build p234): the check-in every 3 hours as its board push, and the daily
 * "Area review" duty, whose helper (scripts/duties/area-review.ts) reads the agent's day for the job each run starts. A walk's test agent gets the
 * review paused, so a throwaway agent starts no daily job.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/common-duties.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary, CheckInView, DutyRow } from "../../web/src/lib/api/types.ts";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AREA_REVIEW_NAME, areaReviewDuty, BOARD_PUSH_EVERY_MS, hostFolder, liveAppDir } from "../../server/common-duties.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
let fresh: AgentSummary;
let throwaway: AgentSummary;

before(async () => {
  s = await start({ wordMs: 0 });
  fresh = (await s.send("POST", "/api/agents", { name: "fresh agent" })).body;
  throwaway = (await s.send("POST", "/api/agents", { name: "walk throwaway", test: true })).body;
});
after(async () => {
  await s.close();
});

const duties = async (agent: AgentSummary) => (await s.get<{ duties: DutyRow[] }>(`/api/agents/${agent.id}/duties`)).duties;

test("a new agent has the daily Area review duty and a check-in every 3 hours from its start", async () => {
  const review = (await duties(fresh)).filter(row => row.duty.name === AREA_REVIEW_NAME);
  assert.equal(review.length, 1);
  assert.equal(review[0]!.duty.status, "active");
  assert.match(review[0]!.duty.text, /^messy as fuck\.[\s\S]*every 3 hour push completing tasks in the TODO board[\s\S]*p234[\s\S]*\n\nEach day the agent reviews its whole area/);
  assert.equal(review[0]!.duty.schedule.kind, "daily");
  assert.equal(review[0]!.duty.helper, `node ${liveAppDir()}/scripts/duties/area-review.ts --agent ${fresh.id}`);
  // With no open step the view reads the daily interval as everyMs and the setting as planEveryMs (boards.ts `checkIn`).
  const view = await s.get<CheckInView>(`/api/agents/${fresh.id}/check-in`);
  assert.equal(view.planEveryMs ?? view.everyMs, BOARD_PUSH_EVERY_MS);
  assert.equal(BOARD_PUSH_EVERY_MS, 180 * 60_000);
});

test("a walk's test agent shows the Area review duty paused", async () => {
  const review = (await duties(throwaway)).filter(row => row.duty.name === AREA_REVIEW_NAME);
  assert.equal(review.length, 1);
  assert.deepEqual([review[0]!.duty.status, review[0]!.nextAt], ["paused", null]);
});

test("a helper and a duty job run where the chat host keeps the agent's home: its own folder here, or a Mac path's copy under this box's home", () => {
  const home = mkdtempSync(join(tmpdir(), "common-duties-home-"));
  const repo = join(home, "Documents/Github/auto-sns-agent");
  mkdirSync(repo, { recursive: true });
  try {
    assert.deepEqual(areaReviewDuty("ag_seo", "/app"), { name: AREA_REVIEW_NAME, text: areaReviewDuty("ag_seo").text, helper: "node /app/scripts/duties/area-review.ts --agent ag_seo" });
    assert.equal(hostFolder(repo, home), repo);
    assert.equal(hostFolder("/Users/sieunpark/Documents/Github/auto-sns-agent", home), repo);
    assert.equal(hostFolder("/Users/sieunpark/Documents/Github/nothing-here", home), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

