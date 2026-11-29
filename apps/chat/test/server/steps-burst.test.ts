/**
 * GET /api/agents/:id/steps calls that come at once are answered from one read of what they share, each in its own turn of the loop
 * (`Boards.steps`, `StepOwners.shared`). Until 11-29 each call listed every conversation and built every chat's rows by itself: the agent
 * boards precheck asks every board at once, and on live 47 lines read 100 to 311 ms late behind such a burst at 00:40:53Z.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/steps-burst.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

/** Counts the reads GET /steps shares, and the loop's turns, while `body` runs. */
async function counted(body: () => Promise<unknown>): Promise<{ conversations: number; summaries: number; chats: number; turns: number }> {
  const threads = s.app.threads;
  const owners = s.app.boards.owners as unknown as { chats: (...args: unknown[]) => Promise<unknown> };
  const [conversations, summaries, chats] = [threads.conversations, threads.allSummaries, owners.chats];
  const seen = { conversations: 0, summaries: 0, chats: 0, turns: 0 };
  threads.conversations = function () { seen.conversations += 1; return conversations.call(this); };
  threads.allSummaries = function (...args) { seen.summaries += 1; return summaries.apply(this, args); };
  owners.chats = function (...args) { seen.chats += 1; return chats.apply(this, args); };
  let going = true;
  const count = () => { seen.turns += 1; if (going) setImmediate(count); };
  setImmediate(count);
  try {
    await body();
  } finally {
    going = false;
    threads.conversations = conversations;
    threads.allSummaries = summaries;
    owners.chats = chats;
  }
  return seen;
}

test("calls at once share one list of conversations and one of summaries, build no other chat's rows, and answer as a call alone does", async () => {
  const ids = Object.values(agents);
  // Each board's answer alone, one call after the other.
  const alone = [];
  for (const id of ids) alone.push(await s.app.boards.steps(id));
  const one = await counted(() => s.app.boards.steps(ids[0]!));
  assert.deepEqual([one.conversations, one.summaries, one.chats], [1, 1, 0], "one call lists each once and builds no other chat's rows");

  // Every board four times at once, as the agent boards precheck and a page's panels ask.
  const calls = [...ids, ...ids, ...ids, ...ids];
  let answers: unknown[] = [];
  const seen = await counted(async () => { answers = await Promise.all(calls.map(id => s.app.boards.steps(id))); });
  assert.deepEqual([seen.conversations, seen.summaries, seen.chats], [1, 1, 0], `${calls.length} calls at once listed the conversations ${seen.conversations} times`);
  assert.deepEqual(answers, [...alone, ...alone, ...alone, ...alone]);
  assert.ok(seen.turns >= calls.length, `the loop took ${seen.turns} turns for ${calls.length} calls`);

  // Over HTTP, and a call that comes while a pass runs is answered by the next pass, from a read made after it came.
  const first = s.get(`/api/agents/${ids[0]}/steps`);
  await new Promise(resolve => setImmediate(resolve));
  const later = s.get(`/api/agents/${ids[1]}/steps`);
  assert.deepEqual([await first, await later], [alone[0], alone[1]]);
  // An id no board has fails its own call and no other.
  const mixed = await Promise.allSettled([s.app.boards.steps(ids[0]!), s.app.boards.steps("ag_no-such-agent"), s.app.boards.steps(ids[1]!)]);
  assert.deepEqual(mixed.map(result => result.status), ["fulfilled", mixed[1]!.status, "fulfilled"]);
  assert.deepEqual([(mixed[0] as PromiseFulfilledResult<unknown>).value, (mixed[2] as PromiseFulfilledResult<unknown>).value], [alone[0], alone[1]]);
});

test("a push check and the owners pass read the conversations the board clock's pass hands them, and list none again", async () => {
  const now = Date.now();
  const owners = s.app.boards.owners;
  const id = Object.values(agents)[0]!;
  const board = await s.app.boards.board(id);
  assert.ok(board);
  const open = board.plan.flatMap(function all(item): typeof board.plan { return [item, ...(item.children ?? []).flatMap(all)]; });
  const read = await owners.shared(now);
  // A push check that is handed the pass's read lists nothing again and judges each step as one that reads for itself.
  let handed: ((item: (typeof open)[number]) => boolean) | undefined;
  const withRead = await counted(async () => { handed = await owners.movedFix(id, now, read); });
  const own = await owners.movedFix(id, now);
  assert.equal(withRead.conversations, 0, `a push check with the pass's read listed the conversations ${withRead.conversations} times`);
  assert.deepEqual(open.map(item => handed!(item)), open.map(item => own(item)));
  // The owners pass reads what the board clock's pass hands it.
  const ownersPass = await counted(() => owners.tick(now, async () => read));
  assert.equal(ownersPass.conversations, 0);
});
