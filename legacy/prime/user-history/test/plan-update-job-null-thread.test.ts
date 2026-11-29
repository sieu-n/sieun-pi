// Guards agent factory's p439 and p440 on 11-30: at 01:09:41 KST a plan_update with job null and a sessionId cleared the job's name and
// dropped the sessionId beside it, so both steps kept no owner after the op had named their threads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBoardOp, emptyBoard, nextIds, parseBoardOp } from "../src/shared/chat-board.ts";
import type { ChatBoard } from "../src/shared/types.ts";

const NOW = "2026-11-29T16:09:41.000Z";
const THREAD = "c3ee453c-674e-4e37-b1ab-3f104bdba502";
const agent = (board: ChatBoard, raw: unknown) => applyBoardOp(board, parseBoardOp(raw), "agent", NOW, nextIds(board));

test("a plan_update with job null and a sessionId clears the job's name and keeps the thread", () => {
  const board = agent(emptyBoard(NOW), { op: "plan_add", text: "Find why a release made his calls wait", status: "doing", job: "release hand over waits" }).board;
  const linked = agent(board, { op: "plan_update", id: "p1", job: null, sessionId: THREAD });
  assert.deepEqual([linked.board.plan[0]!.job, linked.board.plan[0]!.sessionId], [undefined, THREAD]);
  assert.match(linked.summary, new RegExp(`linked thread \\(thread:${THREAD}\\)`));
  const cleared = agent(linked.board, { op: "plan_update", id: "p1", job: null }).board;
  assert.deepEqual([cleared.plan[0]!.job, cleared.plan[0]!.sessionId], [undefined, undefined]);
});
