/**
 * The status a page gives an agent when a status event of its work thread comes in (web/src/lib/api/agent-status.ts). On 11-29 the Agents
 * page showed agent factory as "Idle" with "1070 jobs, 6 working" on one card, while GET /api/agents read working.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentStatusAfter } from "../../web/src/lib/api/agent-status.ts";

const jobs = [
  { status: "working" as const, agent: { id: "ag_agent-factory" } },
  { status: "idle" as const, agent: { id: "ag_agent-factory" } },
  { status: "working" as const, archived: true, agent: { id: "ag_vent" } },
  { status: "sleeping" as const, agent: { id: "ag_seo" } },
];

test("an agent whose own turn ended stays working while one of its jobs works", () => {
  assert.equal(agentStatusAfter("idle", "ag_agent-factory", jobs), "working");
  assert.equal(agentStatusAfter("sleeping", "ag_agent-factory", jobs), "working");
});

test("an agent with no working job takes its own turn's status", () => {
  assert.equal(agentStatusAfter("idle", "ag_vent", jobs), "idle", "an archived job does not count");
  assert.equal(agentStatusAfter("idle", "ag_seo", jobs), "idle", "a job that waits does not count");
  assert.equal(agentStatusAfter("sleeping", "ag_mcp", jobs), "sleeping");
});

test("a failed or working turn reads as it is", () => {
  assert.equal(agentStatusAfter("failed", "ag_agent-factory", jobs), "failed");
  assert.equal(agentStatusAfter("working", "ag_vent", jobs), "working");
});
