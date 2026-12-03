/**
 * The hello's timed lists as the page holds them between socket opens and page loads (shared/hello-buckets.ts), kept in IndexedDB one
 * bucket per record, each with its digest.
 *
 * The page used to put both whole lists in one record, and to digest both whole lists, inside the hello's own task. In traces of the
 * #1124-cost-management open on 11-25 (~/work/p300-channel-open/trace-summary.md) that put cost 49 to 54 ms and the digests 29 to 33 ms
 * of a 157 to 172 ms hello task on a reload, and 234 ms and 125 ms of 1,111 ms at CPU rate 4. A put of the 2.5 MB lists alone took 36 to
 * 50 ms at CPU rate 1 and 237 to 250 ms at rate 4 (bench.mjs there). Now a hello only marks the buckets it changed. Their digests and
 * records are made later, in slices of idle time, and a page load reads each bucket's digest back instead of digesting the lists again.
 */
import { pageDb, type KeptPage } from "./page-db.ts";
import { holdReload, releaseReload } from "./reload.ts";
import { withoutLinks } from "./shared/host-links.ts";
import type { AgentSummary, Sidebar } from "./types.ts";
import {
  bucketDigest, bucketOf, byBucket, HELLO_BUCKETS, PARTIAL_LISTS, threadOf, threadTimes, timed, type PartialList, type ThreadTimes, type Timed,
} from "./shared/hello-buckets.ts";

type Keyed = { readonly id: string };

/** The page-db.ts cache of the kept buckets; a record's key is `<list>/<bucket>`. */
export const HELLO_BUCKET_CACHE = "hello-bucket";
/** The one record that held both whole lists before, under cache and key `hello`, which a page load drops. */
export const OLD_RECORD = "hello";

/** One kept bucket: its items in list order and its digest. */
interface KeptBucket { items: Keyed[]; digest: string }

/** One list as the page holds it, with each bucket's digest, worked out only when something asks for it. */
export class HeldList<T extends Keyed> {
  private grouped: T[][] | undefined;
  private readonly digest: (string | undefined)[];

  constructor(readonly items: readonly T[], digest?: readonly (string | undefined)[]) {
    this.digest = digest ? [...digest] : Array.from({ length: HELLO_BUCKETS }, () => undefined);
  }

  /** The list a hello leaves: `items`, whose buckets outside `changed` hold what this list held, so their digests carry over. */
  next(items: readonly T[], changed: readonly number[]): HeldList<T> {
    const digest = [...this.digest];
    for (const bucket of changed) digest[bucket] = undefined;
    return new HeldList(items, digest);
  }

  bucket(bucket: number): T[] {
    return (this.grouped ??= byBucket(this.items))[bucket]!;
  }

  digestOf(bucket: number): string {
    return (this.digest[bucket] ??= bucketDigest(this.bucket(bucket)));
  }

  /** Every bucket's digest in one string, as the socket's URL names them (shared/hello-buckets.ts `digests`). */
  held(): string {
    let out = "";
    for (let bucket = 0; bucket < HELLO_BUCKETS; bucket++) out += this.digestOf(bucket);
    return out;
  }
}

/** The lists of a hello in their timed form, with the thread times it sent. */
export type HelloHeld<J extends Keyed, C extends Keyed> = { jobs: HeldList<Timed<J>>; conversations: HeldList<Timed<C>>; times: ThreadTimes };

/**
 * The lists the page holds now, in their timed form under the times its jobs give, as a socket open names them. Digesting both whole
 * lists took 83 to 131 ms on 12-01 (6,732 jobs, 7,282 conversations, us-metal02 at load 57; ~/work/p486-hello/bench.mts), so a bucket
 * keeps the digest `last` holds while none of its rows changed since: no event named one of its ids (`touched`), and the time of none of
 * its rows' threads moved. Its timed items then equal the ones `last` digested.
 */
export function heldNow<J extends Keyed & { thread: string; updatedAt: number }, C extends Keyed>(
  last: HelloHeld<J, C> | undefined, touched: ReadonlySet<string>, jobs: readonly J[], conversations: readonly C[],
): HelloHeld<J, C> {
  const times = threadTimes(jobs);
  const dirty = new Set<number>();
  if (last) {
    for (const id of touched) dirty.add(bucketOf(id));
    const moved = new Set<string>();
    for (const thread of new Set([...Object.keys(times), ...Object.keys(last.times)])) if (times[thread] !== last.times[thread]) moved.add(thread);
    if (moved.size) for (const list of [jobs, conversations] as const) for (const row of list) if (moved.has(threadOf(row))) dirty.add(bucketOf(row.id));
  }
  const carried = (list: HeldList<Keyed> | undefined) =>
    last && list ? Array.from({ length: HELLO_BUCKETS }, (_, bucket) => (dirty.has(bucket) ? undefined : list.digestOf(bucket))) : undefined;
  return {
    // A hello's items carry no box link (shared/host-links.ts `withoutLinks`), so neither do the items the page names.
    jobs: new HeldList(timed("jobs", jobs.map(withoutLinks), times), carried(last?.jobs)),
    conversations: new HeldList(timed("conversations", conversations, times), carried(last?.conversations)),
    times,
  };
}

/**
 * The buckets IndexedDB must take after a hello merged into lists the page built from events: those the hello `changed`, and those whose
 * digest differs between what IndexedDB holds (`stored`) and the new lists.
 */
export function bucketsDiffering(stored: HeldList<Keyed>, next: HeldList<Keyed>, changed: readonly number[]): number[] {
  const out = new Set(changed);
  for (let bucket = 0; bucket < HELLO_BUCKETS; bucket++) if (!out.has(bucket) && stored.digestOf(bucket) !== next.digestOf(bucket)) out.add(bucket);
  return [...out];
}

const isBucket = (value: unknown): value is KeptBucket => {
  const kept = value as Partial<KeptBucket> | null;
  return Array.isArray(kept?.items) && typeof kept.digest === "string" && kept.digest.length === 8;
};

/** The lists the last page load kept, each only when all its buckets are there, or undefined. */
export function keptLists(pages: readonly KeptPage[]): Record<PartialList, HeldList<Keyed>> | undefined {
  if (pages.some(page => page.cache === OLD_RECORD && page.key === OLD_RECORD)) void pageDb.drop(OLD_RECORD, OLD_RECORD);
  const buckets = new Map<string, KeptBucket>();
  for (const page of pages) if (page.cache === HELLO_BUCKET_CACHE && isBucket(page.value)) buckets.set(page.key, page.value);
  const lists: Partial<Record<PartialList, HeldList<Keyed>>> = {};
  for (const list of PARTIAL_LISTS) {
    const items: Keyed[] = [];
    const digest: string[] = [];
    for (let bucket = 0; bucket < HELLO_BUCKETS; bucket++) {
      const kept = buckets.get(`${list}/${bucket}`);
      if (!kept) return undefined;
      items.push(...kept.items);
      digest.push(kept.digest);
    }
    lists[list] = new HeldList(items, digest);
  }
  return lists as Record<PartialList, HeldList<Keyed>>;
}

/**
 * The digest time one slice spends before its put, whose structured clone takes about as long again. The slice's task stays well under
 * the 50 ms a browser counts as a long task: at CPU rate 4 the 512 buckets of 2,716 jobs and 3,006 conversations took 125 ms to digest and
 * 237 to 250 ms to put on 11-25, under 1 ms a bucket.
 */
const DIGEST_MS = 4;
const HOLD = "hello-buckets";
/** The buckets not kept yet, by record key, each with the list it comes from; a later hello's list replaces an earlier one's. */
const pending = new Map<string, { list: HeldList<Keyed>; bucket: number }>();
let scheduled = false;

const idle = (run: () => void): void => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(run);
  else setTimeout(run, 0);
};

/** Keeps the `changed` buckets of `list`, every bucket when undefined, in later slices of idle time. A reload waits until they land. */
export function keepBuckets(name: PartialList, list: HeldList<Keyed>, changed: readonly number[] | undefined): void {
  const buckets = changed ?? Array.from({ length: HELLO_BUCKETS }, (_, bucket) => bucket);
  for (const bucket of buckets) pending.set(`${name}/${bucket}`, { list, bucket });
  schedule();
}

function schedule(): void {
  if (scheduled || (!pending.size && !pendingMark)) return;
  scheduled = true;
  holdReload(HOLD);
  idle(slice);
}

function slice(): void {
  scheduled = false;
  const started = performance.now();
  const pages: { key: string; value: KeptBucket }[] = [];
  for (const [key, { list, bucket }] of pending) {
    pending.delete(key);
    pages.push({ key, value: { items: list.bucket(bucket), digest: list.digestOf(bucket) } });
    if (performance.now() - started >= DIGEST_MS) break;
  }
  void (pages.length ? pageDb.putMany(HELLO_BUCKET_CACHE, pages) : Promise.resolve()).finally(() => {
    if (pending.size) schedule();
    else if (!scheduled) {
      putMark();
      releaseReload(HOLD);
    }
  });
}

/**
 * The page's mark of the last row event its kept lists hold (shared/hello-buckets.ts `markParam`), with the thread times their items are
 * timed under, so a page load names `?n=` and its hello carries only the rows changed since in each bucket that differs, as a reconnect's
 * does. Until 12-03 a load named no mark and got each such bucket whole: 183 to 602 KB on 3 reloads of a box page (journal 03:41 to 03:46Z).
 */
export interface KeptMark {
  boot: string; n: number; times: ThreadTimes;
  /**
   * The sidebar and the agents as the page held them at the keep, which a load names as `sd` and `ae` beside its times (`te`), so its
   * hello leaves out what is the same (shared/hello-parts.ts). Until 12-03 a load named none and got all three, about 52 KB of each box
   * reload's 52 to 61 KB.
   */
  sidebar?: Sidebar; agents?: AgentSummary[];
}
const MARK_KEY = "mark";
let pendingMark: KeptMark | undefined;

/**
 * Keeps `mark` once every bucket a keep put before it landed, so a kept mark is never newer than a kept bucket. A load that finds an older
 * mark gets rows changed since it, more than it needs, and a bucket whose digest still differs after them is asked for whole.
 * The mark goes in idle time too, also when no bucket waits: page-db.ts starts a put in the task that asks, and from 7eb2f49fb to the
 * spec run of 12-03 a reload whose hello changed no bucket put the mark, with its sidebar and agents since a7b6525ff, in the hello's task
 * (test/channel/hello-keep.spec.ts).
 */
export function keepMark(mark: KeptMark): void {
  pendingMark = mark;
  schedule();
}

function putMark(): void {
  const mark = pendingMark;
  pendingMark = undefined;
  if (mark) void pageDb.putMany(HELLO_BUCKET_CACHE, [{ key: MARK_KEY, value: mark }]);
}

/** The mark the last page load kept with its lists, or undefined. */
export function keptMark(pages: readonly KeptPage[]): KeptMark | undefined {
  const value = pages.find(page => page.cache === HELLO_BUCKET_CACHE && page.key === MARK_KEY)?.value as Partial<KeptMark> | undefined;
  if (typeof value?.boot !== "string" || !Number.isInteger(value.n) || typeof value.times !== "object" || value.times === null) return undefined;
  const parts = value.sidebar && typeof value.sidebar === "object" && Array.isArray(value.agents) ? { sidebar: value.sidebar, agents: value.agents } : {};
  return { boot: value.boot, n: value.n!, times: value.times, ...parts };
}
