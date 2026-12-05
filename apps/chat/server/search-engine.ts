/**
 * The one Meilisearch index behind search: the thread entries of every box, one document per entry however many threads hold a copy of it,
 * and every room post with its reactions. Another box's rows come through its agent relay's `durable_index_read`, so a search never waits on
 * that box and still finds its threads while it is offline. On us-metal02 on 11-03 it answered every keystroke of "delete" and "vent" with the exact count in
 * 6 to 9 ms against 50 to 1,540 ms for pi-host's FTS5 table (~/work/fast-search/).
 *
 * A change reaches Meilisearch as a task that took 1.5 to 3.1 s to finish on that box. Until its task is done a document sits in
 * `pending`, which search reads in memory and leaves out of the Meilisearch query by id, so a post or entry is found at once and counted once.
 * An empty index's first fill is waited for instead, so a fresh server's counts are Meilisearch's from its first search.
 */
import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { IndexRead, IndexRow } from "../../../packages/pi-host/src/durable/index-db.ts";
import { Meili, MeiliError, type MeiliSearchAnswer, type MeiliTask } from "./meili.ts";
import { indexedAuthor, SYSTEM_AUTHOR, withoutToolCalls } from "./search-snippet.ts";

export const SEARCH_INDEX = "search";
/**
 * The three indexes that take the place of `search` (p581): room posts, thread messages, and tool output. A batch costs about what the
 * index it lands in costs, and on a scratch copy of the 1.9 million documents of 12-05 a 500-document batch took 361 s in one index against
 * 3 s for posts, 86 s for messages and 85 s for tool output (wiki agents/agent-factory/jobs/2026/12/05/1754-split-measure/report.md).
 */
export const SPLIT_INDEXES = { posts: "search-posts", msgs: "search-msgs", tools: "search-tools" } as const;
export type SplitName = keyof typeof SPLIT_INDEXES;
/** The split index a document lives in: a post, a tool's output (tier 1), or any other thread entry. A document never moves between them. */
export const splitOf = (doc: { source: string; tier?: number }): SplitName => (doc.source === "post" ? "posts" : doc.tier === 1 ? "tools" : "msgs");
/**
 * Which indexes search uses while it moves to the split ones, read from the stored setting `search/layout.json` in the data folder: `one`
 * reads and writes `search` alone, `write` also sends every change to the split indexes while search still reads `search`, and `three`
 * reads the split indexes and still writes all four.
 */
export type SearchLayout = "one" | "write" | "three";
export const SEARCH_LAYOUTS: readonly SearchLayout[] = ["one", "write", "three"];
/** Where a search reads: `search`, or the three split indexes merged. */
export type SearchReads = "one" | "three";

/** What every document of a split index holds: its source and tier, and of a tool's output the one kind. */
const SPLIT_FACTS: Readonly<Record<SplitName, { source: string; tier: number; kind?: string }>> = {
  posts: { source: "post", tier: 0 },
  msgs: { source: "entry", tier: 0 },
  tools: { source: "entry", tier: 1, kind: "pi.tool-result" },
};

/** Whether `field = value` holds for every document of the split index (true), for none (false), or depends on the document. */
function factHolds(split: SplitName, field: string, value: string | number | boolean): boolean | undefined {
  const facts = SPLIT_FACTS[split];
  if (field === "source") return value === facts.source;
  if (field === "tier") return value === facts.tier;
  if (field === "kind") return facts.kind ? value === facts.kind : value === "pi.tool-result" && split === "msgs" ? false : undefined;
  return undefined;
}

/** Whether `cond` holds for every document of the split index, for none, or depends on the document. */
function settles(cond: Cond, split: SplitName): boolean | undefined {
  switch (cond.op) {
    case "eq": return factHolds(split, cond.field, cond.value);
    case "in": {
      const each = cond.values.map(value => factHolds(split, cond.field, value));
      return each.includes(true) ? true : each.every(one => one === false) ? false : undefined;
    }
    case "gte": case "lt": return undefined;
    case "not": {
      const inner = settles(cond.cond, split);
      return inner === undefined ? undefined : !inner;
    }
    case "and": {
      const each = cond.conds.map(c => settles(c, split));
      return each.includes(false) ? false : each.every(one => one === true) ? true : undefined;
    }
    case "or": {
      const each = cond.conds.map(c => settles(c, split));
      return each.includes(true) ? true : each.every(one => one === false) ? false : undefined;
    }
  }
}

/**
 * `cond` for one split index with the OR-ed branches that no document there can meet taken out, or false when none is left, so a
 * channel search asks search-posts alone. The filter matches the same documents of that index as `cond` does.
 */
export function splitWhere(cond: Cond, split: SplitName): Cond | false {
  if (settles(cond, split) === false) return false;
  if (cond.op === "and") {
    const conds: Cond[] = [];
    for (const one of cond.conds) {
      const kept = splitWhere(one, split);
      if (kept === false) return false;
      conds.push(kept);
    }
    return { op: "and", conds };
  }
  if (cond.op === "or") {
    const conds = cond.conds.flatMap(one => {
      const kept = splitWhere(one, split);
      return kept === false ? [] : [kept];
    });
    return conds.length === 1 ? conds[0]! : conds.length ? { op: "or", conds } : false;
  }
  return cond;
}

type Scored = SearchDoc & { _rankingScore?: number };
const scoreOf = (doc: Scored): number => doc._rankingScore ?? 0;
const byId = (a: SearchDoc, b: SearchDoc): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The split indexes' answers as one: by relevance, tool output after every message, then Meilisearch's ranking score, then oldest first,
 * which is how one index ordered ties (the split indexes rank ties by `at:asc`); by time, newest first. Each index was asked for `limit`
 * hits, so the first `limit` of the merge are the first `limit` of all of them.
 */
export function mergeSplit(answers: readonly MeiliSearchAnswer<Scored>[], sort: "relevance" | "recent", limit: number): MeiliSearchAnswer<SearchDoc> {
  const hits = answers.flatMap(answer => answer.hits);
  hits.sort(sort === "recent"
    ? (a, b) => b.at - a.at || a.tier - b.tier || scoreOf(b) - scoreOf(a) || byId(a, b)
    : (a, b) => a.tier - b.tier || scoreOf(b) - scoreOf(a) || a.at - b.at || byId(a, b));
  return {
    hits: hits.slice(0, limit).map(({ _rankingScore: _score, ...doc }) => doc as SearchDoc),
    totalHits: answers.reduce((sum, answer) => sum + answer.totalHits, 0),
    processingTimeMs: Math.max(0, ...answers.map(answer => answer.processingTimeMs)),
  };
}
/** The documents' shape; a saved cursor of another version fills the index again. */
export const SEARCH_DOC_VERSION = 1;

/** `sort` comes first so a `recent` search is newest first; tool output (tier 1) ranks after every message by relevance. */
export const SEARCH_SETTINGS = {
  searchableAttributes: ["text", "reactions"],
  filterableAttributes: ["id", "source", "kind", "author", "at", "tier", "threads", "convs", "keys", "channelCopy", "hidden", "room", "dm", "listed", "ownerPost", "has"],
  sortableAttributes: ["at"],
  rankingRules: ["sort", "tier:asc", "words", "typo", "proximity", "attribute", "exactness"],
  // Meilisearch counts hits only up to maxTotalHits (1,000 by default); "d" alone matched 48,594 entries on 11-03, and the count stays exact (c191).
  pagination: { maxTotalHits: 100_000_000 },
  // Search filters on these attributes and never asks for facet values, while building facet search took 15.8 s of the last 20 batches' 42 s
  // of indexing on 11-03 (progressTrace, 1 to 9 documents a batch).
  facetSearch: false,
};

/**
 * The split indexes' settings: `search`'s, with ties in time order. One index ordered ties by the order its documents came, which put a
 * document sent by a double write before the older ones the copy brought later.
 */
export const SPLIT_SETTINGS = { ...SEARCH_SETTINGS, rankingRules: [...SEARCH_SETTINGS.rankingRules, "at:asc"] };

/**
 * Sends to Meilisearch are this far apart, posts included. A batch costs about the same for 1 or 9 documents (word fst 0.6 s, facet search
 * 0.8 s a batch on 11-03), and a send on each pi-host write kept it indexing 48 batches a minute, all of the time. At 5 s apart it still
 * indexed about 99% of the time on 11-26: a batch cost about 6.9 s plus 0.10 s a document, mostly post processing words, and wrote 84 MB/s
 * (~/work/meili-shrink on us-metal02). Documents in between are read from memory and left out of Meilisearch's answer by id, so counts stay
 * exact (c191); they match by prefix, with no typo tolerance, until they are sent.
 *
 * 60 s apart kept Meilisearch indexing 43 to 53 min of each hour from 15:00Z to 21:00Z 12-04, when agents wrote 8,000 to 20,600 new entries
 * an hour (p581). With 1.8 million documents a batch rebuilt the word fst (8 s) and the word prefix tables (20 s) whatever its size: one
 * document took 13 s at the median, 200 to 400 took 50 s and 400 to 800 took 53 s (~/work/p581-meili-load). Five minutes apart, an hour
 * holds 12 batches instead of 60; a send of more than one page of a box's rows still goes at once (`readBox`). Five minutes apart still kept
 * it indexing 12 to 14 min of an hour, at 45 to 78 s a batch whether it held 52 documents or 2,296, so they are ten minutes apart. A
 * document that waits is left out of Meilisearch's answer by id only while Meilisearch may hold a copy (`mayHold`): a filter naming 3,500
 * ids took Meilisearch 77 ms at the median against 50 ms with none on 12-04.
 */
export const SEND_SPACING_MS = 10 * 60_000;
/** Another box's index is read this often; its rows wait in memory for the next send. */
const PULL_SPACING_MS = 5_000;
/**
 * This box's new rows are read into memory at most this often while pi-host writes. On 11-29 at load 165 to 258 its index changed on disk
 * 49 times a second at the median and 107 at the 90th percentile, a read that found nothing took 66 us, and a read a second after the last
 * found 7 rows (11 at the 90th percentile) in 0.53 ms (~/work/p279-search/first-call/watch-rate-1.log). So a read a second costs about
 * 0.5 ms of each second against 3 to 7 ms for a read at each change, and leaves a search about 10 rows to read.
 */
const READ_SPACING_MS = 1_000;

/** Meilisearch's default http-payload-size-limit is 100 MB, so one request of documents stays under it. */
const PAYLOAD_BYTES = 100_000_000;

/**
 * Meilisearch keeps every finished task until it holds a million of them, about 6.9 KB each in its task file. On 11-24 it held 80,885 tasks
 * and its task file had grown to 4.38 GB, with 2.4 GB of it in the process's memory after a read of them. A day of tasks is kept, which
 * ~/work/meili-memory/summary.md read to count the documents each start sent; 13,493 tasks on 11-23, the busiest day, are about 93 MB.
 */
const TASK_KEEP_MS = 24 * 60 * 60 * 1000;
/** How often the tasks older than `TASK_KEEP_MS` go, so the task file holds at most an hour more than a day of them. */
const TASK_SWEEP_MS = 60 * 60 * 1000;
/**
 * How long a search waits on Meilisearch before it answers from memory, marked partial. Over the 1,719 searches of 11-24 that wait (ready,
 * held and meili in the request log) was p99 187 ms and at most 469 ms, so only a Meilisearch that hangs reaches it.
 */
const MEILI_WAIT_MS = 1_000;

/** One row of a box's pi-host search index. */
export type EntryRow = IndexRow;

/**
 * One box's entries: this box's pi-host index.sqlite (or a fixture host's threads), or another box's index through its agent relay's
 * `durable_index_read`. Every box's rows go into the one index, so a search never asks another box and finds an offline box's threads.
 */
export interface EntrySource {
  box: string;
  /**
   * Read at each search as well, since it answers 10 new rows in 0.27 ms at the median from its worker thread (0.11 ms on the loop, box load
   * 31 on 12-04): this box's own index. Another box is read every `PULL_SPACING_MS`.
   */
  atSearch: boolean;
  /** False while the box is away; its rows read so far stay searchable. */
  up(): boolean;
  /** The rows after `cursor`, a page at a time (`more`), and the cursor to read on from. */
  read(cursor: string | undefined): IndexRead | Promise<IndexRead>;
}

/** How far one box's rows have reached the index: `unread` before its first read, `indexing` until Meilisearch has its first read. */
export type BoxIndexState = "unread" | "indexing" | "read";

export interface EntryDoc {
  id: string; source: "entry"; text: string; at: number; tier: 0 | 1; kind: string; author: string; entry: number;
  /** Every thread that holds a copy, `thread:conversation` of each copy, and `thread:entry` of each copy. */
  threads: string[]; convs: string[]; keys: string[];
  /** An agent message that is a channel post's copy in a member's comm thread (group-rooms.ts CHANNEL_COPY_LIKE). */
  channelCopy: boolean;
  /**
   * A copy sits in a thread search leaves out (`SearchEngine.hiddenThreads`): a comm thread or a walk's test agent's thread. A document
   * Meilisearch got before 11-22 has no such field and reads as false until `flagHidden` marks it.
   */
  hidden?: boolean;
}
export interface PostDoc {
  id: string; source: "post"; text: string; reactions: string; at: number; tier: 0; author: string; room: string; post: string;
  /** A DM post; `listed` is false for a DM post search leaves out (rooms.ts `searchListed`); `ownerPost` is the owner's and no test send. */
  dm: boolean; listed: boolean; ownerPost: boolean;
  /**
   * `room.reply` for a reply in a thread (`RoomPost.threadRoot`), `room.post` for a top-level post (search.ts `POST_KINDS`). A start sends
   * each post whose `sum` Meilisearch does not hold, so a post Meilisearch holds without it gains it then, and `pending` answers for it meanwhile.
   */
  kind: "room.post" | "room.reply";
  /** The marks `has` filters on (search.ts `parseHas`). A start sends a post indexed without them again, since its `sum` differs. */
  has: PostHas[];
  /**
   * `postSum` of the rest of the document, set as it is sent, so a start sends only the posts that changed since Meilisearch got them. Until
   * 11-24 every start sent all 7,441 posts, and the 121 searches of that day that came before Meilisearch had indexed them all took 138 ms at
   * the median, with every post in `pending` and a 280 KB filter, against 20 ms for the other 342 (~/work/p279-search/p279-meili.md).
   */
  sum?: string;
}
/** A post's marks: it holds a link, it has a reaction, or the owner pinned it. */
export type PostHas = "link" | "reaction" | "pin";
export type SearchDoc = EntryDoc | PostDoc;

/** A filter as data: Meilisearch reads its string form, and `pending` documents are tested against it in memory. */
export type Cond =
  | { op: "eq"; field: keyof EntryDoc | keyof PostDoc; value: string | number | boolean }
  | { op: "in"; field: keyof EntryDoc | keyof PostDoc; values: readonly (string | number)[] }
  | { op: "gte" | "lt"; field: "at"; value: number }
  | { op: "not"; cond: Cond }
  | { op: "and" | "or"; conds: Cond[] };

export const eq = (field: Extract<Cond, { op: "eq" }>["field"], value: string | number | boolean): Cond => ({ op: "eq", field, value });
export const isIn = (field: Extract<Cond, { op: "in" }>["field"], values: readonly (string | number)[]): Cond => ({ op: "in", field, values });
export const not = (cond: Cond): Cond => ({ op: "not", cond });
export const and = (...conds: Cond[]): Cond => ({ op: "and", conds });
export const or = (...conds: Cond[]): Cond => ({ op: "or", conds });

export function filterText(cond: Cond): string {
  switch (cond.op) {
    case "eq": return `${cond.field} = ${JSON.stringify(cond.value)}`;
    case "in": return cond.values.length ? `${cond.field} IN [${cond.values.map(v => JSON.stringify(v)).join(", ")}]` : "id IN []";
    case "gte": return `${cond.field} >= ${cond.value}`;
    case "lt": return `${cond.field} < ${cond.value}`;
    case "not": return `NOT (${filterText(cond.cond)})`;
    case "and": return cond.conds.length ? cond.conds.map(c => `(${filterText(c)})`).join(" AND ") : "id NOT IN []";
    case "or": return cond.conds.length ? cond.conds.map(c => `(${filterText(c)})`).join(" OR ") : "id IN []";
  }
}

function fieldHas(doc: SearchDoc, field: string, want: string | number | boolean): boolean {
  const v = (doc as unknown as Record<string, unknown>)[field];
  return Array.isArray(v) ? v.includes(want) : v === want;
}

export function holds(cond: Cond, doc: SearchDoc): boolean {
  switch (cond.op) {
    case "eq": return fieldHas(doc, cond.field, cond.value);
    case "in": for (const v of cond.values) if (fieldHas(doc, cond.field, v)) return true; return false;
    case "gte": return Number((doc as unknown as Record<string, unknown>)[cond.field]) >= cond.value;
    case "lt": return Number((doc as unknown as Record<string, unknown>)[cond.field]) < cond.value;
    case "not": return !holds(cond.cond, doc);
    case "and": for (const c of cond.conds) if (!holds(c, doc)) return false; return true;
    case "or": for (const c of cond.conds) if (holds(c, doc)) return true; return false;
  }
}

/** A LIKE pattern as a regex: `%` is any run, `_` one character, ASCII letters fold, as SQLite's LIKE reads it. */
export function likeRegex(pattern: string): RegExp {
  const body = [...pattern].map(ch => (ch === "%" ? "[\\s\\S]*" : ch === "_" ? "[\\s\\S]" : ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("");
  return new RegExp(`^${body}$`, "i");
}

/** The id every copy of one entry shares: copies keep the entry's id, kind, author and time (index-db.ts `searchIndex`). */
export const entryDocId = (row: Pick<EntryRow, "entryId" | "kind" | "author" | "at">): string =>
  `e${row.entryId}_${createHash("sha1").update(`${row.kind}\u0000${row.author}\u0000${row.at}`).digest("hex").slice(0, 20)}`;
export const postDocId = (room: string, post: string): string => `p_${room.replace(/[^\w-]/g, "_")}_${post.replace(/[^\w-]/g, "_")}`;

type FromReader = { page: IndexRead } | { error: Error };

/**
 * This box's pi-host index.sqlite, read as pi-host's `durable_index_read` reads it, on a worker thread (search-index-reader.ts). On the
 * loop this read held the server 16.6 s in the 24 h to 21:30Z 12-03, 16 of its 116 stalls of 300 ms or more, while the read-only
 * connection waited on pi-host's writer with almost no CPU.
 */
export class SqliteEntries implements EntrySource {
  private worker: Worker | null = null;
  /** The reads posted to the worker, which answers them in the order they went. */
  private readonly waiting: { resolve: (page: IndexRead) => void; reject: (error: Error) => void }[] = [];
  readonly atSearch = true;
  constructor(readonly box: string, private readonly path: string) {}
  up(): boolean {
    return true;
  }
  read(cursor: string | undefined): Promise<IndexRead> {
    const worker = this.ensureWorker();
    if (!this.waiting.length) worker.ref();
    worker.postMessage(cursor);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }
  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL("./search-index-reader.ts", import.meta.url), { workerData: { path: this.path } });
    worker.unref();
    worker.on("message", (message: FromReader) => {
      const read = this.waiting.shift();
      if (!this.waiting.length) worker.unref();
      if ("error" in message) read?.reject(message.error);
      else read?.resolve(message.page);
    });
    worker.on("error", (error: Error) => this.drop(worker, error));
    worker.on("exit", code => this.drop(worker, new Error(`the index reader thread exited with ${code}`)));
    return (this.worker = worker);
  }
  /** A reader that failed or ended fails the reads it had; the next read starts a new one. */
  private drop(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    for (const read of this.waiting.splice(0)) read.reject(error);
  }
  close(): void {
    const worker = this.worker;
    if (!worker) return;
    this.drop(worker, new Error("the index reader was closed"));
    void worker.terminate();
  }
}

/**
 * A text as search matches it in memory: marks dropped and letters lowered. A text of ASCII alone, 520 of the 600 newest pi-host rows on
 * 11-29, has no mark to drop.
 */
function fold(text: string): string {
  return (/^[\x00-\x7f]*$/.test(text) ? text : text.normalize("NFD").replace(/\p{M}/gu, "")).toLowerCase();
}

/** The words a document must hold as word prefixes in memory, the way search reads a bare word. */
export function queryWords(q: string): string[] {
  return [...new Set(fold(q).match(/[\p{L}\p{N}]+/gu) ?? [])];
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const ASCII_WORD = new Uint8Array(128);
for (let code = 0; code < 128; code++) ASCII_WORD[code] = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ? 1 : 0;
const wordChars = new Map<number, boolean>();

/** Whether a code point is part of a word, as `queryWords` cuts them. */
function isWordChar(code: number): boolean {
  if (code < 128) return ASCII_WORD[code] === 1;
  let word = wordChars.get(code);
  if (word === undefined) wordChars.set(code, (word = WORD_CHAR.test(String.fromCodePoint(code))));
  return word;
}

/** Whether a word may start at `at`: the code point that ends there is no word character. */
function wordStart(text: string, at: number): boolean {
  if (at === 0) return true;
  const last = text.charCodeAt(at - 1);
  if (last < 128) return ASCII_WORD[last] === 0;
  if (last >= 0xdc00 && last <= 0xdfff && at >= 2) {
    const high = text.charCodeAt(at - 2);
    if (high >= 0xd800 && high <= 0xdbff) return !isWordChar((high - 0xd800) * 0x400 + (last - 0xdc00) + 0x10000);
  }
  return !isWordChar(last);
}

/** How many distinct words of a folded text start with `word`. */
function wordsFrom(folded: string, word: string): number {
  let first: string | undefined;
  let seen: Set<string> | undefined;
  for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + 1)) {
    if (!wordStart(folded, at)) continue;
    let end = at + word.length;
    while (end < folded.length) {
      const unit = folded.charCodeAt(end);
      if (unit < 128) {
        if (ASCII_WORD[unit] === 0) break;
        end += 1;
        continue;
      }
      const code = folded.codePointAt(end)!;
      if (!isWordChar(code)) break;
      end += code > 0xffff ? 2 : 1;
    }
    const found = folded.slice(at, end);
    if (first === undefined) first = found;
    else if (seen) seen.add(found);
    else if (found !== first) seen = new Set([first, found]);
    at = end - 1;
  }
  return seen ? seen.size : first === undefined ? 0 : 1;
}

/**
 * Each pending document's folded text, kept from when a row is read into memory (`SearchEngine.readBox`). Until p279 a search
 * cut each pending document into its list of words the first time it met it, and the first search after a quiet spell met every row
 * pi-host had written since the last one: 137 ms for 627 documents in the owner's search of 11-29 16:16:44Z, and 73 to 93 ms for the 600
 * newest rows in a process of its own, where folding them takes 7 to 11 ms (~/work/p279-search/first-call.md).
 */
const foldedOf = new WeakMap<SearchDoc, string>();

function foldedText(doc: SearchDoc): string {
  let folded = foldedOf.get(doc);
  if (folded === undefined) {
    folded = fold(`${doc.text}\n${doc.source === "post" ? doc.reactions : ""}`);
    foldedOf.set(doc, folded);
  }
  return folded;
}

/** Whether a word of a folded text starts with `word`. */
function hasWordFrom(folded: string, word: string): boolean {
  for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + 1)) if (wordStart(folded, at)) return true;
  return false;
}

/** Whether every query word starts a word of the document: all a count needs, and it stops at each word's first find. */
function docHolds(doc: SearchDoc, words: readonly string[]): boolean {
  const folded = foldedText(doc);
  for (const word of words) if (!hasWordFrom(folded, word)) return false;
  return true;
}

/** How many distinct words of the document start with a query word, summed over the query's words, or 0 when one of them starts none. */
export function docMatches(doc: SearchDoc, words: readonly string[]): number {
  const folded = foldedText(doc);
  let score = 0;
  for (const word of words) {
    const count = wordsFrom(folded, word);
    if (!count) return 0;
    score += count;
  }
  return score;
}

/**
 * A document search reads from memory until Meilisearch finished the `tasks` that send it, one for each index it goes to, or `null` for a post that left search. `held`
 * says whether Meilisearch held a document of this id before that send: `true` once a fetch found one, `false` once a fetch found none,
 * and unset until one asked. A relevance search ranks a held document by Meilisearch's copy and every other one by the engine's rule.
 */
/**
 * `sending` marks a document from the moment its send leaves, before Meilisearch answers with its `task`, and keeps marking it when a newer
 * copy replaces it in `pending`: until that copy's own send, Meilisearch may index the earlier one at any time.
 */
type Pending = { doc: SearchDoc | null; tasks?: number[]; held?: boolean; sending?: true };

/** The engine's rule for the hits Meilisearch does not rank: tier, then how often the words occur, then newest first. */
type Ranked = { doc: SearchDoc; score: number };
const byRule = (a: Ranked, b: Ranked): number =>
  a.doc.tier - b.doc.tier || b.score - a.score || b.doc.at - a.doc.at || (a.doc.id < b.doc.id ? -1 : a.doc.id > b.doc.id ? 1 : 0);

/**
 * The first `limit` of `docs` by the engine's rule. A tier's documents are scored only when the tiers before it leave room: a first
 * keystroke is one letter, most pending documents match it, and scoring one reads its whole text, while tool output (tier 1) is half of
 * pi-host's rows and ranks after every message.
 */
function firstByRule(docs: readonly SearchDoc[], words: readonly string[], limit: number): SearchDoc[] {
  const out: SearchDoc[] = [];
  for (const tier of [...new Set(docs.map(doc => doc.tier))].sort((a, b) => a - b)) {
    if (out.length >= limit) break;
    const ranked = docs.filter(doc => doc.tier === tier).map(doc => ({ doc, score: words.length ? docMatches(doc, words) : 1 })).sort(byRule);
    for (const one of ranked) out.push(one.doc);
  }
  return out.slice(0, limit);
}

/** `SearchEngine.hiddenThreads` as a set, with the `hiddenFilter` answer for the `flagged` changes it was built at. */
type HiddenKept = { threads: readonly string[]; set: ReadonlySet<string>; filter?: { flags: number; conds: Cond[]; unflagged: boolean } };

/** `SearchEngine.privateThreads` as a set, kept until the app hands another list. */
type PrivateKept = { threads: readonly string[]; set: ReadonlySet<string> };

/** The entry kinds that carry a tool's output or a tool call's arguments: pi-host's `describeEntry` writes each call into its answer's text. */
const TOOL_KINDS = ["pi.tool-result", "pi.assistant"];

/**
 * An entry's document as search may hold it once a copy sits in a private-tool thread (`SearchEngine.privateThreads`): a tool result is
 * none, and an answer keeps its text without its tool calls. Every other document comes back as it is.
 */
function privateDoc(doc: EntryDoc, privates: ReadonlySet<string>): EntryDoc | undefined {
  if (!privates.size || !doc.threads.some(thread => privates.has(thread))) return doc;
  if (doc.kind === "pi.tool-result") return undefined;
  if (doc.kind !== "pi.assistant") return doc;
  const text = withoutToolCalls(doc.text);
  return text === doc.text ? doc : { ...doc, text };
}

/** One entry's document with the threads of both: a copy in another thread adds its thread. */
function mergeCopies(was: Pick<EntryDoc, "threads" | "convs" | "keys" | "hidden">, doc: EntryDoc): EntryDoc {
  const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];
  return { ...doc, threads: union(was.threads, doc.threads), convs: union(was.convs, doc.convs), keys: union(was.keys, doc.keys), hidden: !!(was.hidden || doc.hidden) };
}

/** A post document's content as a short hash, `sum` left out, which tells a start whether Meilisearch holds the post as it is now. */
export function postSum(doc: PostDoc): string {
  const { sum: _sum, ...rest } = doc;
  return createHash("sha1").update(JSON.stringify(rest)).digest("base64url").slice(0, 16);
}

export interface EngineDeps {
  /** The Meilisearch to use, asked for once when search starts. */
  connect: () => Promise<Meili>;
  /** Every box's entries; this box's own source has `atSearch`. */
  sources: EntrySource[];
  /** Every post's document, read when search starts. */
  allPosts: () => SearchDoc[];
  /** Each box's entry cursor whose rows Meilisearch has been sent, and its store; none for this box's own source means an empty index. */
  cursors: { get(box: string): string | undefined; set(box: string, cursor: string): void };
  /** `SearchEngine.flagged` as the last server left it, and its store, so a start does not name every hidden thread in its filter. */
  flagged?: { get(): readonly string[]; set(threads: readonly string[]): void };
  /** `SearchEngine.scrubbedThreads` as the last server left it, and its store, so a start does not read every private thread's documents again. */
  scrubbed?: { get(): readonly string[]; set(threads: readonly string[]): void };
  /**
   * When the last spaced send left, kept for the next start, so a release's hand-over does not send at once and start the spacing again:
   * each one added a batch of 45 to 164 s on 12-05 (p581).
   */
  sent?: { get(): number | undefined; set(at: number): void };
  /** The stored `SearchLayout`, read at each send; none reads and writes `search` alone. */
  layout?: () => SearchLayout | undefined;
  channelCopy: RegExp;
  log: (line: string) => void;
}

/**
 * `since` is the key of the documents a relevance search's first page drew that Meilisearch did not hold yet, which its next pages pass
 * back. `partial` marks an answer from memory alone, while Meilisearch did not answer in `MEILI_WAIT_MS`.
 */
export interface EngineAnswer { docs: SearchDoc[]; total: number; since?: string; partial?: true }

/** Where one search's handler time went, in ms by part, with the pending count and filter size, for its request log line (request-log.ts `split`). */
export type SearchSplit = Record<string, number>;

export class SearchEngine {
  private readonly pending = new Map<string, Pending>();
  private ready?: Promise<void>;
  private sync?: Promise<void>;
  private resync = false;
  private sendTimer?: ReturnType<typeof setTimeout>;
  private readTimer?: ReturnType<typeof setTimeout>;
  private pullTimer?: ReturnType<typeof setInterval>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private lastSend = 0;
  private meili!: Meili;
  /**
   * Settles once a search can ask Meilisearch, which is before `start` has sent the posts that changed while no server ran. On 12-01 and
   * 12-02 five searches in the first 16 s of a server waited past `MEILI_WAIT_MS` on `ready`, which then read the 12,753 post sums Meilisearch
   * holds (1.6 s cold on 12-03), and answered from memory with no thread entry. A search in that window may find the copy of a post written
   * or edited during the hand-over that Meilisearch already held, for the second or so until `ready`.
   */
  private open?: Promise<void>;
  /** While an empty index fills, every document is in `pending` and search reads only memory until the fill's tasks are done. */
  private filling = false;
  private fillTasks?: number[];
  /** Each box's entry cursor read into memory, ahead of the saved one until `refresh` sends its documents; none before its first read. */
  private readonly readCursors = new Map<string, string>();
  /** A box's read in flight, so two reads of one box never take the same rows. */
  private readonly reads = new Map<string, Promise<void>>();
  /** The Meilisearch tasks of each box's first read, until they are done. */
  private readonly firstTasks = new Map<string, number[]>();
  private readonly unsent = new Map<string, SearchDoc>();
  /** The posts that left search since the last send, deleted from Meilisearch with the next one. */
  private readonly unsentGone = new Set<string>();
  private draining?: Promise<void>;
  /**
   * The threads whose entries search leaves out unless it is scoped to one: every comm thread and every thread of a walk's test agent. Set
   * by the app. On 11-22 they were 1,012 of them, 41 KB of filter text that took Meilisearch 27 ms at the median against 11 ms without
   * it, so each entry carries `hidden` and the filter names only the threads `flagHidden` has not marked yet.
   */
  hiddenThreads: () => readonly string[] = () => [];
  /**
   * The hidden threads whose every document in Meilisearch has `hidden` set. A start reads the ones the last server kept (`deps.flagged`),
   * since a document sent while its thread is hidden carries `hidden`. Until p279 a start began with none, and every search before
   * `flagHidden` checked them all named all 3,000 hidden threads, 125 KB of filter that held his search at 11:27:53Z on 11-25 91 ms in
   * Meilisearch, 6 s after a start (~/work/p279-search/held).
   */
  private readonly flagged: Set<string>;
  /** Counts the changes to `flagged`, which `hiddenFilter`'s kept answer reads. */
  private flags = 0;
  /** `hiddenThreads` as a set, and `hiddenFilter`'s answer for it and `flags`, kept until the app hands another list or `flagged` changes. */
  private hidden?: HiddenKept;
  private flagging?: Promise<void>;
  /** The newest task a send got, and the sends still on their way with the hidden threads their documents were flagged by. */
  private lastTask?: number;
  private readonly sending = new Map<Promise<unknown>, HiddenKept | undefined>();
  /**
   * The newest task whose documents may carry `hidden` from another list of hidden threads than the current one: a task Meilisearch held
   * when this server started, or a send flagged before the list changed. `flagHidden` reads the index after it, and not after the sends
   * flagged by the current list, which carry `hidden` right. It waited for those too until p279, while Meilisearch took 7 to 11 s per task
   * on 11-25 and a new send came every 5 s.
   */
  private staleTask?: number;

  /**
   * The threads whose tool output and tool call arguments stay out of search: every thread of an agent whose record has `privateTools`.
   * Set by the app. Vent's tool calls carry the API keys it handles, and on 12-02 search found them in its 136 threads.
   */
  privateThreads: () => readonly string[] = () => [];
  /** The private threads whose documents in Meilisearch hold no tool output and no tool call (`scrubPrivate`). */
  private readonly scrubbedThreads: Set<string>;
  private privates?: PrivateKept;
  private scrubbing?: Promise<void>;

  /** `MEILI_WAIT_MS`, which a test shortens. */
  meiliWaitMs = MEILI_WAIT_MS;
  /** `READ_SPACING_MS`, which a test shortens. */
  readSpacingMs = READ_SPACING_MS;
  /**
   * The ids behind each `since` key a next page passes back. The cursor carried the ids themselves until p281, about 27 bytes each, so a
   * backlog past about 600 of them passed node's 16 KB header limit. A key is the hash of its ids, so a search typed again keeps one entry,
   * and an entry refers to the id strings `pending` holds. A server start forgets them, and a next page then ranks by Meilisearch alone.
   */
  private readonly sinces = new Map<string, readonly string[]>();

  constructor(private readonly deps: EngineDeps) {
    this.flagged = new Set(deps.flagged?.get());
    this.scrubbedThreads = new Set(deps.scrubbed?.get());
    this.lastSend = Math.min(deps.sent?.get() ?? 0, Date.now());
  }

  /** Stores the flagged threads that are still hidden: a thread that left the list may get documents without `hidden` from here on. */
  private keepFlagged(hidden: ReadonlySet<string>): void {
    this.deps.flagged?.set([...this.flagged].filter(thread => hidden.has(thread)));
  }

  private get own(): EntrySource[] {
    return this.deps.sources.filter(source => source.atSearch);
  }

  /** Where a box's rows stand, for the note search gives about a box whose threads may be missing. */
  boxState(box: string): BoxIndexState {
    if (this.firstTasks.has(box) || (this.reads.has(box) && !this.readCursors.has(box))) return "indexing";
    return this.readCursors.has(box) ? "read" : "unread";
  }

  /**
   * Opens the index. An empty index gets this box's entries and every post, which search reads in memory until Meilisearch has them all;
   * an index that has documents gets the entries after the saved cursors and every post that changed since Meilisearch got it
   * (`changedPosts`), so a change made while this server was down is found. Every other box is read after it, and again every `PULL_SPACING_MS`.
   */
  start(): Promise<void> {
    if (this.ready) return this.ready;
    const fresh = this.own.some(source => this.deps.cursors.get(source.box) === undefined);
    if (!fresh) for (const source of this.deps.sources) {
      const cursor = this.deps.cursors.get(source.box);
      if (cursor !== undefined) this.readCursors.set(source.box, cursor);
    }
    if (fresh) this.filling = true;
    let opened = (): void => undefined;
    const open = new Promise<void>(resolve => (opened = resolve));
    const began = performance.now();
    this.ready = (async () => {
      const posts = this.deps.allPosts();
      const first = fresh ? await this.readAll(this.own) : undefined;
      if (first) for (const doc of [...first, ...posts]) this.pending.set(doc.id, { doc });
      this.meili = await this.deps.connect();
      const stats = await this.openIndex();
      const [held] = (await this.meili.call<{ results: { uid: number }[] }>("GET", `/tasks?limit=1&indexUids=${SEARCH_INDEX}`)).results;
      if (held) this.staleTask = held.uid;
      if (!first) {
        if (stats.numberOfDocuments > 0) {
          opened();
          const openMs = Math.round(performance.now() - began);
          const changed = await this.changedPosts(posts);
          // The changed posts wait in memory for the next spaced send, as a post changed after the start does; a send of their own was a
          // batch of 2 to 10 documents that cost Meilisearch 26 to 40 s at each hand-over on 12-05.
          for (const doc of changed.docs) {
            this.pending.set(doc.id, { doc, held: changed.held.get(doc.id), ...(this.pending.get(doc.id)?.sending ? { sending: true as const } : {}) });
            this.unsent.set(doc.id, doc);
          }
          if (changed.docs.length) this.scheduleRefresh();
          this.deps.log(`search: open for searches in ${openMs} ms; the ${posts.length} posts checked and ${changed.docs.length} changed ones wait for the next send ` +
            `${Math.round(performance.now() - began)} ms after the start`);
          void this.markSystemInputs().catch(error => this.deps.log(`search: ${String(error)}`));
        } else {
          // Meilisearch lost its documents: fill it again, and read every other box again from its first row.
          this.deps.log("search: the Meilisearch index is empty while a cursor is saved; indexing every entry again");
          this.readCursors.clear();
          const all = await this.readAll(this.own);
          this.filling = true;
          for (const doc of [...all, ...posts]) this.pending.set(doc.id, { doc });
          this.fillTasks = await this.putDocs([...all, ...posts]);
          this.saveCursors(this.own);
        }
      } else {
        // Documents of an older shape go before the index fills again.
        if (stats.numberOfDocuments > 0) await this.meili.waitTask(await this.meili.call("DELETE", `/indexes/${SEARCH_INDEX}/documents`));
        await this.openWrites();
        for (const uid of this.writeUids().filter(uid => uid !== SEARCH_INDEX)) await this.meili.waitTask(await this.meili.call("DELETE", `/indexes/${uid}/documents`));
        this.fillTasks = await this.putDocs([...first, ...posts]);
        this.saveCursors(this.own);
      }
      void this.sweepTasks();
      this.sweepTimer = setInterval(() => void this.sweepTasks(), TASK_SWEEP_MS);
      this.sweepTimer.unref?.();
      if (this.deps.sources.some(source => !source.atSearch)) {
        this.pullTimer = setInterval(() => void this.pullOthers(), PULL_SPACING_MS);
        this.pullTimer.unref?.();
        void this.pullOthers();
      }
      void this.flagHidden();
      void this.scrubPrivate();
    })();
    this.open = Promise.race([open, this.ready]);
    this.open.catch(() => undefined);
    this.ready.catch(error => {
      this.open = undefined;
      this.ready = undefined;
      this.deps.log(`search: Meilisearch did not open (${String(error)})`);
    });
    return this.ready;
  }

  stop(): void {
    clearInterval(this.pullTimer);
    clearInterval(this.sweepTimer);
    clearTimeout(this.sendTimer);
    clearTimeout(this.readTimer);
  }

  /**
   * Deletes the tasks that finished more than `TASK_KEEP_MS` before `now`. Search waits only on tasks it sent seconds ago, so none of them
   * goes. A deletion is a task that holds up indexing while it runs (15.5 s for 64,414 tasks on 11-24), so none is sent when no task is old enough.
   */
  private async sweepTasks(now = Date.now()): Promise<void> {
    const old = `statuses=succeeded,failed,canceled&beforeFinishedAt=${new Date(now - TASK_KEEP_MS).toISOString()}`;
    try {
      const { total } = await this.meili.call<{ total: number }>("GET", `/tasks?${old}&limit=0`);
      if (total) await this.meili.waitTask(await this.meili.call<MeiliTask>("DELETE", `/tasks?${old}`));
    } catch (error) {
      this.deps.log(`search: deleting Meilisearch's finished tasks failed (${String(error)})`);
    }
  }

  /** Every row of these sources from their first, as documents with the copies of all of them merged, and each box's cursor after them. */
  private async readAll(sources: EntrySource[]): Promise<EntryDoc[]> {
    const rows: EntryRow[] = [];
    for (const source of sources) {
      let cursor: string | undefined;
      for (;;) {
        const page = await source.read(cursor);
        rows.push(...page.rows);
        cursor = page.cursor;
        if (!page.more) break;
      }
      this.readCursors.set(source.box, cursor);
    }
    return this.entryDocs(rows);
  }

  private saveCursors(sources: EntrySource[]): void {
    for (const source of sources) {
      const cursor = this.readCursors.get(source.box);
      if (cursor !== undefined && cursor !== this.deps.cursors.get(source.box)) this.deps.cursors.set(source.box, cursor);
    }
  }

  /**
   * The posts whose `postSum` Meilisearch does not hold: new posts, changed ones, and those it got before posts carried a sum. `held` says
   * of each whether Meilisearch holds an older copy, which the first search after a start would otherwise ask it.
   */
  private async changedPosts(posts: SearchDoc[]): Promise<{ docs: SearchDoc[]; held: Map<string, boolean> }> {
    const held = new Map<string, string | undefined>();
    const PAGE = 5_000;
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.meili.call<{ results: Pick<PostDoc, "id" | "sum">[] }>("POST", `/indexes/${SEARCH_INDEX}/documents/fetch`, { filter: `source = "post"`, fields: ["id", "sum"], limit: PAGE, offset });
      for (const doc of page.results) held.set(doc.id, doc.sum);
      if (page.results.length < PAGE) break;
    }
    const docs = posts.filter(post => post.source !== "post" || held.get(post.id) !== postSum(post));
    return { docs, held: new Map(docs.map(doc => [doc.id, held.has(doc.id)])) };
  }

  /**
   * Gives the entries indexed before 11-20 under the owner whose text is a turn the chat or Prime wrote for him, such as a duty push, the
   * author `system`, as `entryDocs` does for new rows. It reads only the owner's inputs, 1,926 documents and 418 KB in 57 ms on us-metal02
   * on 11-20, of which 413 were such turns, and sends nothing once none is left, so it runs at every start in place of a refill.
   */
  private async markSystemInputs(): Promise<void> {
    const filter = `source = "entry" AND author = "owner" AND kind IN ["pi.user", "agent.message"]`;
    const updates: { id: string; author: string }[] = [];
    const PAGE = 5_000;
    for (let offset = 0; ; offset += PAGE) {
      const page = await this.meili.call<{ results: Pick<EntryDoc, "id" | "kind" | "text">[] }>("POST", `/indexes/${SEARCH_INDEX}/documents/fetch`, { filter, fields: ["id", "kind", "text"], limit: PAGE, offset });
      for (const doc of page.results) if (indexedAuthor(doc.kind, "owner", doc.text) === SYSTEM_AUTHOR) updates.push({ id: doc.id, author: SYSTEM_AUTHOR });
      if (page.results.length < PAGE) break;
    }
    if (!updates.length) return;
    this.deps.log(`search: ${updates.length} turns the chat wrote as the owner's are now indexed under ${SYSTEM_AUTHOR}`);
    // The owner's inputs and messages are thread messages, never tool output.
    await this.waitAll(await this.writeEach(updates, () => "msgs", (uid, list) => this.meili.call<MeiliTask>("PUT", `/indexes/${uid}/documents`, list)));
  }

  /** Creates an index or changes its settings only when they differ, since each change is a task that waits behind any indexing. */
  private async openIndex(uid = SEARCH_INDEX, want: Record<string, unknown> = SEARCH_SETTINGS): Promise<{ numberOfDocuments: number }> {
    const settings = await this.meili.call<Record<string, unknown>>("GET", `/indexes/${uid}/settings`).catch(() => undefined);
    if (!settings) await this.meili.waitTask(await this.meili.call("POST", "/indexes", { uid, primaryKey: "id" }));
    const differs = !settings || Object.entries(want).some(([key, value]) => JSON.stringify(settings[key]) !== JSON.stringify(value));
    if (differs) {
      const task = await this.meili.waitTask(await this.meili.call("PATCH", `/indexes/${uid}/settings`, want));
      if (task.status !== "succeeded") throw new MeiliError(`Meilisearch refused the ${uid} settings: ${task.error?.message ?? task.status}`);
    }
    return this.meili.call<{ numberOfDocuments: number }>("GET", `/indexes/${uid}/stats`);
  }

  /** The stored layout, `one` when the app keeps none or names one this code does not know. */
  private layout(): SearchLayout {
    const layout = this.deps.layout?.();
    return layout && SEARCH_LAYOUTS.includes(layout) ? layout : "one";
  }

  private splitOpen?: Promise<void>;

  /** Opens the split indexes once the layout writes them; a failed open is tried again at the next write. */
  private openWrites(): Promise<void> {
    return this.layout() === "one" ? Promise.resolve() : this.openSplit();
  }

  private openSplit(): Promise<void> {
    this.splitOpen ??= Promise.all(Object.values(SPLIT_INDEXES).map(uid => this.openIndex(uid, SPLIT_SETTINGS))).then(() => undefined);
    this.splitOpen.catch(() => (this.splitOpen = undefined));
    return this.splitOpen;
  }

  /** Where a search reads: the layout's, unless the caller names one, as the replay before the read switch does. */
  private readsFrom(asked?: SearchReads): SearchReads {
    return asked ?? (this.layout() === "three" ? "three" : "one");
  }

  /** The split indexes that may hold each id: a waiting document's own, a post's, else both entry indexes. */
  private routeIds(ids: readonly string[]): Map<SplitName, string[]> {
    const by = new Map<SplitName, string[]>();
    const add = (name: SplitName, id: string) => {
      const list = by.get(name);
      if (list) list.push(id);
      else by.set(name, [id]);
    };
    for (const id of ids) {
      const doc = this.pending.get(id)?.doc;
      if (doc) add(splitOf(doc), id);
      else if (id.startsWith("p_")) add("posts", id);
      else {
        add("msgs", id);
        add("tools", id);
      }
    }
    return by;
  }

  /** The documents of `ids` that the indexes `reads` names hold, with only `fields` of each. */
  private async fetchIds<T>(reads: SearchReads, ids: readonly string[], fields?: readonly string[]): Promise<T[]> {
    if (reads === "one") return this.meili.fetch<T>(SEARCH_INDEX, ids, fields);
    const found = await Promise.all([...this.routeIds(ids)].map(([name, list]) => this.meili.fetch<T>(SPLIT_INDEXES[name], list, fields)));
    return found.flat();
  }

  /**
   * One Meilisearch search over the indexes `reads` names, with the documents of `out` left out: `search` alone, or each split index
   * `where` can match in, merged by `mergeSplit`.
   */
  private async askIndexes(reads: SearchReads, q: string, where: Cond, out: readonly string[], hitsPerPage: number, sort: "relevance" | "recent", attributesToRetrieve?: string[]): Promise<MeiliSearchAnswer<SearchDoc>> {
    const body = (filter: string) => ({
      q, filter, page: 1, hitsPerPage, matchingStrategy: "all", ...(sort === "recent" ? { sort: ["at:desc"] } : {}), ...(attributesToRetrieve ? { attributesToRetrieve } : {}),
    });
    if (reads === "one") return this.meili.search<SearchDoc>(SEARCH_INDEX, body(filterText(out.length ? and(where, not(isIn("id", out))) : where)));
    const outBy = this.routeIds(out);
    const asks = (Object.keys(SPLIT_INDEXES) as SplitName[]).flatMap(name => {
      const cond = splitWhere(where, name);
      if (cond === false) return [];
      const left = outBy.get(name) ?? [];
      return [this.meili.search<Scored>(SPLIT_INDEXES[name], { ...body(filterText(left.length ? and(cond, not(isIn("id", left))) : cond)), showRankingScore: true })];
    });
    return mergeSplit(await Promise.all(asks), sort, hitsPerPage);
  }

  /** The indexes a change goes to: `search`, and the split indexes too while the layout writes them. */
  private writeUids(): string[] {
    return this.layout() === "one" ? [SEARCH_INDEX] : [SEARCH_INDEX, ...Object.values(SPLIT_INDEXES)];
  }

  /**
   * Hands `items` to `send` once for `search` and once for each split index the layout writes, with the items `route` puts there, and
   * returns every task; it waits for none of them.
   */
  private async writeEach<T>(items: readonly T[], route: (item: T) => SplitName, send: (uid: string, items: T[]) => Promise<MeiliTask>): Promise<number[]> {
    await this.openWrites();
    const tasks = [(await send(SEARCH_INDEX, [...items])).taskUid];
    if (this.layout() === "one") return tasks;
    const by = new Map<SplitName, T[]>();
    for (const item of items) {
      const name = route(item);
      const list = by.get(name);
      if (list) list.push(item);
      else by.set(name, [item]);
    }
    for (const [name, list] of by) tasks.push((await send(SPLIT_INDEXES[name], list)).taskUid);
    return tasks;
  }

  /** Waits for every task of a change; Meilisearch runs each index's tasks in order, but not one index's after another's. */
  private async waitAll(tasks: readonly number[]): Promise<void> {
    for (const taskUid of tasks) await this.meili.waitTask({ taskUid });
  }

  /**
   * Reads the rows a box added since its last read into `pending`, where search finds them at once; `refresh` sends them. A box's first
   * read, or a read of more than one page, goes to Meilisearch at once instead: it may be every row the box has (79,845 on us-metal02 on
   * 11-03), which search would otherwise test in memory and leave out of each query by id. Its threads show as Meilisearch takes them, and
   * `boxState` says the box is indexing meanwhile.
   */
  private readBox(source: EntrySource): Promise<void> {
    const running = this.reads.get(source.box);
    if (running) return running;
    const read = (async () => {
      let bulk = !this.readCursors.has(source.box);
      if (bulk) this.firstTasks.set(source.box, this.firstTasks.get(source.box) ?? []);
      for (;;) {
        const page = await source.read(this.readCursors.get(source.box));
        bulk ||= page.more;
        const docs = this.entryDocs(page.rows);
        if (bulk) {
          const tasks = await this.putDocs(docs, { hold: false });
          this.firstTasks.set(source.box, [...(this.firstTasks.get(source.box) ?? []), ...tasks]);
          this.deps.cursors.set(source.box, page.cursor);
        } else {
          for (const doc of docs) {
            const was = this.pending.get(doc.id);
            const copies = was?.doc?.source === "entry" ? mergeCopies(was.doc, doc) : doc;
            const merged = privateDoc(copies, this.privateKept().set);
            if (!merged) continue;
            foldedText(merged);
            // A copy Meilisearch held of the entry is still there; one it did not hold may have landed since, with the send in flight.
            this.pending.set(doc.id, { doc: merged, ...(was?.held ? { held: true } : {}), ...(was?.sending ? { sending: true as const } : {}) });
            this.unsent.set(doc.id, merged);
          }
        }
        this.readCursors.set(source.box, page.cursor);
        if (!page.more) break;
      }
    })().finally(() => this.reads.delete(source.box));
    this.reads.set(source.box, read);
    return read;
  }

  private readonly pullErrors = new Map<string, string>();

  /** Reads every other box that is up; their new rows go out with the next send. A box's failed read is logged once per distinct error. */
  private async pullOthers(): Promise<void> {
    await Promise.all(this.deps.sources.filter(source => !source.atSearch && source.up()).map(source => this.readBox(source).then(
      () => void this.pullErrors.delete(source.box),
      (error: unknown) => {
        const text = String(error);
        if (this.pullErrors.get(source.box) !== text) this.deps.log(`search: reading ${source.box}'s index failed (${text}); its threads stay as last read`);
        this.pullErrors.set(source.box, text);
      },
    )));
    if (this.unsent.size || this.unsentGone.size) this.scheduleRefresh();
  }

  /**
   * pi-host wrote rows to this box's index. They are read into memory within `readSpacingMs` and go to Meilisearch with the next spaced
   * send. Until p279 only a search or that send read them, so the first search after a quiet spell read and folded up to a minute of rows:
   * 37 to 137 ms of the owner's three searches of 11-29 16:16Z to 16:39Z, with 336 to 627 documents waiting.
   */
  rowsLanded(): void {
    this.scheduleRefresh();
    if (this.readTimer) return;
    this.readTimer = setTimeout(() => {
      this.readTimer = undefined;
      void this.readOwn();
    }, this.readSpacingMs);
    this.readTimer.unref?.();
  }

  /** Reads this box's rows written since its last read into memory; a box never read waits for `refresh`, whose first read may be a bulk one. */
  private async readOwn(): Promise<void> {
    await Promise.all(this.own.filter(source => this.readCursors.has(source.box)).map(source => this.readBox(source)))
      .catch(error => this.deps.log(`search: ${String(error)}`));
  }

  /**
   * A `refresh` at most once per `SEND_SPACING_MS` after the last one, kept across starts (`EngineDeps.sent`), for a write that landed or a
   * search; `settled` sends at once.
   */
  scheduleRefresh(): void {
    if (this.sendTimer) return;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = undefined;
      this.lastSend = Date.now();
      this.deps.sent?.set(this.lastSend);
      void this.refresh().catch(error => this.deps.log(`search: ${String(error)}`));
    }, Math.max(0, this.lastSend + SEND_SPACING_MS - Date.now()));
    this.sendTimer.unref?.();
  }

  /** Reads this box's new rows, sends what every read left in `unsent` and saves the cursors; a call while one runs runs once more after it. */
  refresh(): Promise<void> {
    if (this.sync) {
      this.resync = true;
      return this.sync;
    }
    this.sync = (async () => {
      try {
        await this.start();
        do {
          this.resync = false;
          await Promise.all(this.own.map(source => this.readBox(source)));
          // The cursors and the documents they cover are taken together, with no wait between.
          const cursors = new Map(this.readCursors);
          const docs = [...this.unsent.values()];
          const gone = [...this.unsentGone];
          this.unsent.clear();
          this.unsentGone.clear();
          // A send Meilisearch refused, as while it restarts, goes again with the next refresh; until then search reads the documents in memory.
          if (docs.length) await this.putDocs(docs).catch((error: unknown) => {
            for (const doc of docs) if (!this.unsent.has(doc.id) && !this.unsentGone.has(doc.id)) this.unsent.set(doc.id, doc);
            for (const id of gone) if (!this.unsent.has(id)) this.unsentGone.add(id);
            throw error;
          });
          if (gone.length) await this.deleteDocs(gone, "posts").catch((error: unknown) => {
            for (const id of gone) if (!this.unsent.has(id)) this.unsentGone.add(id);
            throw error;
          });
          for (const [box, cursor] of cursors) if (cursor !== this.deps.cursors.get(box)) this.deps.cursors.set(box, cursor);
        } while (this.resync);
      } finally {
        this.sync = undefined;
      }
    })();
    return this.sync;
  }

  /**
   * A post that was added or changed, or `null` with its id when it left search. Search reads it from memory at once, and it goes to
   * Meilisearch with the next spaced send: on 11-26 these sends came about 437 times a day, each a batch of its own. Before search starts,
   * `start` reads every post.
   */
  postChanged(id: string, doc: PostDoc | null): void {
    if (!this.ready) return;
    // An earlier copy's send may still be on its way into Meilisearch, so the id stays named in its filter until this copy's own send.
    this.pending.set(id, { doc, ...(this.pending.get(id)?.sending ? { sending: true as const } : {}) });
    if (doc) {
      this.unsentGone.delete(id);
      this.unsent.set(id, doc);
    } else {
      this.unsent.delete(id);
      this.unsentGone.add(id);
    }
    this.scheduleRefresh();
  }

  /** Waits until Meilisearch holds every document search has read or sent it, from every box that is up; a test reads the index after it. */
  async settled(): Promise<void> {
    await this.start();
    await this.pullOthers();
    await this.refresh();
    for (const uid of this.fillTasks ?? []) await this.meili.waitTask({ taskUid: uid });
    await this.checkFill();
    for (const uids of this.firstTasks.values()) for (const uid of uids) await this.meili.waitTask({ taskUid: uid });
    while (this.pending.size || this.firstTasks.size) {
      // Rows read since the send above would wait for the next spaced send, five minutes on, so they go now.
      if (this.unsent.size || this.unsentGone.size) await this.refresh();
      const uids = this.pendingTasks();
      await this.waitAll(uids);
      await this.settle();
      if (!uids.length) await new Promise(resolve => setImmediate(resolve));
    }
  }

  /** Entry rows as documents: the copies of one entry among them, in any thread of any box, make one document that names every thread. */
  private entryDocs(rows: EntryRow[]): EntryDoc[] {
    const hidden = this.hiddenKept().set;
    const privates = this.privateKept().set;
    const groups = new Map<string, EntryRow[]>();
    for (const row of rows) {
      const id = entryDocId(row);
      const copies = groups.get(id);
      if (copies) copies.push(row);
      else groups.set(id, [row]);
    }
    return [...groups].map(([id, copies]) => {
      const first = copies[0]!;
      return {
        id, source: "entry", text: first.text, at: first.at, tier: first.kind === "pi.tool-result" ? 1 : 0, kind: first.kind, author: indexedAuthor(first.kind, first.author, first.text), entry: first.entryId,
        threads: [...new Set(copies.map(c => c.thread))], convs: [...new Set(copies.map(c => `${c.thread}:${c.conversation}`))],
        keys: [...new Set(copies.map(c => `${c.thread}:${c.entryId}`))],
        channelCopy: first.kind === "agent.message" && this.deps.channelCopy.test(first.text),
        hidden: copies.some(c => hidden.has(c.thread)),
      } satisfies EntryDoc;
    }).flatMap(doc => privateDoc(doc, privates) ?? []);
  }

  /**
   * Puts documents in `pending` and sends them; an entry merges the threads of the copy Meilisearch or `pending` already holds. With
   * `hold: false` they skip `pending` and show once Meilisearch has them. `held` names the documents whose `Pending.held` the caller knows.
   */
  private async putDocs(docs: SearchDoc[], opts: { hold: boolean; held?: ReadonlyMap<string, boolean> } = { hold: true }): Promise<number[]> {
    const entries = docs.filter((doc): doc is EntryDoc => doc.source === "entry");
    const known = new Map<string, EntryDoc>();
    for (const doc of entries) {
      const held = this.pending.get(doc.id)?.doc;
      if (held?.source === "entry" && held !== doc) known.set(doc.id, held);
    }
    const lookup = entries.filter(doc => !known.has(doc.id)).map(doc => doc.id);
    // What this fetch says of each entry is kept as its `held`, so no search asks Meilisearch about it again.
    const looked = new Map<string, boolean>();
    if (lookup.length && !this.filling) {
      for (const id of lookup) looked.set(id, false);
      for (const doc of await this.meili.fetch<EntryDoc>(SEARCH_INDEX, lookup, ["id", "threads", "convs", "keys"])) {
        known.set(doc.id, doc);
        looked.set(doc.id, true);
      }
    }
    const kept = this.hiddenKept();
    const hidden = kept.set;
    const privates = this.privateKept().set;
    // A document read before its thread became private, or merged with a copy Meilisearch holds in one, goes without its tool output.
    const dropped: string[] = [];
    const merged = docs.flatMap((doc): SearchDoc[] => {
      const was = doc.source === "entry" ? known.get(doc.id) : undefined;
      const one = was && doc.source === "entry" ? mergeCopies(was, doc) : doc;
      if (one.source !== "entry") {
        one.sum = postSum(one);
        return [one];
      }
      one.hidden = one.threads.some(thread => hidden.has(thread));
      const shown = privateDoc(one, privates);
      if (!shown) dropped.push(one.id);
      return shown ? [shown] : [];
    });
    if (dropped.length) {
      for (const id of dropped) this.pending.set(id, { doc: null });
      // `privateDoc` drops only tool results.
      await this.deleteDocs(dropped, "tools");
    }
    // A document `pending` holds already stays there in its merged form, so memory never shows an older copy than Meilisearch.
    for (const doc of merged) {
      const was = this.pending.get(doc.id);
      if (opts.hold || was) this.pending.set(doc.id, { doc, held: looked.get(doc.id) ?? opts.held?.get(doc.id) ?? was?.held, sending: true });
    }
    const tasks: number[] = [];
    const docTasks = new Map<SearchDoc, number[]>();
    await this.writeEach(merged, splitOf, async (uid, list) => {
      let last: MeiliTask | undefined;
      for (let at = 0; at < list.length;) {
        // The array's brackets and one comma per document count toward the limit too.
        let bytes = 2;
        const batch: SearchDoc[] = [];
        const parts: string[] = [];
        while (at < list.length) {
          const part = JSON.stringify(list[at]);
          const size = Buffer.byteLength(part) + 1;
          if (batch.length && bytes + size > PAYLOAD_BYTES) break;
          bytes += size;
          parts.push(part);
          batch.push(list[at++]!);
        }
        last = await this.sent(this.meili.put(uid, `[${parts.join(",")}]`), kept);
        for (const doc of batch) docTasks.set(doc, [...(docTasks.get(doc) ?? []), last.taskUid]);
        tasks.push(last.taskUid);
      }
      return last ?? { taskUid: -1 };
    });
    for (const [doc, uids] of docTasks) {
      const was = this.pending.get(doc.id);
      if (was?.doc === doc) this.pending.set(doc.id, { ...was, tasks: uids });
    }
    this.drain();
    return tasks;
  }

  /** A send to Meilisearch, kept until it answered, with its task as the newest. */
  private async sent<T extends { taskUid: number }>(send: Promise<T>, kept?: HiddenKept): Promise<T> {
    this.sending.set(send, kept);
    try {
      const task = await send;
      this.lastTask = Math.max(this.lastTask ?? 0, task.taskUid);
      if (kept !== this.hidden) this.staleTask = Math.max(this.staleTask ?? 0, task.taskUid);
      return task;
    } finally {
      this.sending.delete(send);
    }
  }

  /**
   * The conditions that leave the hidden threads' entries out of an unscoped search: `hidden` for the threads `flagHidden` marked, and the
   * ids of the rest. A thread that stopped being hidden since it was marked puts every hidden thread's id back in the filter until
   * `flagHidden` clears its documents, so the answer and its count stay exact (c191) at each step.
   */
  hiddenFilter(): Cond[] {
    const kept = this.hiddenKept();
    if (kept.filter?.flags !== this.flags) {
      const hidden = kept.set;
      const fresh = [...hidden].filter(thread => !this.flagged.has(thread));
      const gone = [...this.flagged].some(thread => !hidden.has(thread));
      const conds = !hidden.size ? [] : gone ? [not(isIn("threads", [...hidden]))] : [not(eq("hidden", true)), ...(fresh.length ? [not(isIn("threads", fresh))] : [])];
      kept.filter = { flags: this.flags, conds, unflagged: !!(fresh.length || gone) };
    }
    if (kept.filter.unflagged) void this.flagHidden();
    return kept.filter.conds;
  }

  private hiddenKept(): HiddenKept {
    const threads = this.hiddenThreads();
    const was = this.hidden;
    if (was?.threads === threads) return was;
    // The store hands a new array at each change of its records, mostly with the same threads; those keep the sends flagged by them right.
    if (was && threads.length === was.set.size && threads.every(thread => was.set.has(thread))) {
      was.threads = threads;
      return was;
    }
    if (was && this.lastTask !== undefined) this.staleTask = Math.max(this.staleTask ?? 0, this.lastTask);
    const set = new Set(threads);
    if ([...this.flagged].some(thread => !set.has(thread))) this.keepFlagged(set);
    const kept: HiddenKept = { threads, set };
    this.hidden = kept;
    return kept;
  }

  /**
   * Gives `hidden` to every document Meilisearch holds of a thread that became hidden, and takes it off the documents of a thread that no
   * longer is, unless another of their threads is. It reads the index only after every earlier send has landed, so no document sent before
   * the thread became hidden is missed; a document sent since carries `hidden` from `putDocs`.
   */
  flagHidden(): Promise<void> {
    return (this.flagging ??= (async () => {
      if (!this.ready) return;
      await this.ready;
      if (this.filling) return;
      const kept = this.hiddenKept();
      await Promise.all([...this.sending].flatMap(([send, by]) => (by === kept ? [] : [send])));
      const stale = this.staleTask;
      if (stale !== undefined) {
        await this.meili.waitTask({ taskUid: stale });
        // Waited once is enough: `sweepTasks` deletes a task a day after it finished, and a wait on a deleted task fails.
        if (this.staleTask === stale) this.staleTask = undefined;
      }
      const hidden = kept.set;
      const BATCH = 200;
      const PAGE = 5_000;
      const mark = async (threads: string[], filter: string, flag: (doc: Pick<EntryDoc, "id" | "threads">) => boolean | undefined) => {
        for (let at = 0; at < threads.length; at += BATCH) {
          const batch = threads.slice(at, at + BATCH);
          const updates: { id: string; hidden: boolean }[] = [];
          const splits = new Map<string, SplitName>();
          const where = `${filter} AND ${filterText(isIn("threads", batch))}`;
          for (let offset = 0; ; offset += PAGE) {
            const page = await this.meili.call<{ results: Pick<EntryDoc, "id" | "threads" | "tier">[] }>("POST", `/indexes/${SEARCH_INDEX}/documents/fetch`, { filter: where, fields: ["id", "threads", "tier"], limit: PAGE, offset });
            for (const doc of page.results) {
              const value = flag(doc);
              if (value === undefined) continue;
              updates.push({ id: doc.id, hidden: value });
              splits.set(doc.id, splitOf({ source: "entry", tier: doc.tier }));
            }
            if (page.results.length < PAGE) break;
          }
          if (updates.length) {
            await this.waitAll(await this.writeEach(updates, update => splits.get(update.id)!, (uid, list) => this.sent(this.meili.call<MeiliTask>("PUT", `/indexes/${uid}/documents`, list))));
          }
          for (const thread of batch) {
            if (hidden.has(thread)) this.flagged.add(thread);
            else this.flagged.delete(thread);
          }
          this.flags += 1;
          this.keepFlagged(hidden);
        }
      };
      await mark([...this.flagged].filter(thread => !hidden.has(thread)), `source = "entry" AND hidden = true`, doc => (doc.threads.some(thread => hidden.has(thread)) ? undefined : false));
      await mark([...hidden].filter(thread => !this.flagged.has(thread)), `source = "entry" AND NOT hidden = true`, () => true);
      // Memory holds documents built before their thread became hidden; they change in place, so a send in flight keeps its task.
      for (const p of this.pending.values()) {
        if (p.doc?.source === "entry") p.doc.hidden = p.doc.threads.some(thread => hidden.has(thread));
      }
    })().catch(error => this.deps.log(`search: ${String(error)}`)).finally(() => {
      this.flagging = undefined;
    }));
  }

  private privateKept(): PrivateKept {
    const threads = this.privateThreads();
    const was = this.privates;
    if (was?.threads === threads) return was;
    if (was && threads.length === was.set.size && threads.every(thread => was.set.has(thread))) {
      was.threads = threads;
      return was;
    }
    const kept: PrivateKept = { threads, set: new Set(threads) };
    this.privates = kept;
    // A thread that stops being private and becomes private again is read again, since documents sent in between hold its tool output.
    for (const thread of this.scrubbedThreads) if (!kept.set.has(thread)) this.scrubbedThreads.delete(thread);
    this.deps.scrubbed?.set([...this.scrubbedThreads]);
    return kept;
  }

  /**
   * The condition that keeps the tool output and tool calls of the private threads `scrubPrivate` has not read yet out of every search,
   * scoped or not: their tool results and answers. A thread leaves it once its documents in Meilisearch hold no tool output or call.
   */
  privateFilter(): Cond[] {
    const left = [...this.privateKept().set].filter(thread => !this.scrubbedThreads.has(thread));
    if (!left.length) return [];
    void this.scrubPrivate();
    return [not(and(isIn("threads", left), isIn("kind", TOOL_KINDS)))];
  }

  /**
   * Deletes every tool result Meilisearch holds of a private thread and sends each of its answers again without its tool calls, then counts
   * the thread as read. Documents sent since the thread became private carry neither (`entryDocs`, `putDocs`), so it reads the index only
   * after every earlier send has landed.
   */
  scrubPrivate(): Promise<void> {
    return (this.scrubbing ??= (async () => {
      if (!this.ready) return;
      await this.ready;
      if (this.filling) return;
      const privates = this.privateKept().set;
      const todo = [...privates].filter(thread => !this.scrubbedThreads.has(thread));
      if (!todo.length) return;
      // Memory holds documents read before their thread became private; they leave it now, and a send in flight keeps its task.
      for (const [id, p] of this.pending) {
        if (p.doc?.source !== "entry") continue;
        const shown = privateDoc(p.doc, privates);
        if (shown !== p.doc) this.pending.set(id, { ...p, doc: shown ?? null });
      }
      await Promise.all([...this.sending.keys()].map(send => send.catch(() => undefined)));
      // Only `search` is read here, so its own newest task is the one to wait for.
      const [newest] = (await this.meili.call<{ results: { uid: number }[] }>("GET", `/tasks?limit=1&indexUids=${SEARCH_INDEX}`)).results;
      if (newest) await this.meili.waitTask({ taskUid: newest.uid });
      const BATCH = 200;
      const PAGE = 5_000;
      const read = async <T>(filter: string, fields: string[]): Promise<T[]> => {
        const out: T[] = [];
        for (let offset = 0; ; offset += PAGE) {
          const page = await this.meili.call<{ results: T[] }>("POST", `/indexes/${SEARCH_INDEX}/documents/fetch`, { filter, fields, limit: PAGE, offset });
          out.push(...page.results);
          if (page.results.length < PAGE) return out;
        }
      };
      for (let at = 0; at < todo.length; at += BATCH) {
        const batch = todo.slice(at, at + BATCH);
        const threads = filterText(isIn("threads", batch));
        const gone = (await read<{ id: string }>(`source = "entry" AND kind = "pi.tool-result" AND ${threads}`, ["id"])).map(doc => doc.id);
        const answers = await read<{ id: string; text: string }>(`source = "entry" AND kind = "pi.assistant" AND ${threads}`, ["id", "text"]);
        const updates = answers.flatMap(doc => {
          const text = withoutToolCalls(doc.text);
          return text === doc.text ? [] : [{ id: doc.id, text }];
        });
        if (gone.length) await this.waitAll(await this.writeEach(gone, () => "tools", (uid, list) => this.sent(this.meili.deleteIds(uid, list))));
        // An answer is a thread message, never tool output.
        if (updates.length) await this.waitAll(await this.writeEach(updates, () => "msgs", (uid, list) => this.sent(this.meili.call<MeiliTask>("PUT", `/indexes/${uid}/documents`, list))));
        if (gone.length || updates.length) this.deps.log(`search: ${gone.length} tool results left and ${updates.length} answers lost their tool calls in ${batch.length} private threads`);
        for (const thread of batch) if (this.privateKept().set.has(thread)) this.scrubbedThreads.add(thread);
        this.deps.scrubbed?.set([...this.scrubbedThreads]);
      }
    })().catch(error => this.deps.log(`search: ${String(error)}`)).finally(() => {
      this.scrubbing = undefined;
    }));
  }

  /** Deletes documents that all live in the split index `split`, as posts that left search or a private thread's tool output do. */
  private async deleteDocs(ids: string[], split: SplitName): Promise<void> {
    const tasks = await this.writeEach(ids, () => split, (uid, list) => this.meili.deleteIds(uid, list));
    for (const id of ids) if (this.pending.get(id)?.doc === null) this.pending.set(id, { doc: null, tasks });
    this.drain();
  }

  /**
   * Drops sent documents from `pending` once Meilisearch has them, with no search needed. Until 11-09 only a search did, so an idle spell's
   * pi-host rows piled up there: 8,270 rows came in the 27 h before the d2 duty's first search on 11-08, which took 445 ms on :5184 to test
   * them in memory and leave them out of Meilisearch's query by id, and 9.95 s when the same rows were replayed into a copy of the index.
   * Meilisearch runs one index's tasks in the order they came, but a task of one index can end before an older one of another.
   */
  private drain(): void {
    if (this.draining || this.filling) return;
    const uids = this.pendingTasks();
    if (!uids.length) return;
    const last = uids.at(-1)!;
    this.draining = this.waitAll(uids)
      .then(() => this.settle())
      .catch(error => this.deps.log(`search: ${String(error)}`))
      .finally(() => {
        this.draining = undefined;
        for (const p of this.pending.values()) if (p.tasks?.some(uid => uid > last)) return this.drain();
      });
  }

  /** The tasks the pending documents wait on, oldest first. */
  private pendingTasks(): number[] {
    const uids = new Set<number>();
    for (const p of this.pending.values()) for (const uid of p.tasks ?? []) uids.add(uid);
    return [...uids].sort((a, b) => a - b);
  }

  /** Drops the pending documents whose task Meilisearch finished; the fill ends when none of its documents waits. */
  private async settle(): Promise<void> {
    const uids = this.pendingTasks();
    if (uids.length) {
      const done = new Map((await this.meili.done(uids)).map(t => [t.uid, t]));
      for (const [id, p] of this.pending) {
        if (!p.tasks?.length) continue;
        const tasks = p.tasks.map(uid => done.get(uid));
        if (tasks.some(task => !task)) continue;
        const failed = tasks.find(task => task!.status !== "succeeded");
        if (!failed) this.pending.delete(id);
        else this.deps.log(`search: Meilisearch task ${failed.uid} ${failed.status} (${failed.error?.message ?? "no message"}); ${id} stays in memory`);
      }
    }
    for (const [box, tasks] of this.firstTasks) {
      if (this.reads.has(box)) continue;
      const done = tasks.length ? await this.meili.done(tasks) : [];
      for (const task of done) if (task.status !== "succeeded") this.deps.log(`search: Meilisearch did not index ${box}'s rows (task ${task.uid} ${task.status}: ${task.error?.message ?? "no message"})`);
      if (done.length === tasks.length && this.firstTasks.get(box) === tasks) this.firstTasks.delete(box);
    }
  }

  /** Ends the fill once Meilisearch finished every task of it; a failed task leaves search reading memory and says so. */
  private async checkFill(): Promise<void> {
    if (!this.fillTasks) return;
    const done = await this.meili.done(this.fillTasks);
    for (const task of done) if (task.status !== "succeeded") this.deps.log(`search: Meilisearch did not index the first documents (task ${task.uid} ${task.status}: ${task.error?.message ?? "no message"})`);
    if (done.length === this.fillTasks.length && done.every(task => task.status === "succeeded")) {
      this.filling = false;
      this.fillTasks = undefined;
    }
  }

  /**
   * The first `limit` documents that hold every word of `q` and meet `where`, and the exact count of all of them: Meilisearch's for the
   * documents it holds, with the pending ones read here and merged by rank. A relevance search's first page leaves `since` out and answers
   * the one its next pages pass back, so every page ranks the same documents in the same order however many of them Meilisearch indexed
   * between two pages; an empty `since` ranks every document by Meilisearch's order. While Meilisearch does not answer, the answer comes
   * from memory and is `partial`.
   */
  async search(q: string, where: Cond, opts: { sort: "relevance" | "recent"; limit: number; since?: string; reads?: SearchReads }, split?: SearchSplit): Promise<EngineAnswer> {
    let mark = performance.now();
    const took = (part: string) => {
      const now = performance.now();
      if (split) split[part] = (split[part] ?? 0) + now - mark;
      mark = now;
    };
    if (!this.ready) void this.start().catch(() => undefined);
    const words = queryWords(q);
    const work = (async () => {
      // This box's rows written since the last read are found at once; other boxes' rows come with their read every `PULL_SPACING_MS`.
      await this.readOwn();
      took("read");
      if (this.unsent.size || this.unsentGone.size) this.scheduleRefresh();
      // A first fill is waited for, so every answer comes from Meilisearch's matching, typo tolerance included; memory answers only while
      // Meilisearch cannot start, as on a box without its binary.
      if (this.filling) {
        try {
          await this.ready;
          for (const uid of this.fillTasks ?? []) await this.meili.waitTask({ taskUid: uid });
          await this.checkFill();
        } catch {
          // Meilisearch did not open; `start` logged why.
        }
      }
      if (!this.filling) {
        await (this.open ?? this.ready);
        if (this.readsFrom(opts.reads) === "three") await this.openSplit();
        // The pending list as it stands is enough for this answer: a document Meilisearch already holds is read from memory once more.
        void this.settle().catch(error => this.deps.log(`search: ${String(error)}`));
      }
      took("ready");
      return this.meiliSearch(q, words, where, opts, took, split);
    })();
    work.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new MeiliError(`no answer in ${this.meiliWaitMs} ms`)), this.meiliWaitMs);
      })]);
    } catch (error) {
      this.deps.log(`search: Meilisearch did not answer (${String(error)}), so this search answers from memory`);
      const answer = this.memoryAnswer(words, where, opts);
      took("memory");
      return answer;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The answer from memory while Meilisearch fails or does not answer in `meiliWaitMs`: every room post, built again from the rooms, and the
   * pending documents. It misses the thread entries only Meilisearch holds, so it is `partial`. Until p281 a refused connection made
   * /api/search fail, and a hung Meilisearch held it until Meilisearch answered.
   */
  private memoryAnswer(words: readonly string[], where: Cond, opts: { sort: "relevance" | "recent"; limit: number }): EngineAnswer {
    const docs = new Map(this.deps.allPosts().map(doc => [doc.id, doc]));
    for (const [id, p] of this.pending) {
      if (p.doc) docs.set(id, p.doc);
      else docs.delete(id);
    }
    const found = [...docs.values()].flatMap(doc => {
      const score = !holds(where, doc) ? 0 : words.length ? docMatches(doc, words) : 1;
      return score > 0 ? [{ doc, score }] : [];
    });
    found.sort(opts.sort === "recent" ? (a, b) => b.doc.at - a.doc.at : byRule);
    return { docs: found.slice(0, opts.limit).map(m => m.doc), total: found.length, partial: true };
  }

  private async meiliSearch(q: string, words: readonly string[], where: Cond, opts: { sort: "relevance" | "recent"; limit: number; since?: string; reads?: SearchReads },
    took: (part: string) => void, split?: SearchSplit): Promise<EngineAnswer> {
    const reads = this.readsFrom(opts.reads);
    const fresh: SearchDoc[] = [];
    for (const p of this.pending.values()) if (p.doc && holds(where, p.doc) && (!words.length || docHolds(p.doc, words))) fresh.push(p.doc);
    if (this.filling) {
      const ranked = fresh.map(doc => ({ doc, score: words.length ? docMatches(doc, words) : 1 }));
      ranked.sort((a, b) => (opts.sort === "recent" ? b.doc.at - a.doc.at : a.doc.tier - b.doc.tier || b.score - a.score || b.doc.at - a.doc.at));
      return { docs: ranked.slice(0, opts.limit).map(m => m.doc), total: fresh.length };
    }
    const pendingIds = [...this.pending.keys()];
    // A waiting document Meilisearch holds no copy of and that no send carried cannot be in its answer, so the filter leaves it unnamed.
    const mayHold = (id: string) => {
      const waiting = this.pending.get(id);
      return !waiting || waiting.held !== false || waiting.sending === true;
    };
    const outIds = pendingIds.filter(mayHold);
    const noteFilter = (filter: string) => {
      if (split) {
        split.pending = pendingIds.length;
        split.filterKb = Math.round(filter.length / 102.4) / 10;
      }
      took("local");
    };
    const ask = (out: readonly string[], hitsPerPage: number, sort: "relevance" | "recent", attributesToRetrieve?: string[]) =>
      this.askIndexes(reads, q, where, out, hitsPerPage, sort, attributesToRetrieve);
    if (opts.sort === "recent") {
      noteFilter(filterText(outIds.length ? and(where, not(isIn("id", outIds))) : where));
      const answer = await ask(outIds, opts.limit, "recent");
      took("meili");
      return { docs: [...answer.hits, ...fresh].sort((a, b) => b.at - a.at).slice(0, opts.limit), total: answer.totalHits + fresh.length };
    }
    // A page's order cannot hang on which hits Meilisearch holds yet: the next page, read once it held them, found them at its own ranks
    // and listed 4 hits twice and 4 never (search-page.spec.ts, 11-23). So the matching documents Meilisearch did not hold at the first page,
    // `since`, rank by the engine's own rule on every page and stay out of Meilisearch's answer, which ranks the rest. `since` was the time of
    // the oldest of them until p281, and every document written after it ranked by the engine's rule, which read all of them from Meilisearch:
    // 13.2 s for "vent" while a row weeks old waited, and one answer of 326 MB that ended release af53200 (~/work/meili-memory/p281-summary.md).
    const ids = fresh.map(doc => doc.id);
    const freshIds = new Set(ids);
    const kept = opts.since === undefined ? undefined : this.sinces.get(opts.since) ?? [];
    const records = new Map(ids.map(id => [id, this.pending.get(id)!]));
    /** The fresh documents Meilisearch holds no copy of, as far as their records say; one not asked about yet counts as one of them. */
    const loose = (): string[] => ids.filter(id => records.get(id)!.held !== true);
    // A pending document that no longer matches leaves Meilisearch's answer now, as it will once indexed. A matching pending document whose
    // copy in Meilisearch no longer matches is out of that answer already, so the pending documents that match nowhere are named. So is
    // every fresh document with no copy there: the send in flight may land it in Meilisearch while this search counts it from memory (c191).
    const elsewhere = outIds.filter(id => !freshIds.has(id));
    const outOf = (unheld: readonly string[]) => [...new Set([...elsewhere, ...(kept ?? []), ...unheld.filter(mayHold)])];
    const filterOut = (unheld: readonly string[]) => {
      const out = outOf(unheld);
      return filterText(out.length ? and(where, not(isIn("id", out))) : where);
    };
    const answerOut = (unheld: readonly string[]) =>
      ask(outOf(unheld), opts.limit, "relevance").then(found => ({ ...found, hits: found.hits.map(doc => this.pending.get(doc.id)?.doc ?? doc) }));
    /** The documents among `among` whose copy in Meilisearch matches. */
    const matching = async (among: readonly string[]): Promise<string[]> => {
      if (!among.length) return [];
      if (reads === "one") return (await this.meili.search<SearchDoc>(SEARCH_INDEX, { q, filter: filterText(and(where, isIn("id", among))), page: 1, hitsPerPage: among.length, matchingStrategy: "all", attributesToRetrieve: ["id"] })).hits.map(doc => doc.id);
      const found = await Promise.all([...this.routeIds(among)].flatMap(([name, list]) => {
        const cond = splitWhere(where, name);
        return cond === false ? [] : [this.meili.search<SearchDoc>(SPLIT_INDEXES[name], { q, filter: filterText(and(cond, isIn("id", list))), page: 1, hitsPerPage: list.length, matchingStrategy: "all", attributesToRetrieve: ["id"] })];
      }));
      return found.flatMap(answer => answer.hits.map(doc => doc.id));
    };
    // The answer's ask leaves at once, with the cut the records give. Asked before it, the round trip that says which fresh documents
    // Meilisearch holds took p50 10.7 ms and up to 189 ms of the 54 searches that had one in 11-23 21:50Z to 11-24 07:00Z. Until p279 every
    // search asked that of every fresh document and asked which of their copies match, beside the answer: for the 354 pending documents of
    // 11-29 17:20Z the fetch took 3 ms and the match 17.5 ms against 6 ms among 5, and after a start, with a changed post no record knew to be
    // held, the answer was asked twice (~/work/p279-search/first-call.md). Now a document is asked about once, at the first search that
    // matches it, unless its send or the start already said (`putDocs`), and only the held ones are matched.
    const known = ids.filter(id => records.get(id)!.held === true);
    const unknown = ids.filter(id => records.get(id)!.held === undefined);
    // The fetch that asks about them asks about the waiting documents that do not match too, so the next search's filter leaves out the new ones.
    const unsentUnknown = pendingIds.filter(id => !freshIds.has(id) && this.pending.get(id)!.held === undefined && !this.pending.get(id)!.sending);
    const guess = loose();
    noteFilter(filterOut(guess));
    const first = answerOut(guess);
    first.catch(() => undefined);
    // A document of `since` that Meilisearch indexed after the first page left memory, so it is read back by id.
    const gone = (kept ?? []).filter(id => !freshIds.has(id) && !this.pending.has(id));
    const [found, matchedKnown, back] = await Promise.all([
      this.fetchIds<{ id: string }>(reads, [...unknown, ...unsentUnknown], ["id"]).then(docs => new Set(docs.map(doc => doc.id))),
      matching(known),
      gone.length ? this.fetchIds<SearchDoc>(reads, gone) : [],
    ]);
    for (const id of unknown) records.get(id)!.held = found.has(id);
    for (const id of unsentUnknown) {
      const waiting = this.pending.get(id);
      if (waiting && waiting.held === undefined && !waiting.sending) waiting.held = found.has(id);
    }
    // A document just learned to be held, such as a post edited a moment ago, is matched now and the answer asked again without it left out.
    const learned = unknown.filter(id => found.has(id));
    const matched = new Set([...matchedKnown, ...(await matching(learned))]);
    took("held");
    const unheld = loose();
    const since = kept ?? unheld;
    const sinceSet = new Set(since);
    // A pending document whose copy in Meilisearch matches keeps that copy's rank and shows its own text, and one that matches only now,
    // such as a post just reacted to under has:reaction, ranks by the engine's rule.
    const own = [
      ...fresh.filter(doc => !matched.has(doc.id) || sinceSet.has(doc.id)),
      ...back.filter(doc => holds(where, doc) && (!words.length || docHolds(doc, words))),
    ];
    const answer = await (learned.length ? answerOut(unheld) : first);
    took("meili");
    // At most `limit` of them reach the page, in the rule's order, so the rest are counted and never scored.
    const recent = firstByRule(own, words, opts.limit);
    const docs: SearchDoc[] = [];
    // Meilisearch's hit leads each rank, so a document that is only waiting to be indexed never moves the top hit between two searches.
    for (let rank = 0; rank < Math.max(answer.hits.length, recent.length); rank++) {
      if (rank < answer.hits.length) docs.push(answer.hits[rank]!);
      if (rank < recent.length) docs.push(recent[rank]!);
    }
    docs.sort((a, b) => a.tier - b.tier);
    return { docs: docs.slice(0, opts.limit), total: answer.totalHits + own.length, ...(since.length ? { since: this.keep(since) } : {}) };
  }

  private keep(ids: readonly string[]): string {
    const key = createHash("sha1").update([...ids].sort().join(".")).digest("base64url").slice(0, 16);
    if (!this.sinces.has(key)) this.sinces.set(key, ids);
    return key;
  }
}
