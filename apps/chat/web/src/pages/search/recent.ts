/**
 * The page's copy of the recent-message feed (GET /api/search/recent), which the Cmd K search matches at each keystroke (local-index.ts).
 * It loads once the page is idle and again at each opening, which asks only for the messages written since the newest one held.
 *
 * The feed is also kept in IndexedDB (page-db.ts), and a page load takes it back before its first read, which then asks only for what came
 * since. Every release reloads the owner's page, and before, the first Cmd K after a reload had no feed until its 768 KB read came: on
 * 12-01 a rig walk at his 200 ms round trip showed no row for "ddd" until the server's answer, 1,039 ms after the key (p488).
 *
 * The feed comes in pages of `RECENT_PAGE` messages, newest first, each read after the one before. On 12-02 the whole feed was one read of
 * 1,727 messages, 272 KB brotli and 1.33 MB raw, which held his 1 Mbit phone link for about 2.2 s after a cold load. A page is about 20 KB,
 * the client's read-ahead lane lets his own calls go between two pages, and the newest messages a key matches first come in the first page.
 */
import { api } from "$lib/api";
import { pageDb } from "$lib/api/page-db";
import type { Hit } from "./hit-view";
import { LocalFeed } from "./local-index";

const CACHE = "search-feed";
const KEY = "recent";
/** The server's own cap on one read (server/search.ts RECENT_LIMIT), the most messages the feed reads and keeps. */
const KEEP = 3000;
/** The messages one read asks for: 100 of live's newest were 20.6 KB brotli on 12-02, about 0.17 s of his 1 Mbit link. */
export const RECENT_PAGE = 100;

/**
 * What IndexedDB keeps: the newest hits, whether they reach the oldest one the server gives, and whether a page that came while
 * Meilisearch did not answer may have left messages out (`gap`). A kept array is a whole read from before the pages.
 */
type Kept = { hits: Hit[]; end: boolean; gap?: true };
const keptOf = (value: unknown): Kept | undefined => {
  if (Array.isArray(value)) return { hits: value as Hit[], end: true };
  const kept = value as Partial<Kept> | undefined;
  return kept && Array.isArray(kept.hits) ? { hits: kept.hits, end: kept.end === true, ...(kept.gap ? { gap: true as const } : {}) } : undefined;
};

type Range = { after?: number; before?: number };

class RecentMessages {
  readonly feed = new LocalFeed();
  /** Whether the feed reaches down to the oldest message the server gives, so a refresh reads only newer ones. */
  private end = false;
  /**
   * A page came `partial`, from the server's memory while Meilisearch did not answer, which holds every room post and none of his own
   * inputs to a thread (server/search.ts `recent`). Reading on from the newest message held would never bring them, so the next read walks
   * every page again. On 12-02 one whole read like that gave 1,601 posts and none of his 193 inputs.
   */
  private gap = false;
  private reading: Promise<void> | undefined;
  /** The kept copy's read, which the first refresh waits for, so it asks only for what came after it. */
  private readonly restored: Promise<void> =
    typeof indexedDB === "undefined"
      ? Promise.resolve()
      : pageDb.all([CACHE]).then(pages => {
        const kept = keptOf(pages.find(page => page.key === KEY)?.value);
        if (!kept) return;
        this.feed.add(kept.hits);
        this.end = kept.end;
        this.gap = kept.gap === true;
      }, () => undefined);

  /** Reads what the feed lacks; a read while one runs is that read, and a failed read leaves what it read for the next one. */
  refresh(): void {
    this.reading ??= this.restored
      .then(() => this.read())
      .catch(() => undefined)
      .finally(() => (this.reading = undefined));
  }

  /**
   * The messages written since the newest one held, which join the feed together so it never holds a gap below them, then the older pages
   * down from the oldest one held until the server has no more, each joining the feed as it comes. The copy is kept after the first older
   * page, so a reload during the walk has the newest messages, and at the end: each copy clones the whole feed, up to 1.33 MB.
   */
  private async read(): Promise<void> {
    const size = this.feed.entries().length;
    const end = this.end;
    const gap = this.gap;
    try {
      if (this.gap) {
        this.gap = false;
        this.end = false;
        await this.walk({}, hits => this.feed.add(hits));
        this.end = !this.gap;
        return;
      }
      const newest = this.feed.newest;
      if (newest !== undefined) this.feed.add(await this.walk({ after: newest }));
      if (!this.end) {
        const oldest = this.feed.oldest;
        let pages = 0;
        await this.walk(oldest === undefined ? {} : { before: oldest }, hits => {
          this.feed.add(hits);
          if (++pages === 1) this.keep();
        });
        this.end = !this.gap;
      }
    } finally {
      if (this.feed.entries().length !== size || this.end !== end || this.gap !== gap) this.keep();
    }
  }

  private keep(): void {
    void pageDb.put(CACHE, KEY, { hits: this.feed.entries().slice(0, KEEP).map(entry => entry.hit), end: this.end, ...(this.gap ? { gap: true as const } : {}) } satisfies Kept);
  }

  /** The pages of `range`, newest first, until a page names no next one or KEEP messages came; `each` takes each page as it comes. */
  private async walk(range: Range, each?: (hits: Hit[]) => void): Promise<Hit[]> {
    const all: Hit[] = [];
    let before = range.before;
    while (all.length < KEEP) {
      const result = await api.searchRecent({ ...range, before, limit: RECENT_PAGE });
      if (result.partial) this.gap = true;
      all.push(...result.hits);
      each?.(result.hits);
      const next = result.nextCursor === undefined ? undefined : Number(result.nextCursor);
      if (next === undefined || !Number.isFinite(next) || (before !== undefined && next >= before)) break;
      before = next;
    }
    return all;
  }
}

export const recentMessages = new RecentMessages();
