/**
 * A thread's summaries built again the same stay the objects they were, with their JSON, their conversation rows and the compare's map.
 * A running thread's row changes at nearly every 2 s list read, and each change built every job summary of the thread again: on live
 * :5184 on 12-04 that was about 460 MB of the 2,357 MB the server allocated in 120 s, most of it lived until the next build, and a major
 * GC came every 25 to 40 s (~/work/p583-gc).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/summaries-same-objects.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary, ConversationSummary } from "../../web/src/lib/api/types.ts";
import { keepSame, sameJson, type Threads } from "../../server/threads.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
  await s.app.threads.refresh();
});
after(async () => {
  await s.close();
});

type Inside = { drop(thread: string): void; former: Map<string, unknown>; jobCache: Map<string, Map<string, string>>; trees: Map<string, { updatedAt: number; nodes: { id: number; name: string }[] }> };
const inside = (threads: Threads): Inside => threads as unknown as Inside;
const summariesOf = (thread: string): AgentSummary[] => s.app.threads.allSummaries({ archived: true }).filter(a => a.thread === thread);

/** The thread with the most job summaries in the fixture. */
function busiest(): string {
  const counts = new Map<string, number>();
  for (const a of s.app.threads.allSummaries({ archived: true })) if (a.kind === "job" && a.conversation !== 1) counts.set(a.thread, (counts.get(a.thread) ?? 0) + 1);
  const [thread, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  assert.ok(count >= 2, `the fixture holds a thread with jobs (${count})`);
  return thread;
}

test("a thread's job summaries built again the same are the same objects, and a changed job is a new one", async () => {
  const thread = busiest();
  const before = summariesOf(thread);
  const rows = s.app.threads.threadConversations().filter(c => before.some(a => a.id === c.id && a.conversation !== 1));
  inside(s.app.threads).drop(thread);
  const again = summariesOf(thread);
  assert.equal(again.length, before.length);
  for (const summary of again) {
    if (summary.conversation === 1) continue;
    assert.ok(before.includes(summary), `${summary.id} is the summary built before`);
  }
  const rowsAgain = s.app.threads.threadConversations().filter(c => rows.some(r => r.id === c.id));
  assert.ok(rowsAgain.length && rowsAgain.every(c => rows.includes(c)), "each job's conversation row is the one built before");

  const tree = inside(s.app.threads).trees.get(thread)!;
  const renamed = tree.nodes.find(n => before.some(a => a.conversation === n.id && a.conversation !== 1))!;
  inside(s.app.threads).trees.set(thread, { ...tree, nodes: tree.nodes.map(n => (n === renamed ? { ...n, name: `${n.name} renamed` } : n)) });
  try {
    inside(s.app.threads).drop(thread);
    const changed = summariesOf(thread).find(a => a.conversation === renamed.id)!;
    assert.equal(changed.name, `${renamed.name} renamed`);
    assert.ok(!before.includes(changed), "the renamed job's summary is a new object");
  } finally {
    inside(s.app.threads).trees.set(thread, tree);
    inside(s.app.threads).drop(thread);
  }
});

test("a list read that built a thread's summaries again the same keeps the compare's map of its rows", async () => {
  const thread = busiest();
  await s.app.threads.refresh();
  const kept = inside(s.app.threads).jobCache.get(thread);
  assert.ok(kept?.size, "the compare holds the thread's job rows");
  inside(s.app.threads).drop(thread);
  await s.app.threads.refresh();
  assert.equal(inside(s.app.threads).jobCache.get(thread), kept, "the same map, not a new one of the same rows");
});

test("a job summary built again from the same tree node is the same object with no list of the thread's old summaries, and takes an archive and a wake", async () => {
  const thread = busiest();
  const before = summariesOf(thread);
  inside(s.app.threads).drop(thread);
  inside(s.app.threads).former.clear();
  const again = summariesOf(thread);
  for (const summary of again) if (summary.conversation !== 1) assert.ok(before.includes(summary), `${summary.id} is the summary built before`);

  const job = again.find(a => a.conversation !== 1 && !a.archived && a.status === "idle")!;
  assert.ok(job, "the thread holds an idle job");
  s.app.threads.setJobArchived(thread, job.conversation, true);
  try {
    assert.equal(summariesOf(thread).find(a => a.id === job.id)?.archived, true, "an archive reads at once");
  } finally {
    s.app.threads.setJobArchived(thread, job.conversation, false);
  }
  assert.equal(summariesOf(thread).find(a => a.id === job.id)?.archived, false);

  const wakes = s.app.threads.pendingWakes;
  s.app.threads.pendingWakes = () => [`${thread}--${job.conversation}`];
  try {
    await s.app.threads.refresh();
    inside(s.app.threads).drop(thread);
    assert.equal(summariesOf(thread).find(a => a.id === job.id)?.status, "sleeping", "a pending wake reads sleeping");
  } finally {
    s.app.threads.pendingWakes = wakes;
    await s.app.threads.refresh();
    inside(s.app.threads).drop(thread);
  }
  assert.equal(summariesOf(thread).find(a => a.id === job.id)?.status, "idle");
});

test("keepSame and sameJson compare values, not objects", () => {
  const a = { id: "t:2", name: "x", avatar: { initials: "X", hue: 1 }, rooms: [] as string[], parent: null };
  assert.ok(sameJson(a, { ...a, avatar: { ...a.avatar }, rooms: [] }));
  assert.ok(!sameJson(a, { ...a, avatar: { initials: "X", hue: 2 } }));
  assert.ok(!sameJson(a, { ...a, extra: undefined }), "a key more is another value");
  assert.ok(!sameJson([1, 2], { 0: 1, 1: 2 }));
  const before = [a, { ...a, id: "t:3" }] as unknown as AgentSummary[];
  const built = [{ ...a, id: "t:3" }, { ...a, name: "y" }] as unknown as AgentSummary[];
  const out = keepSame(before, built);
  assert.equal(out[0], before[1], "found by id where the order moved");
  assert.notEqual(out[1], before[0], "a changed summary stays the new one");
});

test("the summaries list newest first with times months apart", () => {
  const list = s.app.threads.allSummaries({ archived: true });
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1]!.updatedAt >= list[i]!.updatedAt, `${list[i - 1]!.id} before ${list[i]!.id}`);
  const rows: ConversationSummary[] = s.app.threads.threadConversations();
  assert.ok(rows.length > 0);
});
