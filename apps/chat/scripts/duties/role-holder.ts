/**
 * Which agent holds a role (`AgentRole` in web/src/lib/api/types.ts), read from the agent records in chat.sqlite, as the chat server's
 * `Agents.holder` reads them. A duty helper that runs a role's checks finds its agent here, so no agent id is written into a helper (c281).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentRole } from "../../web/src/lib/api/types.ts";

export interface RoleAgent { id: string; name: string; roles?: AgentRole[]; archived?: boolean; test?: boolean }

/** The chat server's chat.sqlite: APPS_CHAT_DATA_DIR's, else ~/.pi/agent/chat's, as area-review.ts reads it. */
export const chatDbPath = (): string => join(process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"), "chat.sqlite");

/** The live agents among `agents` whose record holds `role`: not archived and not a walk's test agent. */
export const holders = (agents: readonly RoleAgent[], role: AgentRole): RoleAgent[] =>
  agents.filter(agent => !agent.archived && !agent.test && agent.roles?.includes(role));

/** Every agent record in chat.sqlite, read-only. */
export function agentRecords(dbPath: string = chatDbPath()): RoleAgent[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return (db.prepare("SELECT body FROM agents_agents").all() as { body: string }[]).map(row => JSON.parse(row.body) as RoleAgent);
  } finally {
    db.close();
  }
}

/** The one agent that holds `role`, or an error whose line says that none or several do. */
export function roleHolder(agents: readonly RoleAgent[], role: AgentRole): RoleAgent {
  const found = holders(agents, role);
  if (found.length === 1) return found[0]!;
  throw new Error(found.length
    ? `several agents hold the ${role} role: ${found.map(agent => agent.id).join(", ")}`
    : `no agent holds the ${role} role; the owner sets it with PUT /api/agents/:id/roles {"roles":["${role}"]}`);
}
