/**
 * POST /api/usage/agents names the agent of each thread it is given: the work thread, a comm thread and a root job thread filed under the
 * agent, and no key for a thread no agent holds. sieun-pi's usage collector writes that name on every model call row on every box, so the
 * Mac, which runs no chat server, names its rows through its agent relay's chat proxy (components/usage-collector clients/pi_host.py).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/usage-agents.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;

before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const response = await fetch(s.base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as T };
};

test("each thread of an agent reads as the agent's name, and a thread no agent holds has no key", async () => {
  const agent = (await call<AgentSummary>("POST", "/api/agents", { name: "Usage name probe" })).body;
  const job = (await call<AgentSummary>("POST", "/api/agents", { name: "usage probe job", kind: "job", parent: agent.id })).body;
  const record = s.app.agents.record(agent.id)!;
  const comm = await s.app.agents.ensureComm(record);
  assert.notEqual(comm, agent.thread);
  const loose = "00000000-0000-4000-8000-000000000000";
  const answer = await call<{ agents: Record<string, string> }>("POST", "/api/usage/agents", { threads: [agent.thread, job.thread, comm, loose] });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.agents, { [agent.thread]: "Usage name probe", [job.thread]: "Usage name probe", [comm]: "Usage name probe" });

  await call("PATCH", `/api/c/${agent.room}`, { name: "Usage name probe renamed" });
  assert.equal((await call<{ agents: Record<string, string> }>("POST", "/api/usage/agents", { threads: [job.thread] })).body.agents[job.thread], "Usage name probe renamed",
    "a rename shows on the next read");

  for (const bad of [undefined, { threads: "x" }, { threads: [1] }]) assert.equal((await call("POST", "/api/usage/agents", bad)).status, 400, JSON.stringify(bad));
});
