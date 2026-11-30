/**
 * How a page cache keeps its pages in IndexedDB (stores.svelte.ts `PageCache`, page-db.ts): each page whole in one record, and after
 * that only what changed. A page that is the same as the one IndexedDB holds is not written, and a page whose items changed or grew at
 * its end is written as one small record per changed item, a patch, beside the whole page, and one more for what it holds beside its
 * items when that changed, such as a room's header, whose read mark moves with each post he sees. A page load folds the patches back in.
 *
 * Until 11-30 every `remember` wrote the whole page. A followed room's page is kept again on each of the socket's events for it
 * (`keepArrived`), so in 10 minutes left on #sw-factory-build on 11-30 the page wrote 1.90 MB a minute in 71 puts a minute, all of it
 * timeline pages: 288 KB a minute was a page with the same content as before, and the rest a page of 14 to 40 items written because one
 * of them changed, one job's 31 KB page 381 times. WebKit's storage on disk grew by what was written, 21 to 39 MB in those 10 minutes
 * (~/work/p466-mac-memory/p466-fix-kept-answers/report.md, run p466-idb-before).
 *
 * One record per item would write the least, but a load reads every record before the first view mounts: in WebKit 143 pages of 22
 * items took 41 ms to read as 143 records and 106 ms as 3,289 (the same report, run p466ka-shape). So the page stays one record, and
 * once half its items have a patch it is written whole again, which keeps a load's read at the pages and a few patches.
 */
import type { KeptPage } from "./page-db.ts";

type Listed = { readonly id: string };
/** A page a store keeps: its items in order, and whatever else it shows. */
export type Paged = { readonly items: readonly Listed[] };

/** The page-db.ts cache that holds the patches of the pages of cache `name`. */
export const patchCache = (name: string): string => `${name}.patch`;
const patchKey = (page: string, item: string): string => `${page}\u0000${item}`;

/**
 * One change to a page, as its record holds it: the page's key, the `gen` of the whole page it changes, its turn among the patches, and
 * the changed item, or `rest`, everything the page holds beside its items.
 */
export type Patch = { page: string; gen: string; seq: number } & ({ item: Listed } | { rest: Record<string, unknown> });
/** The key of the patch that holds the rest of a page; no item has an empty id. */
const REST = "";

/**
 * What IndexedDB holds of one page: the `gen` of its whole record, everything but its items as JSON, each item as last written, by
 * reference, their order, and which of them have a patch (`REST` for the rest). The items are the ones the cache's page holds unless they
 * changed since, so this keeps no second copy of a page.
 */
export interface Written {
  readonly gen: string; readonly rest: string; readonly items: ReadonlyMap<string, Listed>; readonly order: readonly string[];
  readonly patched: ReadonlySet<string>; readonly seq: number;
}

/** What one save writes: the whole page under a new `gen`, or a patch for each item that changed. */
export type PageWrite<Page> =
  | { kind: "whole"; value: Page & { gen: string }; written: Written }
  | { kind: "patches"; patches: Patch[]; written: Written };

const restOf = (page: Paged): string => JSON.stringify({ ...page, items: undefined, gen: undefined });
const itemsPatched = (patched: ReadonlySet<string>): number => patched.size - (patched.has(REST) ? 1 : 0);
const sameItem = (a: Listed, b: Listed): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * What to write so IndexedDB holds `page`, given what it holds (`written`), or undefined when it holds it already. Patches can say that
 * an item changed, that items came at the end, and that the rest of the page changed. Anything else is written whole: an item gone,
 * another order, and a page half of whose items have a patch by now.
 */
export function pageWrite<Page extends Paged>(key: string, written: Written | undefined, page: Page, gen: () => string): PageWrite<Page> | undefined {
  const whole = (): PageWrite<Page> => {
    const mark = gen();
    return {
      kind: "whole", value: { ...page, gen: mark },
      written: { gen: mark, rest: restOf(page), items: new Map(page.items.map(item => [item.id, item])), order: page.items.map(item => item.id), patched: new Set(), seq: 0 },
    };
  };
  if (!written) return whole();
  const rest = restOf(page);
  const order = page.items.map(item => item.id);
  if (order.length < written.order.length || written.order.some((id, at) => order[at] !== id)) return whole();
  const changed = page.items.filter((item) => {
    const old = written.items.get(item.id);
    return !old || !sameItem(old, item);
  });
  const restChanged = rest !== written.rest;
  if (!changed.length && !restChanged) return undefined;
  const patched = new Set([...written.patched, ...changed.map(item => item.id), ...(restChanged ? [REST] : [])]);
  if (itemsPatched(patched) * 2 > page.items.length) return whole();
  const items = new Map(written.items);
  let seq = written.seq;
  const patches: Patch[] = restChanged ? [{ page: key, gen: written.gen, seq: (seq += 1), rest: JSON.parse(rest) as Record<string, unknown> }] : [];
  for (const item of changed) {
    items.set(item.id, item);
    patches.push({ page: key, gen: written.gen, seq: (seq += 1), item });
  }
  return { kind: "patches", patches, written: { gen: written.gen, rest, items, order, patched, seq } };
}

const isPatch = (value: unknown): value is Patch => {
  const patch = value as Partial<Patch> | null;
  if (typeof patch?.page !== "string" || typeof patch.gen !== "string" || typeof patch.seq !== "number") return false;
  return "item" in patch ? typeof patch.item?.id === "string" : typeof (patch as { rest?: unknown }).rest === "object" && (patch as { rest?: unknown }).rest !== null;
};

/** A page a load brings back: as its view showed it last, when it was last written, and what IndexedDB holds of it. */
export interface Folded<Page> { key: string; at: number; value: Page; written: Written | undefined }

/**
 * The pages of the records `pages` with their patches folded in, the one written longest ago first, and the keys of the patch records
 * that belong to no page. A patch belongs to the whole page of its `gen` and is no older than it: a page written whole again, by this
 * build or by an older one that knows no patches, leaves the patches of the page before it behind. A page from a build before patches
 * has no `gen` and comes back as it is.
 */
export function foldPatches<Page extends Paged>(pages: readonly KeptPage[], patches: readonly KeptPage[]): { pages: Folded<Page>[]; stale: string[] } {
  const byPage = new Map<string, KeptPage[]>();
  const stale: string[] = [];
  for (const record of patches) {
    if (!isPatch(record.value)) stale.push(record.key);
    else byPage.set(record.value.page, [...(byPage.get(record.value.page) ?? []), record]);
  }
  const folded = pages.map((record): Folded<Page> => {
    const { gen, ...value } = record.value as Page & { gen?: string };
    const mine = byPage.get(record.key) ?? [];
    byPage.delete(record.key);
    const fits = mine.filter(patch => gen !== undefined && (patch.value as Patch).gen === gen && patch.at >= record.at);
    stale.push(...mine.filter(patch => !fits.includes(patch)).map(patch => patch.key));
    const page = value as unknown as Page;
    if (gen === undefined || !Array.isArray(page.items)) return { key: record.key, at: record.at, value: page, written: undefined };
    const items = [...page.items];
    const place = new Map(items.map((item, at) => [item.id, at]));
    const applied = fits.map(patch => patch.value as Patch).sort((a, b) => a.seq - b.seq);
    let rest: Record<string, unknown> | undefined;
    for (const patch of applied) {
      if ("rest" in patch) {
        rest = patch.rest;
        continue;
      }
      const at = place.get(patch.item.id);
      if (at === undefined) place.set(patch.item.id, items.push(patch.item) - 1);
      else items[at] = patch.item;
    }
    const whole = applied.length ? ({ ...(rest ?? page), items } as unknown as Page) : page;
    return {
      key: record.key, at: Math.max(record.at, ...fits.map(patch => patch.at)), value: whole,
      written: {
        gen, rest: restOf(whole), items: new Map(items.map(item => [item.id, item])), order: items.map(item => item.id),
        patched: new Set(applied.map(patch => ("rest" in patch ? REST : patch.item.id))), seq: applied.at(-1)?.seq ?? 0,
      },
    };
  });
  for (const left of byPage.values()) stale.push(...left.map(patch => patch.key));
  return { pages: folded.sort((a, b) => a.at - b.at), stale };
}

/** The writes of page-db.ts a store uses. */
export interface PageWrites { put(cache: string, key: string, value: unknown): unknown; drop(cache: string, key: string): unknown }

let marks = 0;
/** A `gen` no other whole write of this or another tab has. */
const newGen = (): string => `${Date.now().toString(36)}.${(marks += 1)}.${Math.random().toString(36).slice(2, 8)}`;

/** The pages of one cache in IndexedDB. It writes a page only when it differs from what IndexedDB holds, and then only what differs. */
export class PageStore<Page extends Paged> {
  private readonly written = new Map<string, Written>();

  constructor(readonly name: string, private readonly db: PageWrites, private readonly gen: () => string = newGen) {}

  /** The pages the last page load kept among `records`, the one written longest ago first; a patch that belongs to none is dropped. */
  restore(records: readonly KeptPage[]): { key: string; value: Page }[] {
    const patches = patchCache(this.name);
    const { pages, stale } = foldPatches<Page>(records.filter(record => record.cache === this.name), records.filter(record => record.cache === patches));
    for (const key of stale) void this.db.drop(patches, key);
    for (const page of pages) {
      if (page.written) this.written.set(page.key, page.written);
      else this.written.delete(page.key);
    }
    return pages.map(({ key, value }) => ({ key, value }));
  }

  /** Keeps `page` under `key`: nothing when IndexedDB holds it, a patch per changed item, or the whole page, whose patches then go. */
  save(key: string, page: Page): void {
    const held = this.written.get(key);
    const write = pageWrite(key, held, page, this.gen);
    if (!write) return;
    this.written.set(key, write.written);
    if (write.kind === "patches") {
      for (const patch of write.patches) void this.db.put(patchCache(this.name), patchKey(key, "rest" in patch ? REST : patch.item.id), patch);
      return;
    }
    void this.db.put(this.name, key, write.value);
    this.dropPatches(key, held);
  }

  /** Drops the page of `key` with its patches. */
  forget(key: string): void {
    void this.db.drop(this.name, key);
    this.dropPatches(key, this.written.get(key));
    this.written.delete(key);
  }

  private dropPatches(key: string, held: Written | undefined): void {
    for (const item of held?.patched ?? []) void this.db.drop(patchCache(this.name), patchKey(key, item));
  }
}
