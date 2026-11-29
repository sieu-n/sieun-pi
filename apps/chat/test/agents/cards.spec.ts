import { expect, test, type Page } from "@playwright/test";
import { agentPage, agentsFilter, agentsSidebar, card, grid, listAgents, listJobs, newAgentButton, openAgents, roomOf, type Agent } from "./helpers.ts";

// Chrome drops in-flight dev-server loads with ERR_NETWORK_CHANGED when the box's interfaces change, so one rerun covers that.
test.describe.configure({ retries: 1 });

test("Your agents shows one card per registered agent with its name, model and status", async ({ page }) => {
  // The cards are checked against the hello the page itself got, with later changes held back: the fixture's agents really run, and a
  // list read over HTTP before the load named a status Crawler VP had left by the time its card showed, in 2 of 10 runs on 11-30
  // (~/work/p445-agents-reds/singles/p445s-fix-serial.log).
  const live = await ownGrid(page);
  await openAgents(page);
  const chats = (await live.agents) as unknown as Agent[];
  if (!chats.length) {
    await expect(page.getByRole("button", { name: "Create your first agent" })).toBeVisible();
    return;
  }
  await heldOrder(page, live.agents);
  for (const chat of chats) {
    const cell = card(page, chat);
    await expect(cell).toContainText(chat.name);
    if (chat.model) await expect(cell).toContainText(chat.model.label);
    const word = { working: "Working", sleeping: "Waiting", failed: "Failed", idle: "Idle" }[chat.status];
    await expect(cell).toContainText(word);
  }
});

test("a job has no card of its own and counts on the card of the agent it works for", async ({ page, request }) => {
  const [agents, jobs] = await Promise.all([listAgents(request), listJobs(request)]);
  test.skip(!agents.length, "no agents on this server");
  await openAgents(page);
  await expect(grid(page).getByRole("gridcell")).toHaveCount(agents.length);
  await expect(page.getByRole("tab", { name: /Jobs/ })).toHaveCount(0);
  for (const job of jobs) await expect(card(page, job)).toHaveCount(0);
  for (const agent of agents) {
    const total = jobs.filter((job) => job.agent?.id === agent.id).length;
    if (total) await expect(card(page, agent).locator("[data-jobs]")).toContainText(`${total} ${total === 1 ? "job" : "jobs"}`);
    else await expect(card(page, agent).locator("[data-jobs]")).toHaveCount(0);
  }
});

test("a card's jobs line sits under its status and fits a 192 px card at four-digit counts", async ({ page, request }) => {
  const [agents, jobs] = await Promise.all([listAgents(request), listJobs(request)]);
  const agent = agents.find((one) => jobs.some((job) => job.agent?.id === one.id));
  test.skip(!agent, "no agent with a job on this server");
  await openAgents(page);
  const cell = card(page, agent!);
  const line = cell.locator("[data-jobs]");
  await expect(line).toBeVisible();
  // Agent factory's line on 11-29, in the narrowest card the grid draws.
  await cell.evaluate((el) => ((el as HTMLElement).style.width = "192px"));
  await line.evaluate((el) => (el.textContent = "1081 jobs, 13 working"));
  const status = (await cell.locator("span[data-status]").boundingBox())!;
  const box = (await line.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(status.y + status.height - 1);
  expect(await line.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("the grid has Buzz's measures: a 768 px column, 192 px tracks, 244 px cards with a 24 px radius", async ({ page, request }) => {
  const chats = await listAgents(request);
  test.skip(!chats.length, "no agents on this server");
  await openAgents(page);
  const first = card(page, chats[0]!);
  const box = (await first.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(244);
  expect(box.width).toBeGreaterThanOrEqual(192);
  expect(await first.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("24px");
  const toolbar = (await agentsFilter(page).boundingBox())!;
  const button = (await newAgentButton(page).boundingBox())!;
  expect(Math.round(button.x + button.width - toolbar.x)).toBe(720);
});

test("a card opens the agent's page in place of the grid, and Message opens an agent's DM or a job's pane beside its agent's DM", async ({ page, request }) => {
  const [agents, jobs] = await Promise.all([listAgents(request), listJobs(request)]);
  const chat = agents[0];
  test.skip(!chat, "no agents on this server");
  await openAgents(page);
  await card(page, chat!).click({ position: { x: 40, y: 120 } });
  await expect(page).toHaveURL(new RegExp(`#/agents/${chat!.id}$`));
  await expect(agentPage(page)).toHaveAttribute("data-agent-id", chat!.id);
  await expect(grid(page)).toHaveCount(0);
  await expect(page.getByTestId("side-panel")).toHaveCount(0);
  await agentPage(page).getByRole("button", { name: "Message" }).click();
  await expect(page).toHaveURL(new RegExp(`#/c/${roomOf(chat!.id)}$`));
  const job = jobs.find((entry) => entry.agent);
  if (!job) return;
  await page.goto(`/#/agents/${encodeURIComponent(job.id)}`);
  await expect(agentPage(page)).toHaveAttribute("data-agent-id", job.id, { timeout: 20_000 });
  await agentPage(page).getByRole("button", { name: "Message" }).click();
  await expect(page).toHaveURL(new RegExp(`#/c/${roomOf(job.agent!.id)}\\?thread=${encodeURIComponent(job.id)}$`));
});

test("the ... button and a right click open the same menu, with Stop only while working", async ({ page }) => {
  // Each menu is checked against the status the page's own hello gave its agent, as in the first test: a list read over HTTP before the
  // load named a run that had ended by the time the menu opened, in 1 of 10 runs on 11-30 (~/work/p445-agents-reds/singles/p445s-cards-x10.log).
  const live = await ownGrid(page);
  await openAgents(page);
  const agents = (await live.agents) as unknown as Agent[];
  test.skip(!agents.length, "no agents on this server");
  await heldOrder(page, live.agents);
  for (const agent of agents) {
    const cell = card(page, agent);
    await cell.getByRole("button", { name: `Actions for ${agent.name}` }).click();
    const menu = page.getByRole("menu");
    const expected = ["Message", "Change model", "Rename", ...(agent.status === "working" || agent.status === "sleeping" ? ["Stop"] : []), "Archive"];
    await expect(menu.getByRole("menuitem")).toHaveText(expected);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  }
  const first = card(page, agents[0]!);
  await first.click({ button: "right", position: { x: 40, y: 120 } });
  await expect(page.getByRole("menu").getByRole("menuitem", { name: "Message" })).toBeVisible();
  await page.getByRole("menu").getByRole("menuitem", { name: "Message" }).click();
  await expect(page).toHaveURL(new RegExp(`#/c/${roomOf(agents[0]!.id)}$`));
});

test("Stop sends the abort for that agent", async ({ page, request }) => {
  const agents = await listAgents(request);
  const target = agents[0];
  test.skip(!target, "no agents on this server");
  const working = { ...target!, status: "working" as const };
  await page.route(/\/api\/agents\?archived=1$/, (route) => route.fulfill({ json: agents.map((agent) => (agent.id === working.id ? working : agent)) }));
  await page.routeWebSocket(/\/api\/live/, () => {});
  let aborted = "";
  await page.route("**/api/c/*/abort", (route) => {
    aborted = decodeURIComponent(new URL(route.request().url()).pathname.split("/")[3]!);
    return route.fulfill({ json: { ok: true } });
  });
  await openAgents(page);
  await card(page, working).getByRole("button", { name: `Actions for ${working.name}` }).click();
  await page.getByRole("menuitem", { name: "Stop" }).click();
  await expect.poll(() => aborted).toBe(roomOf(working.id));
  await expect(page.getByText(`Stopped ${working.name}`)).toBeVisible();
});

type Json = Record<string, unknown>;

/**
 * Proxies /api/live and, from its hello on, holds back the server's `agent`, `agent_removed` and `status` events, so the grid keeps the
 * hello's cards in their order and state while a test works it. Other specs make and archive agents on the shared fixture server meanwhile: on 11-30 one
 * landed before the card a test had moved to, and the card the test then read at that place was another one
 * (~/work/send-scroll-red/runs/folder-agents-4.log). `agents` are the hello's live agents, and `send` puts an event on the page's socket
 * as the server would.
 */
async function ownGrid(page: Page): Promise<{ agents: Promise<Json[]>; send: (event: Json) => void }> {
  let socket: { send: (message: string) => void } | undefined;
  let greeted!: (agents: Json[]) => void;
  const agents = new Promise<Json[]>((resolve) => (greeted = resolve));
  let first: Json[] | undefined;
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    socket = ws;
    const server = ws.connectToServer();
    server.onMessage((message) => {
      const event = JSON.parse(String(message)) as Json;
      if (event.type === "agent" || event.type === "agent_removed" || event.type === "status") return;
      if (event.type !== "hello") return ws.send(message);
      // A socket that opens again gets a new hello, which carries the first one's agents.
      first ??= event.agents as Json[];
      ws.send(JSON.stringify({ ...event, agents: first }));
      greeted(first.filter((agent) => !agent.archived));
    });
    ws.onMessage((message) => server.send(message));
  });
  return { agents, send: (event) => socket!.send(JSON.stringify(event)) };
}

/** The ids of the grid's cards in their order, once the grid shows the hello's agents. */
async function heldOrder(page: Page, agents: Promise<Json[]>): Promise<string[]> {
  const ids = (await agents).map((agent) => agent.id as string).sort();
  // Until the page took the hello the grid shows the list it read over HTTP, which may hold other agents in another order; the sidebar's
  // sections show only from then on.
  await expect(agentsSidebar(page).locator("[data-section]").first()).toBeVisible();
  const order = () => grid(page).getByRole("gridcell").evaluateAll((cells) => cells.map((cell) => (cell as HTMLElement).dataset.agentId!));
  await expect.poll(async () => (await order()).sort()).toEqual(ids);
  return order();
}

test("arrow keys move between cards, Enter opens one's page and back returns to the grid", async ({ page }) => {
  const live = await ownGrid(page);
  await openAgents(page);
  const ids = await heldOrder(page, live.agents);
  test.skip(ids.length < 2, "needs two agents");
  const [first, second] = ids as [string, string];
  await card(page, { id: first }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(card(page, { id: second })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/agents/${second}$`));
  await expect(agentPage(page)).toHaveAttribute("data-agent-id", second);
  await page.goBack();
  await expect(page).toHaveURL(/#\/agents$/);
  await expect(agentPage(page)).toHaveCount(0);
  await expect(grid(page).getByRole("gridcell")).toHaveCount(ids.length);
});

// The grid sorts by newest activity, and Chrome drops the focus of a card it moves: until 11-30 Enter did nothing once the focused card's
// agent started a run (~/work/p445-agents-reds/singles/cards-probe-1.log).
test("the card that has the keyboard focus keeps it when the grid sorts again, and Enter opens it", async ({ page }) => {
  const live = await ownGrid(page);
  await openAgents(page);
  const ids = await heldOrder(page, live.agents);
  test.skip(ids.length < 3, "needs three agents");
  const agents = await live.agents;
  const newest = Math.max(...agents.map((agent) => agent.updatedAt as number));
  const runs = (id: string, at: number) => live.send({ type: "agent", agent: { ...agents.find((agent) => agent.id === id)!, updatedAt: at } });
  const front = grid(page).getByRole("gridcell").first();
  const focused = ids[1]!;
  const other = ids.at(-1)!;
  await card(page, { id: focused }).focus();
  runs(other, newest + 1);
  await expect(front).toHaveAttribute("data-agent-id", other);
  await expect(card(page, { id: focused })).toBeFocused();
  runs(focused, newest + 2);
  await expect(front).toHaveAttribute("data-agent-id", focused);
  await expect(card(page, { id: focused })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/agents/${focused}$`));
});
