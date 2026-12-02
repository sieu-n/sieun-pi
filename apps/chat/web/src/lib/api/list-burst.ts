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

  /**
   * Each row the next `apply` changes, as [the row the list holds, the row it will hold], in this order: each held row that left, with
   * none after it; each held row put in place; each new row in the order it came, with none before it. A held row that left and came back
   * is told as both, since it moves to the list's end for new rows. A row that was never held and left is not told. Read it before `apply`.
   */
  changes(held: ReadonlyMap<string, T>): [T | undefined, T | undefined][] {
    const out: [T | undefined, T | undefined][] = [];
    for (const id of this.removed) {
      const row = held.get(id);
      if (row) out.push([row, undefined]);
    }
    for (const [id, row] of this.replaced) out.push([held.get(id), row]);
    for (const row of this.added.values()) out.push([undefined, row]);
    return out;
  }

  clear(): void {
    this.replaced.clear();
    this.removed.clear();
    this.added.clear();
  }

  /**
   * The list with every row put and removed since the last build, in one pass, and nothing held after it. `byId` is the list's rows by
   * id, which takes the same changes, so it holds the returned list's rows without a build of its own (indexed-list.svelte.ts).
   *
   * The rows go into one array made at the length the list can reach. Until 12-02 they were pushed onto an empty array and then spread
   * into the result, so each build cost the engine a block at every step of the pushed array's growth and one more for the spread. A
   * page of live :5184 that nobody touched built a list that way 37 times a minute, at 5,566 jobs and 7,880 conversations
   * (~/work/p466-mac-memory/webkit, run p466wk-push). test/server/list-burst.test.ts and test/channel/list-index.spec.ts fail on an
   * array grown by push.
   */
  apply(list: readonly T[], byId?: Map<string, T>): T[] {
    const added = [...this.added.values()];
    const out = new Array<T>(list.length + added.length);
    // New rows of a newest-first list go before the held ones, the last that came first.
    const front = this.where === "first" ? added.length : 0;
    for (let at = 0; at < front; at++) out[at] = added[front - 1 - at]!;
    let at = front;
    for (const row of list) {
      if (this.removed.has(row.id)) {
        byId?.delete(row.id);
        continue;
      }
      const next = this.replaced.get(row.id);
      if (next) byId?.set(row.id, next);
      out[at++] = next ?? row;
    }
    if (!front) for (const row of added) out[at++] = row;
    for (const row of added) byId?.set(row.id, row);
    // Rows that left make the list shorter than the array was made for.
    out.length = at;
    this.clear();
    return out;
  }
}
