/**
 * What the chat server sent to every open page, counted by event type: the events and the JSON text a page gets while it watches no room,
 * as a page left on the Agents or Board tab does. On 11-30 such a page on live :5184 got 7,960 events and 3.35 MB a minute after its hello
 * while nobody typed. Of that, 1.72 MB was `jobs`, a thread's whole job tree at each change, which no page read, and 0.64 MB was 7,103
 * `status` events, of which 99% said the status the page held (~/work/p466-mac-memory/socket-events/before-kinds-1.txt). The page parses
 * each one and builds its lists again for a burst of them, and on the owner's Mac the page held 370 to 816 MB in its first hour.
 *
 * `GET /api/debug/events` answers `report`, and the duty "sw factory stays snappy" reads it (scripts/duties/api-speed.ts).
 * test/server/idle-page-events.test.ts fails when a page that watches nothing gets a status it holds or more events than a working agent's
 * rows change.
 */

/** Events and their JSON text in thousands of characters, with both per minute. */
export interface PageEventRate { minutes: number; events: number; kb: number; eventsPerMin: number; kbPerMin: number }

export interface PageEventsReport {
  /** Since this server started. */
  total: PageEventRate;
  /** The last `RECENT_MS` at most, back to the newest minute mark that old; the whole run while the server is younger. */
  recent: PageEventRate;
  /** Since the start, the type with the most text first. */
  byType: { type: string; events: number; kb: number }[];
}

/** How far back `recent` reads, which is as long as a duty helper's read should describe: the load now, not the day's. */
const RECENT_MS = 10 * 60_000;
const MARK_MS = 60_000;

const rate = (ms: number, events: number, chars: number): PageEventRate => {
  const minutes = Math.max(ms, 1) / 60_000;
  const one = (value: number) => Math.round(value * 10) / 10;
  return { minutes: one(minutes), events, kb: one(chars / 1000), eventsPerMin: one(events / minutes), kbPerMin: one(chars / 1000 / minutes) };
};

export class PageEvents {
  private events = 0;
  private chars = 0;
  private readonly types = new Map<string, { events: number; chars: number }>();
  /** The counts at the start and at the first event of each later minute, the last `RECENT_MS` of them. */
  private marks: { at: number; events: number; chars: number }[];
  private readonly began: number;

  constructor(private readonly now: () => number = Date.now) {
    this.began = now();
    this.marks = [{ at: this.began, events: 0, chars: 0 }];
  }

  /** One event of `type` went to every page as `chars` characters of JSON. */
  sent(type: string, chars: number): void {
    const at = this.now();
    if (at - this.marks.at(-1)!.at >= MARK_MS) {
      this.marks.push({ at, events: this.events, chars: this.chars });
      const first = this.marks.findLastIndex(mark => at - mark.at >= RECENT_MS);
      if (first > 0) this.marks = this.marks.slice(first);
    }
    this.events += 1;
    this.chars += chars;
    const sum = this.types.get(type);
    if (sum) {
      sum.events += 1;
      sum.chars += chars;
    } else this.types.set(type, { events: 1, chars });
  }

  report(): PageEventsReport {
    const at = this.now();
    const from = this.marks.findLast(mark => at - mark.at >= RECENT_MS) ?? this.marks[0]!;
    return {
      total: rate(at - this.began, this.events, this.chars),
      recent: rate(at - from.at, this.events - from.events, this.chars - from.chars),
      byType: [...this.types].sort((a, b) => b[1].chars - a[1].chars).map(([type, sum]) => ({ type, events: sum.events, kb: Math.round(sum.chars / 100) / 10 })),
    };
  }
}
