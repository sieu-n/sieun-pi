/**
 * The threads of the jobs on a box the chat server has no link to (`hostState` away), each with its box and when the box last answered,
 * kept by the rows that change (indexed-list.svelte.ts `RowWatcher`).
 *
 * Until 12-02 the page built the map of away threads from the agents and every job each time either list changed (stores.svelte.ts
 * `awayThreads`). The agents change at each agent, status and times event, so a page of live :5184 that nobody touched walked its 5,604
 * jobs 37 times a minute for it (~/work/p466-mac-memory/webkit/left.md, run p466wk-who). Now a whole list, as a hello or a box's link
 * change brings it, builds the map whole, and a burst of events changes the threads of its rows alone.
 * test/server/away-threads.test.ts compares the map with the whole-list walk.
 */
import type { RowWatcher } from "./indexed-list.svelte.ts";
import type { AwayBox } from "./types.ts";

type Run = { readonly id: string; readonly thread: string; readonly host: string; readonly hostState?: string | undefined; readonly hostSeenAt?: number | undefined };

const boxOf = (run: Run): AwayBox => ({ box: run.host, seenAt: run.hostSeenAt });
const sameBox = (a: AwayBox, b: AwayBox): boolean => a.box === b.box && a.seenAt === b.seenAt;

export class AwayJobs<T extends Run> implements RowWatcher<T> {
  /** Each thread's away jobs by id, with the box and last answer each one's row carries. A job's thread holds all its runs' jobs. */
  readonly #byThread = new Map<string, Map<string, AwayBox>>();
  /** What a reader gets for each thread. */
  readonly #away = new Map<string, AwayBox>();

  /**
   * `rows` gives the list as it is now, which only a thread whose away jobs disagree on their box is read from. `moved` runs each time
   * what a reader gets for a thread may have changed, so the page's readers can run again.
   */
  constructor(private readonly rows: () => readonly T[], private readonly moved: () => void = () => {}) {}

  get(thread: string): AwayBox | undefined {
    return this.#away.get(thread);
  }

  entries(): IterableIterator<[string, AwayBox]> {
    return this.#away.entries();
  }

  /** Builds the map from a whole list: the last away job of a thread in the list's order gives its box, as the walk gave it. */
  reset(rows: readonly T[]): void {
    this.#byThread.clear();
    this.#away.clear();
    for (const run of rows) {
      if (run.hostState !== "away") continue;
      const box = boxOf(run);
      this.#group(run.thread).set(run.id, box);
      this.#away.set(run.thread, box);
    }
    this.moved();
  }

  /** Takes one row that came, left or changed, and tells whether what a reader gets for a thread changed. */
  change(before: T | undefined, after: T | undefined): boolean {
    let moved = false;
    if (before?.hostState === "away") {
      const group = this.#byThread.get(before.thread);
      group?.delete(before.id);
      if (group && !group.size) this.#byThread.delete(before.thread);
      if (after?.thread !== before.thread || after.hostState !== "away") moved = this.#resolve(before.thread) || moved;
    }
    if (after?.hostState === "away") {
      this.#group(after.thread).set(after.id, boxOf(after));
      moved = this.#resolve(after.thread) || moved;
    }
    if (moved) this.moved();
    return moved;
  }

  #group(thread: string): Map<string, AwayBox> {
    let group = this.#byThread.get(thread);
    if (!group) this.#byThread.set(thread, (group = new Map()));
    return group;
  }

  /** Puts the thread's box for readers from its away jobs, keeping the one a reader holds when it is the same; true when it changed. */
  #resolve(thread: string): boolean {
    const held = this.#away.get(thread);
    let next: AwayBox | undefined;
    for (const box of this.#byThread.get(thread)?.values() ?? []) {
      if (!next) next = box;
      else if (!sameBox(next, box)) {
        // The jobs of one thread run on one box and carry its one link, so this happens only between a row and its box's next `hosts`
        // event: the last such job in the list's order gives the box, as the whole-list walk gave it.
        next = this.#lastIn(thread);
        break;
      }
    }
    if (next && held && sameBox(next, held)) return false;
    if (!next && !held) return false;
    if (next) this.#away.set(thread, next);
    else this.#away.delete(thread);
    return true;
  }

  #lastIn(thread: string): AwayBox | undefined {
    let last: AwayBox | undefined;
    for (const run of this.rows()) if (run.hostState === "away" && run.thread === thread) last = boxOf(run);
    return last;
  }
}
