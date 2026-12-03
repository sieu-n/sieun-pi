/**
 * The parts of a hello besides its lists that a page that reconnects already holds: the sidebar, the agents and the thread times. A page
 * names the digest of each it holds (`sd`, `ad`, `td` on the socket's address), and the hello leaves out each part whose digest is the
 * server's, naming it in `same`; live.svelte.ts puts the page's own part back before any listener reads the hello (`fillHello`).
 * Until 12-03 every hello carried all three: a node page that dropped its socket for 120 s on live got 52,375 characters with no changed
 * row, sidebar 18,849, agents 20,831 and times 11,873 (~/work/d2-return-hello/fields.jsonl).
 */
import { digestOfJson } from "./hello-buckets.ts";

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
