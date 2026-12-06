/**
 * The one-time copy of `search` into the three split indexes (p581) and its check, on a private Meilisearch.
 * Run: node --test --test-force-exit --test-isolation=none --test-timeout=120000 apps/chat/test/server/search-split-copy.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { type MeiliTask, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { SEARCH_INDEX, SEARCH_SETTINGS, SPLIT_INDEXES, SPLIT_SETTINGS, splitOf } from "../../server/search-engine.ts";
import { canonical, checkSplit, copySplit, type Doc, openSplits, readState } from "../../scripts/search-split-copy.ts";

let own: OwnMeili;
let dir: string;
before(async () => {
  own = await startOwnMeili();
  dir = mkdtempSync(join(tmpdir(), "split-copy-"));
});
after(() => {
  own.stop();
  rmSync(dir, { recursive: true, force: true });
});

const wait = async (task: MeiliTask | Promise<MeiliTask>) => {
  const state = await own.meili.waitTask(await task);
  assert.equal(state.status, "succeeded", JSON.stringify(state.error));
};

/** Ten posts, forty messages and ten tool outputs; four documents share each `at`, so pages of 7 end inside a run of equal times. */
function corpus(): Doc[] {
  const docs: Doc[] = [];
  for (let i = 0; i < 60; i++) {
    const at = 1_000 + Math.floor(i / 4);
    if (i % 6 === 0) docs.push({ id: `p_${i}`, source: "post", tier: 0, at, text: `post ${i} wombat`, reactions: "", author: "owner", room: "r", post: `p${i}`, dm: false, listed: true, ownerPost: true, kind: "room.post", has: [] });
    else if (i % 3 === 0) docs.push({ id: `e${i}tool`, source: "entry", tier: 1, at, text: `tool output ${i}`, kind: "pi.tool-result", author: "agent", entry: i, threads: ["t"], convs: ["t:1"], keys: [`t:${i}`], channelCopy: false });
    else docs.push({ id: `e${i}msg`, source: "entry", tier: 0, at, text: `message ${i}`, kind: "pi.user", author: "owner", entry: i, threads: ["t"], convs: ["t:1"], keys: [`t:${i}`], channelCopy: false, hidden: false });
  }
  return docs;
}

async function all(uid: string): Promise<Map<string, Doc>> {
  const page = await own.meili.call<{ results: Doc[] }>("POST", `/indexes/${uid}/documents/fetch`, { limit: 10_000 });
  return new Map(page.results.map(doc => [doc.id, doc]));
}

/** Every split index holds exactly the documents of `search` that belong to it. */
async function assertSame(): Promise<void> {
  const search = await all(SEARCH_INDEX);
  for (const [name, uid] of Object.entries(SPLIT_INDEXES)) {
    const want = [...search.values()].filter(doc => splitOf({ source: String(doc.source), tier: doc.tier }) === name).map(canonical).sort();
    assert.deepEqual([...(await all(uid)).values()].map(canonical).sort(), want, uid);
  }
}

beforeEach(async () => {
  for (const uid of [SEARCH_INDEX, ...Object.values(SPLIT_INDEXES)]) await own.meili.waitTask(await own.meili.call<MeiliTask>("DELETE", `/indexes/${uid}`));
  await own.meili.ensureIndex(SEARCH_INDEX, SEARCH_SETTINGS);
  await wait(own.meili.put(SEARCH_INDEX, JSON.stringify(corpus())));
});

const engines = () => ({ source: own.meili, split: own.meili });

test("copy brings every document of search into its split index while search and the split indexes change, and check repairs the rest", async () => {
  const state = join(dir, "changing.json");
  let first = true;
  const done = await copySplit({
    ...engines(), state, page: 7,
    onPage: async () => {
      if (!first) return;
      first = false;
      // Deleted after the copy read one and before it reaches the other: an offset would skip a document from here on.
      await wait(own.meili.deleteIds(SEARCH_INDEX, ["p_0", "p_48"]));
      // Changed in search after the copy read it, with no double write: check sends it again.
      await wait(own.meili.call<MeiliTask>("PUT", `/indexes/${SEARCH_INDEX}/documents`, [{ id: "e1msg", text: "message 1, edited" }]));
      // A partial update that reached a split index before the copy brought its document, which the copy replaces whole.
      await wait(own.meili.call<MeiliTask>("PUT", `/indexes/${SPLIT_INDEXES.msgs}/documents`, [{ id: "e58msg", hidden: true }]));
      // A partial update of a document search no longer holds: it has no `at`, so only check's last sweep finds it.
      await wait(own.meili.call<MeiliTask>("PUT", `/indexes/${SPLIT_INDEXES.msgs}/documents`, [{ id: "e999gone", hidden: true }]));
      // A document in the wrong split index.
      await wait(own.meili.put(SPLIT_INDEXES.tools, JSON.stringify([{ id: "e2msg", source: "entry", tier: 0, at: 1_000, text: "stray" }])));
    },
  });
  assert.deepEqual(done, { cursor: null, copied: 59, done: true });
  assert.equal((await all(SPLIT_INDEXES.msgs)).size + (await all(SPLIT_INDEXES.tools)).size, 50 + 2);
  assert.equal(readState(state).done, true);
  const msgs = await all(SPLIT_INDEXES.msgs);
  assert.equal(msgs.get("e58msg")?.text, "message 58");
  assert.equal(msgs.get("e58msg")?.hidden, false);
  assert.notEqual(msgs.get("e1msg")?.text, "message 1, edited");

  // After the copy, a partial update reaches the split index alone.
  await wait(own.meili.call<MeiliTask>("PUT", `/indexes/${SPLIT_INDEXES.tools}/documents`, [{ id: "e3tool", hidden: true }]));

  const report = await checkSplit({ ...engines(), page: 7 });
  assert.equal(report.differing, 2, JSON.stringify(report));
  assert.equal(report.missing, 0);
  assert.equal(report.extra, 3);
  assert.deepEqual(report.counts, { posts: { search: 8, split: 9 }, msgs: { search: 40, split: 41 }, tools: { search: 10, split: 11 } });
  await assertSame();

  const again = await checkSplit({ ...engines(), page: 7 });
  assert.deepEqual({ ...again, ms: 0 }, { counts: { posts: { search: 8, split: 8 }, msgs: { search: 40, split: 40 }, tools: { search: 10, split: 10 } }, differing: 0, missing: 0, extra: 0, resent: 0, deleted: 0, ms: 0 });
});

test("a copy stopped part way goes on from its progress file and ends where an unbroken copy ends", async () => {
  const state = join(dir, "resume.json");
  let pages = 0;
  await assert.rejects(copySplit({
    ...engines(), state, page: 7,
    onPage: () => {
      pages += 1;
      if (pages === 4) throw new Error("stopped");
    },
  }), /stopped/);
  const part = readState(state);
  assert.equal(part.done, false);
  assert.ok(part.copied >= 14 && part.copied < 60, JSON.stringify(part));
  assert.ok(part.cursor && part.cursor.seen.length > 0);

  let resumed = 0;
  const done = await copySplit({ ...engines(), state, page: 7, onPage: () => void (resumed += 1) });
  assert.deepEqual(done, { cursor: null, copied: 60, done: true });
  assert.ok(resumed < 9, `${resumed} pages after the stop`);
  await assertSame();
  assert.deepEqual(await copySplit({ ...engines(), state, page: 7 }), done);
  const report = await checkSplit({ ...engines(), page: 7 });
  assert.equal(report.differing + report.missing + report.extra, 0, JSON.stringify(report));
});

test("a dry run reads every page and writes nothing", async () => {
  const state = join(dir, "dry.json");
  const before = (await own.meili.call<{ results: { uid: number }[] }>("GET", "/tasks?limit=1")).results[0]?.uid;
  const done = await copySplit({ ...engines(), state, page: 7, dryRun: true });
  assert.equal(done.copied, 60);
  assert.equal(existsSync(state), false);
  assert.equal((await own.meili.call<{ results: { uid: number }[] }>("GET", "/tasks?limit=1")).results[0]?.uid, before);
  const indexes = await own.meili.call<{ results: { uid: string }[] }>("GET", "/indexes");
  assert.deepEqual(indexes.results.map(index => index.uid), [SEARCH_INDEX]);
});

test("opening the split indexes a second time sends no settings, since Meilisearch answers SPLIT_SETTINGS as they were sent", async () => {
  await openSplits(own.meili);
  const settings = await own.meili.call<Record<string, unknown>>("GET", `/indexes/${SPLIT_INDEXES.tools}/settings`);
  for (const [key, value] of Object.entries(SPLIT_SETTINGS)) assert.deepEqual(settings[key], value, key);
  const before = (await own.meili.call<{ results: { uid: number }[] }>("GET", "/tasks?limit=1")).results[0]?.uid;
  await openSplits(own.meili);
  assert.equal((await own.meili.call<{ results: { uid: number }[] }>("GET", "/tasks?limit=1")).results[0]?.uid, before);
});
