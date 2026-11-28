/**
 * A page reads the board without its finished steps' notes, and an agent reads every note. On 11-29 agent factory's board was 416 KB of
 * JSON and 139 KB with br, 313 KB of it the notes of 393 finished steps, and a first read at the owner's 200 ms round trip took 1,027 ms
 * at p50 (~/work/d2-panels/summary.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/board-notes.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import type { AgentSummary, BoardView, BoardWrite, LiveEvent, PlanItem } from "../../web/src/lib/api/types.ts";
import { applyBoardDelta, boardKey } from "../../web/src/lib/api/shared/board-delta.ts";
import { start, until, type Running } from "./helpers.ts";

let s: Running;
let agent: AgentSummary;
let socket: WebSocket | undefined;
const DONE_NOTE = `Released as release-1a2b3c4. ${"The walk read 0 of 20 opens as a wait. ".repeat(40)}`.trim();
const OPEN_NOTE = "Waits for the sweep of the 20-agents group.";

before(async () => {
  s = await start({ wordMs: 0 });
  agent = (await s.send("POST", "/api/agents", { name: "board notes" })).body;
  await until(async () => s.app.threads.thread(agent.thread)?.status, status => status !== "running");
  await write([{ op: "plan_add", text: "Keep every panel answer the page reads ahead.", note: DONE_NOTE }, { op: "plan_add", text: "Cut the board read.", note: OPEN_NOTE }]);
  const [first] = (await whole()).plan;
  await write([{ op: "plan_update", id: first!.id, status: "done" }]);
});
after(async () => {
  socket?.close();
  await s.close();
});

const path = () => `/api/agents/${agent.id}/board`;
const write = (ops: unknown[]) => s.send("POST", path(), { actor: "agent", ops });
const whole = async () => (await s.get<BoardView>(path())).board!;
const forPage = async () => (await s.get<BoardView>(`${path()}?notes=open`)).board!;
const notes = (plan: readonly PlanItem[]) => plan.map(step => [step.status, step.note]);

test("a read with notes=open leaves out a finished step's note, and a read without it brings every note", async () => {
  assert.deepEqual(notes((await whole()).plan), [["done", DONE_NOTE], ["todo", OPEN_NOTE]]);
  const page = await forPage();
  assert.deepEqual(notes(page.plan), [["done", undefined], ["todo", OPEN_NOTE]]);
  assert.equal(boardKey(page), boardKey(await whole()));
  // An agent reads its board by its thread, with no `notes`.
  assert.deepEqual(notes((await s.get<BoardView>(`/api/threads/${agent.thread}/board`)).board!.plan), [["done", DONE_NOTE], ["todo", OPEN_NOTE]]);
});

test("the notes read brings each finished step's first sentence, and one step's read its whole note", async () => {
  const [done, open] = (await whole()).plan;
  const cut = await s.get<{ notes: Record<string, { text: string; cut: boolean }> }>(`${path()}/notes`);
  assert.deepEqual(cut.notes, { [done!.id]: { text: "Released as release-1a2b3c4.", cut: true } });
  assert.deepEqual(await s.get(`${path()}/notes/${done!.id}`), { note: DONE_NOTE });
  assert.equal((await s.send("GET", `${path()}/notes/${open!.id}`)).status, 404);
});

test("a page's write and the board event after it come without a finished step's note", async () => {
  const shown = await forPage();
  const [done, open] = shown.plan;
  socket = new WebSocket(`${s.base.replace(/^http/, "ws")}/api/live`);
  const events: Extract<LiveEvent, { type: "board" }>[] = [];
  socket.on("message", data => {
    const event = JSON.parse(String(data)) as LiveEvent;
    if (event.type === "board" && event.chatId === agent.id) events.push(event);
  });
  await new Promise(resolve => socket!.once("open", resolve));

  // The write changes the finished step's note and closes the open step, which had a note.
  const ops = [{ op: "plan_update", id: done!.id, note: `${DONE_NOTE} Checked again.` }, { op: "plan_update", id: open!.id, status: "done" }];
  const written = await s.send<BoardWrite & { summaries: string[] }>("POST", `${path()}?notes=open`, { base: boardKey(shown), ops });
  assert.equal(written.status, 200);
  assert.ok("delta" in written.body, "the answer carries the whole board");
  const after = applyBoardDelta(shown, written.body.delta)!;
  assert.deepEqual(notes(after.plan), [["done", undefined], ["done", undefined]]);
  assert.deepEqual(after, await forPage());

  const event = await until(async () => events.at(-1), found => found !== undefined && ("board" in found ? found.board!.rev : found.delta.top.rev) === after.rev);
  assert.ok("board" in event!, "a page that named no board got a delta");
  assert.deepEqual(event.board, after);
  assert.deepEqual(notes((await whole()).plan), [["done", `${DONE_NOTE} Checked again.`], ["done", OPEN_NOTE]]);
});
