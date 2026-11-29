/**
 * A document Meilisearch has not indexed yet is matched in memory: every query word must start a word of it, and its score is how many of
 * its distinct words the query's words start (search-engine.ts `docMatches`). Until p279 the engine cut each such document into its list of
 * words and tested each word. It now scans the document's folded text for each query word, and this test holds the scan to the list's score.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/search-match.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { docMatches, queryWords, type EntryDoc } from "../../server/search-engine.ts";

const entry = (text: string): EntryDoc => ({
  id: "e1", source: "entry", text, at: 1, tier: 0, kind: "pi.assistant", author: "agent", entry: 1, threads: ["t"], convs: ["t:1"], keys: ["t:1"], channelCopy: false,
});

/** The rule as the engine applied it until p279, over the document's list of distinct words. */
function byList(text: string, words: readonly string[]): number {
  const own = queryWords(text);
  let score = 0;
  for (const w of words) {
    const count = own.filter(word => word.startsWith(w)).length;
    if (!count) return 0;
    score += count;
  }
  return score;
}

const TEXTS = [
  "the search searching SEARCH! researched re-search search_engine searchEngine s3://bucket/search.ts",
  "검색이 좋긴 한데 search 느리다 느리게 느림보 느",
  "École éclair Ünïcode naïve café ecole e\u0301cole ECOLE",
  "𝐀𝐁𝐂 math 𝐀lpha 𝐀 x²y ①② 2x 20 2026-11-29 16:16:44Z 1,305 ms",
  "snake_case camelCase kebab-case a.b.c a b c A B C",
  "İstanbul ǅ ß ΣΑΣ σας σ ς",
  "a",
  "",
  "s s s ss sss s-s s_s 's' \"s\" (s) [s] s.",
  "emoji 🙂search 🙂 search🙂 漢字search 漢字 search漢字 かな",
  "line one\nline two\r\n\tsecond line\u00a0nbsp\u200bzero width search",
  "x".repeat(5_000) + " search " + "y z ".repeat(2_000) + "searchlight",
];
const QUERIES = [
  "s", "se", "search", "search 느리", "느", "검색", "e", "ecole", "École", "unicode naive", "𝐀", "x²y", "x", "2", "20", "1 305", "a b c", "case", "s3", "i", "istanbul",
  "σ", "σας", "ß", "line", "second line", "zero", "漢", "漢字search", "かな", "searchlight", "y z", "nomatch", "search nomatch", "re", "engine",
];

test("the scan of a document's folded text scores it as its list of words did", () => {
  for (const text of TEXTS) {
    for (const q of QUERIES) {
      const words = queryWords(q);
      assert.equal(docMatches(entry(text), words), byList(text, words), `"${q}" in ${JSON.stringify(text.slice(0, 60))}`);
    }
  }
});

test("a post's reactions are matched with its text", () => {
  const post = {
    id: "p1", source: "post", text: "ship it", reactions: "rocket eyes", at: 1, tier: 0, author: "owner", room: "ch", post: "1",
    dm: false, listed: true, ownerPost: true, kind: "room.post", has: [],
  } as const;
  assert.equal(docMatches({ ...post, has: [] }, ["rocket"]), 1);
  assert.equal(docMatches({ ...post, has: [] }, ["ship", "eyes"]), 2);
  assert.equal(docMatches({ ...post, has: [] }, ["shipit"]), 0);
});
