/**
 * `appsOwnerReads` with one session index for many chats (`appsSessionIndex`) reads what it read when it walked every session for each chat.
 * `before` below is that older reading, kept here as the reference: each write stays on its own session, and `withDescendantActivity`
 * raises the parents after all of them. The index raises the sessions once and each chat's own writes on top, which must give the same
 * times and the same named sessions for any tree, one with a parent loop too.
 * Run: cd legacy/prime/user-history && npm run test:one -- test/apps-owner-reads-index.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { appsOwnerReads, appsSessionIndex, wakeRowSession, type AppsChat, type AppsSession } from "../src/apps-step-owners.ts";
import { withDescendantActivity } from "../src/unmoved-steps.ts";
import type { Wake } from "../src/wakes.ts";

function before(chat: AppsChat, sessions: readonly AppsSession[], wakes: readonly Wake[], now: number) {
  const activity = new Map<string, number>();
  const named = new Map<string, string[]>();
  const wrote = (session: string, at: number) => { if (Number.isFinite(at) && at > (activity.get(session) ?? -Infinity)) activity.set(session, at); };
  if (chat.thread) wrote(chat.thread, chat.working ? now : chat.updatedAt ?? NaN);
  for (const row of sessions) wrote(row.id, row.status === "working" ? now : row.lastActivityAt ?? NaN);
  for (const job of chat.jobs) {
    if (job.sessionId === undefined) continue;
    wrote(job.sessionId, job.state === "working" ? now : Date.parse(job.lastActivityAt ?? ""));
    for (const name of new Set([job.name, job.sender])) if (name && !named.get(name)?.includes(job.sessionId)) named.set(name, [...named.get(name) ?? [], job.sessionId]);
  }
  const parents = new Map(sessions.flatMap(row => row.parent ? [[row.id, row.parent] as const] : []));
  const roots = new Set([chat.id, ...chat.thread ? [chat.thread] : []]);
  const below = (row: AppsSession): boolean => {
    const seen = new Set<string>();
    for (let up = row.parent; up !== undefined && !seen.has(up); up = parents.get(up)) { if (roots.has(up)) return true; seen.add(up); }
    return false;
  };
  for (const row of sessions) if (row.name && below(row) && !named.get(row.name)?.includes(row.id)) named.set(row.name, [...named.get(row.name) ?? [], row.id]);
  const threadWakes = chat.thread ? wakes.filter(wake => wake.session.startsWith(`${chat.thread}--`)) : [];
  return { activity: withDescendantActivity(activity, parents), live: new Set(wakes.map(wake => wakeRowSession(wake.session))), named, threadWakes };
}

/** A small repeatable random source, so a failing tree can be built again from its seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
}

const sorted = <V>(map: ReadonlyMap<string, V>): [string, V][] => [...map].sort(([a], [b]) => a.localeCompare(b));

test("one session index for every chat reads the same times and named sessions as a walk of every session for each chat", () => {
  const now = 1_800_000_000_000;
  for (let seed = 1; seed <= 200; seed++) {
    const next = random(seed);
    const pick = (n: number) => Math.floor(next() * n);
    const chats = ["ag_a", "ag_b", "ag_c"];
    const threads = ["t_a", "t_b", "t_c"];
    const ids = Array.from({ length: 40 }, (_, i) => `s${i}`);
    // A parent is a chat, a chat's thread or any other session, an earlier or a later one, so some trees hold a loop.
    const sessions: AppsSession[] = ids.map(id => ({
      id, ...next() < 0.8 ? { name: `job ${pick(12)}` } : {}, status: next() < 0.15 ? "working" : "idle",
      ...next() < 0.9 ? { lastActivityAt: now - pick(10_000_000) } : {},
      ...next() < 0.85 ? { parent: [...chats, ...threads, ...ids][pick(46)]! } : {},
    }));
    const wakes = [{ session: `t_a--1` }, { session: `${ids[pick(40)]}--${1 + pick(3)}` }] as Wake[];
    const index = appsSessionIndex(sessions, now);
    chats.forEach((id, at) => {
      const chat: AppsChat = {
        id, name: id, board: null, duties: [], thread: threads[at]!, working: next() < 0.3, updatedAt: now - pick(5_000_000),
        jobs: Array.from({ length: pick(6) }, () => ({
          sessionId: next() < 0.9 ? ids[pick(40)]! : undefined, name: `job ${pick(12)}`, sender: `job ${pick(12)}`, state: next() < 0.2 ? "working" : "idle",
          ...next() < 0.9 ? { lastActivityAt: new Date(now - pick(8_000_000)).toISOString() } : {},
        })) as AppsChat["jobs"],
      };
      const want = before(chat, sessions, wakes, now);
      for (const got of [appsOwnerReads(chat, sessions, wakes, now, index), appsOwnerReads(chat, sessions, wakes, now)]) {
        assert.deepEqual(sorted(got.activity), sorted(want.activity), `seed ${seed}, chat ${id}: activity`);
        assert.deepEqual(sorted(got.named), sorted(want.named), `seed ${seed}, chat ${id}: named`);
        assert.deepEqual([...got.live].sort(), [...want.live].sort());
        assert.deepEqual(got.threadWakes, want.threadWakes);
      }
    });
  }
});

test("an index of other sessions or another time is refused", () => {
  const sessions: AppsSession[] = [{ id: "s1" }];
  const chat: AppsChat = { id: "ag_a", name: "a", board: null, duties: [], jobs: [] };
  assert.throws(() => appsOwnerReads(chat, sessions, [], 2, appsSessionIndex(sessions, 1)), /index/);
  assert.throws(() => appsOwnerReads(chat, sessions, [], 1, appsSessionIndex([{ id: "s1" }], 1)), /index/);
});
