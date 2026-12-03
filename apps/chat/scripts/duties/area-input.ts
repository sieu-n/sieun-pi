/**
 * What an Area review reads of the chat for one agent (area-review.ts `runAreaReview`): its record, its aliased threads and its rooms' posts
 * of the last day. The owner's reviews read them from chat.sqlite. A test agent's review runs in its fence, where ~/.pi/agent/chat reads as
 * absent (pi-host fence.ts `AGENT_TREES`), so it reads them through the chat server's `GET /api/agents/:id/area-input`, which answers with
 * this same function over the server's own store (`AREA_READS_ENV`). On 12-03 chat.sqlite held a Langfuse secret key in a post.
 * It imports only types, so the chat server and the helper both load it.
 */
import type { TakenOver } from "../../server/agent-store.ts";
import type { AgentRole } from "../../web/src/lib/api/types.ts";

export interface AgentRow {
  id: string; slug: string; name: string; room?: string; workThread?: string; comm?: Record<string, string>; host?: string;
  takenOver?: readonly TakenOver[]; roles?: AgentRole[];
}
export interface Post { author?: string; text?: string; at?: number; mentions?: string[]; id?: string; threadRoot?: string; answers?: string; testSend?: unknown }
export interface AreaInput { agent: AgentRow; aliases: string[]; posts: (Post & { room: string })[] }

/** Where the chat's rows come from: chat.sqlite for the owner's reviews, the server's store for the route. */
export interface AreaSource {
  agent(id: string): AgentRow | undefined;
  aliases(id: string): readonly string[];
  /** A room's newest `limit` posts, newest first. */
  posts(room: string, limit: number): readonly Post[];
}

const DAY_MS = 86_400_000;
/** How many of each room's newest posts a review reads. */
export const AREA_POSTS = 400;
/** The variable that makes a review read the chat through its API: the chat server sets it to "api" on a test agent's helper (boards.ts). */
export const AREA_READS_ENV = "APPS_CHAT_READS";

/** The agent's input from `source`, or undefined when it holds no such agent. */
export function areaInput(source: AreaSource, agentId: string, now: number): AreaInput | undefined {
  const agent = source.agent(agentId);
  if (!agent) return undefined;
  const rooms = [...new Set([agent.room, ...Object.keys(agent.comm ?? {})].filter((r): r is string => !!r))];
  const posts = rooms.flatMap(room => source.posts(room, AREA_POSTS).filter(post => (post.at ?? 0) >= now - DAY_MS).map(post => ({ ...post, room })));
  return { agent, aliases: [...source.aliases(agent.id)], posts };
}

/** The agent's input as the chat server's route answers it; each read stops after 30 s. */
export async function apiAreaInput(server: string, agentId: string, get: typeof fetch = fetch): Promise<AreaInput> {
  const res = await get(`${server}/api/agents/${encodeURIComponent(agentId)}/area-input`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`the chat at ${server} answered ${res.status} for ${agentId}'s area input: ${(await res.text()).slice(0, 300)}`);
  return await res.json() as AreaInput;
}
