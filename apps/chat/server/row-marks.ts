/**
 * The number of the last row event that changed each job and conversation row, so a page that reconnects with the number of the last
 * row event it took (`?n=`, shared/hello-buckets.ts `markParam`) gets, in each bucket whose digest differs, only the rows changed after
 * it (hello-lists.ts `helloLists`). A bucket holds about 29 jobs and 39 conversations, and until 12-02 a hello sent every row of it: a
 * page that dropped its socket for 120 s on live got 1.13 MB for about 70 changed rows (~/work/d2-return-hello/gap120.jsonl).
 *
 * A row event is a `job`, `job_removed`, `conversation`, `status`, `times` or `hosts` event, numbered in the order the server sends
 * them. A mark may be later than the event that told a page of the change, never earlier, and a mark this file misses only costs a round:
 * the page checks each bucket's digest after the hello and asks for the buckets that still differ whole (`buckets`).
 */
import type { PartialList } from "../web/src/lib/api/shared/hello-buckets.ts";

export class RowMarks {
  /** The number of the last row event. */
  n = 0;
  private readonly changed: Record<PartialList, Map<string, number>> = { jobs: new Map(), conversations: new Map() };
  private readonly removed: Record<PartialList, Map<string, number>> = { jobs: new Map(), conversations: new Map() };

  constructor(readonly boot: string) {}

  /** The number of the next row event. */
  next(): number {
    return ++this.n;
  }

  /** Marks the rows with `ids` in `lists` as changed at row event `n`. */
  mark(lists: readonly PartialList[], ids: readonly string[], n: number): void {
    for (const list of lists) {
      for (const id of ids) {
        this.changed[list].set(id, n);
        this.removed[list].delete(id);
      }
    }
  }

  /** Marks the row `id` of `list` as removed at row event `n`. */
  remove(list: PartialList, id: string, n: number): void {
    this.removed[list].set(id, n);
    this.changed[list].delete(id);
  }

  /** Whether the row `id` of `list` changed after row event `n`. */
  after(list: PartialList, id: string, n: number): boolean {
    return (this.changed[list].get(id) ?? 0) > n;
  }

  /** The ids of `list` removed after row event `n`. */
  removedAfter(list: PartialList, n: number): string[] {
    const out: string[] = [];
    for (const [id, at] of this.removed[list]) if (at > n) out.push(id);
    return out;
  }
}
