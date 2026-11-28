import type { RunStatus } from "./types.ts";

/**
 * An agent's status after a status event of its own work thread. The event carries only the thread's own turn, while the agent's summary
 * also counts its jobs (server/agents.ts `agentStatus`), and the server sends no new summary while that stays working. On 11-29 agent
 * factory's card read "Idle" beside "6 working" jobs, and its sidebar row sat under Idle, each time its own turn ended while its jobs ran.
 */
export function agentStatusAfter(own: RunStatus, agent: string, jobs: readonly { status: RunStatus; archived?: boolean; agent?: { id: string } }[]): RunStatus {
  if (own === "working" || own === "failed") return own;
  return jobs.some((job) => !job.archived && job.agent?.id === agent && job.status === "working") ? "working" : own;
}
