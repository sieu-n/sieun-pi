import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { agentPage, agentsSidebar, grid, listAgents, listJobs, roomOf, sidebarRow, uniqueName, type Agent } from "./helpers.ts";

/** The Agents root's own sidebar: All agents, then live agents grouped by state, each row opening the agent's page as the main view. */

// Chrome drops in-flight dev-server loads with ERR_NETWORK_CHANGED when the box's interfaces change, so one rerun covers that.
test.describe.configure({ retries: 1 });

type Json = Record<string, unknown>;
const section = (page: Page, id: string) => agentsSidebar(page).locator(`[data-section="${id}"]`);

/**
 * Fakes /api/live in the page (test/fake-live.ts) and gives the named agents the statuses the test needs and every other agent idle, as the
 * server's hello, agent and status events would. The fixture's agents really run (a duty check-in wakes them about 30 s after boot) and other
 * specs make agents and post to them meanwhile, so a status event for an agent's id, work thread or DM is rewritten too.
 * An agent that is anything but working here has no working job either, as the server's own rule says (server/agents.ts `agentStatus`): the
 * page gives an agent whose own turn ended the status working while one of its jobs works (agent-status.ts), and the fixture's seed leaves one
 * agent with a running job.
 * The status each conversation id carries is kept in the page's sessionStorage, so a reload keeps rewriting the agents its hello sends as ids.
 */
async function withStatuses(page: Page, statuses: Record<string, Agent["status"]>): Promise<void> {
  await fakeLive(page, {
    arg: statuses,
    fromServer: (text, _socket, statuses) => {
      if (!/^\{"type":"(hello|list_part|job|agent|status)"/.test(text)) return text;
      const statusOf = (id: unknown): string => statuses[id as string] ?? "idle";
      const apply = (agent: Json): Json => ({ ...agent, status: statusOf(agent.id) });
      /** The status each agent's conversation ids carry: the agent's id, its work thread and its DM. */
      const kept = window as unknown as { sidebarSpecStatuses?: Map<string, string> };
      const byConversation = (kept.sidebarSpecStatuses ??= new Map(JSON.parse(sessionStorage.getItem("sidebar.spec:byConversation") ?? "[]") as [string, string][]));
      const size = byConversation.size;
      const keep = () => {
        if (byConversation.size !== size) sessionStorage.setItem("sidebar.spec:byConversation", JSON.stringify([...byConversation]));
      };
      const remember = (agent: Json) => {
        for (const key of [agent.id, agent.thread, agent.room]) if (typeof key === "string") byConversation.set(key, statusOf(agent.id));
      };
      const calm = (job: Json): Json => {
        if (statusOf((job.agent as Json | undefined)?.id) === "working" || job.status !== "working") return job;
        byConversation.set(job.id as string, "idle");
        return { ...job, status: "idle" };
      };
      const event = JSON.parse(text) as Json;
      let out = text;
      if (event.type === "hello") {
        // Since p558 a page that kept the agents gets none (`same`) or only those it does not hold in full (`delta.agents`, the rest as
        // ids), and keeps its own rewritten copies of the others (shared/hello-parts.ts), so only full entries are rewritten here.
        const delta = event.delta as { agents?: (string | Json)[] } | undefined;
        const full = [...(event.agents as Json[] | undefined) ?? [], ...(delta?.agents ?? []).filter((entry): entry is Json => typeof entry !== "string")];
        full.forEach(remember);
        const agents = event.agents ? { agents: (event.agents as Json[]).map(apply) } : {};
        const deltaAgents = delta?.agents ? { delta: { ...delta, agents: delta.agents.map((entry) => (typeof entry === "string" ? entry : apply(entry))) } } : {};
        out = JSON.stringify({ ...event, ...agents, ...deltaAgents, jobs: (event.jobs as Json[]).map(calm) });
      } else if (event.type === "list_part") {
        out = JSON.stringify({ ...event, jobs: (event.jobs as Json[]).map(calm) });
      } else if (event.type === "job") {
        out = JSON.stringify({ ...event, job: calm(event.job as Json) });
      } else if (event.type === "agent") {
        remember(event.agent as Json);
        out = JSON.stringify({ ...event, agent: apply(event.agent as Json) });
      } else if (event.type === "status" && byConversation.has(event.conversation as string)) {
        out = JSON.stringify({ ...event, status: byConversation.get(event.conversation as string) });
      }
      keep();
      return out;
    },
  });
}

/**
 * An agent of the test's own, which the sidebar lists. A spec archives the agents it made at its end, so a test that works the first
 * agents of the server's list loses a row when one is another spec's: on 11-30 manage.spec.ts:66 archived its "spec sidebar" agent while
 * the first test here had it under Working (~/work/send-scroll-red/runs/folder-agents-2.log).
 */
async function ownAgent(request: APIRequestContext, label: string): Promise<Agent> {
  const response = await request.post("/api/agents", { data: { name: uniqueName(label) } });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Agent;
}

/** Archives the test's agents as test agents, so no list of the owner's keeps them. */
async function archive(request: APIRequestContext, agents: readonly Agent[]): Promise<void> {
  await Promise.all(agents.map((agent) => request.patch(`/api/c/${roomOf(agent.id)}`, { data: { archived: true, test: true } })));
}

async function openSidebar(page: Page, hash = "#/agents") {
  await page.goto(`/${hash}`);
  await expect(agentsSidebar(page).getByRole("link", { name: "All agents" })).toBeVisible({ timeout: 20_000 });
}

test("the sidebar groups live agents into Working, Failed and Idle, with All agents on top", async ({ page, request }) => {
  const made = await Promise.all(["side working", "side waiting", "side failed", "side idle"].map((label) => ownAgent(request, label)));
  const [working, waiting, failed, idle] = made as [Agent, Agent, Agent, Agent];
  try {
    await withStatuses(page, { [working.id]: "working", [waiting.id]: "sleeping", [failed.id]: "failed" });
    await openSidebar(page);
    await expect(agentsSidebar(page).locator("h1")).toHaveText("Agents");
    await expect(agentsSidebar(page).getByRole("link", { name: "All agents" })).toHaveAttribute("aria-current", "page");
    await expect(agentsSidebar(page).locator("[data-section]")).toHaveCount(3);
    expect(await agentsSidebar(page).locator("[data-section]").evaluateAll((els) => els.map((el) => el.getAttribute("data-section")))).toEqual(["working", "failed", "idle"]);

    const names = (list: Agent[]) => list.map((a) => a.name).sort((a, b) => a.localeCompare(b));
    await expect(section(page, "working").locator("[data-sidebar-row] .label")).toHaveText(names([working, waiting]));
    await expect(section(page, "failed").locator("[data-sidebar-row] .label")).toHaveText(names([failed]));
    await expect(section(page, "idle").locator(`a[href="#/agents/${idle.id}"]`)).toHaveCount(1);
    await expect(sidebarRow(page, working)).toHaveAttribute("data-working", "true");
    await expect(sidebarRow(page, waiting)).not.toHaveAttribute("data-working", "true");
    await expect(section(page, "working").locator(".count")).toHaveText("2");
  } finally {
    await archive(request, made);
  }
});

test("Failed shows only while an agent failed", async ({ page, request }) => {
  const made = [await ownAgent(request, "side calm")];
  try {
    await withStatuses(page, {});
    await openSidebar(page);
    await expect(section(page, "failed")).toHaveCount(0);
    await expect(section(page, "working")).toContainText("Nobody is working.");
    await expect(section(page, "idle").locator(`a[href="#/agents/${made[0]!.id}"]`)).toHaveCount(1);
  } finally {
    await archive(request, made);
  }
});

test("a row opens the agent's page as the main view and stays selected, also while one of its jobs is open", async ({ page, request }) => {
  const [agents, jobs] = await Promise.all([listAgents(request), listJobs(request)]);
  test.skip(!agents.length, "no agents on this server");
  const agent = agents.find((a) => jobs.some((job) => job.agent?.id === a.id)) ?? agents[0]!;
  await openSidebar(page);
  await sidebarRow(page, agent).click();
  await expect(page).toHaveURL(new RegExp(`#/agents/${agent.id}$`));
  await expect(agentPage(page)).toHaveAttribute("data-agent-id", agent.id);
  await expect(grid(page)).toHaveCount(0);
  await expect(sidebarRow(page, agent)).toHaveAttribute("aria-current", "page");
  await expect(agentsSidebar(page).getByRole("link", { name: "All agents" })).not.toHaveAttribute("aria-current", "page");

  const job = jobs.find((entry) => entry.agent?.id === agent.id);
  if (job) {
    await page.goto(`/#/agents/${encodeURIComponent(job.id)}`);
    await expect(agentPage(page)).toHaveAttribute("data-agent-id", job.id, { timeout: 20_000 });
    await expect(sidebarRow(page, agent)).toHaveAttribute("aria-current", "page");
  }

  await agentsSidebar(page).getByRole("link", { name: "All agents" }).click();
  await expect(page).toHaveURL(/#\/agents$/);
  await expect(grid(page)).toBeVisible();
  await expect(agentPage(page)).toHaveCount(0);
});

test("a deep link with an old section opens the page on its new tab with its row selected", async ({ page, request }) => {
  const made = [await ownAgent(request, "side link")];
  const agent = made[0]!;
  try {
    await openSidebar(page, `#/agents/${agent.id}?section=swarm`);
    await expect(page).toHaveURL(new RegExp(`#/agents/${agent.id}\\?section=threads$`));
    await expect(agentPage(page).getByRole("tab", { name: "Threads" })).toHaveAttribute("aria-selected", "true");
    await expect(sidebarRow(page, agent)).toHaveAttribute("aria-current", "page");
  } finally {
    await archive(request, made);
  }
});

test("a folded group hides its rows but keeps the open agent, and stays folded after a reload", async ({ page, request }) => {
  const made = await Promise.all(["side open", "side folded"].map((label) => ownAgent(request, label)));
  const open = made[0]!;
  try {
    await withStatuses(page, {});
    await openSidebar(page, `#/agents/${open.id}`);
    const idle = section(page, "idle");
    await idle.getByRole("button", { name: /^Idle/ }).click();
    await expect(idle.getByRole("button", { name: /^Idle/ })).toHaveAttribute("aria-expanded", "false");
    await expect(idle.locator("[data-sidebar-row] .label")).toHaveText([open.name]);
    await page.reload();
    await expect(section(page, "idle").locator("[data-sidebar-row] .label")).toHaveText([open.name], { timeout: 20_000 });
    await section(page, "idle").getByRole("button", { name: /^Idle/ }).click();
    for (const agent of made) await expect(section(page, "idle").locator(`a[href="#/agents/${agent.id}"]`)).toHaveCount(1);
  } finally {
    await archive(request, made);
  }
});

test("the sidebar's New agent opens the one Create agent dialog", async ({ page, request }) => {
  const agent = (await listAgents(request))[0];
  test.skip(!agent, "no agents on this server");
  await openSidebar(page, `#/agents/${agent!.id}`);
  await agentsSidebar(page).getByRole("button", { name: "New agent" }).click();
  const dialog = page.getByRole("dialog", { name: "Create agent" });
  await expect(dialog).toHaveCount(1);
  await expect(dialog.getByRole("textbox", { name: "Name" })).toBeFocused();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`#/agents/${agent!.id}$`));
});
