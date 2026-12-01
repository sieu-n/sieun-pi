/**
 * The rows of a thread list read whose time alone moved, as one event for each time with the ids of the rows that carry it. A running
 * job carries its thread's time (server/threads.ts `jobTime`), so each entry any conversation of a thread writes moves the time of every
 * running job of it, on its job row and on its conversation row, and an agent's card carries the newest time of its threads. Until 12-01
 * each such row went to every page whole: in 120 s on live :5184, 654 of 762 `job` events, 693 of 963 `conversation` events and 86 of
 * 133 `agent` events differed from the row before only in the time, about 890 of the 1,174 KB the three types sent
 * (~/work/p466-mac-memory/times-event/before-row-diffs.json). A job row is about 600 characters and its id 43.
 *
 * The server makes the events with `rowTimes` (server/app.ts `rowsMoved`) for a socket that asked with `times=ids`, and the page puts
 * each on its lists with `timeOnto` and `withTime` (stores.svelte.ts), so a row reads as if it had come whole.
 * test/server/row-times.test.ts applies what a fixture server sends and compares the lists with the ones the server answers.
 */
import type { Burst } from "../list-burst.ts";
import type { LiveEvent } from "../types.ts";

/** `at` is now the time of each agent, job and conversation row with one of `ids`: `updatedAt` of an agent or a job, `lastActivityAt` of a conversation. */
export interface RowTimes { at: number; ids: string[] }

/**
 * The rows whose time alone moved, each given as the event that carries it whole, as one `RowTimes` for each time. A job and its
 * conversation row have one id and one time (threads.ts `jobConversation`), so the id goes once for both, and an agent's id names no job
 * or conversation.
 */
export function rowTimes(whole: readonly Extract<LiveEvent, { type: "agent" | "job" | "conversation" }>[]): RowTimes[] {
  const byTime = new Map<number, Set<string>>();
  for (const event of whole) {
    const [at, id] = event.type === "agent" ? [event.agent.updatedAt, event.agent.id] : event.type === "job" ? [event.job.updatedAt, event.job.id] : [event.conversation.lastActivityAt, event.conversation.id];
    const ids = byTime.get(at);
    if (ids) ids.add(id);
    else byTime.set(at, new Set([id]));
  }
  return [...byTime].map(([at, ids]) => ({ at, ids: [...ids] }));
}

/**
 * Puts the event's time on each row of a list that events change through a burst, where a whole row would go: over the row the list or
 * the burst holds. A row the page does not hold, or one that left, takes none.
 */
export function timeOnto<F extends "updatedAt" | "lastActivityAt", T extends { readonly id: string } & Record<F, number>>(burst: Burst<T>, held: ReadonlyMap<string, T>, field: F, event: RowTimes): void {
  for (const id of event.ids) {
    const row = burst.row(id, held);
    if (row && row[field] !== event.at) burst.put({ ...row, [field]: event.at }, held);
  }
}

/** The list with the event's time on each row it names, in place, or the same list when it holds none of them at another time. */
export function withTime<T extends { readonly id: string; updatedAt: number }>(list: T[], event: RowTimes): T[] {
  const ids = new Set(event.ids);
  return list.some(row => ids.has(row.id) && row.updatedAt !== event.at) ? list.map(row => (ids.has(row.id) && row.updatedAt !== event.at ? { ...row, updatedAt: event.at } : row)) : list;
}
