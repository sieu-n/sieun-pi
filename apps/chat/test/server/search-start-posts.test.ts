/**
 * A server start sends Meilisearch only the posts that changed since it got them. Until 11-24 every start sent all 7,441 posts again, and
 * each search before Meilisearch had indexed them held every post in memory and named each one in its filter: 121 of that day's 463
 * searches, 138 ms at the median against 20 ms for the rest (~/work/p279-search/p279-meili.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-start-posts.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Meili, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, type PostDoc, SearchEngine } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const post = (n: number, text = `a wombat post ${n}`): PostDoc => ({
  id: `p_room_${n}`, source: "post", text, reactions: "", at: 1_000 + n, tier: 0, author: "owner", room: "ch_room", post: `${n}`,
  dm: false, listed: true, ownerPost: true, kind: "room.post", has: [],
});

const row: EntryRow = { thread: "t1", conversation: 1, entryId: 1, kind: "pi.user", author: "owner", at: 500, text: "a wombat entry" };

/** An engine on the shared Meilisearch with this box's one entry and `posts`, as a server builds it at each start. */
function engine(posts: () => PostDoc[], cursors: Map<string, string>, meili: () => Meili = () => own.meili): SearchEngine {
  return new SearchEngine({
    connect: async () => meili(),
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => (cursor ? { rows: [], cursor, more: false } : { rows: [row], cursor: "1", more: false }) }],
    allPosts: posts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
}

const pendingIds = (one: SearchEngine): string[] => [...(one as unknown as { pending: Map<string, unknown> }).pending.keys()].sort();

test("a start sends only the posts that changed since Meilisearch got them, and a search after it holds no other post in memory", async () => {
  const cursors = new Map<string, string>();
  const posts = Array.from({ length: 50 }, (_, i) => post(i));
  const first = engine(() => posts, cursors);
  await first.settled();
  first.stop();
  assert.equal((await first.search("wombat", { op: "eq", field: "source", value: "post" }, { sort: "recent", limit: 100 })).total, 50);

  const changed = [...posts.slice(0, 49), post(49, "a wombat post 49, edited while the server was down"), post(50)];
  const second = engine(() => changed, cursors);
  await second.start();
  assert.deepEqual(pendingIds(second), ["p_room_49", "p_room_50"]);
  await second.settled();
  const found = await second.search("wombat", { op: "eq", field: "source", value: "post" }, { sort: "recent", limit: 100 });
  assert.equal(found.total, 51);
  assert.match(found.docs.find(doc => doc.id === "p_room_49")!.text, /edited/);
  second.stop();

  const third = engine(() => changed, cursors);
  await third.start();
  assert.deepEqual(pendingIds(third), []);
  third.stop();
});

test("a search right after a start asks Meilisearch while the start still checks the posts, so it holds the thread entries and is not partial", async () => {
  const cursors = new Map<string, string>();
  const posts = Array.from({ length: 5 }, (_, i) => post(100 + i));
  const first = engine(() => posts, cursors);
  await first.settled();
  first.stop();

  // The start's read of the post sums Meilisearch holds waits until the test lets it go: 1.6 s on us-metal02 on 12-03 for 12,753 posts.
  let release = (): void => undefined;
  const held = new Promise<void>(resolve => (release = resolve));
  const slow = Object.create(own.meili) as Meili;
  slow.call = async <T>(method: string, path: string, body?: unknown, written?: boolean): Promise<T> => {
    if (path.endsWith("/documents/fetch")) await held;
    return own.meili.call<T>(method, path, body, written);
  };
  const logs: string[] = [];
  const second = new SearchEngine({
    connect: async () => slow,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => (cursor ? { rows: [], cursor, more: false } : { rows: [row], cursor: "1", more: false }) }],
    allPosts: () => posts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    channelCopy: /^\[#/,
    log: line => void logs.push(line),
  });
  void second.start();
  const found = await second.search("wombat", { op: "eq", field: "source", value: "entry" }, { sort: "recent", limit: 10 });
  assert.equal(found.partial, undefined);
  assert.equal(found.total, 1, "the thread entry comes from Meilisearch");
  assert.ok(!logs.some(line => line.includes("did not answer")), logs.join("\n"));
  release();
  await second.settled();
  assert.ok(logs.some(line => /open for searches in \d+ ms; the 5 posts checked/.test(line)), logs.join("\n"));
  second.stop();
});
