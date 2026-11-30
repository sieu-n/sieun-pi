/**
 * Entry scans that give pi-host's loop a turn between small reads. pi-durable reads a conversation's context in pages of 256 entries
 * (`scanRange`), and node:sqlite reads and parses each page in one synchronous call, whose promise resolves as a microtask, so a whole
 * context read runs in one loop turn. On 11-23 comm thread 5d50e997's root held 707 entries and 19.7 MB with no compaction; one page took
 * 45 to 120 ms and a whole read 100 to 300 ms of the loop on a copy rig, several times per turn (~/work/pi-host-stalls/l-untracked/report.md).
 *
 * A scan of more than CHUNK entries here reads them a chunk at a time through the same storage call, each chunk from the cursor the last one
 * returned, and gives the loop a turn between chunks once 10 ms of work ran (`loopSlices`). A chunk ends at CHUNK entries or at CHUNK_BYTES
 * of JSON, whichever comes first: SQLite gives each entry's size before it is read (`octet_length`, from the row's header). The page a scan
 * returns holds the same entries and the same next cursor as one read: a chunk's cursor is its last entry's id, and the last chunk looks
 * one entry past the page, as the page does.
 */
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { ConversationId, ScanOrder, Storage } from "@earendil-works/pi-durable";
import { loopSlices } from "./rlm.ts";

/** Entries per read at most. */
const CHUNK = 32;
/**
 * JSON bytes per read: 32 of 5d50e997's average 28 KB, a few ms to read and parse. On 11-30 a chunk of 32 entries of 240 KB, 7.7 MB, took
 * 46 to 64 ms of the loop at a box load of 300 to 400 (~/work/p457-loud-checks/tail/p457-t2b-context-reads/report.md).
 */
export const CHUNK_BYTES = 900_000;

type Scan = Storage["scanEntries"];
type Entry = Awaited<ReturnType<Scan>>["items"][number];

/**
 * The JSON bytes of each of the next `count` entries after `last` in its conversation, in the scan's order. Where an ascending scan of a
 * fork crosses from the parent's entries to the fork's own, these are the parent's, so that one chunk can pass CHUNK_BYTES; it still ends
 * at CHUNK entries.
 */
async function sizesAfter(db: SqliteExecutor, last: Entry, order: ScanOrder, count: number): Promise<number[]> {
  const rows = await db.all<{ bytes: number }>(
    order === "ascending"
      ? "SELECT octet_length(record) AS bytes FROM entries WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?"
      : "SELECT octet_length(record) AS bytes FROM entries WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
    last.conversationId, last.id, count,
  );
  return rows.map(row => row.bytes);
}

/** How many of the entries whose sizes lead `sizes` one chunk reads: those that fit CHUNK_BYTES, CHUNK at most and one at least. */
function fitting(sizes: readonly number[]): number {
  let count = 0;
  for (let bytes = 0; count < Math.min(CHUNK, sizes.length) && (bytes += sizes[count]!) <= CHUNK_BYTES; count++);
  return Math.max(1, count);
}

/**
 * `storage` with its `scanEntries` reading at most CHUNK entries and CHUNK_BYTES per synchronous call; every other method stays as it was.
 * `db` is the storage's own database. A scan's first chunk is one entry, which says where in the file the scan stands, and one read of
 * sizes then serves the page's chunks until the scan leaves that entry's conversation.
 */
export function chunkScans<T extends { scanEntries: Scan }>(storage: T, db: SqliteExecutor): T {
  const scan: Scan = storage.scanEntries.bind(storage);
  storage.scanEntries = async (query, limit, cursor, context) => {
    if (limit <= CHUNK) return scan(query, limit, cursor, context);
    const order = query.order ?? (cursor?.order as ScanOrder | undefined) ?? "descending";
    const next = loopSlices();
    const items: Entry[] = [];
    let sizes: number[] = [];
    let sized: ConversationId | undefined;
    let at = cursor;
    for (;;) {
      const last = items.at(-1);
      if (last !== undefined && (sizes.length === 0 || last.conversationId !== sized)) {
        sizes = await sizesAfter(db, last, order, limit - items.length);
        sized = last.conversationId;
      }
      const page = await scan(query, Math.min(fitting(sizes), limit - items.length), at, context);
      sizes = sizes.slice(page.items.length);
      items.push(...page.items);
      at = page.next;
      if (at === undefined) return { items };
      if (items.length >= limit) return { items, next: at };
      await next();
    }
  };
  return storage;
}
