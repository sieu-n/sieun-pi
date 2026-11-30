/**
 * The pages the page cache keeps (stores.svelte.ts `PageCache`), also in IndexedDB, so a page load shows the room and the thread of its
 * address at once and reads them again behind. A new release reloads the page when the owner switches away (reload.ts): on 11-20, 197 ms
 * from the box, four such loads from 06:43 to 06:58 KST each waited 204 to 222 ms for the room's items and for the replies of the thread
 * that was open, with nothing on the screen (requests/2026-11-19.jsonl). Every call settles, also where IndexedDB is closed to the page.
 */
import { holdReload, releaseReload } from "./reload.ts";

const DB = "chat.pages";
const STORE = "pages";
/** The shape of a kept page. A release that changes `Item` or a header so that an older page no longer renders raises it, which drops every kept page. */
const SHAPE = 1;

/** One kept page: the cache that holds it, its key there, when it was kept, and the page as the cache shows it. */
export interface KeptPage { cache: string; key: string; at: number; value: unknown }

let opened: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  return (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB, SHAPE);
    request.onupgradeneeded = () => {
      if (request.result.objectStoreNames.contains(STORE)) request.result.deleteObjectStore(STORE);
      request.result.createObjectStore(STORE, { keyPath: ["cache", "key"] });
    };
    request.onsuccess = () => {
      // A newer build's tab raises the shape; this tab lets it, and keeps its pages in memory only from then on.
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("IndexedDB did not open"));
    request.onblocked = () => reject(new Error("IndexedDB is held by an older tab"));
  }));
}

async function run<T>(mode: IDBTransactionMode, ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = ask(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB refused the call"));
  });
}

const isKept = (value: unknown): value is KeptPage => {
  const page = value as Partial<KeptPage> | null;
  return typeof page?.cache === "string" && typeof page.key === "string" && typeof page.at === "number" && page.value !== undefined;
};

/** The kept pages of one cache, read in a transaction of their own. */
const cachePages = (cache: string): Promise<unknown[]> =>
  run<unknown[]>("readonly", store => store.getAll(IDBKeyRange.bound([cache], [cache, []]))).catch(() => []);

/** One write IndexedDB has not taken yet: a page to put, stamped when it was kept, or a key to delete. */
type Write = { cache: string; key: string } & ({ kind: "put"; at: number; value: unknown } | { kind: "drop" });

/**
 * The writes that wait for the transaction in flight to end, by cache and key. A newer write of a key replaces the one that waits, so the
 * page holds each kept page at most twice, the one in flight and the newest, however slowly IndexedDB takes them, and a page a newer one
 * replaced before its turn is never written.
 * Before, each write went out at once in a transaction of its own, and every one IndexedDB had not ended held its whole page: a followed
 * thread's page is kept again on each of the socket's events for it (stores.svelte.ts `keepArrived`), 8,188 writes in an hour of the
 * owner's 11-29 opens replayed on 11-30, and at its end the newest 673 had not ended, 81 to 88 pages of each of seven work threads, with
 * 147 copies of one 141 KB text among them (~/work/p466-mac-memory/pending-pages/pending-puts-hour.txt).
 * test/channel/page-db.test.ts counts the transactions and the values held.
 */
const waiting = new Map<string, Write>();
/** The last transaction asked for: the one in flight, or the one that takes what waits once that one ended. */
let flight: Promise<void> = Promise.resolve();
/** The transaction that takes what waits now, until it starts. */
let next: Promise<void> | undefined;
/** The name the queued writes hold a reload by. */
const QUEUE = "pages";

/**
 * Queues `writes`, each in place of what waits for its key. The promise ends when the transaction that took them did, landed or refused.
 * Everything that waits goes in one transaction, which starts as the one in flight ends, or in the task that asked when none is, with no
 * timer in between. A reload for a newer build is held until nothing waits, since a write started as the page goes away never lands: on
 * 11-23 a reload as his thread reply landed brought back the room without the root's new thread pill, and its open waited a round trip
 * (work/p278-thread-open).
 */
function write(writes: readonly Write[]): Promise<void> {
  for (const one of writes) waiting.set(`${one.cache}\u0000${one.key}`, one);
  if (next) return next;
  holdReload(QUEUE);
  const mine = flight.then(() => {
    next = undefined;
    const batch = [...waiting.values()];
    waiting.clear();
    return writeAll(batch);
  }).catch(() => undefined);
  flight = next = mine;
  // A write asked while this transaction is in flight made a later one the last (`flight`), which lets the reload go at its own end.
  void mine.then(() => void (flight === mine && releaseReload(QUEUE)));
  return mine;
}

/** Puts and deletes `batch` in one transaction. */
async function writeAll(batch: readonly Write[]): Promise<void> {
  if (!batch.length) return;
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    for (const one of batch) {
      const { cache, key } = one;
      // A value the browser can not copy fails its own put, and the others of the batch still go.
      try {
        if (one.kind === "put") store.put({ cache, key, at: one.at, value: one.value } satisfies KeptPage);
        else store.delete([cache, key]);
      } catch { /* this record stays as it was */ }
    }
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("IndexedDB refused the call"));
  });
}

export const pageDb = {
  /**
   * Every kept page of `caches`, the oldest first. Each cache is read in its own transaction, so the browser takes each one's records in a
   * task of its own: on 11-25 one read of all 652 records (2.6 MB of hello buckets, 2.1 MB of panels, 0.7 MB of timelines) took 36 to
   * 45 ms of a reload's first task at CPU rate 1 and 159 ms at rate 4 (~/work/p300-channel-open/trace-summary.md).
   */
  all: (caches: readonly string[]): Promise<KeptPage[]> =>
    Promise.all(caches.map(cachePages)).then(lists => lists.flat().filter(isKept).sort((a, b) => a.at - b.at)),
  /** Keeps `value` as the page of `key`; only the newest value of a key waits for IndexedDB (`waiting`). */
  put: (cache: string, key: string, value: unknown): Promise<void> => write([{ kind: "put", cache, key, at: Date.now(), value }]),
  /** Keeps several pages of one cache, through the same queue, so a drop or put of one of their keys asked before or after lands in its order. */
  putMany: (cache: string, pages: readonly { key: string; value: unknown }[]): Promise<void> => {
    const at = Date.now();
    return write(pages.map(({ key, value }): Write => ({ kind: "put", cache, key, at, value })));
  },
  /** Deletes the page of `key`; a put of that key that still waits never goes out, and a put asked after this one writes. */
  drop: (cache: string, key: string): Promise<void> => write([{ kind: "drop", cache, key }]),
};
