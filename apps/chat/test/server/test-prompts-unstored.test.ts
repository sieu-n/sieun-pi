/**
 * A walk's test agent leaves no stored prompt: its answer is not written to the cache, and a start empties the ones earlier servers
 * stored (agent-prompt.ts `agentPrompt`, `dropTestPrompts`). The store keeps every cache's rows in memory, and on 11-29 the stored
 * answers of 276 test agents were most of the 229 MB that the caches' rows held of the server's 431 MB heap after a start.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/test-prompts-unstored.test.ts
 * and the same with APPS_CHAT_DB_KINDS=cache, as the live server keeps its caches.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { agentPrompt, dropTestPrompts, forgetPrompts } from "../../server/agent-prompt.ts";
import type { AgentPrompt } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
});
after(async () => {
  forgetPrompts();
  await s.close();
});

const stored = (id: string) => s.app.store.cache<AgentPrompt | null>(`prompt-${id}`, null);

test("a test agent's prompt is built and answered but not stored, an agent's own is stored, and a start empties what test agents left", async () => {
  const made = await s.send("POST", "/api/agents", { name: "prompt walk probe", test: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const probe = (made.body as { id: string }).id;

  const own = await agentPrompt(s.app, agents.harness);
  assert.ok(own.kinds.length > 0);
  assert.deepEqual(stored(agents.harness)?.kinds.map(kind => kind.kind), own.kinds.map(kind => kind.kind), "an agent's answer is stored for the next server");

  const walk = await s.get<AgentPrompt>(`/api/agents/${encodeURIComponent(probe)}/prompt`);
  assert.equal(walk.agent, probe);
  assert.ok(walk.kinds.length > 0, "the walk reads its test agent's prompt as before");
  assert.equal(s.app.store.hasCache(`prompt-${probe}`), false, "and the server stores none of it");

  // What a server before this one stored for the test agent, and for the agent.
  s.app.store.saveCache(`prompt-${probe}`, walk);
  assert.ok(stored(probe));
  assert.equal(await dropTestPrompts(s.app), 1);
  // The cache as rows of chat.sqlite reads an emptied value back as {} and as a file as null; neither is an answer (`storedPrompt`).
  assert.equal(stored(probe)?.kinds, undefined, "a start empties a test agent's stored answer");
  assert.equal(await dropTestPrompts(s.app), 1, "and a later start writes the same empty value, which changes no row");
  assert.ok(stored(agents.harness), "and keeps an agent's");
  // The walk's next read builds again and answers.
  assert.ok((await s.get<AgentPrompt>(`/api/agents/${encodeURIComponent(probe)}/prompt`)).kinds.length > 0);
});
