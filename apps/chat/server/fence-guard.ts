/**
 * What a test agent's fenced command may change through this server. Its network reaches this server only through pi-host's chat proxy
 * (packages/pi-host/src/durable/fence-net.ts), which puts `x-pi-fence-agent: <agent id>` on each call, so such a call is the test agent's
 * and never the owner's. It reads its own threads, its own agent, the rooms it reaches, the wiki and the lists `OWN_LISTS` cuts to its own
 * rows, and of the writes it makes only those its own skills make for its own threads:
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

/** The reads open to it that show nothing of another agent; its search reads as its own work thread (http.ts `handle`). */
const OPEN_READS = new Set(["/api/ready", "/api/models", "/api/corrections", "/api/search"]);

/**
 * The lists a test agent's fenced read gets cut to its own rows (`ownRows`). On 12-03 two blind runs' work threads read GET /api/agents
 * with curl, and its rows' previews showed the designer's and API portal's newest tool calls, one about agent factory's fresh-builder test
 * and one about its swap-in replay (threads 8a70cf2b entry 95, d06eb712 entry 273).
 */
const OWN_LISTS = new Set(["/api/agents", "/api/jobs", "/api/directory", "/api/rooms", "/api/dms", "/api/conversations"]);

/** What a test agent's fenced reads show of the chat: its agent, its own threads and the rooms its search reaches. */
export interface FenceScope { agent: string; threads: readonly string[]; rooms: readonly string[] }

type Row = Record<string, unknown>;
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((row): row is Row => Boolean(row) && typeof row === "object") : []);
const idOf = (row: Row | undefined): string => (typeof row?.id === "string" ? row.id : "");

/** The answer to a fenced read of `path` as its agent may see it: an `OWN_LISTS` list keeps its own rows, and any other answer stays. */
export function ownRows(path: string, value: unknown, scope: FenceScope): unknown {
  const mine = (row: Row): boolean => idOf(row) === scope.agent;
  const myJob = (row: Row): boolean => idOf(row.agent as Row | undefined) === scope.agent;
  const myRoom = (row: Row): boolean => scope.rooms.includes(idOf(row));
  const myConversation = (row: Row): boolean => myRoom(row) || scope.threads.includes(idOf(row).split(":")[0]!);
  if (path === "/api/agents") return rowsOf(value).filter(mine);
  if (path === "/api/jobs") return rowsOf(value).filter(myJob);
  if (path === "/api/rooms" || path === "/api/dms") return rowsOf(value).filter(myRoom);
  if (path === "/api/conversations") return rowsOf(value).filter(myConversation);
  if (path === "/api/directory") {
    const lists = value && typeof value === "object" ? value as Row : {};
    return { agents: rowsOf(lists.agents).filter(mine), jobs: rowsOf(lists.jobs).filter(myJob), rooms: rowsOf(lists.rooms).filter(myRoom) };
  }
  return value;
}

/** Why the call `method path` of test agent `agent` is refused, or undefined when it may go on. */
export function fenceRefusal(deps: FenceGuardDeps, agent: string, method: string, path: string): string | undefined {
  const record = deps.agentOf(agent);
  if (!record?.test) return `${FENCE_AGENT_HEADER} names ${agent}, which this server does not answer for`;
  const own = (id: string): boolean => deps.agentOf(decodeURIComponent(id).split(":")[0]!)?.id === record.id;
  if (READS.has(method)) {
    // The pages and the wiki, whose routes keep their own reach (wiki/routes.ts), and the reads above.
    if (!path.startsWith("/api/") || OPEN_READS.has(path) || OWN_LISTS.has(path)) return undefined;
    // A room's posts, replies and outputs.
    const room = /^\/api\/c\/([^/]+)(?:\/|$)/.exec(path)?.[1];
    if (room !== undefined) {
      const reach = deps.reach?.(record.id);
      return reach && [...reach.rooms, ...reach.threads].includes(decodeURIComponent(room)) ? undefined : `no room ${decodeURIComponent(room)} is open to this agent`;
    }
    // Its own threads' and its own agent's routes, such as its board, wakes and memory.
    const thread = /^\/api\/threads\/([^/]+)(?:\/|$)/.exec(path)?.[1];
    if (thread !== undefined) return own(thread) ? undefined : `the thread ${decodeURIComponent(thread)} is not open to this agent`;
    const of = /^\/api\/agents\/([^/]+)(?:\/|$)/.exec(path)?.[1];
    if (of !== undefined) return decodeURIComponent(of) === record.id ? undefined : `the agent ${decodeURIComponent(of)} is not open to this agent`;
    // Every other read, such as the owner's boards, For you, sidebar, usage, search feed, images and hosts, shows other agents' work.
    return `${path} is not open to this agent`;
  }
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
