/**
 * Whom a walk's test agent (`POST /api/agents {test: true}`) reaches from its own threads, beside the rooms the owner or the walk put it in:
 * a thread of a test agent with agent_message.send (app.ts `agentMessageAsAgent`, and pi-host's `sendRoot` for a thread of its own box), and
 * a test agent in a test room with set_room_member (app.ts `memberAsAgent`). Each refusal is the tool's error, so the walk's transcript shows
 * the try. A real agent's calls and the owner's routes take no such check.
 *
 * In the 14 days to 11-30, 5 of the 1,427 agent messages test agents' threads sent on us-metal02 went to a real agent's thread: each a
 * test DM comm thread that handed its owner ask to "agent factory · DM", which answered it (~/work/p477-common-designer/reach/count-14d.txt).
 * No set_room_member call by a test agent is on record; the route had the same gap, where a test agent that adds itself to a real channel
 * posts there and wakes its members.
 */
import type { AgentStore } from "./agent-store.ts";

/**
 * The refusals read as any agent's would and never say the caller is a test agent: on 12-02 the wiki's 403 told a blind run's job it was
 * "a test agent", and its report said so (~/work/p467-prompt-slop/role-text/blind/blind-results.md, "After 5bfd46d1f").
 */
export const sendRefusal = (target: string): string => `Not sent: ${target} is not a thread this agent can reach.`;

export const memberRefusal = (why: string): string => `Nothing changed: ${why}`;

/**
 * Which wiki pages a caller's reads leave out: every page in a test agent's `agents/<slug>/` folder, except the caller's own folder when
 * the caller is that test agent (`own`). wiki/routes.ts applies it to every read an agent makes through /wiki, and GET /api/pages to the
 * owner's Cmd K, where on 11-29 a blind test agent's page was the second row of his Recently updated list. On 12-02 a blind run's job ran `wiki.search("symphony")`, got the folders of two other live runs of its ask and read one's
 * answer page before its own edit, so that run was void (blind-results.md, "After 5bfd46d1f", run 8).
 */
export function wikiHidden(agents: readonly { slug: string; test?: true }[], own?: string): (path: string) => boolean {
  const slugs = new Set(agents.filter(agent => agent.test && agent.slug !== own).map(agent => agent.slug));
  return path => slugs.has(/^\/*agents\/([^/]+)(?:\/|$)/.exec(path)?.[1] ?? "");
}

/**
 * What a walk's test agent's search reads: the entries of its own work thread and job threads, the posts of its own DM and of the test
 * channels and Solo rooms it is a member of. search.ts `Search.run` applies it to search_messages (`as`, the calling thread), and pi-history
 * applies `testThreads` to search_history. On 12-01 a test agent's search found earlier blind runs of its own ask and the transcript of the
 * job that drove it: 5 of 84 blind runs searched and 2 saw such hits (~/work/p467-prompt-slop/role-text/blind/blind-results.md).
 * Undefined for a real agent's thread, whose search keeps every room and thread it had.
 */
export interface SearchReach { threads: string[]; channels: string[]; solos: string[]; dms: string[] }

export function searchReach(store: AgentStore, thread: string): SearchReach | undefined {
  const record = store.agentOf(thread);
  if (!record) return store.droppedThreads.has(thread) ? { threads: [thread], channels: [], solos: [], dms: [] } : undefined;
  if (record.test !== true) return undefined;
  const rooms = store.groupRooms().filter(row => row.test && row.members.some(member => member.agent === record.id));
  return {
    threads: [...new Set([record.workThread, ...store.aliasedTo(record.id)])],
    channels: rooms.filter(row => row.kind === "channel").map(row => row.id),
    solos: rooms.filter(row => row.kind === "solo").map(row => row.id),
    dms: [record.room],
  };
}

/** `test-threads.json`, which pi-history reads for search_history: each test agent's threads, and every other thread of a walk. */
export interface TestThreadsFile { v: 1; agents: Record<string, string[]>; others: string[] }

/**
 * Each test agent's work, job and comm threads, and in `others` the comm threads real agents have in test rooms and the threads of dropped
 * test agents. pi-history gives a caller in `agents` only that agent's threads, and leaves every listed thread out of a real agent's search.
 */
export function testThreads(store: AgentStore): TestThreadsFile {
  const agents: Record<string, string[]> = {};
  const others = new Set(store.droppedThreads);
  for (const record of store.agents.agents) {
    if (record.test === true) agents[record.id] = [...new Set([record.workThread, ...store.aliasedTo(record.id), ...Object.values(record.comm ?? {})])];
    else for (const [room, comm] of Object.entries(record.comm ?? {})) if (store.isTest(room)) others.add(comm);
  }
  for (const threads of Object.values(agents)) for (const thread of threads) others.delete(thread);
  return { v: 1, agents, others: [...others] };
}
