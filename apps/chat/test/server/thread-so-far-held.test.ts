/**
 * A thread reply's "(thread so far)" lines leave out the replies the reader already holds (group-rooms.ts `held`): those it wrote or got,
 * while it got a post of the thread within HELD_MS. The root stays, and so does a reply edited after the reader got it.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/thread-so-far-held.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { RoomPost } from "../../server/agent-store.ts";
import type { AgentId } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { HELD_MS, held } from "../../server/group-rooms.ts";
import { start, type Running } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 1, 20, 0);
const MIN = 60_000;
const reader = "ag_reader" as AgentId;
const other = "ag_other" as AgentId;

function post(seq: number, author: RoomPost["author"], extra: Partial<RoomPost> = {}): RoomPost {
  return { id: `p${seq}`, seq, room: "ch_x", author, text: `post ${seq}`, images: [], at: NOW - 100 * MIN, requestId: `r${seq}`, threadRoot: seq === 1 ? undefined : "p1", ...extra };
}
const to = (target: AgentId, at: number): Partial<RoomPost> => ({ deliveries: [{ target, state: "delivered", attempts: 1, at, requestId: `d${at}` }] });

describe("the replies a reader holds", () => {
  test("a reader that got a post of the thread within HELD_MS holds the replies it wrote or got, but not the root or one edited since", () => {
    const thread = [
      post(1, "owner", to(reader, NOW - 200 * MIN)),
      post(2, other, to(reader, NOW - 180 * MIN)),
      post(3, reader, { at: NOW - 170 * MIN }),
      post(4, other),
      post(5, other, { ...to(reader, NOW - 30 * MIN), editedAt: NOW - 20 * MIN }),
      post(6, other, to(reader, NOW - 10 * MIN)),
    ];
    assert.deepEqual([...held(thread, "p1", reader, NOW)].sort(), ["p2", "p3", "p6"]);
  });

  test("a reader with no post of the thread within HELD_MS holds none, and its own post does not count as one", () => {
    const thread = [post(1, "owner", to(reader, NOW - 200 * MIN)), post(2, other, to(reader, NOW - HELD_MS - MIN)), post(3, reader, { at: NOW - MIN })];
    assert.deepEqual([...held(thread, "p1", reader, NOW)], []);
  });

  test("HELD_MS is pi-host's COLD_MS, the quiet time after which a comm thread may lose its earlier turns", () => {
    const shape = readFileSync(new URL("../../../../packages/pi-host/src/durable/cache-shape.ts", import.meta.url), "utf8");
    const cold = /export const COLD_MS = (\d+) \* 60_000;/.exec(shape);
    assert.ok(cold, "cache-shape.ts states COLD_MS in minutes");
    assert.equal(HELD_MS, Number(cold[1]) * MIN);
  });
});

describe("the thread so far on the fixture server", () => {
  let s: Running;
  before(async () => {
    s = await start({ wordMs: 1 });
  });
  after(async () => {
    await s.close();
  });

  test("a reply shows the whole thread to a reader new to it, and only the root to one that got every reply a minute ago", () => {
    const row = s.app.groups.row("ch_cutover")!;
    const posts = s.app.agentStore.postsOf("ch_cutover");
    const replies = posts.filter(p => p.threadRoot === "p1" && p.deletedAt === undefined);
    assert.ok(replies.length > 0, "the fixture's thread p1 has replies");
    const next = { ...replies.at(-1)!, id: "p99999", seq: 99999, reactions: [] };
    const lines = (text: string) => text.split("(thread so far)\n")[1]?.split("\n").filter(line => /^\d+ /.test(line)).map(line => Number(line.split(" ")[0])) ?? [];
    const before = lines(s.app.groups.envelope(row, next, [], agents.crawler));
    assert.ok(before.includes(1) && before.some(seq => seq !== 1), "a reader that got nothing reads the root and the replies");
    const now = Date.now();
    for (const p of replies) s.app.agentStore.set(p, { deliveries: [{ target: agents.crawler, state: "delivered", attempts: 1, at: now - MIN, requestId: `d:test:${p.id}` }] });
    assert.deepEqual(lines(s.app.groups.envelope(row, next, [], agents.crawler, now)), [1]);
    assert.deepEqual(lines(s.app.groups.envelope(row, next, [], agents.vent, now)), before, "another reader still reads them all");
  });
});
