/**
 * With the layout `three`, search reads the split indexes search-posts, search-msgs and search-tools and merges their answers in the server
 * (p581): the totals and the order of the hits are the ones the one `search` index gives, by relevance and by time, with filters that keep
 * one kind of document, with documents that wait in memory, and across the indexes' ties. A filter no document of an index can meet leaves
 * that index unasked.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-split-read.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type MeiliSearchAnswer, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import {
  and, type Cond, eq, type EntryRow, filterText, isIn, mergeSplit, not, or, type PostDoc, postDocId, SearchEngine, type SearchDoc, type SearchLayout, SPLIT_INDEXES, splitWhere,
} from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const KINDS = ["pi.user", "agent.message", "pi.assistant", "pi.tool-result"];
const WORDS = ["release", "wombat", "release notes", "the release went out", "crawler"];
const row = (entryId: number): EntryRow => ({
  thread: `t${entryId % 3}`, conversation: 1, entryId, kind: KINDS[entryId % 4]!, author: entryId % 4 === 0 ? "owner" : "agent", at: 10_000 + entryId * 7,
  text: `${WORDS[entryId % 5]} ${entryId % 2 ? "release" : "wombat"} number ${entryId}`,
});
// One index ranks ties in the order its documents came, and a first fill sends every entry before every post, so the posts are the newest
// here, as they are for the documents of later sends: then that order is the time order the split indexes rank ties by.
const post = (n: number, dm: boolean): PostDoc => ({
  id: postDocId(dm ? "ag_one" : "ch_one", `p${n}`), source: "post", kind: "room.post", text: `${WORDS[n % 5]} post ${n}`, reactions: "", at: 20_003 + n * 11, tier: 0,
  author: n % 2 ? "owner" : "agent", room: dm ? "ag_one" : "ch_one", post: `p${n}`, dm, listed: true, ownerPost: n % 2 === 1, has: [],
});

const entries = and(eq("source", "entry"), eq("channelCopy", false), not(eq("hidden", true)));
const posts = or(and(eq("source", "post"), eq("dm", false)), and(eq("source", "post"), eq("dm", true), eq("listed", true)));
const WHERES: Record<string, Cond> = {
  everything: or(entries, posts),
  channels: and(eq("source", "post"), eq("dm", false)),
  tools: and(entries, isIn("kind", ["pi.tool-result"])),
  messages: and(entries, not(isIn("kind", ["pi.tool-result"]))),
  owner: or(and(entries, eq("author", "owner")), and(posts, eq("author", "owner"))),
};

test("splitWhere drops the OR-ed branches an index cannot meet and leaves the rest as it was", () => {
  assert.equal(splitWhere(WHERES.channels!, "msgs"), false);
  assert.equal(splitWhere(WHERES.channels!, "tools"), false);
  assert.equal(filterText(splitWhere(WHERES.channels!, "posts") as Cond), filterText(WHERES.channels!));
  assert.equal(splitWhere(WHERES.tools!, "msgs"), false);
  assert.equal(splitWhere(WHERES.tools!, "posts"), false);
  assert.equal(splitWhere(WHERES.messages!, "tools"), false);
  assert.equal(filterText(splitWhere(WHERES.everything!, "posts") as Cond), filterText(posts));
  assert.equal(filterText(splitWhere(WHERES.everything!, "tools") as Cond), filterText(entries));
});

test("mergeSplit puts tool output last, then the higher score, then the older document, and sums the totals", () => {
  const doc = (id: string, tier: 0 | 1, at: number, score: number) => ({ id, source: "entry", tier, at, _rankingScore: score }) as unknown as SearchDoc & { _rankingScore: number };
  const answer = (hits: ReturnType<typeof doc>[], totalHits: number): MeiliSearchAnswer<SearchDoc & { _rankingScore: number }> => ({ hits, totalHits, processingTimeMs: 1 });
  const merged = mergeSplit([answer([doc("m1", 0, 5, 0.9), doc("m2", 0, 9, 0.9)], 10), answer([doc("t1", 1, 1, 1)], 4), answer([doc("p1", 0, 7, 0.9), doc("p2", 0, 8, 0.95)], 2)], "relevance", 4);
  assert.deepEqual(merged.hits.map(hit => hit.id), ["p2", "m1", "p1", "m2"]);
  assert.equal(merged.totalHits, 16);
  assert.ok(merged.hits.every(hit => !("_rankingScore" in hit)));
  assert.deepEqual(mergeSplit([answer([doc("m2", 0, 9, 0.9)], 1), answer([doc("t1", 1, 9, 1), doc("t0", 1, 3, 1)], 2)], "recent", 3).hits.map(hit => hit.id), ["m2", "t1", "t0"]);
});

test("the split indexes give the totals and the order the one index gives, with waiting documents too", async () => {
  let layout: SearchLayout = "write";
  const rows: EntryRow[] = Array.from({ length: 160 }, (_, n) => row(n + 1));
  const allPosts = Array.from({ length: 30 }, (_, n) => post(n + 1, n % 3 === 0));
  const cursors = new Map<string, string>();
  const engine = new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => allPosts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    layout: () => layout,
    // The spaced send waits ten minutes from this start, so the waiting documents stay waiting until `settled` sends them.
    sent: { get: () => Date.now(), set: () => undefined },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
  engine.meiliWaitMs = 60_000;
  await engine.settled();
  const asked: string[] = [];
  const { search } = own.meili;
  own.meili.search = <T>(uid: string, body: Record<string, unknown>) => {
    asked.push(uid);
    return search.call(own.meili, uid, body) as Promise<MeiliSearchAnswer<T>>;
  };
  const compare = async (why: string) => {
    for (const [name, where] of Object.entries(WHERES)) {
      for (const q of ["", ...WORDS, "relese"]) {
        for (const sort of ["relevance", "recent"] as const) {
          for (const limit of [5, 100]) {
            const one = await engine.search(q, where, { sort, limit, reads: "one" });
            const three = await engine.search(q, where, { sort, limit, reads: "three" });
            const label = `${why}: ${name} "${q}" ${sort} ${limit}`;
            assert.equal(three.total, one.total, label);
            assert.deepEqual(three.docs.map(doc => doc.id), one.docs.map(doc => doc.id), label);
          }
        }
      }
    }
  };
  try {
    await compare("all sent");
    asked.length = 0;
    await engine.search("release", WHERES.channels!, { sort: "relevance", limit: 10, reads: "three" });
    assert.deepEqual([...new Set(asked)], [SPLIT_INDEXES.posts], "a channel search asks search-posts alone");

    layout = "three";
    rows.push(...Array.from({ length: 12 }, (_, n) => ({ ...row(161 + n), at: 30_000 + n })));
    // It goes out first in the send, so it is the oldest of the send's documents too.
    allPosts.push({ ...post(31, false), at: 29_999 });
    engine.postChanged(allPosts.at(-1)!.id, allPosts.at(-1)!);
    engine.rowsLanded();
    const wait = await engine.search("wombat", WHERES.everything!, { sort: "recent", limit: 100 });
    assert.ok(wait.docs.some(doc => doc.id === allPosts.at(-1)!.id), "a waiting post is found from memory under the layout three");
    await compare("with waiting documents");
    await engine.settled();
    await compare("after the send");
  } finally {
    own.meili.search = search;
    engine.stop();
  }
});
