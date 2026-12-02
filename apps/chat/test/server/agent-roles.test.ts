/**
 * PUT /api/agents/:id/roles keeps on the agent's record the parts it plays for every other agent, and GET /api/agents returns them on its
 * row, where pi-host reads which agent is the platform agent. One agent at most holds a role, and with none `Agents.holder` throws the line
 * every reader logs, since no agent id typed in code stands in for the record (c281). A new sieun-pi skill row belongs to the holder.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/agent-roles.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { seedOwner } from "../../server/skills-model.ts";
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
const SKILL = { kind: "git", repo: "sieun-pi", path: "skills/wiki" } as const;

test("the platform role is one fact on one record: set, listed on GET /api/agents, refused for a second agent, and dropped with []", async () => {
  // The fixture's AI harness VP holds the role, as agent factory does live; drop it to read the role with no holder.
  s.app.agents.rolesSet(s.app.agents.holder("platform"), []);
  assert.throws(() => s.app.agents.holder("platform"), /No agent holds the platform role; set it on one with PUT \/api\/agents\/:id\/roles/);
  assert.throws(() => seedOwner(SKILL, () => s.app.agents.holder("platform").id), /No agent holds the platform role/, "a sieun-pi skill goes to nobody while no agent holds it");

  const one = (await call<AgentSummary>("POST", "/api/agents", { name: "Roles probe one" })).body;
  const two = (await call<AgentSummary>("POST", "/api/agents", { name: "Roles probe two" })).body;
  const set = await call("PUT", `/api/agents/${one.id}/roles`, { roles: ["platform"] });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body, { agent: one.id, roles: ["platform"] });
  assert.equal(s.app.agents.holder("platform").id, one.id);
  assert.deepEqual(seedOwner(SKILL, () => s.app.agents.holder("platform").id), { kind: "agent", id: one.id });

  const rows = (await call<AgentSummary[]>("GET", "/api/agents")).body;
  assert.deepEqual(rows.find(row => row.id === one.id)?.roles, ["platform"]);
  assert.equal("roles" in rows.find(row => row.id === two.id)!, false, "a row with no role carries no roles key");

  const second = await call<{ error: string }>("PUT", `/api/agents/${two.id}/roles`, { roles: ["platform"] });
  assert.equal(second.status, 400);
  assert.match(second.body.error, new RegExp(`${one.id} holds the platform role`));
  for (const bad of [undefined, ["owner"], "platform"]) assert.equal((await call("PUT", `/api/agents/${one.id}/roles`, { roles: bad })).status, 400, JSON.stringify(bad));
  assert.deepEqual(s.app.agents.record(one.id)!.roles, ["platform"], "a refused body changes nothing");

  assert.deepEqual((await call("PUT", `/api/agents/${one.id}/roles`, { roles: [] })).body, { agent: one.id, roles: [] });
  assert.equal("roles" in s.app.agents.record(one.id)!, false);
  assert.throws(() => s.app.agents.holder("platform"), /No agent holds the platform role/);
  assert.equal((await call("PUT", "/api/agents/ag_nobody/roles", { roles: [] })).status, 404);
});
