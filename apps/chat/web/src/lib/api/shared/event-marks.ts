/**
 * How a page tells, with no read, whether an answer it read before its live socket connected missed an event. The server counts the
 * events it sends. Each /api answer names the count at the moment the server began it, in the `EVENTS_HEADER` header as `<boot>:<count>`,
 * and a socket's hello names the count at the last event of each type sent before the socket connected (`EventsSent`). An answer begun at
 * or after the last event of the types that change it holds them all, and the socket brings every later one. A count of another boot of
 * the server compares with nothing, so the page reads again.
 *
 * Before, the page compared only its own clock: an answer whose read left before the socket opened was read again at the open or the
 * hello. A load's first reads always leave first, so on 11-29 each load of #/agents on live :5184 read /api/later, /api/owner-settings,
 * /api/rooms, /api/models and /api/agents?archived=1 twice within 0.2 s, over HTTP and again over the socket, and a socket that opened
 * again within 3 min made a third read of each (~/work/p431-lists-twice/before-agents.json).
 */
export const EVENTS_HEADER = "x-live-events";

/** The server's boot and, by event type, its count of sent events at the last one of that type; a type it never sent is absent. */
export type EventsSent = { boot: string; last: Record<string, number> };

export const eventMark = (boot: string, count: number): string => `${boot}:${count}`;

/**
 * The mark that holds for each of two answers, the older one, or undefined when either has none or they are of two boots. The reads of
 * one view share a `Wait` (a room's items and its header), and what was begun at the older mark missed whatever the other mark holds.
 */
export function olderMark(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || b === undefined) return undefined;
  const parts = (mark: string) => ({ boot: mark.slice(0, mark.lastIndexOf(":")), count: Number(mark.slice(mark.lastIndexOf(":") + 1)) });
  const [first, second] = [parts(a), parts(b)];
  if (first.boot !== second.boot || !Number.isFinite(first.count) || !Number.isFinite(second.count)) return undefined;
  return first.count <= second.count ? a : b;
}

/**
 * Whether an answer the server began at `mark` holds every event of `types` it had sent by `sent`. An answer no event changes, with no
 * types, always does; one with no mark, or a hello with no counts, never does.
 */
export function holdsEvents(mark: string | undefined, sent: EventsSent | undefined, types: readonly string[]): boolean {
  if (!types.length) return true;
  if (mark === undefined || !sent) return false;
  const cut = mark.lastIndexOf(":");
  const count = Number(mark.slice(cut + 1));
  return mark.slice(0, cut) === sent.boot && Number.isFinite(count) && types.every(type => (sent.last[type] ?? 0) <= count);
}
