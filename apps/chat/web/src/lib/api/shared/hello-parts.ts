/**
 * The parts of a hello besides its lists that a page that reconnects already holds: the sidebar, the agents and the thread times. A page
 * names the digest of each it holds (`sd`, `ad`, `td` on the socket's address), and the hello leaves out each part whose digest is the
 * server's, naming it in `same`; live.svelte.ts puts the page's own part back before any listener reads the hello (`fillHello`).
 * Until 12-03 every hello carried all three: a node page that dropped its socket for 120 s on live got 52,375 characters with no changed
 * row, sidebar 18,849, agents 20,831 and times 11,873 (~/work/d2-return-hello/fields.jsonl).
 */
import { digestOfJson, type ThreadTimes } from "./hello-buckets.ts";
import type { AgentSummary } from "../types.ts";

export const HELLO_PARTS = ["sidebar", "agents", "times"] as const;
export type HelloPart = (typeof HELLO_PARTS)[number];

/** The address parameter each part's digest goes in. */
export const PART_PARAM: Record<HelloPart, string> = { sidebar: "sd", agents: "ad", times: "td" };

/**
 * A part's digest, of its JSON as the server sends it. A page whose sidebar or agents differ in any byte, key order too, gets the part.
 * The thread times go in id order: the server builds them from its job list and the page from its own, newest first, so the same times
 * came in another order, and on 12-03 his page got the times back on 5 returns with no changed row (32 KB each, journal 05:16 to 06:00Z).
 */
export function partDigest(part: HelloPart, value: unknown): string {
  if (part !== "times") return digestOfJson([JSON.stringify(value)]);
  const times = value as Record<string, number>;
  return digestOfJson([JSON.stringify(Object.keys(times).sort().map(id => [id, times[id]]))]);
}

/**
 * The parts a page names entry by entry: each agent and each thread's time gets its own 8 hex digest, all in one string in the address
 * parameter (`ae`, `te`), and a hello whose part differs carries only the entries the page does not hold (`delta`, `partDelta`). Until
 * 12-03 any change sent the whole part: busy agents change every 30 s and the 17 agents were 20,954 characters, and any job's change moved a
 * thread time, which sent all 196 of them, 10,389 characters (live, 07:01Z).
 */
export const ENTRY_PARTS = ["agents", "times"] as const;
export type EntryPart = (typeof ENTRY_PARTS)[number];
export const ENTRY_PARAM: Record<EntryPart, string> = { agents: "ae", times: "te" };

/** The entries a hello carries of a part that differs: each agent the page holds as its id, any other in full; the times as set and dropped. */
export type PartDelta = {
  agents?: (string | AgentSummary)[];
  /** `set` holds each thread time the page does not hold, and `drop` the places, in the page's times in id order, of those it holds that left or moved. */
  times?: { set: ThreadTimes; drop: number[] };
};

/** The times in id order, the order their entry digests go in. */
const timeIds = (times: ThreadTimes): string[] => Object.keys(times).sort();

/** Each entry's digest of a part, in the agents' order and the times' id order. */
export function entryDigests(part: "agents", value: readonly AgentSummary[]): string[];
export function entryDigests(part: "times", value: ThreadTimes): string[];
export function entryDigests(part: EntryPart, value: readonly AgentSummary[] | ThreadTimes): string[];
export function entryDigests(part: EntryPart, value: readonly AgentSummary[] | ThreadTimes): string[] {
  if (part === "agents") return (value as readonly AgentSummary[]).map(agent => digestOfJson([JSON.stringify(agent)]));
  const times = value as ThreadTimes;
  return timeIds(times).map(id => digestOfJson([JSON.stringify([id, times[id]])]));
}

/** The page's entry digests from its address parameter, or undefined when the parameter is missing or is not a run of 8 hex digit digests. */
export function parseEntries(param: string | null): string[] | undefined {
  if (param === null || param.length % 8 !== 0 || !/^[0-9a-f]*$/.test(param)) return undefined;
  return Array.from({ length: param.length / 8 }, (_, at) => param.slice(at * 8, at * 8 + 8));
}

/**
 * What a hello carries of `part` for a page whose entries have the digests `held`: "same" when the page holds the part as it is, else the
 * delta that `applyDelta` turns the page's part into the server's `value` with, in its order.
 */
export function partDelta(part: "agents", held: readonly string[], value: readonly AgentSummary[]): "same" | NonNullable<PartDelta["agents"]>;
export function partDelta(part: "times", held: readonly string[], value: ThreadTimes): "same" | NonNullable<PartDelta["times"]>;
export function partDelta(part: EntryPart, held: readonly string[], value: readonly AgentSummary[] | ThreadTimes): "same" | NonNullable<PartDelta[EntryPart]>;
export function partDelta(part: EntryPart, held: readonly string[], value: readonly AgentSummary[] | ThreadTimes): "same" | NonNullable<PartDelta[EntryPart]> {
  const mine = entryDigests(part, value);
  if (mine.length === held.length && mine.every((digest, at) => digest === held[at])) return "same";
  const page = new Set(held);
  if (part === "agents") return (value as readonly AgentSummary[]).map((agent, at) => (page.has(mine[at]!) ? agent.id : agent));
  const times = value as ThreadTimes;
  const server = new Set(mine);
  const set: ThreadTimes = {};
  timeIds(times).forEach((id, at) => {
    if (!page.has(mine[at]!)) set[id] = times[id]!;
  });
  const drop = held.flatMap((digest, at) => (server.has(digest) ? [] : [at]));
  return { set, drop };
}

/** The page's own part with a hello's delta of it: the server's part, in the server's order. */
export function applyDelta(part: "agents", mine: readonly AgentSummary[], delta: NonNullable<PartDelta["agents"]>): AgentSummary[];
export function applyDelta(part: "times", mine: ThreadTimes, delta: NonNullable<PartDelta["times"]>): ThreadTimes;
export function applyDelta(part: EntryPart, mine: readonly AgentSummary[] | ThreadTimes, delta: NonNullable<PartDelta[EntryPart]>): AgentSummary[] | ThreadTimes {
  if (part === "agents") {
    const byId = new Map((mine as readonly AgentSummary[]).map(agent => [agent.id as string, agent]));
    return (delta as NonNullable<PartDelta["agents"]>).map(entry => (typeof entry === "string" ? byId.get(entry)! : entry));
  }
  const times = mine as ThreadTimes;
  const { set, drop } = delta as NonNullable<PartDelta["times"]>;
  const ids = timeIds(times);
  const out: ThreadTimes = { ...times };
  for (const at of drop) delete out[ids[at]!];
  return Object.assign(out, set);
}
