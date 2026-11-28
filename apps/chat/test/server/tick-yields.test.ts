/**
 * One pass of the board clock gives the server's loop a turn after each chat, so a request that arrives in a pass waits for one chat's
 * work and not for every chat's: `Boards.tick` and the owners pass it starts (`StepOwners.tick`). On 11-29, after the pass stopped copying
 * duties files (5394400bb), it still held the loop 304 to 488 ms twice a minute with 18 agents, as one block (`late` on the server's
 * request lines, ~/work/p155-sweep/rig-split.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/tick-yields.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
  // The first pass reads each board from the host and runs what is due; the passes counted below find every board kept and nothing due.
  const now = Date.now();
  await s.app.boards.tick(now);
  await s.app.boards.owners.tick(now);
  await new Promise(resolve => setTimeout(resolve, 300));
});
after(async () => {
  await s.close();
});

/** How many turns the loop took while `body` ran: a chain of immediates counts one per turn. */
async function turnsDuring(body: () => Promise<unknown>): Promise<number> {
  let turns = 0, going = true;
  const count = () => { turns += 1; if (going) setImmediate(count); };
  setImmediate(count);
  try {
    await body();
  } finally {
    going = false;
  }
  return turns;
}

test("a pass of the board clock gives the loop a turn after each chat", async () => {
  const chats = s.app.boards.chats().length;
  assert.ok(chats >= 4, `the fixture has ${chats} chats`);
  const turns = await turnsDuring(() => s.app.boards.tick(Date.now()));
  assert.ok(turns >= chats, `the loop took ${turns} turns in a pass over ${chats} chats`);
});

test("the owners pass gives the loop a turn before each chat it reads", async () => {
  // The board clock's pass above started an owners pass of its own, and a second one beside it returns at once.
  await new Promise(resolve => setTimeout(resolve, 300));
  const chats = (await s.app.boards.owners.chats()).length;
  assert.ok(chats >= 4, `the fixture lists ${chats} chats`);
  const turns = await turnsDuring(() => s.app.boards.owners.tick(Date.now()));
  assert.ok(turns >= chats, `the loop took ${turns} turns in an owners pass over ${chats} chats`);
});
