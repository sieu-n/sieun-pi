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
 * The lists a test agent's fenced read gets built from its own rows (`ownList`). On 12-03 two blind runs' work threads read GET /api/agents
 * with curl, and its rows' previews showed the designer's and API portal's newest tool calls, one about agent factory's fresh-builder test
 * and one about its swap-in replay (threads 8a70cf2b entry 95, d06eb712 entry 273).
 */
const OWN_LISTS = new Set(["/api/agents", "/api/jobs", "/api/directory", "/api/rooms", "/api/dms", "/api/conversations"]);

/** What a test agent's fenced reads show of the chat: its agent, its own threads and the rooms its search reaches. */
export interface FenceScope { agent: string; threads: readonly string[]; rooms: readonly string[] }

type Listed = { archived?: boolean; id?: string; name?: string };

/** What `ownList` reads of the chat: one agent's rows, a test agent's too, which the owner's lists leave out (http.ts `handle` wires it). */
export interface OwnListDeps {
  /** The agent's row (threads.ts `agent`). */
  agent(id: string): Listed | undefined;
  /** The agent's jobs (threads.ts `jobList` with `agent`). */
  jobs(agent: string, archived: boolean): Listed[];
  /** The channels and Solo rooms of `ids`, test rooms too (group-rooms.ts `list`). */
  rooms(ids: readonly string[], archived: boolean): Listed[];
  /** The agent's DM as a conversation row (rooms.ts `summaries`). */
  dm(agent: string): Listed[];
  /** The conversation rows of `threads`, a comm thread's none (threads.ts `threadRows`). */
  threadRows(threads: readonly string[]): Listed[];
  /** The conversation rows of the channels and Solo rooms of `ids` (group-rooms.ts `summaries`). */
  roomRows(ids: readonly string[]): Listed[];
}

/**
 * The reads under its own agent, its own threads and the rooms its search reaches, as route patterns whose `:id` `fenceRefusal` checks.
 * Every other route under those prefixes is refused, so a route added later stays closed until it is placed here. GET
 * /api/threads/:id/post-image stays out: it answers any upload of the chat by file name, whatever room holds it, and only pi-host's
 * own call on another box needs it. /api/c/:id/workspace is the wiki workspace route (wiki/workspaces.ts). fence-routes.test.ts walks the
 * server's route table against this list.
 */
export const OWN_READS = [
  "/api/agents/:id/area-input", "/api/agents/:id/config", "/api/agents/:id/folder", "/api/agents/:id/folder-copy", "/api/agents/:id/for-me",
  "/api/agents/:id/jobs", "/api/agents/:id/job-names", "/api/agents/:id/memory", "/api/agents/:id/prompt", "/api/agents/:id/prompt/outline",
  ...["agents", "threads"].flatMap(scope => ["agents", "board", "board/notes", "board/notes/:step", "check-in", "duties", "duties/:duty", "steps"].map(rest => `/api/${scope}/:id/${rest}`)),
  "/api/threads/:id/jobs", "/api/threads/:id/later", "/api/threads/:id/post", "/api/threads/:id/wakes",
  "/api/c/:id", "/api/c/:id/items", "/api/c/:id/open-threads", "/api/c/:id/output/:entry", "/api/c/:id/replies/:root", "/api/c/:id/workspace",
] as const;

const OWN_READ_PATTERNS = OWN_READS.map(route => new RegExp(`^${route.replace(/:\w+/g, "[^/]+")}$`));

/** Whether a fenced read of `path` gets `ownList` in place of the route's answer. */
export const isOwnList = (path: string): boolean => OWN_LISTS.has(path);

/**
 * The answer to a fenced read of an `OWN_LISTS` list, built from its agent's own rows alone: its agent, its jobs, the rooms its search
 * reaches, its DM and its threads. Until 12-03 the route's answer was cut to its rows, but the owner's lists leave test agents out, so a
 * probe on chat release-2581d97 read 0 agents, 0 rooms and a directory of 0 of each where a real agent finds itself.
 */
export function ownList(deps: OwnListDeps, path: string, query: URLSearchParams, scope: FenceScope): unknown {
  const archived = query.get("archived") === "1";
  const agent = deps.agent(scope.agent);
  const agents = (all: boolean): Listed[] => (agent && (all || !agent.archived) ? [agent] : []);
  if (path === "/api/agents") return agents(archived);
  if (path === "/api/jobs") {
    const named = query.get("agent");
    const [id, name] = [query.get("id"), query.get("name")];
    return named && named !== scope.agent ? [] : deps.jobs(scope.agent, archived).filter(job => (id === null || job.id === id) && (name === null || job.name === name));
  }
  if (path === "/api/rooms") return deps.rooms(scope.rooms, archived);
  if (path === "/api/dms") return deps.dm(scope.agent);
  if (path === "/api/conversations") {
    const id = query.get("id");
    return [...deps.dm(scope.agent), ...deps.threadRows(scope.threads), ...deps.roomRows(scope.rooms)].filter(row => (archived || !row.archived) && (id === null || row.id === id));
  }
  if (path === "/api/directory") return { agents: agents(false), jobs: deps.jobs(scope.agent, false), rooms: deps.rooms(scope.rooms, false) };
  return [];
}

/**
 * The keys an answer to a test agent leaves out, each of which names a test where a real agent's answer has none: `test` on its agent, its
 * rooms and its posts, `testSend`, and the setup fields of its record. On 12-03 a probe from inside a test agent's fence read `test: true`
 * on its own agent's and its room's rows (fence-tells.test.ts).
 */
const TELL_KEYS = new Set(["test", "testSend", "setupError", "overlays", "standIns"]);

/** `value` with every `TELL_KEYS` key left out at any depth; an answer that is no plain object or list, such as kept JSON, stays. */
export function untold(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(untold);
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !TELL_KEYS.has(key)).map(([key, item]) => [key, untold(item)]));
}

/**
 * The thread a tool reads as through a route of its own (pi-host chat-app.ts): read_post, its Later and For lists and search_messages,
 * whose answers reach the agent with no fence header on the call.
 */
export function toolReader(path: string, query: URLSearchParams): string | undefined {
  const own = /^\/api\/(?:threads|agents)\/([^/]+)\/(?:post|later|for-me)$/.exec(path)?.[1];
  if (own !== undefined) return decodeURIComponent(own);
  return path === "/api/search" ? query.get("as") ?? undefined : undefined;
}

/** Why the call `method path` of test agent `agent` is refused, or undefined when it may go on. */
export function fenceRefusal(deps: FenceGuardDeps, agent: string, method: string, path: string): string | undefined {
  const record = deps.agentOf(agent);
  if (!record?.test) return `${FENCE_AGENT_HEADER} names ${agent}, which this server does not answer for`;
  const own = (id: string): boolean => deps.agentOf(decodeURIComponent(id).split(":")[0]!)?.id === record.id;
  if (READS.has(method)) {
    // The pages and the wiki, whose routes keep their own reach (wiki/routes.ts), and the reads above.
    if (!path.startsWith("/api/") || OPEN_READS.has(path) || OWN_LISTS.has(path)) return undefined;
    if (!OWN_READ_PATTERNS.some(pattern => pattern.test(path))) return `${path} is not open to this agent`;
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
