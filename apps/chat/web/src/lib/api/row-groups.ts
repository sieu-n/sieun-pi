/**
 * The rows of one list grouped by a key, such as each agent's jobs, in the list's order. It watches the list (indexed-list.svelte.ts) and
 * takes each change by its row, so a group whose rows did not change keeps the same array, and a reader of it gets an equal value.
 *
 * Until 12-02 the page grouped every job again at each build of the jobs list (stores.svelte.ts `jobsByAgent`), one array grown by push per
 * agent: a page of live :5184 that nobody touched did that 7.7 times a minute over 5,604 jobs (~/work/p466-mac-memory/webkit, run
 * p466wk-who). test/server/row-groups.test.ts fails when job, times and status events make a pass over the whole list for the groups, and
 * compares the groups with that whole-list grouping over random rounds.
 *
 * The changes wait until the next read, which builds each touched group once: a hand-over brings thousands of `job` events in a burst.
 */
type Keyed = { readonly id: string };

/** What one group took since its last build: the rows that came new, in the order they came, and its held rows replaced or gone (null). */
type Pending<T> = { added: Map<string, T>; held: Map<string, T | null> };

const EMPTY: readonly never[] = Object.freeze([]);

export class RowGroups<T extends Keyed> {
  readonly #groups = new Map<string, readonly T[]>();
  readonly #pending = new Map<string, Pending<T>>();
  /**
   * The groups a row came into while it kept its place in the list, as when a job's agent changes. Only the list's order says where it
   * goes, so the next read builds these groups again from the list.
   */
  readonly #moved = new Set<string>();

  /** `where` is the end of the list a new row goes to, as the list's burst puts it (list-burst.ts). */
  constructor(private readonly keyOf: (row: T) => string | undefined, private readonly where: "first" | "last") {}

  /** The rows of `key` in the list's order. `rows` is the list as it is now, which only a group a row moved into is built from. */
  get(key: string, rows: readonly T[]): readonly T[] {
    this.#build(rows);
    return this.#groups.get(key) ?? EMPTY;
  }

  /** Takes a whole list, as a hello brings it. A group with the same rows as before keeps its array. */
  reset(rows: readonly T[]): void {
    this.#pending.clear();
    this.#moved.clear();
    const next = this.#grouped(rows, undefined);
    for (const key of this.#groups.keys()) if (!next.has(key)) this.#groups.delete(key);
    for (const [key, list] of next) this.#put(key, list);
  }

  /** Sets a group's rows, or keeps its array when it holds the same rows, so its readers get an equal value. */
  #put(key: string, list: readonly T[]): void {
    const held = this.#groups.get(key);
    if (!list.length) this.#groups.delete(key);
    else if (!held || held.length !== list.length || held.some((row, at) => row !== list[at])) this.#groups.set(key, list);
  }

  /** Takes one row's change: `before` is the row the list held, `after` the row it holds now; a row that came new has no `before`. */
  change(before: T | undefined, after: T | undefined): void {
    const from = before && this.keyOf(before);
    const to = after && this.keyOf(after);
    if (before && after && from === to) {
      if (from !== undefined) this.#replace(from, before.id, after);
      return;
    }
    if (before && from !== undefined) this.#drop(from, before.id);
    if (!after || to === undefined) return;
    if (before) this.#moved.add(to);
    else this.#pendingOf(to).added.set(after.id, after);
  }

  #pendingOf(key: string): Pending<T> {
    let pending = this.#pending.get(key);
    if (!pending) this.#pending.set(key, (pending = { added: new Map(), held: new Map() }));
    return pending;
  }

  #replace(key: string, id: string, row: T): void {
    const pending = this.#pendingOf(key);
    // A row that came since the last build keeps its place among the new ones.
    if (pending.added.has(id)) pending.added.set(id, row);
    else pending.held.set(id, row);
  }

  #drop(key: string, id: string): void {
    const pending = this.#pendingOf(key);
    if (!pending.added.delete(id)) pending.held.set(id, null);
  }

  /** Puts the changes since the last build on the groups they touched, each group once. */
  #build(rows: readonly T[]): void {
    if (!this.#pending.size && !this.#moved.size) return;
    for (const [key, pending] of this.#pending) {
      if (this.#moved.has(key)) continue;
      const held = this.#groups.get(key) ?? EMPTY;
      const added = [...pending.added.values()];
      const out = new Array<T>(held.length + added.length);
      // New rows of a newest-first list go before the held ones, the last that came first, as the list's burst puts them.
      const front = this.where === "first" ? added.length : 0;
      for (let at = 0; at < front; at++) out[at] = added[front - 1 - at]!;
      let at = front;
      for (const row of held) {
        const next = pending.held.get(row.id);
        if (next !== null) out[at++] = next ?? row;
      }
      if (!front) for (const row of added) out[at++] = row;
      out.length = at;
      this.#put(key, out);
    }
    this.#pending.clear();
    if (!this.#moved.size) return;
    const moved = this.#grouped(rows, this.#moved);
    for (const key of this.#moved) this.#put(key, moved.get(key) ?? EMPTY);
    this.#moved.clear();
  }

  /** The groups of `rows`, or of the keys in `only`, each array made at its length. */
  #grouped(rows: readonly T[], only: ReadonlySet<string> | undefined): Map<string, T[]> {
    const sizes = new Map<string, number>();
    for (const row of rows) {
      const key = this.keyOf(row);
      if (key !== undefined && (!only || only.has(key))) sizes.set(key, (sizes.get(key) ?? 0) + 1);
    }
    const out = new Map<string, T[]>();
    const filled = new Map<string, number>();
    for (const [key, size] of sizes) {
      out.set(key, new Array<T>(size));
      filled.set(key, 0);
    }
    for (const row of rows) {
      const key = this.keyOf(row);
      const list = key === undefined ? undefined : out.get(key);
      if (!list) continue;
      const at = filled.get(key!)!;
      list[at] = row;
      filled.set(key!, at + 1);
    }
    return out;
  }
}
