/**
 * A call from a test agent's fenced command, which pi-host's chat proxy names with `x-pi-fence-agent` (server/fence-guard.ts):
 * 1. reads only its own threads, agent and rooms, and of the writes makes only a wake on its own thread and its own wiki and workspace pages, so a board op,
 *    a duty set or run, a room post, a model change and a wake on another agent's thread are refused with 403;
 * 2. a header that names no test agent is refused, and a call without the header is untouched;
 * 3. a test agent's thread sets no check wake, whoever asks, since the server runs a check's command outside the fence.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/fence-guard.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FIXTURE_IDS } from "../../server/fixture/seed.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { start } from "./helpers.ts";

const HOUR = 3_600_000;

test("a fenced call of a test agent changes only its own wakes and pages, and a test agent's thread sets no check wake", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-fence-guard-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const chat = await start({ dataDir });
  t.after(() => chat.close());
  const made = await chat.send("POST", "/api/agents", { name: "fence guard walk", test: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const agent = made.body as { id: string; room: string };
  const own = chat.app.agents.record(agent.id)!.workThread;
  const as = async (who: string | undefined, method: string, path: string, body?: unknown) => {
    const response = await fetch(chat.base + path, {
      method, headers: { "content-type": "application/json", ...(who ? { [FENCE_AGENT_HEADER]: who } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as { error?: string } };
  };
  const time = { conversation: 1, on: { kind: "time", at: Date.now() + HOUR }, note: "look" };
  const check = { conversation: 1, on: { kind: "check", command: "true", every: 5, at: Date.now() + HOUR }, note: "check" };

  // Its own wake and reads go through, and another agent's duties stay closed (fence-lists.test.ts has the rest of its reads).
  assert.equal((await as(agent.id, "POST", `/api/threads/${own}/wakes`, { ...time, id: `${own}-1-own` })).status, 200);
  assert.notEqual((await as(agent.id, "GET", `/api/agents/${agent.id}/duties`)).status, 403);
  assert.equal((await as(agent.id, "GET", `/api/agents/${FIXTURE_IDS.vent}/duties`)).status, 403);

  // Each write it has no business making is refused, and changes nothing.
  const refused: [string, string, unknown?][] = [
    ["POST", `/api/agents/${agent.id}/board`, { ops: [{ op: "plan_add", text: "ship it" }] }],
    ["POST", `/api/agents/${FIXTURE_IDS.vent}/board`, { ops: [{ op: "plan_add", text: "ship it" }] }],
    ["POST", `/api/agents/${agent.id}/duties`, { name: "x", text: "x", schedule: { kind: "daily", at: "06:00" }, helper: "touch /tmp/p525" }],
    ["POST", `/api/agents/${agent.id}/duties/d1/run`, {}],
    ["POST", `/api/c/${agent.room}/send`, { text: "as the owner", requestId: "p525-guard" }],
    ["PATCH", `/api/c/${agent.room}`, { archived: true }],
    ["POST", "/api/agents", { name: "spawned", test: true }],
    ["POST", `/api/threads/${FIXTURE_IDS.vent}/wakes`, { ...time, id: `${FIXTURE_IDS.vent}-1-x` }],
    ["PUT", "/wiki/agents/vent/notes.md", { content: "x" }],
    ["PUT", "/wiki/agents/fence-guard-walk/../vent/notes.md", { content: "x" }],
    ["POST", "/wiki/api/agent/sessions", { slug: "x", agent: "vent" }],
    ["POST", "/wiki/api/agent/assets", {}],
  ];
  for (const [method, path, body] of refused) {
    const answer = await as(agent.id, method, path, body);
    assert.equal(answer.status, 403, `${method} ${path}: ${JSON.stringify(answer.body)}`);
    assert.match(answer.body.error ?? "", /^Refused: /);
  }
  assert.equal(chat.app.agents.record(agent.id)!.archived ?? false, false);
  // Its own wiki folder passes this guard and goes on to the wiki's own check (wiki/reach.ts); the fixture has no wiki engine behind it.
  assert.notEqual((await as(agent.id, "PUT", `/wiki/agents/${chat.app.agents.record(agent.id)!.slug}/notes.md`, { content: "x" })).status, 403);
  assert.equal(chat.app.boards.db.wakes.list().some(({ id }) => id === `${FIXTURE_IDS.vent}-1-x`), false);

  // A header that names a real agent, or no agent, is refused; a call without the header is the owner's as before.
  assert.equal((await as(FIXTURE_IDS.vent, "POST", `/api/threads/${own}/wakes`, { ...time, id: `${own}-1-real` })).status, 403);
  assert.equal((await as(undefined, "POST", `/api/threads/${FIXTURE_IDS.vent}/wakes`, { ...time, id: `${FIXTURE_IDS.vent}-1-owner` })).status, 200);

  // A check wake on a test agent's thread is refused from any caller; a real agent's thread keeps it.
  for (const who of [agent.id, undefined]) {
    const answer = await as(who, "POST", `/api/threads/${own}/wakes`, { ...check, id: `${own}-1-check-${who ?? "owner"}` });
    assert.notEqual(answer.status, 200, JSON.stringify(answer.body));
    assert.match(answer.body.error ?? "", /sets no check wake|^Refused: /);
  }
  assert.equal((await as(undefined, "POST", `/api/threads/${FIXTURE_IDS.vent}/wakes`, { ...check, id: `${FIXTURE_IDS.vent}-1-check` })).status, 200);
});
