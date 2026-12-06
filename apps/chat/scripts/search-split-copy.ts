/**
 * The one-time copy of the `search` index into the three split indexes (p581), and the check that makes them hold what `search` holds.
 *
 * Run from the sieun-pi root:
 *   node --import tsx apps/chat/scripts/search-split-copy.ts copy [--dry-run] [--url U] [--key-file F] [--state FILE] [--page N] [--put-bytes N]
 *   node --import tsx apps/chat/scripts/search-split-copy.ts check [--url U] [--key-file F]
 * `--split-url` and `--split-key-file` put the split indexes on another Meilisearch, so a measurement reads a live `search` and writes a scratch
 * engine. The defaults are APPS_CHAT_MEILI_URL or http://127.0.0.1:7700 and APPS_CHAT_MEILI_KEY_FILE or ~/.config/meilisearch/master.key.
 *
 * `copy` pages `search` by time, an `at` cursor plus the ids already seen at that `at`, since posts are deleted while it runs and an offset
 * would skip documents. At most two pages wait in Meilisearch at once, so its update files do not pile up. The progress file lets a rerun go
 * on from the last page Meilisearch finished.
 *
 * The live server writes every change to both `search` and the split indexes while the copy runs (layout "write"), so a copy page read before
 * a newer double write can overwrite it, and a partial update can land in a split index before the copy brings the document. `check` finds
 * both, sends each such document again as `search` holds it then, and deletes the split documents `search` lacks.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Meili, MeiliError, type MeiliTask, type MeiliTaskState } from "../server/meili.ts";
import { SEARCH_INDEX, SPLIT_INDEXES, SPLIT_SETTINGS, splitOf, type SplitName } from "../server/search-engine.ts";

/** A document as `search` and the split indexes hold it; only these fields are read, the rest is copied as it is. */
export interface Doc { id: string; at?: number; source?: string; tier?: number; [field: string]: unknown }

/** Where paging goes on from: the first `at` not yet done, and the ids at that `at` already read. `null` starts at the oldest document. */
export type Cursor = { at: number; seen: string[] } | null;

export interface CopyState { cursor: Cursor; copied: number; done: boolean }

export interface Engines { source: Meili; split: Meili }

/** Meilisearch refuses a request body past its http-payload-size-limit, 100 MB by default. */
export const PAYLOAD_BYTES = 100_000_000;
/**
 * Copying 200,000 live documents into empty split indexes on a scratch Meilisearch on 12-05 went 33k documents a minute at 5,000 a page,
 * 54k at 10,000, 73k at 20,000 and 69k at 30,000; a page of 20,000 made puts of 13.6 MB on average and 32.4 MB at most
 * (agents/agent-factory/jobs/2026/12/06/0646-copy-tool).
 */
export const DEFAULT_PAGE = 20_000;
export const DEFAULT_PUT_BYTES = 90_000_000;

const SPLIT_NAMES = Object.keys(SPLIT_INDEXES) as SplitName[];
/** A partial document with no `source`, which only a stray partial update leaves, counts as a message. */
const splitOfDoc = (doc: Doc): SplitName => splitOf({ source: String(doc.source), tier: doc.tier });

/** A Meilisearch filter of `at` from the cursor on, leaving out the ids already read at its `at`. */
function cursorFilter(cursor: Cursor): string | undefined {
  if (!cursor) return undefined;
  if (!cursor.seen.length) return `at >= ${cursor.at}`;
  return `at > ${cursor.at} OR (at = ${cursor.at} AND id NOT IN [${cursor.seen.map(id => JSON.stringify(id)).join(",")}])`;
}

function nextCursor(cursor: Cursor, docs: readonly Doc[]): Cursor {
  const last = docs.at(-1)?.at;
  if (last === undefined) return cursor;
  const seen = docs.filter(doc => doc.at === last).map(doc => doc.id);
  return { at: last, seen: cursor && cursor.at === last ? [...cursor.seen, ...seen] : seen };
}

interface FetchPage<T> { results: T[]; total: number }

export interface Page<T> { docs: T[]; cursor: Cursor; ms: number }

/**
 * The documents of `uid` from `from` on, oldest first, `limit` a page. A page's cursor is where the next page starts. Documents with no `at`,
 * such as a partial update that reached an index before its document, come last in one sweep and leave the cursor as it was.
 */
export async function* pages<T extends Doc>(meili: Meili, uid: string, from: Cursor, limit: number, fields?: readonly string[]): AsyncGenerator<Page<T>> {
  let cursor = from;
  for (;;) {
    const started = performance.now();
    const filter = cursorFilter(cursor);
    const page = await meili.call<FetchPage<T>>("POST", `/indexes/${uid}/documents/fetch`, { sort: ["at:asc"], limit, ...(filter ? { filter } : {}), ...(fields ? { fields } : {}) });
    if (!page.results.length) break;
    cursor = nextCursor(cursor, page.results);
    yield { docs: page.results, cursor, ms: performance.now() - started };
  }
  const seen = new Set<string>();
  for (;;) {
    const started = performance.now();
    const ids = [...seen].map(id => JSON.stringify(id)).join(",");
    const filter = `at NOT EXISTS${seen.size ? ` AND id NOT IN [${ids}]` : ""}`;
    const page = await meili.call<FetchPage<T>>("POST", `/indexes/${uid}/documents/fetch`, { filter, limit, ...(fields ? { fields } : {}) });
    const docs = page.results.filter(doc => !seen.has(doc.id));
    if (!docs.length) break;
    for (const doc of docs) seen.add(doc.id);
    yield { docs, cursor, ms: performance.now() - started };
  }
}

async function succeeded(meili: Meili, task: MeiliTask, what: string): Promise<void> {
  const state = await meili.waitTask(task);
  if (state.status !== "succeeded") throw new MeiliError(`Meilisearch refused ${what}: ${state.error?.message ?? state.status}`);
}

/** Creates each split index that is missing and sets SPLIT_SETTINGS where they differ. */
export async function openSplits(meili: Meili): Promise<void> {
  for (const uid of Object.values(SPLIT_INDEXES)) {
    const settings = await meili.call<Record<string, unknown>>("GET", `/indexes/${uid}/settings`).catch(() => undefined);
    if (!settings) await succeeded(meili, await meili.call<MeiliTask>("POST", "/indexes", { uid, primaryKey: "id" }), `index ${uid}`);
    const differs = !settings || Object.entries(SPLIT_SETTINGS).some(([key, value]) => JSON.stringify(settings[key]) !== JSON.stringify(value));
    if (differs) await succeeded(meili, await meili.call<MeiliTask>("PATCH", `/indexes/${uid}/settings`, SPLIT_SETTINGS), `the ${uid} settings`);
  }
}

/** Puts `docs` into their split indexes, each request under `putBytes`, and answers the tasks. */
export async function putSplit(meili: Meili, docs: readonly Doc[], putBytes: number): Promise<MeiliTask[]> {
  const tasks: MeiliTask[] = [];
  for (const name of SPLIT_NAMES) {
    let parts: string[] = [];
    let bytes = 2;
    const send = async () => {
      if (parts.length) tasks.push(await meili.put(SPLIT_INDEXES[name], `[${parts.join(",")}]`));
      parts = [];
      bytes = 2;
    };
    for (const doc of docs) {
      if (splitOfDoc(doc) !== name) continue;
      const json = JSON.stringify(doc);
      const size = Buffer.byteLength(json) + 1;
      if (size + 2 > PAYLOAD_BYTES) throw new MeiliError(`document ${doc.id} is ${size} bytes, past Meilisearch's ${PAYLOAD_BYTES}-byte payload`);
      if (parts.length && bytes + size > putBytes) await send();
      parts.push(json);
      bytes += size;
    }
    await send();
  }
  return tasks;
}

async function allSucceeded(meili: Meili, tasks: readonly MeiliTask[]): Promise<void> {
  for (const task of tasks) await succeeded(meili, task, `documents task ${task.taskUid}`);
}

export function readState(path: string): CopyState {
  if (!existsSync(path)) return { cursor: null, copied: 0, done: false };
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  const state = raw as Partial<CopyState> | null;
  const cursor = state?.cursor;
  const cursorOk = cursor === null || (typeof cursor === "object" && typeof cursor?.at === "number" && Array.isArray(cursor.seen) && cursor.seen.every(id => typeof id === "string"));
  if (!state || !cursorOk || typeof state.copied !== "number" || typeof state.done !== "boolean") throw new Error(`${path} is no copy progress file`);
  return { cursor: cursor ?? null, copied: state.copied, done: state.done };
}

function writeState(path: string, state: CopyState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(state));
  renameSync(`${path}.tmp`, path);
}

export interface CopyProgress { pages: number; copied: number; at: number | null; fetchMs: number; elapsedMs: number }

export interface CopyOptions extends Engines {
  state: string;
  page?: number;
  putBytes?: number;
  /** Reads the pages and writes nothing: no index, no document and no progress file. */
  dryRun?: boolean;
  /** Called after each page is sent; the copy waits for it. */
  onPage?: (progress: CopyProgress) => void | Promise<void>;
}

/** Copies `search` into the split indexes from the progress file's cursor on, and marks it done at the end. */
export async function copySplit(options: CopyOptions): Promise<CopyState> {
  const { source, split, dryRun = false, page = DEFAULT_PAGE, putBytes = DEFAULT_PUT_BYTES } = options;
  const state = dryRun ? { cursor: null, copied: 0, done: false } : readState(options.state);
  if (state.done) return state;
  if (!dryRun) await openSplits(split);
  const started = performance.now();
  const waiting: { tasks: MeiliTask[]; cursor: Cursor; copied: number }[] = [];
  const settle = async () => {
    const first = waiting.shift();
    if (!first) return;
    await allSucceeded(split, first.tasks);
    writeState(options.state, { cursor: first.cursor, copied: first.copied, done: false });
  };
  let copied = state.copied;
  let count = 0;
  let fetchMs = 0;
  for await (const one of pages<Doc>(source, SEARCH_INDEX, state.cursor, page)) {
    copied += one.docs.length;
    count += 1;
    fetchMs += one.ms;
    if (!dryRun) {
      waiting.push({ tasks: await putSplit(split, one.docs, putBytes), cursor: one.cursor, copied });
      if (waiting.length >= 2) await settle();
    }
    await options.onPage?.({ pages: count, copied, at: one.cursor?.at ?? null, fetchMs, elapsedMs: performance.now() - started });
  }
  if (dryRun) return { cursor: null, copied, done: true };
  while (waiting.length) await settle();
  const done = { cursor: null, copied, done: true };
  writeState(options.state, done);
  return done;
}

/** Waits until every task Meilisearch held when it was called is done. */
export async function waitQuiet(meili: Meili): Promise<void> {
  const newest = (await meili.call<{ results: MeiliTaskState[] }>("GET", "/tasks?limit=1")).results[0];
  if (!newest) return;
  for (let pause = 50; ; pause = Math.min(pause * 2, 2_000)) {
    const open = await meili.call<{ results: MeiliTaskState[] }>("GET", `/tasks?statuses=enqueued,processing&from=${newest.uid}&limit=1`);
    if (!open.results.length) return;
    await new Promise(resolve => setTimeout(resolve, pause));
  }
}

/** The JSON of a document with every object's keys sorted, so two copies compare equal whatever their field order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const KIND_FILTERS: Record<SplitName, string> = { posts: `source = "post"`, msgs: `source = "entry" AND tier = 0`, tools: "tier = 1" };

export interface CheckReport {
  counts: Record<SplitName, { search: number; split: number }>;
  /** Documents of `search` whose split copy differs or is missing, and split documents `search` lacks or holds in another split index. */
  differing: number; missing: number; extra: number;
  resent: number; deleted: number;
  ms: number;
}

const chunks = <T>(items: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

async function counts(engines: Engines): Promise<CheckReport["counts"]> {
  const out = {} as CheckReport["counts"];
  for (const name of SPLIT_NAMES) {
    const inSearch = await engines.source.call<FetchPage<Doc>>("POST", `/indexes/${SEARCH_INDEX}/documents/fetch`, { filter: KIND_FILTERS[name], limit: 1, fields: ["id"] });
    const stats = await engines.split.call<{ numberOfDocuments: number }>("GET", `/indexes/${SPLIT_INDEXES[name]}/stats`);
    out[name] = { search: inSearch.total, split: stats.numberOfDocuments };
  }
  return out;
}

export interface CheckOptions extends Engines {
  page?: number;
  putBytes?: number;
  log?: (line: string) => void;
}

/** Compares every document of `search` with its split copy and every split document with `search`, then repairs the split indexes. */
export async function checkSplit(options: CheckOptions): Promise<CheckReport> {
  const { source, split, page = DEFAULT_PAGE, putBytes = DEFAULT_PUT_BYTES, log = () => undefined } = options;
  const started = performance.now();
  await waitQuiet(source);
  if (split !== source) await waitQuiet(split);
  const before = await counts(options);
  log(`counts ${JSON.stringify(before)}`);

  const resend = new Set<string>();
  let differing = 0;
  let missing = 0;
  let read = 0;
  for await (const one of pages<Doc>(source, SEARCH_INDEX, null, page)) {
    for (const name of SPLIT_NAMES) {
      const wanted = one.docs.filter(doc => splitOfDoc(doc) === name);
      const held = new Map((await split.fetch<Doc>(SPLIT_INDEXES[name], wanted.map(doc => doc.id))).map(doc => [doc.id, doc]));
      for (const doc of wanted) {
        const copy = held.get(doc.id);
        if (copy && canonical(copy) === canonical(doc)) continue;
        if (copy) differing += 1;
        else missing += 1;
        resend.add(doc.id);
      }
    }
    read += one.docs.length;
    if (read % (page * 20) < one.docs.length) log(`search read ${read}, differing ${differing}, missing ${missing}`);
  }

  const extras = new Map<SplitName, Set<string>>(SPLIT_NAMES.map(name => [name, new Set<string>()]));
  for (const name of SPLIT_NAMES) {
    for await (const one of pages<Doc>(split, SPLIT_INDEXES[name], null, page, ["id", "at"])) {
      const inSearch = new Map((await source.fetch<Doc>(SEARCH_INDEX, one.docs.map(doc => doc.id), ["id", "source", "tier"])).map(doc => [doc.id, doc]));
      for (const doc of one.docs) {
        const found = inSearch.get(doc.id);
        if (!found || splitOfDoc(found) !== name) extras.get(name)?.add(doc.id);
      }
    }
  }
  const extra = [...extras.values()].reduce((sum, ids) => sum + ids.size, 0);
  log(`differing ${differing}, missing ${missing}, extra ${extra}`);

  await waitQuiet(source);
  if (split !== source) await waitQuiet(split);
  let resent = 0;
  const deleted = new Set<string>();
  const tasks: MeiliTask[] = [];
  const recheck = new Set<string>([...resend, ...[...extras.values()].flatMap(ids => [...ids])]);
  for (const ids of chunks([...recheck], page)) {
    const now = await source.fetch<Doc>(SEARCH_INDEX, ids);
    const held = new Map(now.map(doc => [doc.id, doc]));
    tasks.push(...await putSplit(split, now, putBytes));
    resent += now.length;
    for (const name of SPLIT_NAMES) {
      const gone = ids.filter(id => {
        const doc = held.get(id);
        return doc ? extras.get(name)?.has(id) && splitOfDoc(doc) !== name : true;
      });
      if (gone.length) tasks.push(await split.deleteIds(SPLIT_INDEXES[name], gone));
      for (const id of gone) deleted.add(id);
    }
  }
  await allSucceeded(split, tasks);
  return { counts: before, differing, missing, extra, resent, deleted: deleted.size, ms: Math.round(performance.now() - started) };
}

function meiliFrom(url: string, keyFile: string): Meili {
  return new Meili(url, readFileSync(resolve(keyFile), "utf8").trim());
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      url: { type: "string" }, "key-file": { type: "string" }, "split-url": { type: "string" }, "split-key-file": { type: "string" },
      state: { type: "string" }, page: { type: "string" }, "put-bytes": { type: "string" }, "dry-run": { type: "boolean" },
    },
  });
  const command = positionals[0];
  if (command !== "copy" && command !== "check") throw new Error("usage: search-split-copy.ts <copy|check> [--url U] [--key-file F] [--state FILE] [--page N] [--put-bytes N] [--dry-run]");
  const url = values.url ?? process.env.APPS_CHAT_MEILI_URL ?? "http://127.0.0.1:7700";
  const keyFile = values["key-file"] ?? process.env.APPS_CHAT_MEILI_KEY_FILE ?? join(homedir(), ".config/meilisearch/master.key");
  const source = meiliFrom(url, keyFile);
  const split = values["split-url"] ? meiliFrom(values["split-url"], values["split-key-file"] ?? keyFile) : source;
  const number = (text: string | undefined, fallback: number, most = Infinity) => {
    const n = text === undefined ? fallback : Number(text);
    if (!Number.isInteger(n) || n < 1 || n > most) throw new Error(`${text} is no whole number from 1 to ${most}`);
    return n;
  };
  const page = number(values.page, DEFAULT_PAGE);
  const putBytes = number(values["put-bytes"], DEFAULT_PUT_BYTES, PAYLOAD_BYTES - 2);
  const print = (line: unknown): void => void process.stdout.write(`${new Date().toISOString()} ${typeof line === "string" ? line : JSON.stringify(line)}\n`);
  if (command === "copy") {
    const state = values.state ?? join(homedir(), ".pi/agent/chat/search/split-copy.json");
    const end = await copySplit({ source, split, state, page, putBytes, dryRun: values["dry-run"], onPage: print });
    print({ end, dryRun: Boolean(values["dry-run"]) });
  } else {
    print(await checkSplit({ source, split, page, putBytes, log: print }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  });
}
