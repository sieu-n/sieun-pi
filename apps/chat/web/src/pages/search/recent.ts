/**
 * The page's copy of the recent-message feed (GET /api/search/recent), which the Cmd K search matches at each keystroke (local-index.ts).
 * It loads once the page is idle and again at each opening, which asks only for the messages written since the newest one held.
 *
 * The feed is also kept in IndexedDB (page-db.ts), and a page load takes it back before its first read, which then asks only for what came
 * since. Every release reloads the owner's page, and before, the first Cmd K after a reload had no feed until its 768 KB read came: on
 * 12-01 a rig walk at his 200 ms round trip showed no row for "ddd" until the server's answer, 1,039 ms after the key (p488).
 */
import { api } from "$lib/api";
import { pageDb } from "$lib/api/page-db";
import type { Hit } from "./hit-view";
import { LocalFeed } from "./local-index";

const CACHE = "search-feed";
const KEY = "recent";
/** The server's own cap on the feed (server/search.ts RECENT_LIMIT), so the kept copy holds no more than one full read. */
const KEEP = 3000;

class RecentMessages {
  readonly feed = new LocalFeed();
  private reading: Promise<void> | undefined;
  /** The kept copy's read, which the first refresh waits for, so it asks only for what came after it. */
  private readonly restored: Promise<void> =
    typeof indexedDB === "undefined"
      ? Promise.resolve()
      : pageDb.all([CACHE]).then(pages => {
        const hits = pages.find(page => page.key === KEY)?.value;
        if (Array.isArray(hits)) this.feed.add(hits as Hit[]);
      }, () => undefined);

  /** Reads what the feed lacks; a read while one runs is that read, and a failed read leaves the feed as it is for the next one. */
  refresh(): void {
    this.reading ??= this.restored
      .then(() => api.searchRecent(this.feed.newest === undefined ? {} : { after: this.feed.newest }))
      .then(result => {
        if (!result.hits.length) return;
        this.feed.add(result.hits);
        void pageDb.put(CACHE, KEY, this.feed.entries().slice(0, KEEP).map(entry => entry.hit));
      }, () => undefined)
      .finally(() => (this.reading = undefined));
  }
}

export const recentMessages = new RecentMessages();
