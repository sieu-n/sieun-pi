/**
 * The number of the last row event that changed each job and conversation row, so a page that reconnects with the number of the last
 * row event it took (`?n=`, shared/hello-buckets.ts `markParam`) gets, in each bucket whose digest differs, only the rows changed after
 * it (hello-lists.ts `helloLists`). A bucket holds about 29 jobs and 39 conversations, and until 12-02 a hello sent every row of it: a
 * page that dropped its socket for 120 s on live got 1.13 MB for about 70 changed rows (~/work/d2-return-hello/gap120.jsonl).
 *
 * A row event is a `job`, `job_removed`, `conversation`, `status`, `times` or `hosts` event, numbered in the order the server sends
 * them. A row that changed with no event, such as one a summary build changed before the list read that sends it, or a row that left a
 * list no event names, is marked `ALWAYS` when a hello's lists find it changed since the hello before (`saw`), until an event marks it.
 * On live on 12-03 such rows left 2 of a node page's buckets with another digest than the server's in 6 returns
 * (~/work/d2-return-hello/after2.jsonl).
 *
 * A stop keeps the marks and a digest of each row as the last hello read it (`saved`), and the next server takes them (`RowMarks.from`):
 * it numbers on from there, takes a page's mark of the servers before it, and marks the rows that differ from the kept digests at its first
 * hello. Until 12-03 a return after a release's hand-over got whole buckets: 2,574,998 characters 2 s after the 00:53:04Z one.
 */
import { digestOfJson, PARTIAL_LISTS, type PartialList } from "../web/src/lib/api/shared/hello-buckets.ts";

/** Where a stop keeps the marks: a key of chat.sqlite's caches, or this file under the data dir without them. */
export const ROW_MARKS = "cache/row-marks.json";
/** The mark of a row that changed with no event: every page gets it in a bucket that differs. */
export const ALWAYS = Number.MAX_SAFE_INTEGER;
/**
 * The servers before this one whose marks it takes; each hand-over adds one. 88 hand-overs ran in the 24 h to 01:30Z 12-03, so 4,000
 * covers a page asleep about 45 days, in about 40 KB of saved boots; a page whose mark is older gets whole buckets, as a page load does.
 */
const KEPT_BOOTS = 4_000;

/** One row as a hello's lists read it, which `saw` compares with the read before. */
export type SeenRow = { id: string; digest: string };

/**
 * What a stop keeps for the next server (`saved`, `from`). `seen` holds each row's digest as of row event `seenN`; a save from before 12-05
 * has no `seenN`, and its `seen` is as of `n`.
 */
export type SavedMarks = {
  boots: string[]; n: number; seenN?: number;
  changed: Record<PartialList, [string, number][]>; removed: Record<PartialList, [string, number][]>; seen: Record<PartialList, [string, string][]>;
};

/** The digest `saw` compares: the row's JSON with no time form and no box link. */
export const rowDigest = (json: string): string => digestOfJson([json]);

export class RowMarks {
  /** The number of the last row event. */
  n = 0;
  /** This server's boot and those of the servers before it whose numbering it goes on from, oldest first. */
  private readonly boots: string[];
  private readonly changed: Record<PartialList, Map<string, number>> = { jobs: new Map(), conversations: new Map() };
  private readonly removed: Record<PartialList, Map<string, number>> = { jobs: new Map(), conversations: new Map() };
  /** Each row's digest as the last hello's lists read it, and `n` then; from the server before until this one's first hello. */
  private seen: Record<PartialList, Map<string, string>> | undefined;
  private seenN = 0;

  constructor(readonly boot: string) {
    this.boots = [boot];
  }

  /** The marks a stop kept, under this server's `boot`, or new ones when `saved` is none or not their shape. */
  static from(saved: unknown, boot: string): RowMarks {
    const marks = new RowMarks(boot);
    const kept = saved as Partial<SavedMarks> | null | undefined;
    if (!kept || !Array.isArray(kept.boots) || typeof kept.n !== "number" || !kept.changed || !kept.removed || !kept.seen) return marks;
    marks.boots.unshift(...kept.boots.filter(one => typeof one === "string").slice(-(KEPT_BOOTS - 1)));
    marks.n = kept.n;
    marks.seenN = typeof kept.seenN === "number" && kept.seenN <= kept.n ? kept.seenN : kept.n;
    marks.seen = { jobs: new Map(), conversations: new Map() };
    for (const list of PARTIAL_LISTS) {
      for (const [id, n] of kept.changed[list] ?? []) marks.changed[list].set(id, n);
      for (const [id, n] of kept.removed[list] ?? []) marks.removed[list].set(id, n);
      for (const [id, digest] of kept.seen[list] ?? []) marks.seen[list].set(id, digest);
    }
    return marks;
  }

  /**
   * What the next server takes: the marks, and each row's digest as the last hello's lists read it (`rows`) with the row event number then.
   * A server that built no hello keeps the digests and the number it carried from the server before, and `rows` is left out. The next
   * server's first hello marks a row that differs from its digest `ALWAYS` only when no event numbered after then marked it (`saw`), as this
   * server's next hello would have.
   */
  saved(rows: Record<PartialList, readonly SeenRow[]> | undefined): SavedMarks {
    const entries = <V>(maps: Record<PartialList, Map<string, V>>) => ({ jobs: [...maps.jobs], conversations: [...maps.conversations] });
    const seen = this.seen ? entries(this.seen)
      : { jobs: (rows?.jobs ?? []).map((row): [string, string] => [row.id, row.digest]), conversations: (rows?.conversations ?? []).map((row): [string, string] => [row.id, row.digest]) };
    return { boots: [...this.boots], n: this.n, seenN: this.seenN, changed: entries(this.changed), removed: entries(this.removed), seen };
  }

  /** Whether a page's mark of the server with `boot` holds here: this server's, or one it numbers on from. */
  knows(boot: string): boolean {
    return this.boots.includes(boot);
  }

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

  /**
   * Takes what a hello's lists found since the hello before: the rows whose JSON changed or came new (`moved`), those that left (`left`),
   * or, at this server's first hello after one kept them, every row with its digest (`rows`). A change no event marked since then is marked
   * `ALWAYS`, since no page took it.
   */
  saw(list: PartialList, found: { moved: readonly string[]; left: readonly string[] } | { rows: readonly SeenRow[] }): void {
    const since = this.seenN;
    const changed = this.changed[list];
    const removed = this.removed[list];
    const silent = (id: string) => {
      if ((changed.get(id) ?? 0) <= since) {
        changed.set(id, ALWAYS);
        removed.delete(id);
      }
    };
    if ("rows" in found) {
      const before = this.seen?.[list];
      if (!before) return;
      const now = new Set<string>();
      for (const row of found.rows) {
        now.add(row.id);
        if (before.get(row.id) !== row.digest) silent(row.id);
      }
      for (const id of before.keys()) if (!now.has(id) && (removed.get(id) ?? 0) <= since) this.remove(list, id, ALWAYS);
    } else {
      for (const id of found.moved) silent(id);
      for (const id of found.left) if ((removed.get(id) ?? 0) <= since) this.remove(list, id, ALWAYS);
    }
  }

  /** Ends what one hello's lists found (`saw`): the next one compares with now. */
  sawAll(): void {
    this.seen = undefined;
    this.seenN = this.n;
  }

  /** Whether this server still holds the rows' digests of the server before it, which its first hello compares with (`saw` with `rows`). */
  get carried(): boolean {
    return this.seen !== undefined;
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
