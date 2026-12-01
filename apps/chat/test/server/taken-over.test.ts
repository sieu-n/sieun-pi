/**
 * PUT /api/agents/:id/taken-over keeps on the agent's record the chats it took over, which its Area review reads from chat.sqlite to count
 * their owner corrections as its own (scripts/duties/area-review.ts `agentCorrections`). On 12-01 Crawler guy's and the designer's lights
 * read "not measured", since their corrections sit under the Prime chats Crawler VP and frontend bro.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/taken-over.test.ts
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

const call = async <T = any>(method: string, path: string, body: unknown): Promise<{ status: number; body: T }> => {
  const response = await fetch(s.base + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
};

test("the record keeps the chats an agent took over, whole or by correction id, and an empty list drops them", async () => {
  const made = (await call<AgentSummary>("POST", "/api/agents", { name: "Taken over probe", test: true })).body;
  const chats = [{ chat: "01a115e2-9544-7204-b8db-8ce4d5319048" }, { chat: "01a11ba8-9d2c-727c-8ded-38f819ca9f29", ids: ["c211", "c220", "c211"] }];
  const set = await call("PUT", `/api/agents/${made.id}/taken-over`, { chats });
  assert.equal(set.status, 200);
  const kept = [chats[0], { chat: chats[1]!.chat, ids: ["c211", "c220"] }];
  assert.deepEqual(set.body, { agent: made.id, takenOver: kept });
  assert.deepEqual(s.app.agents.record(made.id)!.takenOver, kept);

  for (const bad of [undefined, [{ chat: "" }], [{ chat: "x", ids: [] }], [{ chat: "x", ids: ["211"] }]]) {
    assert.equal((await call("PUT", `/api/agents/${made.id}/taken-over`, { chats: bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(s.app.agents.record(made.id)!.takenOver, kept, "a refused body changes nothing");

  assert.deepEqual((await call("PUT", `/api/agents/${made.id}/taken-over`, { chats: [] })).body, { agent: made.id, takenOver: [] });
  assert.equal("takenOver" in s.app.agents.record(made.id)!, false);
  assert.equal((await call("PUT", "/api/agents/ag_nobody/taken-over", { chats: [] })).status, 404);
});
