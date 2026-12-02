/**
 * Each conversation's first own entry, read straight from a thread file with one indexed lookup per conversation.
 *
 * A thread open (`backfill`, a task's first input) and a cold `tree` (a node's title and time) read a conversation's first entries through
 * pi-durable's page read, which fetches `limit + 1` rows, so it always loads the second entry too. That entry is the conversation's
 * `pi.system` prompt, about 88 KB in every job: on 11-23 a cold open plus tree of 72ba1ed2's 445 conversations parsed 55 MB of JSON and held
 * pi-host's loop 369 ms and then 424 ms (~/work/pi-host-stalls/e-cold-tree/report.md). The first entry alone is 2.3 MB for all of them.
 *
 * `readFirstEntries` runs on doc-peek's worker (`peekFirstEntries`), never on the loop. On 12-02 at 07:50:38Z a tree of 6fad56ba ran it on
 * the loop, and the fresh read-only connection's first prepare sat 32.5 s in the kernel: the loop thread ran on a CPU 1.5 s of a 34.4 s
 * stall while the box's memory pressure stalled every task 21 to 31% of the time (~/work/p531-pihost-34s-stall/stall-fix/report.md).
 */
import type { EntryRecord } from "@earendil-works/pi-durable";
import { DatabaseSync } from "node:sqlite";

/**
 * Each listed conversation's first own entry as its stored JSON, read through one read-only connection that closes before it returns. A
 * conversation with no entry is left out, and so is every one not yet read when the file stops reading.
 */
export function readFirstEntries(file: string, conversations: readonly number[]): [number, string][] {
  const found: [number, string][] = [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const statement = db.prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC LIMIT 1");
    for (const conversation of conversations) {
      const row = statement.get(conversation) as { record?: string } | undefined;
      if (row?.record) found.push([conversation, row.record]);
    }
  } catch {
    return found;
  } finally {
    db?.close();
  }
  return found;
}

export class FirstEntries {
  private readonly records: Map<number, string>;

  constructor(read: Iterable<[number, string]>) {
    this.records = new Map(read);
  }

  /**
   * The first entry of a conversation's own entries, or undefined when the read did not give it. It sees committed entries only, so a
   * caller falls back to pi-durable's read when this gives nothing it can use.
   */
  get(conversation: number): EntryRecord | undefined {
    const record = this.records.get(conversation);
    try {
      return record ? (JSON.parse(record) as EntryRecord) : undefined;
    } catch {
      return undefined;
    }
  }
}
