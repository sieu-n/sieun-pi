/**
 * Posts go to search-posts once a minute, apart from the ten-minute send of thread entries (p581): a posts batch took 0.1 to 0.4 s on
 * 12-06 against 39 to 148 s for search-msgs and search-tools. A post changed a minute after the last posts send goes then, alone, while a
 * thread entry written beside it waits for the spaced send and is found from memory meanwhile.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-posts-minute.test.ts
 */
import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, POST_SPACING_MS, type PostDoc, postDocId, SEND_SPACING_MS, SearchEngine, SPLIT_INDEXES } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const row = (entryId: number, text: string): EntryRow => ({ thread: "t1", conversation: 1, entryId, kind: "pi.user", author: "owner", at: 500 + entryId, text });
const post = (n: number): PostDoc => ({
  id: postDocId("ch_room", `p${n}`), source: "post", text: `a numbat post ${n}`, reactions: "", at: 2_000 + n, tier: 0, author: "owner", room: "ch_room", post: `p${n}`,
  dm: false, listed: true, ownerPost: true, kind: "room.post", has: [],
});

test("a post goes to search-posts a minute after the last posts send while a thread entry waits for the ten-minute send", async () => {
  const rows = [row(1, "a numbat entry")];
  const posts = [post(1)];
  const cursors = new Map<string, string>();
  const engine = new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => posts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
  engine.meiliWaitMs = 60_000;
  await engine.settled();
  const puts: string[] = [];
  const { put } = own.meili;
  own.meili.put = (uid, docs) => {
    puts.push(uid);
    return put.call(own.meili, uid, docs);
  };
  // Date and setTimeout are mocked, so the wait for Meilisearch's answer counts real time on performance.now.
  const flush = async (want: number) => {
    const until = performance.now() + 5_000;
    while (puts.length < want && performance.now() < until) await new Promise(resolve => setImmediate(resolve));
  };
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    engine.scheduleRefresh();
    mock.timers.tick(0);
    await flush(1);
    assert.deepEqual(puts, [], "nothing waits, so the spaced send has nothing to put");

    posts.push(post(2));
    engine.postChanged(posts[1]!.id, posts[1]!);
    mock.timers.tick(0);
    await flush(1);
    assert.deepEqual(puts, [SPLIT_INDEXES.posts], "the first post after a quiet spell goes at once");

    rows.push(row(2, "a second numbat entry"));
    engine.rowsLanded();
    posts.push(post(3));
    engine.postChanged(posts[2]!.id, posts[2]!);
    mock.timers.tick(POST_SPACING_MS - 1_000);
    await flush(2);
    assert.equal(puts.length, 1, "no second posts send within the minute");
    mock.timers.tick(1_000);
    await flush(2);
    assert.deepEqual(puts, [SPLIT_INDEXES.posts, SPLIT_INDEXES.posts], "a minute on, the waiting post goes alone");

    const entries = { op: "eq", field: "source", value: "entry" } as const;
    assert.equal((await engine.search("numbat", entries, { sort: "recent", limit: 10 })).total, 2, "the waiting entry is found from memory");
    assert.ok(SEND_SPACING_MS > POST_SPACING_MS);
  } finally {
    mock.timers.reset();
    own.meili.put = put;
    engine.stop();
  }
});
