/**
 * What a reconnecting page already holds of the hello's big lists, so the server sends only what changed. On 11-22 the hello held 1.6 MB
 * of JSON (jobs 959 KB, conversations 609 KB) and reached the owner's page about 1 s after each socket open at a 200 ms round trip
 * (~/work/p209-wake/after2), and every apps/chat release reopens every page's socket.
 *
 * Many jobs and conversations of a thread share one time: a running job's `updatedAt` is its thread's time, and an idle one keeps the
 * thread's time when it last changed (server/threads.ts `jobTime`). The hello therefore carries each thread's newest job time once in
 * `times`, and an item with that time goes as its `Timed` form, with the time's key replaced by `"@t": 1` in its place.
 *
 * Each list splits by id into `HELLO_BUCKETS` buckets. A bucket's digest is FNV-1a over the hashes of its timed items' JSON in id order,
 * each hash FNV-1a over one item's JSON (`bucketDigest`). The page sends the digests of the timed items of its last hello when it opens
 * the socket (live.svelte.ts), and the hello carries the items of each bucket whose digest differs, with their bucket numbers in
 * `partial`; the page swaps those buckets and puts each thread's time back. Equal digests mean equal timed items, so the lists equal a
 * whole hello's.
 */

/** The lists a hello may send in part; `agents` and the sidebar always go whole. */
export const PARTIAL_LISTS = ["jobs", "conversations"] as const;
export type PartialList = typeof PARTIAL_LISTS[number];

/** 256 buckets of 8 hex digits are 2 KB per list in the socket's URL; on 11-22 a bucket held about 7 jobs. */
export const HELLO_BUCKETS = 256;

type Keyed = { readonly id: string };
/** An item without its time when its time is its thread's (`"@t": 1`). */
export type Timed<T> = T | (Omit<T, "updatedAt" | "lastActivityAt"> & { "@t": 1 });
/** Each thread's time, by thread id. */
export type ThreadTimes = Record<string, number>;

export const TIME_FIELD: Record<PartialList, "updatedAt" | "lastActivityAt"> = { jobs: "updatedAt", conversations: "lastActivityAt" };
/** The thread of a job (`thread`) or of a conversation, whose id is the thread's or `<thread>:<conversation>`. */
export const threadOf = (item: Keyed & { thread?: string }): string => item.thread ?? item.id.split(":")[0]!;

/** Each thread's newest job time, which its running jobs carry. */
export function threadTimes(jobs: readonly (Keyed & { thread: string; updatedAt: number })[]): ThreadTimes {
  const times: ThreadTimes = {};
  for (const job of jobs) times[job.thread] = Math.max(times[job.thread] ?? 0, job.updatedAt);
  return times;
}

/** `item` with its key `from` renamed `to` and set to `value`, in the same place among its keys. */
function swapKey(item: Record<string, unknown>, from: string, to: string, value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key in item) out[key === from ? to : key] = key === from ? value : item[key];
  return out;
}

/**
 * The list's items in their `Timed` form. The mark takes the time's place among the item's keys, and `untimed` puts the time back there,
 * so an item whose time stops being its thread's has the JSON the server sends of it. A page names digests of the lists it holds
 * (hello-keep.ts `heldNow`), and with the time put back last an item that left its thread's time differed from the server's in its key
 * order alone: each run of a thread's job made the next hello send again the buckets of all its idle jobs.
 */
export function timed<T extends Keyed>(list: PartialList, items: readonly T[], times: ThreadTimes): Timed<T>[] {
  const field = TIME_FIELD[list];
  return items.map(item => {
    const time = (item as Record<string, unknown>)[field];
    if (time === undefined || times[threadOf(item)] !== time) return item;
    return swapKey(item as Record<string, unknown>, field, "@t", 1) as Timed<T>;
  });
}

/** The items with each thread's time put back, where the `"@t"` mark stands. */
export function untimed<T extends Keyed>(list: PartialList, items: readonly Timed<T>[], times: ThreadTimes): T[] {
  const field = TIME_FIELD[list];
  return items.map(item => {
    if (!("@t" in item)) return item as T;
    return swapKey(item as Record<string, unknown>, "@t", field, times[threadOf(item)] ?? 0) as unknown as T;
  });
}

const FNV_START = 0x811c9dc5;

/** FNV-1a over `text`, from `hash`. */
function fnvOnto(hash: number, text: string): number {
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash;
}

const fnv = (text: string): number => fnvOnto(FNV_START, text) >>> 0;

export const bucketOf = (id: string): number => fnv(id) % HELLO_BUCKETS;

const byId = (a: Keyed, b: Keyed): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The items of each bucket, in list order. */
export function byBucket<T extends Keyed>(items: readonly T[]): T[][] {
  const groups: T[][] = Array.from({ length: HELLO_BUCKETS }, () => []);
  for (const item of items) groups[bucketOf(item.id)]!.push(item);
  return groups;
}

/**
 * 8 hex digits: FNV-1a over the 4 bytes of each row's hash, lowest first, in the rows' id order. A row's hash is `fnv` of its JSON, which
 * holds its id.
 */
function joinHashes(hashes: readonly number[]): string {
  let hash = FNV_START;
  for (const row of hashes) {
    for (let shift = 0; shift < 32; shift += 8) hash = Math.imul(hash ^ ((row >>> shift) & 0xff), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** One bucket's digest as 8 hex digits from its items' JSON in id order, for a caller that holds each item's JSON (server/hello-lists.ts). */
export const digestOfJson = (json: readonly string[]): string => joinHashes(json.map(fnv));

/**
 * Each digested item's row hash by the item. A list's rows are never changed in place (indexed-list.svelte.ts puts a changed row's new
 * object in its place), so an item's hash stays its hash while the item lives, and the map keeps 4 bytes of it, not its JSON. Until 12-02 a
 * digest stringified every item of its bucket and joined their JSON: a page that nobody touched stringified about 12,400 of 17,000 rows at
 * each 30 s keep of its lists (stores.svelte.ts `keepHeld`), 10.7 M characters a minute, and joined 14.5 MB a minute in WebKit
 * (~/work/p466-mac-memory/webkit/ahead/alloc).
 */
const hashOf = new WeakMap<Keyed, number>();

function itemHash(item: Keyed): number {
  let hash = hashOf.get(item);
  if (hash === undefined) hashOf.set(item, (hash = fnv(JSON.stringify(item))));
  return hash;
}

/** One bucket's digest as 8 hex digits, from its items' row hashes in id order. */
export function bucketDigest(items: readonly Keyed[]): string {
  return joinHashes([...items].sort(byId).map(itemHash));
}

/** Each bucket's digest as 8 hex digits, all in one string. */
export function digests(items: readonly Keyed[]): string {
  return byBucket(items).map(bucketDigest).join("");
}

/** The buckets whose digest differs from the page's, or null when the page's string is not a set of digests, which gets the whole list. */
export function changedBuckets(held: string, now: string): Set<number> | null {
  if (held.length !== HELLO_BUCKETS * 8 || !/^[0-9a-f]+$/.test(held)) return null;
  const changed = new Set<number>();
  for (let bucket = 0; bucket < HELLO_BUCKETS; bucket++) {
    if (held.slice(bucket * 8, bucket * 8 + 8) !== now.slice(bucket * 8, bucket * 8 + 8)) changed.add(bucket);
  }
  return changed;
}

/**
 * A page's mark of the row events it took: the server's boot (`EventsSent.boot`) and the `n` of the last `job`, `job_removed`,
 * `conversation`, `status`, `times` or `hosts` event its socket brought after its hello, or the hello's own `n`. A socket open names it
 * as `?n=<boot>.<n>`, and the hello then carries, in each bucket whose digest differs, only the rows an event changed after it
 * (server/row-marks.ts), where it carried every row of the bucket. On 12-02 a node page that dropped its socket for 120 s on live got
 * 31 jobs and 38 conversations buckets, 1.13 MB, for about 70 rows that changed (~/work/d2-return-hello/gap120.jsonl).
 */
export const markParam = (boot: string, n: number): string => `${boot}.${n}`;

/** The `n` of a page's `?n=` when it names this server's `boot` and no event this server has not sent, else undefined. */
export function parseMark(value: string | null, boot: string, latest: number): number | undefined {
  if (!value) return undefined;
  const dot = value.lastIndexOf(".");
  if (value.slice(0, dot) !== boot) return undefined;
  const n = Number(value.slice(dot + 1));
  return Number.isInteger(n) && n >= 0 && n <= latest ? n : undefined;
}

/**
 * The held timed list after a hello: the items of the `whole` buckets swapped for the hello's, and in each `rows` bucket the hello's
 * items in place of the held ones with their ids, the `gone` ids dropped and every other held item put in its `Timed` form under the
 * hello's `times`, so the bucket's digest is the server's when the page held what the server held. Held items are timed under
 * `heldTimes`; new items go at the end.
 */
export function mergeHello<T extends Keyed>(
  list: PartialList, held: readonly Timed<T>[], heldTimes: ThreadTimes, items: readonly Timed<T>[], times: ThreadTimes,
  whole: readonly number[], rows: readonly number[], gone: readonly string[],
): Timed<T>[] {
  const swapped = new Set(whole);
  const patched = new Set(rows);
  const dropped = new Set(gone);
  const fresh = new Map(items.map(item => [item.id, item]));
  const out: Timed<T>[] = [];
  for (const item of held) {
    const bucket = bucketOf(item.id);
    const next = fresh.get(item.id);
    if (next !== undefined) {
      out.push(next);
      fresh.delete(item.id);
    } else if (patched.has(bucket)) {
      if (!dropped.has(item.id)) out.push(timed(list, untimed(list, [item], heldTimes), times)[0]!);
    } else if (!swapped.has(bucket)) out.push(item);
  }
  return [...out, ...fresh.values()];
}

/** The held list with the items of `buckets` swapped for `items`: replaced ones keep their place, new ones go at the end. */
export function mergeBuckets<T extends Keyed>(held: readonly T[], buckets: readonly number[], items: readonly T[]): T[] {
  const swapped = new Set(buckets);
  const fresh = new Map(items.map(item => [item.id, item]));
  const out: T[] = [];
  for (const item of held) {
    if (!swapped.has(bucketOf(item.id))) out.push(item);
    else if (fresh.has(item.id)) {
      out.push(fresh.get(item.id)!);
      fresh.delete(item.id);
    }
  }
  return [...out, ...fresh.values()];
}
