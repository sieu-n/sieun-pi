/**
 * The list a channel or a Solo room draws while its Open threads filter is on (owner, #sw-factory-build p282: "i want a button to see
 * only Non-completed threads"). The server pages the room's open threads (`GET /api/c/:id/open-threads`), and the room's own feed, which
 * the socket keeps current, says what changed since: a new post, a thread he marked done or reopened, his own send on its way.
 *
 * The list lives beside the feed and never in it, so the page the room keeps for its next open (stores.svelte.ts `timelinePages`) is the
 * whole feed whether the filter is on or off.
 */
import { api, type Wait } from "./client.ts";
import type { ConversationId, Item } from "./types.ts";

/** A post the filter lists, as the server's `isOpenThread` reads it: a root post, his send on its way too, not deleted and not marked done. */
export const isOpenThread = (item: Item): boolean => item.kind === "message" && !item.threadRoot && !item.deleted && !item.done;

const byTime = (a: Item, b: Item): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export class OpenThreads {
  /** The open threads the server's pages named, oldest first. */
  private pages = $state.raw<Item[]>([]);
  private on = false;
  /** Counts the times the filter went on, so a read that lands after it went off or on again changes nothing. */
  private turn = 0;
  /** Whether the first page is in since the filter went on. */
  ready = $state(false);
  /** Pass as `before` to read the page above; absent at the room's first open thread. */
  older = $state<string | undefined>(undefined);
  loadingOlder = $state(false);
  error = $state<string | null>(null);

  /**
   * What the view draws, oldest first: the feed's open threads, since the feed holds every post the socket brought or changed, then the
   * pages' threads the feed does not hold. A thread the feed holds as done or deleted is left out whatever the pages say.
   */
  readonly items = $derived.by(() => {
    const feed = this.feed();
    const held = new Set(feed.map(item => item.id));
    return [...this.pages.filter(item => !held.has(item.id)), ...feed.filter(isOpenThread)].sort(byTime);
  });

  /** `feed` reads the room's own items (stores.svelte.ts `Timeline.items`). */
  constructor(private readonly id: ConversationId, private readonly feed: () => readonly Item[]) {}

  /** Turns the filter on, which reads the newest open threads, or off, which drops the list. */
  show(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    const turn = ++this.turn;
    this.pages = [];
    this.older = undefined;
    this.error = null;
    this.ready = false;
    this.loadingOlder = false;
    if (!on) return;
    api.openThreads(this.id).then(
      page => {
        if (turn !== this.turn) return;
        this.pages = page.items;
        this.older = page.older;
        this.ready = true;
      },
      (error: unknown) => {
        if (turn !== this.turn) return;
        this.error = error instanceof Error ? error.message : String(error);
        this.ready = true;
      },
    );
  }

  /** Reads the page above the oldest open thread shown; `wait` tags a read the view asked for on its own (api `Wait`). */
  async loadOlder(wait?: Wait): Promise<void> {
    if (!this.older || this.loadingOlder) return;
    const turn = this.turn;
    this.loadingOlder = true;
    try {
      const page = await api.openThreads(this.id, { before: this.older }, wait);
      if (turn !== this.turn) return;
      this.pages = [...page.items, ...this.pages];
      this.older = page.older;
    } catch (error) {
      if (turn === this.turn) this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (turn === this.turn) this.loadingOlder = false;
    }
  }
}
