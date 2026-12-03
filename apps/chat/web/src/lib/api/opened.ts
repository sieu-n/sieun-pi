/**
 * Which rooms a page reads ahead (stores.svelte.ts `roomsAhead`): the ones the owner is likely to open, and no other. Until 12-03 a page
 * read ahead its 40 newest sidebar rooms, 20 work threads and the 20 newest live jobs, each again after every load. On 12-02 his page
 * read 1,488 rooms ahead in 3,293 calls and he opened 8 of them; 98 to 99% of the rooms read ahead on 11-30, 12-01 and 12-02 were never
 * opened, while every room he opened had been (requests/2026-12-0[12].jsonl). In a rig of his page's own bundle on live, a fresh page read
 * 621 calls for 255 rooms, 9.0 MB, in 30 min, and its WebKit memory low sat 52 to 56 MB over the same page with no read ahead
 * (~/work/p466-mac-memory/webkit, run p466wk-ahead1).
 *
 * A page now reads ahead, in this order: the rooms he opened in the last `OPENED_FOR_MS`, the newest open first, rooms with an unread
 * count (a channel counts only posts that mention him) or a post he marked unread, his starred rooms, and the sidebar rows that came on
 * the screen. Every other room reads at its first open, one round trip.
 */
import { pageDb, type KeptPage } from "./page-db.ts";
import type { ConversationId } from "./types.ts";

/** The page-db.ts cache that keeps when he last opened each room, one record a room, its `at` the open's time. */
export const OPENED_CACHE = "opened";
/** How long an open keeps its room read ahead. */
export const OPENED_FOR_MS = 7 * 24 * 3_600_000;

/** When he last opened each room, on this page or one before it. */
const openedAt = new Map<ConversationId, number>();

/** Takes the opens a page before this one kept, and drops the ones older than `OPENED_FOR_MS`. */
export function restoreOpened(pages: readonly KeptPage[], now = Date.now()): void {
  for (const page of pages) {
    if (page.cache !== OPENED_CACHE) continue;
    if (now - page.at > OPENED_FOR_MS) void pageDb.drop(OPENED_CACHE, page.key);
    else openedAt.set(page.key, Math.max(page.at, openedAt.get(page.key) ?? 0));
  }
}

/** Notes an open of `id`, which reads ahead from now on; true when the room was not in the week's opens before. */
export function noteOpened(id: ConversationId, now = Date.now()): boolean {
  const last = openedAt.get(id);
  openedAt.set(id, now);
  void pageDb.put(OPENED_CACHE, id, true);
  return last === undefined || now - last > OPENED_FOR_MS;
}

/** The rooms opened in the last `OPENED_FOR_MS`, the newest open first. */
export const openedRooms = (now = Date.now()): ConversationId[] =>
  [...openedAt].filter(([, at]) => now - at <= OPENED_FOR_MS).sort((a, b) => b[1] - a[1]).map(([id]) => id);

/** A sidebar row as the pick reads it. */
export type AheadRow = { id: ConversationId; unread: number; unreadFrom?: string; starred?: true };

/**
 * The rooms to read ahead, at most `limit`, in the order the module's comment gives: `rows` are the sidebar's, `opened` the week's opens
 * newest first (which may name work threads and jobs), and `shown` the sidebar rows that came on the screen.
 */
export function pickAhead(rows: readonly AheadRow[], opened: readonly ConversationId[], shown: ReadonlySet<ConversationId>, limit: number): ConversationId[] {
  const ids = new Set<ConversationId>();
  for (const id of opened) ids.add(id);
  for (const row of rows) if (row.unread > 0 || row.unreadFrom) ids.add(row.id);
  for (const row of rows) if (row.starred) ids.add(row.id);
  for (const row of rows) if (shown.has(row.id)) ids.add(row.id);
  return [...ids].slice(0, limit);
}
