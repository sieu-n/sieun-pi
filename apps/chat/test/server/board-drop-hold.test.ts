/**
 * An agent cannot make an open ask of the owner's disappear (chat-board.ts `withdraws`): its remove or check-off of an ask he has not answered
 * keeps the ask open on For you with the agent's one-sentence why under it, and a second send changes nothing more. The op goes through only
 * when it names his answer (`answered`, a post of his the server checks), when the ask carries his board answer, or when the same call rewords
 * it. His own check or remove on the page settles it. On 12-01 agent factory removed its t13 before he answered it.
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

type Answer = BoardView & { summaries: string[]; error?: string };
const ops = (actor: "agent" | "owner", list: Record<string, unknown>[]) => s.send<Answer>("POST", `/api/threads/${agent.thread}/board`, { actor, ops: list });
const ASK = "Which model should agent factory's jobs run on, Fable 5.2 or Opus 5.5?";
/** A new open ask from the agent, and its id. */
async function ask(text = ASK): Promise<string> {
  const answer = await ops("agent", [{ op: "todo_add", text, choices: ["Fable 5.2", "Opus 5.5"] }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.board!.todos.at(-1)!.id;
}
const todo = async (id: string) => (await s.send<BoardView>("GET", `/api/threads/${agent.thread}/board`)).body.board!.todos.find(entry => entry.id === id);

test("an agent's remove of an open unanswered ask with no why is refused, and nothing in the call is saved", async () => {
  const id = await ask();
  const refused = await ops("agent", [{ op: "plan_add", text: "A step in the same call" }, { op: "todo_remove", id }]);
  assert.equal(refused.status, 400);
  assert.match(String(refused.body.error), new RegExp(`^${id} asks the owner and he has not answered, so it stays on his For you\\. To withdraw it, send the op again with a "why"`));
  const kept = await todo(id);
  assert.ok(kept && !kept.done && !kept.withdrawn);
  const board = (await s.send<BoardView>("GET", `/api/threads/${agent.thread}/board`)).body.board!;
  assert.ok(!board.plan.some(step => step.text === "A step in the same call"));
});

test("a remove, check-off or dropped status with a why withdraws the ask: it stays open with the why, and a second send keeps it there", async () => {
  const id = await ask("Pick the account pool size for the night jobs, 4 or 8 seats?");
  const why = "Rule c31 already answers it.";
  const first = await ops("agent", [{ op: "todo_remove", id, why }]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.match(first.body.summaries[0]!, new RegExp(`^Withdrew ${id} ".+": it stays open on the owner's For you with your why under it until he answers or dismisses it`));
  assert.match(first.body.summaries[0]!, /Go on with the work, and do not send it again/);
  let kept = await todo(id);
  assert.equal(kept?.done, false);
  assert.equal(kept?.withdrawn?.why, why);
  for (const again of [{ op: "todo_remove", id, why: "He set it himself." }, { op: "todo_update", id, done: true, why: "He set it himself." }, { op: "todo_update", id, status: "dropped", why: "He set it himself." }]) {
    const answer = await ops("agent", [again]);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    kept = await todo(id);
    assert.equal(kept?.done, false, `${JSON.stringify(again)} leaves it open`);
    assert.equal(kept?.withdrawn?.why, "He set it himself.");
  }
});

test("his check on the page settles a withdrawn ask and clears its why, and his remove takes it off", async () => {
  const checked = await ask("Keep the old relay box running through the weekend?");
  assert.equal((await ops("agent", [{ op: "todo_update", id: checked, done: true, why: "The box moved on 11-30." }])).status, 200);
  const done = await ops("owner", [{ op: "todo_update", id: checked, done: true }]);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const after = await todo(checked);
  assert.equal(after?.done, true);
  assert.equal(after?.withdrawn, undefined);
  const removed = await ask("Turn the nightly memory sweep back on for the Mac jobs?");
  assert.equal((await ops("agent", [{ op: "todo_remove", id: removed, why: "The sweep runs again." }])).status, 200);
  assert.equal((await ops("owner", [{ op: "todo_remove", id: removed }])).status, 200);
  assert.equal(await todo(removed), undefined);
});

test("an op that names his post as the answer takes the ask off, and an id that names no post of his is refused", async () => {
  const id = await ask("Ship the new duty card to every agent today?");
  const posted = await s.send<{ item: { id: string } }>("POST", `/api/c/${agent.room}/send`, { text: `quiet, yes ship the duty card ${Date.now()}`, requestId: `drop-hold-${Date.now()}` });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const wrong = await ops("agent", [{ op: "todo_remove", id, answered: `${agent.room}/p999` }]);
  assert.equal(wrong.status, 400);
  assert.ok(await todo(id), "a refused id leaves the ask");
  const answer = await ops("agent", [{ op: "todo_remove", id, answered: `${agent.room}/${posted.body.item.id}` }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.match(answer.body.summaries[0]!, new RegExp(`^Removed the todo ".+" after the owner's answer ${agent.room}/${posted.body.item.id}$`));
  assert.equal(await todo(id), undefined);
});

test("an ask he answered on the board goes with no why", async () => {
  const id = await ask("Turn on the new sweep for every room?");
  assert.equal((await ops("owner", [{ op: "todo_update", id, reply: "yes" }])).status, 200);
  const answer = await ops("agent", [{ op: "todo_remove", id }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(await todo(id), undefined);
});

test("a reword in the same call takes the old ask off, and an unrelated add does not count as one", async () => {
  const id = await ask();
  const unrelated = await ops("agent", [{ op: "todo_remove", id }, { op: "todo_add", text: "Approve the new wiki theme on the 5180 demo?" }]);
  assert.equal(unrelated.status, 400);
  const reworded = await ops("agent", [
    { op: "todo_remove", id },
    { op: "todo_add", text: "Agent factory's jobs: run them on Fable 5.2 ($4,024 on 11-30) or move them to Opus 5.5?", choices: ["Fable 5.2", "Opus 5.5"] },
  ]);
  assert.equal(reworded.status, 200, JSON.stringify(reworded.body));
  assert.equal(await todo(id), undefined);
});
