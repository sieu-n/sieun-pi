/**
 * Each box's link as the rows of its runs carry it, sent to a page as one `hosts` event when a link changes. A run's row carries its box's
 * link: an agent's card `hostState` "up" or "away" (server/agents.ts `hostFields`), a job's only "away", each away row with `hostSeenAt`
 * (server/threads.ts `buildAgentsOf`). So a box that went away and came back changed every row of the box, and until 12-01 each went to every
 * page whole: at the 11:39:46Z pi-host restart that day the 7,361 job rows of us-metal02, 4.29 MB, went to each page about 7 times
 * (~/work/p466-mac-memory/times-event/measure.md).
 *
 * The server sends the map (server/app.ts `hostsMoved`) to a socket that asked with `hosts=boxes` and leaves out the rows whose link alone
 * changed. The page puts the map on the rows it holds with `linksOnto` (stores.svelte.ts), so each row reads as if it had come whole, and
 * awayThreads, the box badge and a paused run's status read what they read before. test/server/box-link-events.test.ts compares the rows.
 */
import type { AgentHostState, AgentSummary, Ms } from "../types.ts";

/** A box's link: "away" with when the box last answered, or "up". */
export interface BoxLink { state: AgentHostState; seenAt?: Ms }
/** Every box that holds a run or an agent, by name, with its link, or null for a box the chat server has no relay for. */
export type BoxLinks = Record<string, BoxLink | null>;

/** Which list a row is on: an agent's card carries an up link too, a job and a thread no agent holds only an away one. */
export type LinkRow = "agent" | "job";

/** The fields a row on a box with `link` carries. */
export function hostFieldsOf(link: BoxLink | null, kind: LinkRow): Pick<AgentSummary, "hostState" | "hostSeenAt"> {
  if (!link) return {};
  if (link.state === "away") return link.seenAt === undefined ? { hostState: "away" } : { hostState: "away", hostSeenAt: link.seenAt };
  return kind === "agent" ? { hostState: "up" } : {};
}

/**
 * The row with `fields` where the server puts them, so its JSON is the server's and the hello's bucket digests match
 * (shared/hello-buckets.ts): a job's right after `host`, an agent's before `test` or last.
 */
function placed<T extends AgentSummary>(row: T, fields: Pick<AgentSummary, "hostState" | "hostSeenAt">, kind: LinkRow): T {
  const out: Record<string, unknown> = {};
  let done = false;
  for (const [key, value] of Object.entries(row)) {
    if (key === "hostState" || key === "hostSeenAt") continue;
    if (kind === "agent" && key === "test" && !done) {
      Object.assign(out, fields);
      done = true;
    }
    out[key] = value;
    if (kind === "job" && key === "host") {
      Object.assign(out, fields);
      done = true;
    }
  }
  if (!done) Object.assign(out, fields);
  return out as T;
}

/** The list with each row on a box of `links` carrying that box's link, and the ids of the rows that changed; the same list when none did. */
export function linksOnto<T extends AgentSummary>(list: T[], links: BoxLinks, kind: LinkRow): { list: T[]; ids: string[] } {
  const ids: string[] = [];
  const next = list.map(row => {
    if (!Object.hasOwn(links, row.host)) return row;
    const fields = hostFieldsOf(links[row.host] ?? null, kind);
    if (row.hostState === fields.hostState && row.hostSeenAt === fields.hostSeenAt) return row;
    ids.push(row.id);
    return placed(row, fields, kind);
  });
  return ids.length ? { list: next, ids } : { list, ids };
}

/**
 * The row without its box's link. A hello's lists and their bucket digests carry rows so (server/hello-lists.ts), and the page puts the
 * links back from the hello's `hosts` with `linksOnto`, so a box that went away or came back changes no bucket. On 12-02 the Mac's link
 * dropped 6 times for 1.5 to 1.9 s in 3 minutes, and each change moved the digests of the 50 buckets that held its 54 jobs: his page's
 * returns then got 37 to 88 jobs buckets, 1.27 to 2.27 MB (~/work/d2-return-hello/summary.md).
 */
export function withoutLinks<T extends object>(row: T): T {
  if (!Object.hasOwn(row, "hostState") && !Object.hasOwn(row, "hostSeenAt")) return row;
  const { hostState: _state, hostSeenAt: _seen, ...rest } = row as Record<string, unknown>;
  return rest as T;
}
