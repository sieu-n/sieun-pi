/**
 * While the stored layout is `write`, every change search sends to its `search` index also goes to the split index its document lives in
 * (p581): a post to search-posts, a tool's output to search-tools, every other thread entry to search-msgs. That holds for new rows, a
 * post that left search, a thread that became hidden and a thread whose tool output went private. With the layout `one` no split index
 * is made.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-split-write.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, type PostDoc, postDocId, SEARCH_INDEX, SearchEngine, type SearchLayout, SPLIT_INDEXES, SPLIT_SETTINGS, splitOf } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

type Doc = Record<string, unknown> & { id: string; source: string; tier?: number };
const docsOf = async (uid: string): Promise<Doc[]> =>
  (await own.meili.call<{ results: Doc[] }>("POST", `/indexes/${uid}/documents/fetch`, { limit: 10_000 })).results.sort((a, b) => (a.id < b.id ? -1 : 1));
const indexes = async () => (await own.meili.call<{ results: { uid: string }[] }>("GET", "/indexes")).results.map(index => index.uid).sort();
const sorted = (doc: Doc) => JSON.stringify(Object.fromEntries(Object.entries(doc).sort(([a], [b]) => (a < b ? -1 : 1))));

const row = (thread: string, entryId: number, kind: string, text: string): EntryRow => ({ thread, conversation: 1, entryId, kind, author: kind === "pi.user" ? "owner" : "agent", at: 1_000 + entryId, text });
const post = (id: string, text: string): PostDoc => ({
  id: postDocId("ch_one", id), source: "post", kind: "room.post", text, reactions: "", at: 5_000, tier: 0, author: "owner", room: "ch_one", post: id,
  dm: false, listed: true, ownerPost: true, has: [],
});

test("the layout write sends each change to search and to the split index its document lives in", async () => {
  let layout: SearchLayout = "one";
  let hidden: string[] = [];
  let privates: string[] = [];
  const rows: EntryRow[] = [row("t1", 1, "pi.user", "an early wombat")];
  const posts = [post("p1", "an early wombat post")];
  const cursors = new Map<string, string>();
  const engine = new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => posts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    layout: () => layout,
    channelCopy: /^\[#/,
    log: () => undefined,
  });
  engine.hiddenThreads = () => hidden;
  engine.privateThreads = () => privates;
  await engine.settled();
  assert.deepEqual(await indexes(), [SEARCH_INDEX], "the layout one makes no split index");

  layout = "write";
  rows.push(row("t2", 2, "pi.user", "a later wombat"), row("t2", 3, "pi.tool-result", "wombat tool output"),
    row("t3", 4, "pi.assistant", "a wombat answer\nbash {\"command\":\"echo secret\"}"), row("t3", 5, "pi.tool-result", "secret wombat output"));
  const later = post("p2", "a later wombat post");
  posts.push(later);
  engine.postChanged(later.id, later);
  engine.rowsLanded();
  await engine.settled();
  assert.deepEqual(await indexes(), [SEARCH_INDEX, ...Object.values(SPLIT_INDEXES)].sort());
  for (const uid of Object.values(SPLIT_INDEXES)) {
    const settings = await own.meili.call<Record<string, unknown>>("GET", `/indexes/${uid}/settings`);
    assert.deepEqual(settings.rankingRules, SPLIT_SETTINGS.rankingRules, uid);
    assert.equal((settings.rankingRules as string[]).at(-1), "at:asc");
  }

  const check = async (why: string) => {
    const all = await docsOf(SEARCH_INDEX);
    const before = new Set(["e1", postDocId("ch_one", "p1")]);
    const sent = all.filter(doc => !before.has(doc.id.startsWith("e1_") ? "e1" : doc.id));
    for (const [name, uid] of Object.entries(SPLIT_INDEXES)) {
      const want = sent.filter(doc => splitOf(doc) === name).map(sorted);
      assert.deepEqual((await docsOf(uid)).map(sorted), want, `${why}: ${uid} holds what search got since the layout became write`);
    }
    return all;
  };
  const all = await check("new rows");
  assert.equal(all.length, 7);
  assert.equal((await docsOf(SPLIT_INDEXES.tools)).length, 2);
  assert.equal((await docsOf(SPLIT_INDEXES.posts)).length, 1);
  assert.equal((await docsOf(SPLIT_INDEXES.msgs)).length, 2);

  posts.pop();
  engine.postChanged(later.id, null);
  await engine.settled();
  await check("a post that left search");
  assert.equal((await docsOf(SPLIT_INDEXES.posts)).length, 0);

  hidden = ["t2"];
  await engine.flagHidden();
  await engine.settled();
  await check("a thread that became hidden");
  assert.deepEqual((await docsOf(SPLIT_INDEXES.tools)).filter(doc => doc.hidden).map(doc => doc.text), ["wombat tool output"]);
  assert.deepEqual((await docsOf(SPLIT_INDEXES.msgs)).filter(doc => doc.hidden).map(doc => doc.text), ["a later wombat"]);

  privates = ["t3"];
  await engine.scrubPrivate();
  await engine.settled();
  await check("a thread whose tool output went private");
  assert.deepEqual((await docsOf(SPLIT_INDEXES.tools)).map(doc => doc.text), ["wombat tool output"]);
  assert.ok((await docsOf(SPLIT_INDEXES.msgs)).every(doc => !String(doc.text).includes("secret")));
  engine.stop();
});
