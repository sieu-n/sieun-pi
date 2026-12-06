/**
 * Search reads the indexes search-posts, search-msgs and search-tools and merges their answers in the server (p581). A filter no document
 * of an index can meet leaves that index unasked. The merged answer counts every match and orders it as the one index did before the
 * split: by relevance, ties oldest first and tool output after every message; by time, newest first, with documents that wait in memory too.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-split-read.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type MeiliSearchAnswer, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import {
  and, type Cond, entryDocId, eq, type EntryRow, filterText, holds, isIn, mergeSplit, not, or, type PostDoc, postDocId, SearchEngine, type SearchDoc, SPLIT_INDEXES, splitWhere,
} from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const KINDS = ["pi.user", "agent.message", "pi.assistant", "pi.tool-result"];
// Every matching text holds the word at the same place, so Meilisearch scores all of them alike and only the tie rules order them.
const row = (entryId: number, at = 10_000 + entryId * 7): EntryRow => ({
  thread: `t${entryId % 3}`, conversation: 1, entryId, kind: KINDS[entryId % 4]!, author: entryId % 4 === 0 ? "owner" : "agent", at,
  text: `${entryId % 2 ? "wombat" : "release"} number ${entryId}`,
});
const post = (n: number, dm: boolean, at = 20_003 + n * 11): PostDoc => ({
  id: postDocId(dm ? "ag_one" : "ch_one", `p${n}`), source: "post", kind: "room.post", text: `${n % 2 ? "wombat" : "release"} post ${n}`, reactions: "", at, tier: 0,
  author: n % 2 ? "owner" : "agent", room: dm ? "ag_one" : "ch_one", post: `p${n}`, dm, listed: true, ownerPost: n % 2 === 1, has: [],
});
/** A row as the engine indexes it, with the fields the filters below read. */
const rowDoc = (r: EntryRow): SearchDoc => ({
  id: entryDocId(r), source: "entry", text: r.text, at: r.at, tier: r.kind === "pi.tool-result" ? 1 : 0, kind: r.kind, author: r.author, entry: r.entryId,
  threads: [r.thread], convs: [`${r.thread}:1`], keys: [`${r.thread}:${r.entryId}`], channelCopy: false, hidden: false,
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

test("the three indexes' merged answer counts every match and orders it by the tie rules, with waiting documents too", async () => {
  const rows: EntryRow[] = Array.from({ length: 80 }, (_, n) => row(n + 1));
  const allPosts = Array.from({ length: 20 }, (_, n) => post(n + 1, n % 3 === 0));
  const cursors = new Map<string, string>();
  const engine = new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => allPosts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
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
  /** What search should answer: by relevance tool output last, then oldest first; by time newest first. */
  const want = (q: string, where: Cond, sort: "relevance" | "recent") => {
    const docs = [...rows.map(rowDoc), ...allPosts].filter(doc => holds(where, doc) && (!q || doc.text.startsWith(q)));
    return docs.sort(sort === "recent" ? (a, b) => b.at - a.at : (a, b) => a.tier - b.tier || a.at - b.at).map(doc => doc.id);
  };
  /** With `waiting`, a relevance search ranks the waiting documents by the engine's own rule, so only its total and its hits are checked. */
  const check = async (why: string, waiting = false) => {
    for (const [name, where] of Object.entries(WHERES)) {
      for (const q of ["", "wombat"]) {
        for (const sort of ["relevance", "recent"] as const) {
          for (const limit of [5, 200]) {
            const label = `${why}: ${name} "${q}" ${sort} ${limit}`;
            const ids = want(q, where, sort);
            const answer = await engine.search(q, where, { sort, limit });
            const got = answer.docs.map(doc => doc.id);
            const total = answer.total;
            assert.ok(ids.length > 5, label);
            assert.equal(total, ids.length, label);
            if (waiting && sort === "relevance") {
              if (limit >= ids.length) assert.deepEqual([...got].sort(), [...ids].sort(), label);
            } else assert.deepEqual(got, ids.slice(0, limit), label);
          }
        }
      }
    }
  };
  try {
    await check("all sent");
    asked.length = 0;
    await engine.search("wombat", WHERES.channels!, { sort: "relevance", limit: 10 });
    assert.deepEqual([...new Set(asked)], [SPLIT_INDEXES.posts], "a channel search asks search-posts alone");
    asked.length = 0;
    await engine.search("wombat", WHERES.tools!, { sort: "relevance", limit: 10 });
    assert.deepEqual([...new Set(asked)], [SPLIT_INDEXES.tools], "a search of tool output asks search-tools alone");

    rows.push(...Array.from({ length: 12 }, (_, n) => row(81 + n, 30_000 + n)));
    allPosts.push(post(21, false, 29_999));
    engine.postChanged(allPosts.at(-1)!.id, allPosts.at(-1)!);
    engine.rowsLanded();
    const wait = await engine.search("wombat", WHERES.everything!, { sort: "recent", limit: 200 });
    assert.ok(wait.docs.some(doc => doc.id === allPosts.at(-1)!.id), "a waiting post is found from memory");
    await check("with waiting documents", true);
    await engine.settled();
    await check("after the send");
  } finally {
    own.meili.search = search;
    engine.stop();
  }
});
