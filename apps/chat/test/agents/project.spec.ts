import { expect, test as base, type Page } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { agentPage, archiveAgent, card, listAgents, newAgentButton, openAgents, uniqueName } from "./helpers.ts";

/**
 * A fixture archives the agents a test made, which the test names in `made` as it learns their ids. A `finally` in the test body ran only
 * after a test timeout had closed the request context, and its error replaced the test's own: on 12-01 the first test's 30 s timeout
 * showed only "apiRequestContext.patch: Target page, context or browser has been closed" (~/work/p445-agents-reds/runs/last-10.log).
 */
const test = base.extend<{ made: string[] }>({
  made: async ({ request }, use) => {
    const ids: string[] = [];
    await use(ids);
    for (const id of ids) await archiveAgent(request, id);
  },
});

// Chrome drops in-flight dev-server loads with ERR_NETWORK_CHANGED when the box's interfaces change, so one rerun covers that.
test.describe.configure({ retries: 1 });

interface Projects { projects: { path: string; name: string }[]; default: string | null; home: string }
type Json = Record<string, unknown>;

const panel = (page: Page) => page.getByTestId("agent-config");
const project = (page: Page) => panel(page).locator('[data-fact="cwd"]');
const projectsRead = (page: Page) => page.waitForResponse((answer) => new URL(answer.url()).pathname === "/api/projects" && answer.ok());

test("a new agent runs in the project picked in the dialog", async ({ page, made }) => {
  await openAgents(page);
  // The folder the dialog starts on is checked against the list the dialog itself read: the default is the folder most agents run in
  // (server/projects.ts), which other specs' agents can change after a list read before the load.
  const read = projectsRead(page);
  await newAgentButton(page).click();
  const list = (await (await read).json()) as Projects;
  test.skip(list.projects.length < 2, "needs two project folders on this server");
  const second = list.projects[1]!;
  const dialog = page.getByRole("dialog", { name: "Create agent" });
  const picker = dialog.getByRole("combobox", { name: "Project folder" });
  await expect(picker).toHaveValue(list.default!);
  await picker.selectOption(second.path);
  const name = uniqueName("spec project");
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByRole("button", { name: "Create agent" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/c\/dm_[^/?]+$/);
  const id = `ag_${decodeURIComponent(page.url().split("#/c/")[1]!).slice(3)}`;
  made.push(id);

  // The agent's page opens by its address. A click at a point of its card can land on another card when the grid sorts under it, and
  // cards.spec.ts covers the click.
  await page.goto(`/#/agents/${encodeURIComponent(id)}`);
  await expect(agentPage(page)).toHaveAttribute("data-agent-id", id);
  await expect(project(page)).toHaveAttribute("data-project", "yes");
  await expect(project(page).locator("code")).toHaveAttribute("title", second.path);
  await expect(project(page).getByText("No project", { exact: true })).toHaveCount(0);
});

// The move gets its own test with an agent made over the API: at box load 280 the Agents page load and the dialog above took up to 29 of
// the 30 s a test has, in a run where each page step took 1 to 7 s, and the move needs neither.
test("an agent's panel moves it to another project folder and refuses the home folder", async ({ page, request, made }) => {
  const list = (await (await request.get("/api/projects")).json()) as Projects;
  test.skip(list.projects.length < 2, "needs two project folders on this server");
  const [first, second] = list.projects as [Projects["projects"][0], Projects["projects"][0]];
  const agent = (await (await request.post("/api/agents", { data: { name: uniqueName("spec project move"), cwd: second.path } })).json()) as { id: string };
  made.push(agent.id);
  const id = agent.id;
  await page.goto(`/#/agents/${encodeURIComponent(id)}`);
  await expect(project(page).locator("code")).toHaveAttribute("title", second.path, { timeout: 20_000 });

  await project(page).getByRole("button", { name: "Change project folder" }).click();
  await project(page).getByRole("combobox", { name: "Project folder" }).selectOption(first.path);
  await project(page).getByRole("button", { name: "Move" }).click();
  await expect(page.getByText("Its next turn runs in the new folder")).toBeVisible();
  await expect(project(page).locator("code")).toHaveAttribute("title", first.path);
  const config = (await (await request.get(`/api/agents/${encodeURIComponent(id)}/config`)).json()) as { runs: { cwd: string; project: boolean } };
  expect(config.runs).toMatchObject({ cwd: first.path, project: true });

  await project(page).getByRole("button", { name: "Change project folder" }).click();
  await project(page).getByRole("combobox", { name: "Project folder" }).selectOption({ label: "Other folder…" });
  await project(page).getByRole("textbox", { name: "Project folder path" }).fill(list.home);
  await project(page).getByRole("button", { name: "Move" }).click();
  await expect(project(page).getByRole("alert")).toContainText("home folder");
  await expect(project(page).locator("code")).toHaveAttribute("title", first.path);
});

/** Watches /api/live. Once `drive()` ran, the server's own status and card events are held back, and `send` puts the test's on the socket. */
async function socketOf(page: Page) {
  const live = await fakeLive(page, {
    fromServer: (text, socket) => (socket.vars.driving === true && /^\{"type":"(status|agent)"/.test(text) ? null : text),
  });
  const card = (id: string): Json | undefined => {
    let found: Json | undefined;
    for (const socket of live.sockets) {
      for (const text of socket.heard) {
        const event = JSON.parse(text) as Json;
        if (event.type === "hello") for (const agent of event.agents as Json[]) if (agent.id === id) found = agent;
        if (event.type === "agent" && (event.agent as Json).id === id) found = event.agent as Json;
      }
    }
    return found;
  };
  return { drive: () => live.set("driving", true), card, send: (event: Json) => live.send(JSON.stringify(event)) };
}

// Until 12-01 the Change form closed at every new card of its agent: at each model call of a busy agent, and when a new agent's comm
// thread was made, 343 to 1,314 ms after the create in a folder run (prompt.spec.ts). The first test's pick then waited its whole 30 s for
// a list that was gone, in 1 of 10 folder runs. This test opens the form and sends both changes over the socket.
test("the Change form of an agent's project folder stays open while the agent's card changes", async ({ page, request, made }) => {
  const list = (await (await request.get("/api/projects")).json()) as Projects;
  test.skip(list.projects.length < 2, "needs two project folders on this server");
  // No test agent: the page's live list, which gives the panel its card, leaves those out.
  const agent = (await (await request.post("/api/agents", { data: { name: uniqueName("spec move form") } })).json()) as { id: string };
  made.push(agent.id);
  const live = await socketOf(page);
  await page.goto(`/#/agents/${encodeURIComponent(agent.id)}`);
  const change = project(page).getByRole("button", { name: "Change project folder" });
  await expect(change).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => live.card(agent.id)?.id, { message: "the page's socket named the agent" }).toBe(agent.id);
  const current = await project(page).locator("code").getAttribute("title");
  const other = list.projects.find((folder) => folder.path !== current)!;
  await live.drive();

  await change.click();
  const picker = project(page).getByRole("combobox", { name: "Project folder" });
  await expect(picker).toBeEnabled();

  await live.send({ type: "status", conversation: agent.id, status: "working" });
  await expect(panel(page).locator(".line")).toHaveAttribute("data-status", "working");
  await expect(picker, "the form is open after a status event").toBeVisible();

  await live.send({ type: "agent", agent: { ...live.card(agent.id)!, status: "idle", preview: "its comm thread is made" } });
  await expect(panel(page).locator(".line")).toHaveAttribute("data-status", "idle");
  await expect(picker, "the form is open after a new card").toBeVisible();

  await picker.selectOption(other.path);
  await project(page).getByRole("button", { name: "Move" }).click();
  await expect(page.getByText("Its next turn runs in the new folder")).toBeVisible();
  await expect(project(page).locator("code")).toHaveAttribute("title", other.path);
  await expect(picker).toHaveCount(0);
});

test("where no agent runs in a listed folder yet, the dialog asks for a pick and makes the agent in the picked folder", async ({ page, request, made }) => {
  const list = (await (await request.get("/api/projects")).json()) as Projects;
  test.skip(list.projects.length < 2, "needs two project folders on this server");
  const second = list.projects[1]!;
  // A live server answers default null until one of its agents runs in a listed folder (server/projects.ts); the fixture has a default.
  await page.route("**/api/projects", (route) => route.fulfill({ json: { ...list, default: null } }));

  await openAgents(page);
  await newAgentButton(page).click();
  const dialog = page.getByRole("dialog", { name: "Create agent" });
  const picker = dialog.getByRole("combobox", { name: "Project folder" });
  await expect(picker.locator("option:checked")).toHaveText("Pick a folder…");
  const name = uniqueName("spec pick");
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByRole("button", { name: "Create agent" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Pick the project folder");

  await picker.selectOption(second.path);
  await dialog.getByRole("button", { name: "Create agent" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/c\/dm_[^/?]+$/);
  const id = `ag_${decodeURIComponent(page.url().split("#/c/")[1]!).slice(3)}`;
  made.push(id);
  const config = (await (await request.get(`/api/agents/${encodeURIComponent(id)}/config`)).json()) as { runs: { cwd: string } };
  expect(config.runs.cwd).toBe(second.path);
});

test("an agent in the home folder is flagged as no project in its Brief", async ({ page, request }) => {
  const home = ((await (await request.get("/api/projects")).json()) as Projects).home;
  let found: string | null = null;
  for (const agent of (await listAgents(request)).filter((a) => a.kind === "chat")) {
    const config = (await (await request.get(`/api/agents/${encodeURIComponent(agent.id)}/config`)).json()) as { runs: { cwd: string } };
    if (config.runs.cwd === home) found = agent.id;
  }
  test.skip(!found, "no agent in the home folder on this server");
  await openAgents(page);
  await card(page, { id: found! }).click({ position: { x: 40, y: 120 } });
  await expect(project(page)).toHaveAttribute("data-project", "no");
  await expect(project(page).getByText("No project", { exact: true })).toBeVisible();
  await expect(project(page)).toContainText("reads no project's AGENTS.md");
  await expect(project(page).getByRole("button", { name: "Change project folder" })).toBeVisible();
});
