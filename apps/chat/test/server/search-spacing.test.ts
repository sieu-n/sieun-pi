/**
 * Search sends what agents wrote to Meilisearch at most once every `SEND_SPACING_MS`, five minutes: with 1.8 million documents a batch
 * cost 13 s for one document and 50 s for 200 to 800, so 60 s apart kept Meilisearch indexing 43 to 53 min of each hour on 12-04 (p581).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-spacing.test.ts
 */
import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, SEND_SPACING_MS, SearchEngine } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const row = (entryId: number, text: string): EntryRow => ({ thread: "t1", conversation: 1, entryId, kind: "pi.user", author: "owner", at: 500 + entryId, text });

test("a write a minute after the last send waits for the send five minutes on, and is found from memory meanwhile", async () => {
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
  const put = own.meili.put.bind(own.meili);
  own.meili.put = (uid, docs) => {
    puts.push(Date.now());
    return put(uid, docs);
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
    mock.timers.tick(60_000);
    await flush(2);
    assert.equal(puts.length, 1, "no second batch two minutes after the first");
    assert.equal((await one.search("wombat", { op: "eq", field: "source", value: "entry" }, { sort: "recent", limit: 10 })).total, 3);
    mock.timers.tick(SEND_SPACING_MS - 120_000);
    await flush(2);
    assert.equal(puts.length, 2);
    assert.equal(puts[1]! - puts[0]!, 5 * 60_000);
  } finally {
    mock.timers.reset();
    own.meili.put = put;
  }
  await one.settled();
  assert.equal((await one.search("wombat", { op: "eq", field: "source", value: "entry" }, { sort: "recent", limit: 10 })).total, 3);
  one.stop();
});
