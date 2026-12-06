/**
 * Search sends what agents wrote to Meilisearch at most once every `SEND_SPACING_MS`, ten minutes: with 1.8 million documents a batch took
 * 45 to 78 s whatever its size, so 60 s apart kept Meilisearch indexing 43 to 53 min of each hour on 12-04 and 5 min apart 12 to 14 (p581).
 * A waiting document Meilisearch holds no copy of stays out of the search's filter once a search has asked about it. A start keeps the last
 * server's send time for thread entries, and the posts that changed during the hand-over go to search-posts in a posts send of their own.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-spacing.test.ts
 */
import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { type MeiliSearchAnswer, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, type PostDoc, postDocId, SEND_SPACING_MS, SearchEngine, SPLIT_INDEXES } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const row = (entryId: number, text: string): EntryRow => ({ thread: "t1", conversation: 1, entryId, kind: "pi.user", author: "owner", at: 500 + entryId, text });
const entries = { op: "eq", field: "source", value: "entry" } as const;

test("a write a minute after a send waits for the send ten minutes after it, found from memory and left out of the filter meanwhile", async () => {
  const rows = [row(1, "a wombat entry")];
  const cursors = new Map<string, string>();
  const one = new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => [],
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
  await one.settled();
  const puts: number[] = [];
  const filters: string[] = [];
  const { put, search } = own.meili;
  own.meili.put = (uid, docs) => {
    puts.push(Date.now());
    return put.call(own.meili, uid, docs);
  };
  // The rows are the owner's inputs, which live in search-msgs, so only that index's filters are kept.
  own.meili.search = <T>(uid: string, body: Record<string, unknown>) => {
    if (uid === SPLIT_INDEXES.msgs) filters.push(String(body.filter));
    return search.call(own.meili, uid, body) as Promise<MeiliSearchAnswer<T>>;
  };
  // Date and setTimeout are mocked, so the wait for Meilisearch's answer counts real time on performance.now.
  const flush = async (want: number) => {
    const until = performance.now() + 3_000;
    while (puts.length < want && performance.now() < until) await new Promise(resolve => setImmediate(resolve));
  };
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    rows.push(row(2, "a second wombat entry"));
    one.scheduleRefresh();
    mock.timers.tick(0);
    await flush(1);
    assert.equal(puts.length, 1, "the first send after a quiet spell goes at once");

    rows.push(row(3, "a third wombat entry, a minute later"));
    mock.timers.tick(60_000);
    one.scheduleRefresh();
    mock.timers.tick(SEND_SPACING_MS - 120_000);
    await flush(2);
    assert.equal(puts.length, 1, "no second batch nine minutes after the first");
    // The relevance search that reads the row names it in its filter and asks Meilisearch about it; the next one leaves it out.
    assert.equal((await one.search("zebra", entries, { sort: "relevance", limit: 10 })).total, 0);
    assert.match(filters.at(-1)!, /e3_/);
    assert.equal((await one.search("wombat", entries, { sort: "recent", limit: 10 })).total, 3);
    assert.ok(!/e3_/.test(filters.at(-1)!), `the filter names no waiting document Meilisearch holds no copy of: ${filters.at(-1)}`);
    assert.equal((await one.search("wombat", entries, { sort: "relevance", limit: 10 })).total, 3);
    assert.ok(!/e3_/.test(filters.at(-1)!), filters.at(-1));
    mock.timers.tick(60_000);
    await flush(2);
    assert.equal(puts.length, 2);
    assert.equal(puts[1]! - puts[0]!, SEND_SPACING_MS);
    assert.equal(SEND_SPACING_MS, 10 * 60_000);
  } finally {
    mock.timers.reset();
    own.meili.put = put;
    own.meili.search = search;
  }
  await one.settled();
  assert.equal((await one.search("wombat", entries, { sort: "recent", limit: 10 })).total, 3);
  assert.equal((await one.search("wombat", entries, { sort: "relevance", limit: 10 })).total, 3);
  one.stop();
});


test("a start a minute after the last server's send waits out its spacing for entries, and the posts that changed meanwhile go to search-posts at once", async () => {
  const rows = [row(101, "an echidna entry")];
  const cursors = new Map<string, string>();
  let sentAt: number | undefined;
  let text = "the echidna post";
  const post = (): PostDoc => ({
    id: postDocId("ch_echidna", "p1"), source: "post", text, reactions: "", at: 700, tier: 0, author: "owner", room: "ch_echidna", post: "p1",
    dm: false, listed: true, ownerPost: true, kind: "room.post", has: [],
  });
  const engine = () => new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "echidna-box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => [post()],
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    sent: { get: () => sentAt, set: at => void (sentAt = at) },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
  const first = engine();
  await first.settled();
  rows.push(row(102, "a second echidna entry"));
  first.scheduleRefresh();
  for (const until = performance.now() + 5_000; sentAt === undefined && performance.now() < until;) await new Promise(resolve => setImmediate(resolve));
  assert.ok(sentAt !== undefined, "the spaced send kept its time");
  await first.settled();
  first.stop();

  const puts: { uid: string; at: number }[] = [];
  const { put } = own.meili;
  own.meili.put = (uid, docs) => {
    puts.push({ uid, at: Date.now() });
    return put.call(own.meili, uid, docs);
  };
  const last = sentAt!;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: last + 60_000 });
  const second = engine();
  try {
    text = "the echidna post, edited during the hand-over";
    rows.push(row(103, "a third echidna entry, written during the hand-over"));
    await second.start();
    second.scheduleRefresh();
    mock.timers.tick(0);
    const quiet = performance.now() + 1_000;
    while (performance.now() < quiet) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(puts.map(one => one.uid), [SPLIT_INDEXES.posts], "the start sent only the changed post, in a posts send of its own");
    const found = await second.search("echidna", { op: "or", conds: [entries, { op: "eq", field: "source", value: "post" }] }, { sort: "recent", limit: 10 });
    assert.equal(found.total, 4);
    assert.ok(found.docs.some(doc => doc.text.includes("edited during the hand-over")));
    mock.timers.tick(SEND_SPACING_MS - 60_000);
    for (const until = performance.now() + 3_000; puts.length < 2 && performance.now() < until;) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(puts.slice(1), [{ uid: SPLIT_INDEXES.msgs, at: last + SEND_SPACING_MS }], "the entry went with one send, ten minutes after the last server's");
    assert.equal(sentAt, last + SEND_SPACING_MS);
  } finally {
    mock.timers.reset();
    own.meili.put = put;
  }
  await second.settled();
  const held = await own.meili.fetch<{ text: string }>(SPLIT_INDEXES.posts, [postDocId("ch_echidna", "p1")], ["text"]);
  assert.equal(held[0]?.text, "the echidna post, edited during the hand-over");
  second.stop();
});
