import { expect, test, type Page } from "@playwright/test";
import { agentPage, agentsFilter, agentsSidebar, archiveAgent, card, grid, listAgents, listJobs, newAgentButton, openAgents, roomOf, uniqueName, type Agent } from "./helpers.ts";
import { fakeLive } from "../fake-live.ts";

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

test("a job has no card of its own and counts on the card of the agent it works for", async ({ page }) => {
  // The cards and their counts are checked against the hello the page itself got, with later changes held back. Lists read over HTTP
  // before the load named an agent another spec archived before the grid showed: 5 cards expected and 4 shown in 2 of 3 folder runs on
  // 11-30 (~/work/p445-agents-reds/runs/pre-1.log).
  const live = await ownGrid(page);
  await openAgents(page);
  const [agents, jobs] = (await Promise.all([live.agents, live.jobs])) as unknown as [Agent[], Agent[]];
  test.skip(!agents.length, "no agents on this server");
  await heldOrder(page, live.agents);
  await expect(page.getByRole("tab", { name: /Jobs/ })).toHaveCount(0);
  for (const job of jobs) await expect(card(page, job)).toHaveCount(0);
  for (const agent of agents) {
    const total = jobs.filter((job) => job.agent?.id === agent.id).length;
    if (total) await expect(card(page, agent).locator("[data-jobs]")).toContainText(`${total} ${total === 1 ? "job" : "jobs"}`);
    else await expect(card(page, agent).locator("[data-jobs]")).toHaveCount(0);
  }
});

test("a card's jobs line sits under its status and fits a 192 px card at four-digit counts", async ({ page }) => {
  // The card is one of the page's own hello, with the grid held, and is measured in one step in the page. At box load 330 on 12-05 one
  // call into the page took up to 7 s, so the six calls this test made after the load ran it past its 30 s, and a job event between two of
  // them could write the line again (p593).
  const live = await ownGrid(page);
  await openAgents(page);
  const [agents, jobs] = (await Promise.all([live.agents, live.jobs])) as unknown as [Agent[], Agent[]];
  const agent = agents.find((one) => jobs.some((job) => job.agent?.id === one.id));
  test.skip(!agent, "no agent with a job on this server");
  const cell = card(page, agent!);
  await expect(cell.locator("[data-jobs]")).toBeVisible();
  // Agent factory's line on 11-29, in the narrowest card the grid draws.
  const measured = await cell.evaluate((el) => {
    (el as HTMLElement).style.width = "192px";
    const line = el.querySelector("[data-jobs]")!;
    line.textContent = "1081 jobs, 13 working";
    const status = el.querySelector("span[data-status]")!.getBoundingClientRect();
    return { top: line.getBoundingClientRect().top, statusBottom: status.bottom, fits: line.scrollWidth <= line.clientWidth };
  });
  expect(measured.top).toBeGreaterThanOrEqual(measured.statusBottom - 1);
  expect(measured.fits).toBe(true);
});

test("the grid has Buzz's measures: a 768 px column, 192 px tracks, 244 px cards with a 24 px radius", async ({ page }) => {
  // Any card has the measures, so the test takes the first of the hello's cards and holds the grid: the newest agent of a list read
  // before the load may be one another spec archives before the grid shows, and a card that leaves the grid has no box
  // (~/work/p445-agents-reds/singles/p445s-folder-1.log).
  const live = await ownGrid(page);
  await openAgents(page);
  const ids = await heldOrder(page, live.agents);
  test.skip(!ids.length, "no agents on this server");
  const first = card(page, { id: ids[0]! });
  const box = (await first.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(244);
  expect(box.width).toBeGreaterThanOrEqual(192);
  expect(await first.evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("24px");
  const toolbar = (await agentsFilter(page).boundingBox())!;
  const button = (await newAgentButton(page).boundingBox())!;
  expect(Math.round(button.x + button.width - toolbar.x)).toBe(720);
});

test("a card opens the agent's page in place of the grid, and Message opens an agent's DM or a job's pane beside its agent's DM", async ({ page, request }) => {
  // The card is of an agent of the test's own, which the grid lists: the newest agent of a list read before the load may be one another
  // spec archives before the test clicks its card. The job is the agent's own too: a fixture job read before the load was a check-in job
  // that ended and was archived before the test opened it, so its page had no Message button (p593, 12-05).
  const chat = (await (await request.post("/api/agents", { data: { name: uniqueName("card opens") } })).json()) as Agent & { thread: string };
  try {
    const sent = await request.post(`/api/c/${chat.thread}/send`, { data: { text: "quiet spawn a job for the card test", requestId: crypto.randomUUID() } });
    expect(sent.ok(), `send: ${sent.status()}`).toBe(true);
    await openAgents(page);
    await card(page, chat).click({ position: { x: 40, y: 120 } });
    await expect(page).toHaveURL(new RegExp(`#/agents/${chat.id}$`));
    await expect(agentPage(page)).toHaveAttribute("data-agent-id", chat.id);
    await expect(grid(page)).toHaveCount(0);
    await expect(page.getByTestId("side-panel")).toHaveCount(0);
    await agentPage(page).getByRole("button", { name: "Message" }).click();
    await expect(page).toHaveURL(new RegExp(`#/c/${roomOf(chat.id)}$`));
    // The job shows once the agent's turn hands the ask on; the wait ends with the test's own time.
    let job = "";
    await expect.poll(async () => (job = (await listJobs(request)).find((entry) => entry.agent?.id === chat.id)?.id ?? ""), { timeout: 0 }).not.toBe("");
    await page.goto(`/#/agents/${encodeURIComponent(job)}`);
    await expect(agentPage(page)).toHaveAttribute("data-agent-id", job, { timeout: 20_000 });
    await agentPage(page).getByRole("button", { name: "Message" }).click();
    await expect(page).toHaveURL(new RegExp(`#/c/${roomOf(chat.id)}\\?thread=${encodeURIComponent(job)}$`));
  } finally {
    await archiveAgent(request, chat.id);
  }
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
  await fakeLive(page, { shut: true });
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

/** The server's events that change a card after the hello: an agent or a job that comes, changes or goes, a row's new time, and a run's status. */
const HELD = new Set(["agent", "agent_removed", "job", "job_removed", "times", "status"]);

/**
 * Wraps the page's /api/live socket and, from its hello on, holds back the server's events that change a card, so the grid keeps the hello's
 * cards in their order and state while a test works it. Other specs make and archive agents on the shared fixture server meanwhile: on 11-30
 * one landed before the card a test had moved to, and the card the test then read at that place was another one
 * (~/work/send-scroll-red/runs/folder-agents-4.log). `agents` are the hello's live agents and `jobs` its live jobs, and `send` puts an
 * event on the page's socket as the server would.
 */
async function ownGrid(page: Page): Promise<{ agents: Promise<Json[]>; jobs: Promise<Json[]>; send: (event: Json) => Promise<void>; address: () => string }> {
  let whole!: (lists: { agents: Json[]; jobs: Json[] }) => void;
  const lists = new Promise<{ agents: Json[]; jobs: Json[] }>((resolve) => (whole = resolve));
  const live = (items: Json[]) => items.filter((item) => !item.archived);
  // The page hands over the first hello as the server sent it, with the `list_part` messages a big one comes in (server/app.ts `helloMessages`).
  await page.exposeFunction("__cardsFirstHello", (first: string[]) => {
    const [hello, ...parts] = first.map((message) => JSON.parse(message) as Json);
    whole({ agents: live(hello!.agents as Json[]), jobs: live([hello!, ...parts].flatMap((part) => part.jobs as Json[])) });
  });
  const rig = await fakeLive(page, {
    whole: true,
    arg: [...HELD],
    fromServer: (text, socket, held) => {
      const type = /^\{"type":"([a-z_]+)"/.exec(text)?.[1] ?? "";
      if (held.includes(type)) return null;
      /** How many `list_part` messages of this socket's hello are still to come, and whether that hello is the one the test reads. */
      const own = socket.state as { left?: number; first?: boolean };
      if (type !== "hello" && !(type === "list_part" && own.left)) return text;
      const kept = socket.vars as { first?: string[]; done?: boolean };
      if (type === "hello") {
        own.left = (JSON.parse(text) as { parts?: number }).parts ?? 0;
        own.first = !kept.done;
        if (own.first) kept.first = [];
      } else own.left = (own.left ?? 0) - 1;
      if (own.first) {
        kept.first!.push(text);
        if (!own.left) {
          kept.done = true;
          void (window as unknown as { __cardsFirstHello: (first: string[]) => Promise<void> }).__cardsFirstHello(kept.first!);
        }
        return text;
      }
      // A socket that opens again gets the first hello again, whole, so the page's lists stay the ones the test read.
      return type === "hello" ? kept.first! : null;
    },
  });
  return {
    agents: lists.then((held) => held.agents),
    jobs: lists.then((held) => held.jobs),
    send: (event) => rig.send(JSON.stringify(event)),
    address: () => rig.sockets.at(-1)!.url,
  };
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

// A row whose time alone moved comes as its id under the new time (web/src/lib/api/shared/row-times.ts): on 12-01 that was 86 of the
// 133 `agent` events a page on live :5184 got in 120 s, each a whole card of 1.5 KB. The grid orders its cards by that time.
test("the page asks for row times, and a card whose time alone moved goes first in the grid", async ({ page }) => {
  const live = await ownGrid(page);
  await openAgents(page);
  const ids = await heldOrder(page, live.agents);
  test.skip(ids.length < 2, "needs two agents");
  expect(new URL(live.address()).searchParams.get("times")).toBe("ids");
  const last = ids.at(-1)!;
  await live.send({ type: "times", at: Date.now() + 60_000, ids: [last] });
  const order = () => grid(page).getByRole("gridcell").evaluateAll((cells) => cells.map((cell) => (cell as HTMLElement).dataset.agentId!));
  await expect.poll(order).toEqual([last, ...ids.slice(0, -1)]);
});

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
  await runs(other, newest + 1);
  await expect(front).toHaveAttribute("data-agent-id", other);
  await expect(card(page, { id: focused })).toBeFocused();
  await runs(focused, newest + 2);
  await expect(front).toHaveAttribute("data-agent-id", focused);
  await expect(card(page, { id: focused })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`#/agents/${focused}$`));
});
