/**
 * A run on a box the chat server has no link to reads away, never working (server/host/types.ts `statusOf`, server/agents.ts `agentStatus`).
 * On 11-29, with the owner's Mac asleep since 06:13 KST, 5180 designer and its job showed working dots beside "Mac · away" on the Agents
 * page and the sidebar, and Hosts counted "1 working" on the offline box.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { agentStatus, agentSummary } from "../../server/agents.ts";
import type { AgentRecord } from "../../server/agent-store.ts";
import { statusOf, type DurableThread, type TreeNode } from "../../server/host/types.ts";

const row = (id: string, status: DurableThread["status"], box: string): DurableThread => ({
  id, box, name: id, provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", cwd: "/tmp", createdAt: 1, updatedAt: 2,
  failed: status === "failed", archived: false, preview: "", children: 0, status,
});
const node = (id: number, status: TreeNode["status"]): TreeNode => ({ id, parent: id === 1 ? null : 1, ownerTask: null, name: `n${id}`, depth: id === 1 ? 0 : 1, status, model: null, createdAt: null });
const macAway = (thread: DurableThread): boolean => thread.box === "mac";

test("a run that worked or waited when its box went away reads away, and one that had ended keeps its status", () => {
  assert.deepEqual((["running", "sleeping", "idle", "failed"] as const).map(status => statusOf(status, true)), ["away", "away", "idle", "failed"]);
  assert.deepEqual((["running", "sleeping", "idle", "failed"] as const).map(status => statusOf(status, false)), ["working", "sleeping", "idle", "failed"]);
});

test("an agent whose runs all sit on an away box reads away, and one with a job on a linked box still works", () => {
  assert.equal(agentStatus({ row: row("W", "running", "mac"), tree: [], jobs: [], away: macAway }), "away");
  assert.equal(agentStatus({ row: row("W", "idle", "mac"), tree: [node(1, "idle"), node(2, "running")], jobs: [], away: macAway }), "away");
  assert.equal(agentStatus({ row: row("W", "sleeping", "mac"), tree: [], jobs: [], away: macAway }), "away");
  assert.equal(agentStatus({ row: row("W", "idle", "mac"), tree: [], jobs: [row("J", "running", "mac")], away: macAway }), "away");
  assert.equal(agentStatus({ row: row("W", "running", "mac"), tree: [], jobs: [row("J", "running", "metal")], away: macAway }), "working");
  assert.equal(agentStatus({ row: row("W", "idle", "mac"), tree: [], jobs: [], away: macAway }), "idle");
  assert.equal(agentStatus({ row: row("W", "failed", "mac"), tree: [], jobs: [row("J", "running", "mac")], away: macAway }), "failed");
});

test("an agent's summary carries when its away box last answered, and nothing of it once the box is linked", () => {
  const record = { id: "ag_mac", name: "Mac agent", workThread: "W", room: "dm_mac", host: "mac", createdAt: 1, archived: false } as AgentRecord;
  const rows = { row: row("W", "running", "mac"), tree: [], jobs: [], comm: [{ room: "dm_mac", thread: "C", row: row("C", "running", "mac") }] };
  const away = agentSummary(record, { ...rows, away: macAway }, { model: null, rooms: [], link: { state: "away", since: 1_795_900_428_510 } });
  assert.deepEqual([away.status, away.hostState, away.hostSeenAt, away.comm?.[0]?.status], ["away", "away", 1_795_900_428_510, "away"]);
  const up = agentSummary(record, rows, { model: null, rooms: [], link: { state: "up", since: 5 } });
  assert.deepEqual([up.status, up.hostState, up.hostSeenAt, up.comm?.[0]?.status], ["working", "up", undefined, "working"]);
});
