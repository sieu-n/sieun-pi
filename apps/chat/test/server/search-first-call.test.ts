/**
 * The first search of a Cmd K session costs what the later ones cost. On 11-29 16:16Z to 16:39Z the owner's three first searches took 233,
 * 190 and 100 ms on the server against 34 to 66 ms for the keystrokes after them, with 336 to 627 documents waiting for Meilisearch: the
 * rows pi-host wrote in the last 60 to 95 s, which wait for the spaced send and its task. The first search read and cut every one of them
 * into words (37 to 137 ms), asked Meilisearch which of them it holds and which of those copies match (24 to 46 ms), and after a start
 * asked the answer twice (~/work/p279-search/first-call.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-first-call.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { type Meili, type OwnMeili, startOwnMeili } from "../../server/meili.ts";
import { type Cond, type EntryRow, type PostDoc, SearchEngine, type SearchSplit, SPLIT_INDEXES } from "../../server/search-engine.ts";

let own: OwnMeili;
before(async () => {
  own = await startOwnMeili();
});
after(() => own.stop());

const ENTRIES: Cond = { op: "eq", field: "source", value: "entry" };
const POSTS: Cond = { op: "eq", field: "source", value: "post" };

const post = (n: number, text = `a wombat post ${n}`): PostDoc => ({
  id: `p_room_${n}`, source: "post", text, reactions: "", at: 1_000 + n, tier: 0, author: "owner", room: "ch_room", post: `${n}`,
  dm: false, listed: true, ownerPost: true, kind: "room.post", has: [],
});

/** A box's index that hands out the rows added since a read's cursor, and counts the rows each read took. */
function index(): { rows: EntryRow[]; taken: number[]; add(count: number, text: (n: number) => string): void; read(cursor: string | undefined): { rows: EntryRow[]; cursor: string; more: boolean } } {
  const rows: EntryRow[] = [];
  const taken: number[] = [];
  return {
    rows, taken,
    add(count, text) {
      for (let i = 0; i < count; i++) {
        const n = rows.length + 1;
        rows.push({ thread: "t1", conversation: 1, entryId: n, kind: "pi.assistant", author: "agent", at: 10_000 + n, text: text(n) });
      }
    },
    read(cursor) {
      const from = Number(cursor ?? 0);
      taken.push(rows.length - from);
      return { rows: rows.slice(from), cursor: String(rows.length), more: false };
    },
  };
}

function engine(box: ReturnType<typeof index>, cursors: Map<string, string>, posts: () => PostDoc[] = () => []): SearchEngine {
  return new SearchEngine({
    connect: async () => own.meili,
    sources: [{ box: "box", atSearch: true, up: () => true, read: cursor => box.read(cursor) }],
    allPosts: posts,
    cursors: { get: name => cursors.get(name), set: (name, cursor) => void cursors.set(name, cursor) },
    channelCopy: /^\[#/,
    log: () => undefined,
  });
}

/** Answers each send with a task Meilisearch never runs, so the documents sent stay pending, as they do for a live task's 15 to 35 s. */
function neverIndexed(meili: Meili): () => void {
  const put = meili.put.bind(meili);
  let uid = 2_000_000_000;
  meili.put = async () => ({ taskUid: uid++ });
  return () => void Object.assign(meili, { put });
}

/**
 * Counts what a search asks Meilisearch: the answer's own asks, the asks of which copies match, and the fetches of which documents it holds.
 * No row here is tool output, so the answer's asks of search-tools, which an entry search sends beside its ask of search-msgs, do not count.
 */
function watch(meili: Meili): { answers: number; matches: number; fetches: number; stop(): void } {
  const search = meili.search.bind(meili);
  const fetch = meili.fetch.bind(meili);
  const seen = { answers: 0, matches: 0, fetches: 0, stop: () => void Object.assign(meili, { search, fetch }) };
  meili.search = (uid, body) => {
    if ("attributesToRetrieve" in body) seen.matches += 1;
    else if (uid !== SPLIT_INDEXES.tools) seen.answers += 1;
    return search(uid, body);
  };
  meili.fetch = <T>(uid: string, ids: readonly string[], fields?: readonly string[]) => {
    // A send's own fetch reads each entry's threads; a search's reads the ids alone.
    if (ids.length && fields?.length === 1) seen.fetches += 1;
    return fetch<T>(uid, ids, fields);
  };
  return seen;
}

const WORDS = Array.from({ length: 3_000 }, (_, i) => `w${(i * 7919).toString(36)}x${i.toString(36)}`);
/** About 2.5 KB of words, the size of a pi-host row at the median of its tool results. */
const longText = (n: number): string => Array.from({ length: 300 }, (_, i) => WORDS[(n * 31 + i * 17) % WORDS.length]).join(" ") + (n % 2 ? " wombat burrow" : " quokka");

test("a search asks Meilisearch nothing about the rows whose send found no copy, and counts each once", async () => {
  const cursors = new Map<string, string>();
  const box = index();
  box.add(20, n => `an indexed wombat row ${n}`);
  const filled = engine(box, cursors);
  await filled.settled();
  filled.stop();

  const one = engine(box, cursors);
  await one.start();
  const restore = neverIndexed(own.meili);
  const seen = watch(own.meili);
  try {
    box.add(30, n => `a waiting wombat row ${n}`);
    await one.refresh();
    seen.answers = seen.matches = seen.fetches = 0;
    const found = await one.search("wombat", ENTRIES, { sort: "relevance", limit: 100 });
    assert.equal(found.total, 50);
    assert.equal(new Set(found.docs.map(doc => doc.id)).size, 50);
    assert.deepEqual({ answers: seen.answers, matches: seen.matches, fetches: seen.fetches }, { answers: 1, matches: 0, fetches: 0 });
  } finally {
    seen.stop();
    restore();
    one.stop();
  }
});

test("rows no send has asked about are asked about once, by the first search that matches them", async () => {
  const cursors = new Map<string, string>();
  const box = index();
  box.add(20, n => `an indexed numbat row ${n}`);
  const filled = engine(box, cursors);
  await filled.settled();
  filled.stop();

  const one = engine(box, cursors);
  await one.start();
  const restore = neverIndexed(own.meili);
  const seen = watch(own.meili);
  try {
    box.add(30, n => `a waiting numbat row ${n}`);
    const first = await one.search("numbat", ENTRIES, { sort: "relevance", limit: 100 });
    assert.deepEqual({ answers: seen.answers, matches: seen.matches, fetches: seen.fetches }, { answers: 1, matches: 0, fetches: 1 });
    const second = await one.search("numbat", ENTRIES, { sort: "relevance", limit: 100 });
    assert.deepEqual({ answers: seen.answers, matches: seen.matches, fetches: seen.fetches }, { answers: 2, matches: 0, fetches: 1 });
    assert.equal(first.total, 50);
    assert.deepEqual(second.docs.map(doc => doc.id), first.docs.map(doc => doc.id));
    assert.equal(second.total, 50);
  } finally {
    seen.stop();
    restore();
    one.stop();
  }
});

test("the first search after a start asks its answer once, with a post that changed while the server was down ranked by its indexed copy", async () => {
  const cursors = new Map<string, string>();
  const box = index();
  box.add(1, () => "one entry");
  const posts = Array.from({ length: 12 }, (_, i) => post(i));
  const first = engine(box, cursors, () => posts);
  await first.settled();
  first.stop();
  const ranked = (await first.search("wombat", POSTS, { sort: "relevance", limit: 100 })).docs.map(doc => doc.id);

  const changed = [...posts.slice(0, 11), post(11, "a wombat post 11, edited while the server was down"), post(12)];
  const restore = neverIndexed(own.meili);
  const second = engine(box, cursors, () => changed);
  const seen = watch(own.meili);
  try {
    await second.start();
    seen.answers = seen.matches = seen.fetches = 0;
    const found = await second.search("wombat", POSTS, { sort: "relevance", limit: 100 });
    assert.deepEqual({ answers: seen.answers, fetches: seen.fetches }, { answers: 1, fetches: 0 });
    assert.equal(seen.matches, 1, "only the post Meilisearch holds a copy of is matched there");
    assert.equal(found.total, 13);
    assert.match(found.docs.find(doc => doc.id === "p_room_11")!.text, /edited/);
    // The edited post keeps the rank of its indexed copy; the new post ranks by the engine's rule, after the first hit.
    assert.deepEqual(found.docs.map(doc => doc.id).filter(id => id !== "p_room_12"), ranked);
  } finally {
    seen.stop();
    restore();
    second.stop();
  }
});

test("rows pi-host wrote are in memory before the next search, which reads none itself", async () => {
  const cursors = new Map<string, string>();
  const box = index();
  box.add(5, n => `an indexed bilby row ${n}`);
  const filled = engine(box, cursors);
  await filled.settled();
  filled.stop();

  const one = engine(box, cursors);
  one.readSpacingMs = 20;
  await one.start();
  // A send just went, so the next spaced send, which reads the rows too, is a minute away.
  one.scheduleRefresh();
  await new Promise(resolve => setTimeout(resolve, 50));
  await one.refresh();
  const restore = neverIndexed(own.meili);
  try {
    box.add(7, n => `a landed bilby row ${n}`);
    box.taken.length = 0;
    one.rowsLanded();
    one.rowsLanded();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(box.taken, [7], "one read took the rows that landed");
    const found = await one.search("bilby", ENTRIES, { sort: "relevance", limit: 100 });
    assert.equal(found.total, 12);
    assert.deepEqual(box.taken, [7, 0]);
  } finally {
    restore();
    one.stop();
  }
});

test("the first search that meets 600 waiting rows spends no longer matching them than the next one", async () => {
  const cursors = new Map<string, string>();
  const box = index();
  box.add(5, n => `an indexed wombat row ${n}`);
  const filled = engine(box, cursors);
  await filled.settled();
  filled.stop();

  const one = engine(box, cursors);
  await one.start();
  const restore = neverIndexed(own.meili);
  try {
    // Each round's rows are new to the engine, and the fastest round counts, since the box is busy.
    let first = Infinity;
    const later: number[] = [];
    for (let round = 0; round < 4; round++) {
      box.add(600, longText);
      const split: SearchSplit = {};
      const found = await one.search("wom", ENTRIES, { sort: "relevance", limit: 20 }, split);
      assert.equal(found.total, 5 + (round + 1) * 300);
      first = Math.min(first, split.local!);
      for (let again = 0; again < 3; again++) {
        const next: SearchSplit = {};
        await one.search("wom", ENTRIES, { sort: "relevance", limit: 20 }, next);
        later.push(next.local!);
      }
    }
    later.sort((a, b) => a - b);
    const usual = later[Math.floor(later.length / 2)]!;
    // On the old code the first match cut 1.5 MB into words: 73 to 93 ms against 1 to 4 ms for a later match.
    assert.ok(first <= usual * 4 + 3, `the first match of 600 rows took ${first.toFixed(1)} ms against ${usual.toFixed(1)} ms for a later one`);
  } finally {
    restore();
    one.stop();
  }
});
