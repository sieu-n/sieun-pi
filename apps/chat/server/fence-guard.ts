/**
 * What a test agent's fenced command may change through this server. Its network reaches this server only through pi-host's chat proxy
 * (packages/pi-host/src/durable/fence-net.ts), which puts `x-pi-fence-agent: <agent id>` on each call, so such a call is the test agent's
 * and never the owner's. It reads as any local caller does, and of the writes it makes only those its own skills make for its own threads:
 * a wake on one of its threads (board.wake), its wiki session and workspace pages (wiki), and nothing else, so no board op, duty, agent,
 * room post, model change, archive, release, skill land or admin call. A header that names no test agent is refused too.
 *
 * On 12-02 a test agent at home in sieun-pi read two real agents' duties over this API before it pushed commit dc609a08a with gh and
 * started a release of this server (thread 90d8a92e, conversation 43).
 */
import { FENCE_AGENT_HEADER } from "../../../packages/pi-host/src/durable/fence.ts";

export { FENCE_AGENT_HEADER };

/** The agent a call came from through the chat proxy, or undefined for any other caller. */
export function fencedAgent(headers: Record<string, string | string[] | undefined>): string | undefined {
  const value = headers[FENCE_AGENT_HEADER];
  return typeof value === "string" && value ? value : Array.isArray(value) && value[0] ? value[0] : undefined;
}

export interface FenceGuardDeps {
  /** The agent id an agent id, room or thread id belongs to, and whether that agent is a test agent. */
  agentOf(id: string): { id: string; slug?: string; test?: boolean } | undefined;
  /**
   * The rooms and threads the test agent's search reaches (test-reach.ts `searchReach`, with its comm threads), which its reads of a room
   * keep to: on 12-02 a blind run read the owner's real thread that its ask replayed (ch_4c388a00/p100).
   */
  reach?(agent: string): { rooms: readonly string[]; threads: readonly string[] } | undefined;
}

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Why the call `method path` of test agent `agent` is refused, or undefined when it may go on. */
export function fenceRefusal(deps: FenceGuardDeps, agent: string, method: string, path: string): string | undefined {
  const record = deps.agentOf(agent);
  if (!record?.test) return `${FENCE_AGENT_HEADER} names ${agent}, which this server does not answer for`;
  if (READS.has(method)) {
    // A room's posts, replies and outputs, and the owner's search feed, which no `as` keeps to its reach.
    if (path === "/api/search/recent") return `the recent search feed is not open to this agent`;
    const room = /^\/api\/c\/([^/]+)(?:\/|$)/.exec(path)?.[1];
    const reach = room === undefined ? undefined : deps.reach?.(record.id);
    if (room !== undefined && (!reach || ![...reach.rooms, ...reach.threads].includes(decodeURIComponent(room)))) return `no room ${decodeURIComponent(room)} is open to this agent`;
    return undefined;
  }
  const own = (id: string): boolean => deps.agentOf(decodeURIComponent(id).split(":")[0]!)?.id === record.id;
  const wake = /^\/api\/threads\/([^/]+)\/wakes(\/[^/]+)?$/.exec(path);
  if (wake && (method === "POST" || method === "DELETE")) return own(wake[1]!) ? undefined : `the thread ${wake[1]} is not ${agent}'s`;
  const workspace = /^\/api\/c\/([^/]+)\/workspace(\/[^/]+)?$/.exec(path);
  if (workspace && method === "POST") return own(workspace[1]!) ? undefined : `the conversation ${workspace[1]} is not ${agent}'s`;
  // The wiki writes wiki/reach.ts `writeRefusal` leaves a test agent: its own folder's pages and sessions, and the publish check.
  const slug = record.slug ?? record.id.replace(/^ag_/, "");
  const folder = `agents/${slug}/`;
  const rest = path.startsWith("/wiki/") ? decodeURIComponent(path.slice("/wiki/".length)) : undefined;
  if (rest !== undefined && !rest.split("/").includes("..")
    && (rest.startsWith(folder) || rest.startsWith(`api/agent/sessions/${folder}`) || (rest === "api/agent/verify" && method === "POST"))) return undefined;
  return `this agent's commands change only its own wakes, wiki session and workspace pages, and ${method} ${path} is none of them`;
}
