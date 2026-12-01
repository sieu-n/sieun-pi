/**
 * The rows of one list that socket events changed since the list was last built, held by id until its next build.
 *
 * The page took each `job` and `conversation` event by building its whole list again, and every view that reads the list drew again
 * after each one. On 11-29 a chat server sent a page 5,721 `job` and 5,889 `conversation` events in the 40 s after a release hand-over,
 * into lists of 5,270 and 5,749 rows: the page fell behind its socket, and a reply posted to the room it had open was still not on its
 * screen 5 s later (~/work/d2-reload-open/summary.md). Here an event costs one map write, and `apply` builds the list once for all of
 * them, with the rows where taking the events one by one would leave them.
 */
type Keyed = { readonly id: string };

export class Burst<T extends Keyed> {
  /** The changed rows the list already holds, which keep their place. */
  private readonly replaced = new Map<string, T>();
  /** The held rows that left. */
  private readonly removed = new Set<string>();
  /** The rows the list does not hold, in the order they came. */
  private readonly added = new Map<string, T>();

  /** `where` is the end of the list a new row goes to: the jobs keep their newest first, the conversations their newest last. */
  constructor(private readonly where: "first" | "last") {}

  get size(): number {
    return this.replaced.size + this.removed.size + this.added.size;
  }

  /** Puts a row in: over the row of its id, or as a new one. `held` is the list's rows by id as of its last build. */
  put(row: T, held: ReadonlyMap<string, T>): void {
    if (held.has(row.id) && !this.removed.has(row.id)) this.replaced.set(row.id, row);
    // A row that left and came back is a new one, which goes to the list's end for new rows as it would one event at a time.
    else this.added.set(row.id, row);
  }

  remove(id: string): void {
    this.added.delete(id);
    this.replaced.delete(id);
    this.removed.add(id);
  }

  /** The row of `id` as the list will hold it after `apply`. */
  row(id: string, held: ReadonlyMap<string, T>): T | undefined {
    return this.added.get(id) ?? (this.removed.has(id) ? undefined : this.replaced.get(id) ?? held.get(id));
  }

  clear(): void {
    this.replaced.clear();
    this.removed.clear();
    this.added.clear();
  }

  /**
   * The list with every row put and removed since the last build, in one pass, and nothing held after it. `byId` is the list's rows by
   * id, which takes the same changes, so it holds the returned list's rows without a build of its own (indexed-list.svelte.ts).
   */
  apply(list: readonly T[], byId?: Map<string, T>): T[] {
    const kept: T[] = [];
    for (const row of list) {
      if (this.removed.has(row.id)) {
        byId?.delete(row.id);
        continue;
      }
      const next = this.replaced.get(row.id);
      if (next) byId?.set(row.id, next);
      kept.push(next ?? row);
    }
    const added = [...this.added.values()];
    for (const row of added) byId?.set(row.id, row);
    this.clear();
    return this.where === "first" ? [...added.reverse(), ...kept] : [...kept, ...added];
  }
}
