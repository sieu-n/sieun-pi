/**
 * Search sends what agents wrote to Meilisearch at most once every `SEND_SPACING_MS`, ten minutes: with 1.8 million documents a batch took
 * 45 to 78 s whatever its size, so 60 s apart kept Meilisearch indexing 43 to 53 min of each hour on 12-04 and 5 min apart 12 to 14 (p581).
 * A waiting document Meilisearch holds no copy of stays out of the search's filter once a search has asked about it.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-spacing.test.ts
 */
import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { type MeiliSearchAnswer, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, SEND_SPACING_MS, SearchEngine } from "../../server/search-engine.ts";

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
  own.meili.search = <T>(uid: string, body: Record<string, unknown>) => {
    filters.push(String(body.filter));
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
