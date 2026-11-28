/**
 * `helloLists` (server/hello-lists.ts) keeps each item's JSON and bucket from the hello before and builds only the items that changed.
 * The first test counts the items a second hello reads; the second compares each hello with one built whole, as every hello was built
 * while one changed item rebuilt all of them (app.ts until 11-29).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/hello-lists.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { helloLists, type HelloBase } from "../../server/hello-lists.ts";
import { bucketOf, changedBuckets, digests, threadTimes, timed, PARTIAL_LISTS, type PartialList } from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, ConversationSummary } from "../../web/src/lib/api/types.ts";

type Lists = { jobs: AgentSummary[]; conversations: ConversationSummary[] };

/** A hello's lists built whole from the lists alone: every item's `Timed` form, its JSON, and each digest from the timed items. */
function whole(held: URLSearchParams, lists: Lists) {
  const times = threadTimes(lists.jobs);
  const forms = { jobs: timed("jobs", lists.jobs, times), conversations: timed("conversations", lists.conversations, times) };
  const out: Record<PartialList, string[]> = { jobs: forms.jobs.map(item => JSON.stringify(item)), conversations: forms.conversations.map(item => JSON.stringify(item)) };
  const partial: Partial<Record<PartialList, number[]>> = {};
  for (const name of PARTIAL_LISTS) {
    const page = held.get(name);
    const items: readonly { id: string }[] = forms[name];
    const changed = page ? changedBuckets(page, digests(items)) : null;
    if (!changed) continue;
    partial[name] = [...changed];
    out[name] = out[name].filter((_, index) => changed.has(bucketOf(items[index]!.id)));
  }
  return { ...out, times, ...(Object.keys(partial).length ? { partial } : {}), digests: { jobs: digests(forms.jobs), conversations: digests(forms.conversations) } };
}

const job = (id: string, thread: string, updatedAt: number, name = id): AgentSummary => ({ id, thread, updatedAt, name, status: "idle" } as unknown as AgentSummary);
const conversation = (id: string, lastActivityAt: number, name = id): ConversationSummary => ({ id, lastActivityAt, name, kind: "job" } as unknown as ConversationSummary);

test("a hello after one item changed reads that item alone, where it read every item twice", () => {
  let reads = 0;
  // Each read of an item's JSON reads its `name` once. A conversation of a thread with no job keeps its own time, so `timed` makes no copy of it.
  const counted = (id: string, name: string): ConversationSummary => Object.defineProperty(conversation(id, 5), "name", { enumerable: true, get: () => (reads++, name) });
  const conversations = Array.from({ length: 4000 }, (_, at) => counted(`room${at}`, `room ${at}`));
  const jobs = Array.from({ length: 50 }, (_, at) => job(`t${at}`, `t${at}`, 100 + at));
  const kept: { base?: HelloBase } = {};
  const first = whole(new URLSearchParams(), { jobs, conversations });
  const page = new URLSearchParams({ jobs: first.digests.jobs, conversations: first.digests.conversations });
  reads = 0;
  assert.deepEqual(helloLists(page, { jobs, conversations }, kept).partial, { jobs: [], conversations: [] });
  assert.equal(reads, 4000, "the first hello reads each item once, and digests the JSON it holds");

  const next = [...conversations];
  next[1234] = counted("room1234", "room 1234, renamed");
  reads = 0;
  const second = helloLists(page, { jobs: [...jobs], conversations: next }, kept);
  assert.equal(reads, 1, `the second hello read ${reads} items`);
  assert.deepEqual(second.partial, { jobs: [], conversations: [bucketOf("room1234")] });
  assert.ok(second.conversations.some(json => json.includes("room 1234, renamed")));
  assert.equal(second.conversations.length, conversations.filter(item => bucketOf(item.id) === bucketOf("room1234")).length);

  // A hello with the same lists reads nothing, for a page that holds them and for one that holds nothing.
  const now = whole(new URLSearchParams(), { jobs, conversations: next });
  reads = 0;
  assert.deepEqual(helloLists(new URLSearchParams({ jobs: now.digests.jobs, conversations: now.digests.conversations }), { jobs, conversations: next }, kept).partial, { jobs: [], conversations: [] });
  assert.equal(helloLists(new URLSearchParams(), { jobs, conversations: next }, kept).conversations.length, 4000);
  assert.equal(reads, 0);
});

/** A small repeatable random source, so a failing run can be built again from its seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
}

test("each hello of a run of changing lists equals one built whole, for a page that holds nothing, an older hello or the newest", () => {
  for (let seed = 1; seed <= 40; seed++) {
    const next = random(seed);
    const pick = (n: number) => Math.floor(next() * n);
    const threads = Array.from({ length: 12 }, (_, at) => `t${at}`);
    let serial = 0;
    const newJob = (): AgentSummary => job(`${threads[pick(12)]}:${++serial}`, threads[pick(12)]!, 1000 + pick(5));
    // A conversation's thread is the head of its id, so some share a job thread's time and go without their own.
    const newConversation = (): ConversationSummary => conversation(next() < 0.7 ? `${threads[pick(12)]}:${++serial}` : `room${++serial}`, 1000 + pick(5));
    let lists: Lists = { jobs: Array.from({ length: 60 }, newJob), conversations: Array.from({ length: 80 }, newConversation) };
    const kept: { base?: HelloBase } = {};
    const pages: URLSearchParams[] = [new URLSearchParams(), new URLSearchParams({ jobs: "not digests", conversations: "0".repeat(2048) })];
    for (let round = 0; round < 12; round++) {
      for (const [at, page] of pages.entries()) {
        const { digests: _digests, ...want } = whole(page, lists);
        assert.deepEqual(helloLists(page, lists, kept), want, `seed ${seed}, round ${round}, page ${at}`);
      }
      const now = whole(new URLSearchParams(), lists);
      // A page that holds this round's lists, one that holds only one of them, and at most 5 older pages.
      pages.push(new URLSearchParams({ jobs: now.digests.jobs, conversations: now.digests.conversations }), new URLSearchParams({ jobs: now.digests.jobs }));
      if (pages.length > 7) pages.splice(2, 2);
      const change = <T extends { id: string }>(items: T[], fresh: () => T, edit: (item: T) => T): T[] => {
        let out = items.map(item => (next() < 0.1 ? edit(item) : item)).filter(() => next() > 0.05);
        for (let added = pick(4); added > 0; added--) out.splice(pick(out.length + 1), 0, fresh());
        if (next() < 0.3) out = out.reverse();
        // Some rounds hold one id twice, as the same object or as a changed copy.
        if (next() < 0.15 && out.length) out.splice(pick(out.length + 1), 0, next() < 0.5 ? out[0]! : edit(out[0]!));
        return out;
      };
      lists = {
        // An edit moves the time, renames, or gives a new object with the same fields, as a list that builds an item anew at each read does.
        jobs: change(lists.jobs, newJob, item => (next() < 0.5 ? { ...item, updatedAt: item.updatedAt + pick(3) } : { ...item, ...(next() < 0.5 ? { name: `${item.name}'` } : {}) })),
        conversations: change(lists.conversations, newConversation, item => (next() < 0.5 ? { ...item, lastActivityAt: item.lastActivityAt + pick(3) } : { ...item, ...(next() < 0.5 ? { name: `${item.name}'` } : {}) })),
      };
    }
  }
});
