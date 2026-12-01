import type { Burst } from "./list-burst.ts";

/**
 * A list of rows that socket events change, with its rows by id. The rows are raw state, replaced whole on each change, as every view
 * that reads the list expects. The rows by id are one Map for the page's life, which takes each change by its ids alone.
 *
 * Until 12-01 the page built that Map from the whole list after every change (`new Map(list.map(...))`). On 12-01 a page of live :5184
 * that nobody touched built 105 to 110 Maps of 6,770 rows a minute, one for nearly every `job`, `conversation`, `times` and `status`
 * event, each a block of 655,560 bytes in WebKit: about 100 MB a minute for its collector (~/work/p466-mac-memory/webkit, run
 * p466wk-e2). test/channel/list-index.spec.ts fails when such events build a Map of 1,000 rows again.
 *
 * Each method changes the rows and the Map in one synchronous step, so no reader sees one ahead of the other.
 */
export class IndexedList<T extends { readonly id: string }> {
  #rows = $state.raw<T[]>([]);
  readonly #byId = new Map<string, T>();

  get rows(): T[] {
    return this.#rows;
  }

  /** The rows by id. A read of it reads `rows` first, so what looks a row up here runs again when the list changes. */
  get byId(): ReadonlyMap<string, T> {
    void this.#rows;
    return this.#byId;
  }

  /** Takes a whole list, as a hello brings it, and fills the Map from it. */
  set(list: T[]): void {
    this.#byId.clear();
    for (const row of list) this.#byId.set(row.id, row);
    this.#rows = list;
  }

  /** Puts the burst's rows on the list in one pass (list-burst.ts) and on the Map by their ids. */
  apply(burst: Burst<T>): void {
    this.#rows = burst.apply(this.#rows, this.#byId);
  }

  /** Puts `next` where `row` is, which has its id. */
  swap(row: T, next: T): void {
    this.#byId.set(next.id, next);
    this.#rows = this.#rows.map((held) => (held === row ? next : held));
  }
}
