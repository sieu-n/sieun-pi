import { expect, type APIRequestContext, type Page } from "@playwright/test";

/** The AgentSummary fields the specs read; the full type is web/src/lib/api/types.ts. */
export interface Agent {
  id: string;
  kind: "chat" | "job";
  name: string;
  model: { provider: string; id: string; label: string } | null;
  thinkingLevel: string | null;
  status: "working" | "idle" | "sleeping" | "failed";
  parent: { id: string; name: string } | null;
  archived: boolean;
  /** For a job: the registered agent it works for. */
  agent?: { id: string; name: string };
}

/** The server's own list of registered agents through the dev proxy, so each spec checks the page against the same data in fixture mode and on pi-host. */
export async function listAgents(request: APIRequestContext): Promise<Agent[]> {
  const response = await request.get("/api/agents");
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as Agent[]).filter((agent) => !agent.archived);
}

/** Each live job that works for a registered agent. */
export async function listJobs(request: APIRequestContext): Promise<Agent[]> {
  const response = await request.get("/api/jobs");
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as Agent[]).filter((job) => !job.archived);
}

/** A row of an agent's Jobs list; the full type is `AgentJob` in web/src/lib/api/types.ts. */
export interface JobRow { id: string; name: string; kind: "job" | "duty" | "root job"; status: Agent["status"]; createdAt: number | null; parent: string | null; depth: number; archived: boolean; under?: string }

/** Every row of an agent's Jobs list, archived ones too, as its page reads them; its config carries only the list's first screen. */
export async function jobsOf(request: APIRequestContext, agent: string): Promise<JobRow[]> {
  const response = await request.get(`/api/agents/${encodeURIComponent(agent)}/jobs`);
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { jobs: JobRow[] }).jobs;
}

/** An agent's DM room: `ag_<slug>` talks in `dm_<slug>`; a job opens as itself. */
export const roomOf = (id: string): string => (id.startsWith("ag_") ? `dm_${id.slice(3)}` : id);

/**
 * Archives an agent a spec made. The route takes the agent's room: a PATCH of the bare `ag_` id answers 400 "No thread", which nine cleanups
 * did until 11-30 without reading the answer, so their agents stayed in every later list of the run. The check is soft, so a cleanup
 * that fails after the test's own error leaves that error first.
 */
export async function archiveAgent(request: APIRequestContext, id: string): Promise<void> {
  const response = await request.patch(`/api/c/${encodeURIComponent(roomOf(id))}`, { data: { archived: true } });
  expect.soft(response.ok(), `archive ${id}: ${response.status()}`).toBe(true);
}

export const grid = (page: Page) => page.getByRole("grid");
export const card = (page: Page, agent: Pick<Agent, "id">) => page.locator(`[role="gridcell"][data-agent-id="${agent.id}"]`);

/** The page's own New agent button; the Agents sidebar has a "+" with the same name. */
export const newAgentButton = (page: Page) => page.getByTestId("main-panel").getByRole("button", { name: "New agent" });
/** An agent's page, the main view at `#/agents/<id>`. */
export const agentPage = (page: Page) => page.getByTestId("agent-config");
export const agentsSidebar = (page: Page) => page.locator('[data-testid="sidebar"][data-root="agents"]');
export const sidebarRow = (page: Page, agent: Pick<Agent, "id">) => agentsSidebar(page).locator(`a[href="#/agents/${encodeURIComponent(agent.id)}"]`);

/** The Active and Archived tabs above the grid. */
export const agentsFilter = (page: Page) => page.getByRole("tablist", { name: "Agents to show" });

/** The first load in a fresh browser pulls every module from the dev server, which can take longer than the default 5 s. */
export async function openAgents(page: Page) {
  await page.goto("/#/agents");
  await expect(agentsFilter(page)).toBeVisible({ timeout: 20_000 });
}

/** A name no other run uses, so parallel specs and reruns never collide. */
export const uniqueName = (prefix: string) => `${prefix} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
