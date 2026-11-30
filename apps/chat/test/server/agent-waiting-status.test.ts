/**
 * An agent whose own run waits for a working slot or an account reads sleeping on its card, the status pi-host's status event gives the
 * page. pi-host's tree names the work thread's root conversation running from its run's start to its end, also while the run waits,
 * when the thread's row and status event say sleeping. Until 11-30 the card counted that node, so the page showed Waiting from the
 * event, Working from the next card and Waiting again from the next event: 63 such cards in 952 s on live, one agent for 26.5 s
 * (~/work/p445-agents-reds/flips/README.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-waiting-status.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { agentStatus } from "../../server/agents.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread, TreeNode } from "../../server/host/types.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

let s: Running;
let live: LiveClient;
before(async () => {
  s = await start();
  live = await s.live();
});
after(async () => {
  live.close();
  await s.close();
});

test("a work thread whose run waits reads sleeping, and a job that runs in it or beside it still reads working", async () => {
  const host = s.host as FixtureHost;
  const made = await s.send<AgentSummary>("POST", "/api/agents", { name: "waits for a slot" });
  assert.equal(made.status, 200);
  const agent = made.body;
  assert.ok(agent.room, "a new agent has its DM room");
  const room = agent.room;
  const thread = host.threadsById.get(agent.thread)!;
  const root = thread.nodes[0]!;
  // pi-host sends a thread's status only to a server that watches it, as each page makes the server do for every agent's work thread.
  live.watch(agent.thread);
  await live.waitFor(e => e.type === "status" && e.conversation === agent.thread);
  /** What pi-host does at each change of the thread's wake: the row takes the status and each watcher hears of it. */
  const setStatus = (status: DurableThread["status"]): void => host["setStatus"](thread, status);
  const listed = async (): Promise<AgentSummary["status"] | undefined> => {
    await s.app.threads.poll();
    return (await s.get<AgentSummary[]>("/api/agents")).find(a => a.id === agent.id)?.status;
  };
  type Card = Extract<LiveEvent, { type: "agent" }>;
  /** The agent's first card from event `from` on. */
  const cardFrom = (from: number, status?: AgentSummary["status"]): Promise<Card> =>
    live.waitFor((e): e is Card => live.events.indexOf(e) >= from && e.type === "agent" && e.agent.id === agent.id && (!status || e.agent.status === status), 5_000);
  // The list reads the tree only of a thread with a job.
  const job = host.addChild(thread, 1, "a job that ended", Date.now());

  setStatus("running");
  root.status = "running";
  assert.equal(await listed(), "working", "the run is on");
  await cardFrom(0, "working");

  const from = live.events.length;
  setStatus("sleeping");
  assert.equal(root.status, "running", "the run is still in flight");
  assert.equal(await listed(), "sleeping", "the run waits: the row and the status event say sleeping, the tree's root says running");
  assert.equal((await cardFrom(from)).agent.status, "sleeping", "the next card has the status the status event gave");

  job.status = "running";
  assert.equal(await listed(), "working", "a job conversation that runs in the work thread counts");
  job.status = "idle";
  assert.equal(await listed(), "sleeping");

  root.status = "idle";
  setStatus("idle");
  assert.equal(await listed(), "idle", "the run ended");
});

test("agentStatus counts the row, the job conversations and the job threads, and not the root conversation's node", () => {
  const row = (id: string, status: DurableThread["status"]): DurableThread => ({
    id, name: id, provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "high", cwd: "/tmp", createdAt: 1, updatedAt: 2,
    failed: status === "failed", archived: false, preview: "", children: 0, status,
  });
  const node = (id: number, status: TreeNode["status"]): TreeNode => ({ id, parent: id === 1 ? null : 1, ownerTask: null, name: `n${id}`, depth: id === 1 ? 0 : 1, status, model: null, createdAt: null });
  assert.equal(agentStatus({ row: row("W", "sleeping"), tree: [node(1, "running")], jobs: [] }), "sleeping");
  assert.equal(agentStatus({ row: row("W", "idle"), tree: [node(1, "running")], jobs: [] }), "idle");
  assert.equal(agentStatus({ row: row("W", "running"), tree: [node(1, "idle")], jobs: [] }), "working");
  assert.equal(agentStatus({ row: row("W", "sleeping"), tree: [node(1, "running"), node(2, "running")], jobs: [] }), "working");
  assert.equal(agentStatus({ row: row("W", "sleeping"), tree: [node(1, "running")], jobs: [row("J", "running")] }), "working");
});
