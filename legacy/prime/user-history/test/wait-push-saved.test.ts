// A step's waitUntil moved later is saved with a c47 flag (src/shared/chat-board.ts waitPushes), and the flag says it was saved.
// On 12-03 a work thread read the flag as a refusal and kept a memory entry that said "a later waitUntil is refused".
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBoardOp, emptyBoard, nextIds, parseBoardOp } from "../src/shared/chat-board.ts";
import type { ChatBoard } from "../src/shared/types.ts";

const NOW = "2026-12-03T06:00:00.000Z";
const agent = (board: ChatBoard, raw: unknown) => applyBoardOp(board, parseBoardOp(raw), "agent", NOW, nextIds(board));

test("a later waitUntil is saved, and its c47 flag opens with Saved, but", () => {
  let board = emptyBoard(NOW);
  board = agent(board, { op: "plan_add", text: "Clean the wiki tokens", status: "doing", note: "Done when the scan reads 0.", waitUntil: "2026-12-03T07:00:00Z" }).board;
  const later = agent(board, { op: "plan_update", id: "p1", waitUntil: "2026-12-03T16:00:00Z" });
  assert.equal(later.board.plan[0]!.waitUntil, "2026-12-03T16:00:00.000Z");
  assert.match(later.summary, /\nSaved, but p1 "Clean the wiki tokens" already waited until 2026-12-03T07:00:00\.000Z, and a later waitUntil is a new wait/);
});
