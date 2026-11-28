/**
 * A duty job's brief names the board key it works for by its kind: an agent id `ag_<slug>` as an agent, and a root chat's thread id as a
 * thread. Until 11-23 every brief called the key a thread, so an agent's duty job read "(thread ag_agent-factory)".
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-brief.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { dutyJobBrief } from "../../server/duty-run.ts";
import type { Duty, DutyRunRecord } from "../../web/src/lib/api/shared/chat-duties.ts";

const duty = { id: "d1", name: "Probe", ownerWords: "keep it up", goal: "it stays up", onMiss: "fix it", metrics: [{ key: "up", label: "Up", op: ">=", target: 1, headline: true }],
  schedule: { kind: "daily", at: "07:00" }, precheck: { command: ["node", "probe.ts"], cwd: "/tmp", timeoutMs: 30_000 } } as unknown as Duty;
const record = { duty: "d1", at: 0, slot: 0, trigger: "schedule", ms: 1, verdict: "missed", metrics: {}, summary: "up 0" } as DutyRunRecord;
const brief = (id: string) => dutyJobBrief({ duty, chat: { id, name: "Probe chat" }, at: 0, measure: "up 0", findings: "f", misses: [], record, boardApi: "http://x/board" });

test("a duty brief calls an agent id an agent and a root chat's id a thread", () => {
  assert.match(brief("ag_agent-factory"), /\(agent ag_agent-factory\)/);
  assert.doesNotMatch(brief("ag_agent-factory"), /thread ag_/);
  assert.match(brief("01a14210-4e7d-72c3-aa67-e3d476f4e728"), /\(thread 01a14210-4e7d-72c3-aa67-e3d476f4e728\)/);
});

test("a duty brief tells the job to fix a number at its cause and to count what the precheck skips", () => {
  // 11-28: devops guy's bill check listed PostHog as left out for 26 days, and no job read that as a miss.
  const text = brief("ag_devops-guy");
  assert.match(text, /Trace each missed or flagged number to the workload that makes it[^\n]*fix that cause today; a report of the number is no fix\./);
  assert.match(text, /An item the precheck leaves out or cannot read is not measured, never fine: make the precheck read it and count it\./);
});

test("a duty brief tells the job to close a fix step only on a change that removes the cause, never on a green rerun", () => {
  // 11-27 and 11-28: API portal closed its d2 fix steps p90 and p101 on a green rerun while Bing answered 502 in bursts, and the number came back 4 times.
  const text = brief("ag_api-portal");
  assert.match(text, /Close a fix step only on a change that removes the cause, and name that change in the step's note\./);
  assert.match(text, /A rerun that reads on target with nothing changed is no fix: keep the step open, and measure how often the number swings and why\./);
});

test("a missed metric whose fix step waits on the owner gets a line that starts no job for it", () => {
  const held = { ...record, metrics: { up: { value: 0, target: 1, op: ">=", met: false } }, fixes: { up: { step: "p17", live: false, hold: "t4" } } } as DutyRunRecord;
  const text = dutyJobBrief({ duty, chat: { id: "ag_x", name: "X" }, at: 0, measure: "up 0", findings: "f", misses: [{ key: "up", misses: 2 }] as never, record: held, boardApi: "http://x/board" });
  assert.match(text, /- up: missed 2 runs in a row, fix step p17, which waits on the owner's open For you todo t4: start no job for it and leave p17 as it is until he answers\./);
});

