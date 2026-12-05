// Guards p594: a plan_add that named its own id got the board's next free id instead, so a later op of the same call that named the picked id
// hit an older step. At 03:44Z on 12-05 the designer's check-in job added goal "p81" and a step under "p81"; the goal became p82, and the step
// went under the board's own p81 as p83 and reopened it.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BoardStore } from "../src/chat-board-store.ts";
import { BoardError, parseBoardOps, PLAN_ADD_ID } from "../src/shared/chat-board.ts";
import type { ChatBoard, PlanItem } from "../src/shared/types.ts";

const GOAL = "Fix the three build findings fable's 12-05 read gave the designer";
const STEP = "Empty-page sketches take their stage words and the plan price from the app";
const NOTE = "Done when fable's reread shows each row gone.";

/** The designer's board before the call: p81 is a done walk, and the board has given ids up to p81. */
async function rig() {
  const dir = await mkdtemp(join(tmpdir(), "plan-add-ref-"));
  const boards = new BoardStore(dir);
  await mkdir(boards.dir, { recursive: true });
  const before: ChatBoard = { v: 2, rev: 1, updatedAt: "2026-12-05T03:40:00Z", todos: [], lastIds: { p: 81, t: 0 }, plan: [
    { id: "p81", text: "Walk the demo's pack buy on demo.virev.ai to three ready mailboxes and send fable the reread", status: "done", children: [] }] };
  await writeFile(join(boards.dir, "c1.json"), JSON.stringify(before));
  return { boards, done: () => rm(dir, { recursive: true, force: true }) };
}

const find = (items: readonly PlanItem[], id: string): PlanItem | undefined => {
  for (const item of items) { if (item.id === id) return item; const below = find(item.children, id); if (below) return below; }
  return undefined;
};

test("the designer's call, a goal with id p81 and a step under p81, is refused whole and reopens nothing", async () => {
  const { boards, done } = await rig();
  try {
    const raw = [{ op: "plan_add", id: "p81", text: GOAL, status: "doing", note: NOTE }, { op: "plan_add", id: "p82", parent: "p81", text: STEP, status: "doing", note: NOTE }];
    assert.throws(() => parseBoardOps(raw), (error: unknown) => error instanceof BoardError && error.kind === "invalid" && error.message === PLAN_ADD_ID);
    assert.match(PLAN_ADD_ID, /^plan_add takes no id, because the board picks it\. .*"ref": "goal".*"parent": "goal"/);
    const board = (await boards.read("c1"))!;
    assert.equal(board.rev, 1);
    assert.equal(board.plan.length, 1);
    assert.equal(find(board.plan, "p81")!.status, "done");
  } finally { await done(); }
});

test("a plan_add with no id gets the board's next id", async () => {
  const { boards, done } = await rig();
  try {
    const { board, summaries } = await boards.apply("c1", parseBoardOps([{ op: "plan_add", text: GOAL, note: NOTE }]), "agent");
    assert.match(summaries[0]!, /^Added p82 /);
    assert.equal(find(board!.plan, "p82")!.text, GOAL);
  } finally { await done(); }
});

test("a goal with a ref and its steps naming that ref go in one call, under the new goal", async () => {
  const { boards, done } = await rig();
  try {
    const ops = parseBoardOps([
      { op: "plan_add", ref: "goal", text: GOAL, status: "doing", note: NOTE },
      { op: "plan_add", parent: "goal", text: STEP, status: "doing", note: NOTE },
      { op: "plan_update", id: "goal", note: `${NOTE} Rows: 3.` },
      { op: "todo_add", text: "Should the price come from the plan table?", choices: ["Yes", "No"], step: "goal" },
    ]);
    const { board } = await boards.apply("c1", ops, "agent");
    const goal = find(board!.plan, "p82")!;
    assert.equal(goal.text, GOAL);
    assert.deepEqual(goal.children.map(step => [step.id, step.text]), [["p83", STEP]]);
    assert.equal(goal.note, `${NOTE} Rows: 3.`);
    assert.equal(board!.todos[0]!.step, "p82");
    assert.equal(find(board!.plan, "p81")!.status, "done");
    assert.equal(find(board!.plan, "p81")!.reopened, undefined);
    assert.equal(JSON.stringify(board).includes("\"ref\""), false);
  } finally { await done(); }
});

test("a ref shaped like an item id, or one ref on two plan_adds, is refused", () => {
  assert.throws(() => parseBoardOps([{ op: "plan_add", ref: "p81", text: GOAL }]), /ref must be a name such as goal or fix-1, never an item id such as p1/);
  assert.throws(() => parseBoardOps([{ op: "plan_add", ref: "goal", text: GOAL }, { op: "plan_add", ref: "goal", text: STEP }]), /ref goal names two plan_add ops/);
});
