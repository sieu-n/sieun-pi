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
}

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Why the call `method path` of test agent `agent` is refused, or undefined when it may go on. */
export function fenceRefusal(deps: FenceGuardDeps, agent: string, method: string, path: string): string | undefined {
  const record = deps.agentOf(agent);
  if (!record?.test) return `${FENCE_AGENT_HEADER} names ${agent}, which is no test agent`;
  if (READS.has(method)) return undefined;
  const own = (id: string): boolean => deps.agentOf(decodeURIComponent(id).split(":")[0]!)?.id === record.id;
  const wake = /^\/api\/threads\/([^/]+)\/wakes(\/[^/]+)?$/.exec(path);
  if (wake && (method === "POST" || method === "DELETE")) return own(wake[1]!) ? undefined : `the thread ${wake[1]} is not ${agent}'s`;
  const workspace = /^\/api\/c\/([^/]+)\/workspace(\/[^/]+)?$/.exec(path);
  if (workspace && method === "POST") return own(workspace[1]!) ? undefined : `the conversation ${workspace[1]} is not ${agent}'s`;
  if (method === "POST" && /^\/wiki\/api\/agent\/(sessions(\/.*)?|assets|verify)$/.test(path)) return undefined;
  const slug = record.slug ?? record.id.replace(/^ag_/, "");
  if ((method === "PUT" || method === "PATCH") && path.startsWith(`/wiki/agents/${slug}/`)) return undefined;
  return `a test agent's fenced command changes only its own wakes, wiki session and workspace pages, and ${method} ${path} is none of them`;
}
