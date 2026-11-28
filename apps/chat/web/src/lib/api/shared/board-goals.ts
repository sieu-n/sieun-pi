/**
 * A board's goals as an agent's Board tab lists them, counted the same way as the board's totals in the agent's config (server
 * agent-config.ts `boardSummary`). The tab draws them from the board the page keeps (`reads.board`), which the socket's events keep current;
 * until 11-29 the config carried a row per goal, 95 rows and 12 KB of JSON for agent factory, in every read of it.
 */
import type { PlanItem, PlanStatus } from "./types.ts";

/** The open and done steps among `items` and every step under them; a dropped step counts as neither. */
export function stepCounts(items: readonly PlanItem[]): { open: number; done: number } {
  let open = 0;
  let done = 0;
  const visit = (list: readonly PlanItem[]): void => {
    for (const item of list) {
      if (item.status === "done") done += 1;
      else if (item.status !== "dropped") open += 1;
      visit(item.children);
    }
  };
  visit(items);
  return { open, done };
}

export interface GoalRow { id: string; text: string; status: PlanStatus; open: number; done: number }

/** Each top-level item of a plan with the steps under it counted. */
export const goalRows = (plan: readonly PlanItem[]): GoalRow[] => plan.map(item => ({ id: item.id, text: item.text, status: item.status, ...stepCounts(item.children) }));
