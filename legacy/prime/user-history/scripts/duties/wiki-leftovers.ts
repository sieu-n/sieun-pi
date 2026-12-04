import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Agent factory's d13 list of core wiki pages that are agent leftovers (c283), `{ at, rows: [{ path, verdict, writer, mover, kind, why, move_to,
 * first_seen_leftover }] }`. d3 (wiki-tidiness.ts) flags a row left for a day whose mover is its own agent, and d1 (wiki-skill-facts.ts) skips every row's page.
 */
export const LEFTOVERS_FILE = join(homedir(), ".pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json");
/** The writer's own Area review runs daily and moves its rows first, so d3 counts a row only after a day (agent factory's proposal, 12-05). */
export const LEFTOVER_GRACE_MS = 24 * 3_600_000;
/** d13 rewrites the list daily; 36 h leaves 12 h for a late run, as core-wiki.ts ROUND_MAX_AGE_H does. */
export const LEFTOVERS_MAX_AGE_MS = 36 * 3_600_000;

/** `mover` is the agent that moves the page out, the row's writer when the row names none. */
export interface Leftover { path: string; writer: string; mover: string; kind: string; why: string; moveTo: string | null; firstSeen: string }

/**
 * The rows of the leftover list over `graceMs` old, by page path; it throws on a file that is not a fresh `{ at, rows: [...] }`.
 * d3 (wiki-tidiness.ts) waits LEFTOVER_GRACE_MS, and d1 (wiki-skill-facts.ts) passes 0, because it must never re-date a leftover page.
 */
export function parseLeftovers(text: string, now: number, graceMs = LEFTOVER_GRACE_MS): Map<string, Leftover> {
  const value = JSON.parse(text) as { at?: unknown; rows?: unknown } | null;
  const rows = value?.rows;
  if (!Array.isArray(rows)) throw new Error("no rows array");
  const at = typeof value?.at === "string" ? Date.parse(value.at) : NaN;
  if (!(now - at <= LEFTOVERS_MAX_AGE_MS)) throw new Error(`list written at ${String(value?.at)}, over ${LEFTOVERS_MAX_AGE_MS / 3_600_000} h ago`);
  const out = new Map<string, Leftover>();
  for (const row of rows as Record<string, unknown>[]) {
    if (typeof row?.path !== "string" || typeof row.first_seen_leftover !== "string") continue;
    if (row.verdict !== undefined && row.verdict !== "leftover") continue;
    const seen = Date.parse(row.first_seen_leftover);
    if (graceMs > 0 && !(now - seen > graceMs)) continue;
    const moveTo = row.move_to as { where?: unknown; path?: unknown } | null | undefined;
    const writer = typeof row.writer === "string" && row.writer ? row.writer : "unknown";
    out.set(row.path, {
      path: row.path, writer, mover: typeof row.mover === "string" && row.mover ? row.mover : writer,
      kind: typeof row.kind === "string" ? row.kind : "", why: typeof row.why === "string" ? row.why : "",
      moveTo: typeof moveTo?.path === "string" && moveTo.path ? `${typeof moveTo.where === "string" ? `${moveTo.where} ` : ""}${moveTo.path}` : null, firstSeen: row.first_seen_leftover,
    });
  }
  return out;
}
