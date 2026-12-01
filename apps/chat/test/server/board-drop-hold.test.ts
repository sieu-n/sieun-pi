/**
 * An agent's remove or check-off of an open ask the owner has not answered is held once (chat-board.ts `dropHold`): on 12-01 agent factory
 * removed its t13 before he answered it. The same op with a one-sentence `why` goes through and the board keeps the why in `dropped` for
 * d7. The owner's own remove, an ask he answered and a reword in the same call are never held.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/board-drop-hold.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary, BoardView } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

let s: Running;
let agent: AgentSummary;

before(async () => {
  s = await start({ wordMs: 0 });
  agent = (await s.send("POST", "/api/agents", { name: "board drop hold" })).body;
  await until(async () => s.app.threads.thread(agent.thread)?.status, status => status !== "running");
});
after(() => s.close());

const ops = (actor: "agent" | "owner", list: Record<string, unknown>[]) =>
  s.send<BoardView & { summaries: string[]; error?: string }>("POST", `/api/threads/${agent.thread}/board`, { actor, ops: list });
const ASK = "Which model should agent factory's jobs run on, Fable 5.2 or Opus 5.5?";
/** A new open ask from the agent, and its id. */
async function ask(text = ASK): Promise<string> {
  const answer = await ops("agent", [{ op: "todo_add", text, choices: ["Fable 5.2", "Opus 5.5"] }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.board!.todos.at(-1)!.id;
}
const todo = async (id: string) => (await s.send<BoardView>("GET", `/api/threads/${agent.thread}/board`)).body.board!.todos.find(entry => entry.id === id);

test("an agent's remove of an open unanswered ask is held, and nothing in the call is saved", async () => {
  const id = await ask();
  const held = await ops("agent", [{ op: "plan_add", text: "A step in the same call" }, { op: "todo_remove", id }]);
  assert.equal(held.status, 400);
  assert.match(String(held.body.error), new RegExp(`^Held, and nothing in this call was saved: ${id} "Which model`));
  assert.match(String(held.body.error), /"why" of one sentence/);
  assert.ok(await todo(id), "the ask stays on the board");
  const board = (await s.send<BoardView>("GET", `/api/threads/${agent.thread}/board`)).body.board!;
  assert.ok(!board.plan.some(step => step.text === "A step in the same call"));
  const checked = await ops("agent", [{ op: "todo_update", id, done: true }]);
  assert.equal(checked.status, 400);
  assert.equal((await todo(id))!.done, false);
});

test("the same op with a why goes through, and the board keeps the ask and its why", async () => {
  const id = await ask("Pick the account pool size for the night jobs, 4 or 8 seats?");
  const why = "He set the pool size himself in the DM at 09:12.";
  const answer = await ops("agent", [{ op: "todo_remove", id, why }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(await todo(id), undefined);
  assert.match(answer.body.summaries[0]!, /keeps the why "He set the pool size/);
  const kept = answer.body.board!.dropped!.find(entry => entry.id === id)!;
  assert.deepEqual({ how: kept.how, why: kept.why, text: kept.text }, { how: "removed", why, text: "Pick the account pool size for the night jobs, 4 or 8 seats?" });
  const second = await ask("Turn the nightly memory sweep back on for the Mac jobs?");
  const done = await ops("agent", [{ op: "todo_update", id: second, done: true, why: "The sweep job turned it back on at his ask in #ops." }]);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.board!.dropped!.find(entry => entry.id === second)!.how, "checked");
});

test("the owner's own remove is never held and keeps nothing", async () => {
  const id = await ask("Keep the old relay box running through the weekend?");
  const answer = await ops("owner", [{ op: "todo_remove", id }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(await todo(id), undefined);
  assert.ok(!(answer.body.board!.dropped ?? []).some(entry => entry.id === id));
});

test("an ask the owner answered goes with no why", async () => {
  const id = await ask("Ship the new duty card to every agent today?");
  assert.equal((await s.send("POST", `/api/threads/${agent.thread}/board`, { actor: "owner", ops: [{ op: "todo_update", id, reply: "yes" }] })).status, 200);
  const answer = await ops("agent", [{ op: "todo_remove", id }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(await todo(id), undefined);
});

test("a reword in the same call goes with no why, and an unrelated add does not count as one", async () => {
  const id = await ask();
  const unrelated = await ops("agent", [{ op: "todo_remove", id }, { op: "todo_add", text: "Approve the new wiki theme on the 5180 demo?" }]);
  assert.equal(unrelated.status, 400);
  const reworded = await ops("agent", [
    { op: "todo_remove", id },
    { op: "todo_add", text: "Agent factory's jobs: run them on Fable 5.2 ($4,024 on 11-30) or move them to Opus 5.5?", choices: ["Fable 5.2", "Opus 5.5"] },
  ]);
  assert.equal(reworded.status, 200, JSON.stringify(reworded.body));
  assert.equal(await todo(id), undefined);
  assert.ok(!(reworded.body.board!.dropped ?? []).some(entry => entry.id === id));
});
