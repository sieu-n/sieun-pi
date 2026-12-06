/**
 * Every change search sends lands only in the index its document lives in (p581): a post in search-posts, a tool's output in
 * search-tools, every other thread entry in search-msgs. That holds for new rows, a post that left search, a thread that became hidden
 * or stopped being hidden, and a thread whose tool output went private. No other index is made.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-split-write.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type EntryRow, type PostDoc, postDocId, SEARCH_SETTINGS, SearchEngine, SPLIT_INDEXES, type SplitName, splitOf } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

type Doc = Record<string, unknown> & { id: string; source: string; tier?: number; text?: string; hidden?: boolean };
const docsOf = async (uid: string): Promise<Doc[]> =>
  (await own.meili.call<{ results: Doc[] }>("POST", `/indexes/${uid}/documents/fetch`, { limit: 10_000 })).results.sort((a, b) => (a.id < b.id ? -1 : 1));
const indexes = async () => (await own.meili.call<{ results: { uid: string }[] }>("GET", "/indexes")).results.map(index => index.uid).sort();

const row = (thread: string, entryId: number, kind: string, text: string): EntryRow => ({ thread, conversation: 1, entryId, kind, author: kind === "pi.user" ? "owner" : "agent", at: 1_000 + entryId, text });
const post = (id: string, text: string): PostDoc => ({
  id: postDocId("ch_one", id), source: "post", kind: "room.post", text, reactions: "", at: 5_000, tier: 0, author: "owner", room: "ch_one", post: id,
  dm: false, listed: true, ownerPost: true, has: [],
});

/** Each index's documents' texts, after a check that only the three indexes exist and each holds only its own kind of document. */
async function held(why: string): Promise<Record<SplitName, string[]>> {
  assert.deepEqual(await indexes(), Object.values(SPLIT_INDEXES).sort(), `${why}: search makes no index but the three`);
  const out = {} as Record<SplitName, string[]>;
  const seen = new Set<string>();
  for (const [name, uid] of Object.entries(SPLIT_INDEXES) as [SplitName, string][]) {
    const docs = await docsOf(uid);
    for (const doc of docs) {
      assert.equal(splitOf(doc), name, `${why}: ${doc.id} sits in ${uid}`);
      assert.ok(!seen.has(doc.id), `${why}: ${doc.id} sits in one index only`);
      seen.add(doc.id);
    }
    out[name] = docs.map(doc => String(doc.text)).sort();
  }
  return out;
}

test("each change lands only in the index its document lives in, and no other index is made", async () => {
  let hidden: string[] = [];
  let privates: string[] = [];
  const rows: EntryRow[] = [row("t1", 1, "pi.user", "an early wombat"), row("t1", 2, "pi.tool-result", "early wombat output")];
  const posts = [post("p1", "an early wombat post")];
  const cursors = new Map<string, string>();
  const engine = new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => ({ rows: rows.slice(Number(cursor ?? 0)), cursor: String(rows.length), more: false }) }],
    allPosts: () => posts,
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
  engine.hiddenThreads = () => hidden;
  engine.privateThreads = () => privates;
  await engine.settled();
  assert.deepEqual(await held("the first fill"), { posts: ["an early wombat post"], msgs: ["an early wombat"], tools: ["early wombat output"] });
  for (const uid of Object.values(SPLIT_INDEXES)) {
    const settings = await own.meili.call<Record<string, unknown>>("GET", `/indexes/${uid}/settings`);
    assert.deepEqual(settings.rankingRules, SEARCH_SETTINGS.rankingRules, uid);
    assert.equal((settings.rankingRules as string[]).at(-1), "at:asc", `${uid} ranks ties oldest first`);
  }

  rows.push(row("t2", 3, "pi.user", "a later wombat"), row("t2", 4, "pi.tool-result", "wombat tool output"),
    row("t3", 5, "pi.assistant", "a wombat answer\nbash {\"command\":\"echo secret\"}"), row("t3", 6, "pi.tool-result", "secret wombat output"));
  const later = post("p2", "a later wombat post");
  posts.push(later);
  engine.postChanged(later.id, later);
  engine.rowsLanded();
  await engine.settled();
  assert.deepEqual(await held("new rows"), {
    posts: ["a later wombat post", "an early wombat post"],
    msgs: ["a later wombat", "a wombat answer\nbash {\"command\":\"echo secret\"}", "an early wombat"],
    tools: ["early wombat output", "secret wombat output", "wombat tool output"],
  });

  posts.pop();
  engine.postChanged(later.id, null);
  await engine.settled();
  assert.deepEqual((await held("a post that left search")).posts, ["an early wombat post"]);

  hidden = ["t2"];
  await engine.flagHidden();
  await engine.settled();
  await held("a thread that became hidden");
  assert.deepEqual((await docsOf(SPLIT_INDEXES.tools)).filter(doc => doc.hidden).map(doc => doc.text), ["wombat tool output"]);
  assert.deepEqual((await docsOf(SPLIT_INDEXES.msgs)).filter(doc => doc.hidden).map(doc => doc.text), ["a later wombat"]);

  hidden = [];
  await engine.flagHidden();
  await engine.settled();
  await held("a thread that stopped being hidden");
  for (const uid of [SPLIT_INDEXES.msgs, SPLIT_INDEXES.tools]) assert.deepEqual((await docsOf(uid)).filter(doc => doc.hidden).map(doc => doc.text), [], uid);

  privates = ["t3"];
  await engine.scrubPrivate();
  await engine.settled();
  const scrubbed = await held("a thread whose tool output went private");
  assert.deepEqual(scrubbed.tools, ["early wombat output", "wombat tool output"]);
  assert.deepEqual(scrubbed.msgs, ["a later wombat", "a wombat answer", "an early wombat"]);
  engine.stop();
});
