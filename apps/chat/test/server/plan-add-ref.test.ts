/**
 * p594: a plan_add that named its own id got the board's next free id instead, so a later op of the same call that named the picked id hit an
 * older step. At 03:44Z on 12-05 the designer's check-in job added goal "p81" and a step under "p81"; the goal became p82, and the step went
 * under the board's own p81 as p83 and reopened it. Such a call is refused whole with 400 now, and a goal and its steps go in one call by `ref`.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/plan-add-ref.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary, BoardView } from "../../web/src/lib/api/types.ts";
import type { PlanItem } from "../../web/src/lib/api/shared/types.ts";
import { PLAN_ADD_ID } from "../../web/src/lib/api/shared/chat-board.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until, type Running } from "./helpers.ts";

const GOAL = "Fix the three build findings fable's 12-05 read gave the designer";
const STEP = "Empty-page sketches take their stage words and the plan price from the app";
const NOTE = "Done when fable's reread shows each row gone.";

let s: Running;
let agent: AgentSummary;
let job: { id: string; name: string };
let walk: string;

before(async () => {
  s = await start({ wordMs: 0 });
  agent = (await s.send("POST", "/api/agents", { name: "plan add ref" })).body;
  await until(async () => s.app.threads.thread(agent.thread)?.status, status => status !== "running");
  const row = (s.host as FixtureHost).addThread({ name: "check-in designer 12:40", createdAt: Date.now() }).row;
  await s.app.threads.refresh();
  s.app.agents.alias(row.id, agent.id);
  job = { id: row.id, name: row.name };
  const added = await post(agent.thread, [{ op: "plan_add", text: "Walk the demo's pack buy to three ready mailboxes", note: NOTE }]);
  walk = added.body.board!.plan.at(-1)!.id;
  assert.equal((await post(agent.thread, [{ op: "plan_update", id: walk, status: "done" }])).status, 200);
});
after(() => s.close());

const post = (thread: string, ops: Record<string, unknown>[]) => s.send<BoardView & { error?: string }>("POST", `/api/threads/${thread}/board`, { actor: "agent", ops });
const find = (items: readonly PlanItem[], id: string): PlanItem | undefined => {
  for (const item of items) { if (item.id === id) return item; const below = find(item.children, id); if (below) return below; }
  return undefined;
};
const board = async () => (await s.send<BoardView>("GET", `/api/threads/${agent.thread}/board`)).body.board!;

test("the designer's call, a goal with an id and a step under that id, is refused with 400 and reopens nothing", async () => {
  const rev = (await board()).rev;
  const answer = await post(job.id, [
    { op: "plan_add", id: walk, text: GOAL, status: "doing", note: NOTE },
    { op: "plan_add", parent: walk, text: STEP, status: "doing", note: NOTE },
  ]);
  assert.equal(answer.status, 400);
  assert.match(JSON.stringify(answer.body), new RegExp(PLAN_ADD_ID.slice(0, 40)));
  const after = await board();
  assert.equal(after.rev, rev);
  assert.equal(find(after.plan, walk)!.status, "done");
  assert.deepEqual(find(after.plan, walk)!.children, []);
});

test("a plan_add with no id still adds a goal", async () => {
  const answer = await post(agent.thread, [{ op: "plan_add", text: "A goal with no id", note: NOTE }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.board!.plan.at(-1)!.text, "A goal with no id");
});

test("a job's goal with a ref and its step under that ref go in one call, both owned by the job", async () => {
  const answer = await post(job.id, [
    { op: "plan_add", ref: "goal", text: GOAL, status: "doing", note: NOTE },
    { op: "plan_add", parent: "goal", text: STEP, status: "doing", note: NOTE },
  ]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const goal = answer.body.board!.plan.at(-1)!;
  assert.equal(goal.text, GOAL);
  assert.deepEqual(goal.children.map(step => step.text), [STEP]);
  assert.deepEqual([goal.sessionId, goal.children[0]!.sessionId], [job.id, job.id]);
  assert.equal(find(answer.body.board!.plan, walk)!.status, "done");
});
