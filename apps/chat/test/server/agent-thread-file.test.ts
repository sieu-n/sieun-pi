/**
 * `PUT /api/agents/:id/threads/:thread` files an existing thread under an agent, as its job threads are, and refuses any agent's work
 * thread, a comm thread and a thread another agent holds. On 12-02 vent's old thread 1067ba1b held copies of 2,540 of its tool results,
 * filed under nobody, so private-tool-threads.json left it out; filing it under vent puts it in that list.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-thread-file.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

let s: Running;
let owner: Made;
let other: Made;
let old: string;
let otherJob: string;

before(async () => {
  s = await start({ wordMs: 0 });
  owner = (await s.send<Made>("POST", "/api/agents", { name: "thread file owner" })).body;
  other = (await s.send<Made>("POST", "/api/agents", { name: "thread file other" })).body;
  old = (await s.app.host.create({ name: "thread file old copy" })).id;
  otherJob = (await s.app.host.create({ name: "thread file other job" })).id;
  s.app.agents.fileJob(otherJob, s.app.agents.record(other.id)!);
  await s.app.threads.refresh();
});
after(() => s.close());

const file = (agent: string, thread: string) => s.send<{ agent: string; thread: string; error?: string }>("PUT", `/api/agents/${agent}/threads/${thread}`, {});

test("an unfiled thread goes under the agent, and a private agent's thread list in private-tool-threads.json gains it", async () => {
  assert.equal((await s.send("PUT", `/api/agents/${owner.id}/private-tools`, { privateTools: true })).status, 200);
  const filed = await file(owner.id, old);
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  assert.deepEqual(filed.body, { agent: owner.id, thread: old });
  assert.equal(s.app.agentStore.agentOf(old)?.id, owner.id);
  assert.equal((await file(owner.id, old)).status, 200, "filing it again under the same agent is refused");
  const path = join(s.app.agentStore.dir, "private-tool-threads.json");
  const listed = await until(async () => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { agents: Record<string, string[]> }).agents[owner.id] : undefined), threads => !!threads?.includes(old));
  assert.ok(listed!.includes(owner.thread));
});

test("a work thread, a comm thread, another agent's thread and an unknown thread are refused", async () => {
  for (const thread of [other.thread, owner.thread, otherJob]) {
    const refused = await file(owner.id, thread);
    assert.equal(refused.status, 400, `${thread}: ${JSON.stringify(refused.body)}`);
  }
  const comm = await until(async () => s.app.agents.record(other.id)?.comm?.[other.room], Boolean);
  assert.equal((await file(owner.id, comm!)).status, 400);
  assert.equal((await file(owner.id, "no-such-thread")).status, 404);
  assert.equal((await file("ag_no-such-agent", old)).status, 404);
  assert.equal(s.app.agentStore.agentOf(otherJob)?.id, other.id);
});
