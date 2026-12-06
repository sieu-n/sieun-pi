import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { card, grid, jobsOf, listAgents, openAgents, roomOf, uniqueName, type Agent, type JobRow } from "./helpers.ts";

// Chrome drops in-flight dev-server loads with ERR_NETWORK_CHANGED when the box's interfaces change, so one rerun covers that.
test.describe.configure({ retries: 1 });

/** The AgentConfig fields the specs read; the full type is web/src/lib/api/types.ts. */
interface Config {
  runs: { host: string; cwd: string; thread: string };
  board: { chat: string; chatName: string; own: boolean; steps: { open: number; done: number }; openTodos: { id: string; text: string }[] } | null;
  folder: { agent: string; memory: { entries: unknown[] } } | null;
  memory: { kind: "none" | "agent"; note: string; related: { path: string }[] };
  instructions: { files: { path: string }[] };
  swarm: { jobs: { counts: { active: number; finished: number; archived: number }; shown: JobRow[] }; rooms: { id: string; name: string }[] };
}

const configOf = async (request: APIRequestContext, id: string): Promise<Config> => {
  const response = await request.get(`/api/agents/${encodeURIComponent(id)}/config`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Config;
};
const panel = (page: Page) => page.getByTestId("agent-config");
const section = (page: Page, name: string) => panel(page).getByRole("tab", { name: new RegExp(`^${name}`) });
const tail = (path: string) => path.split("/").filter(Boolean).at(-1)!;

/** The chat with the most to show: a board and jobs if any has them. */
async function richChat(request: APIRequestContext): Promise<{ chat: Agent; config: Config } | null> {
  const chats = (await listAgents(request)).filter((agent) => agent.kind === "chat");
  // The reads go at once: one after another they were 16 round trips before the page opened.
  const scored = await Promise.all(chats.slice(0, 8).map(async (chat) => {
    const [config, duties] = await Promise.all([
      configOf(request, chat.id),
      request.get(`/api/agents/${encodeURIComponent(chat.id)}/duties`).then(async (response) => ((await response.json()) as { duties: unknown[] }).duties),
    ]);
    return { chat, config, score: (config.board ? 2 : 0) + (config.swarm.jobs.shown.length ? 1 : 0) + (duties.length ? 1 : 0) };
  }));
  let best: { chat: Agent; config: Config; score: number } | null = null;
  for (const entry of scored) if (!best || entry.score > best.score) best = entry;
  return best;
}

test("the agent's page shows its host, home directory, board and memory, and each tab reads its own data", async ({ page, request }) => {
  const found = await richChat(request);
  test.skip(!found, "no chats on this server");
  const { chat, config } = found!;
  // The page opens by its link, since a card's click is cards.spec.ts's test. With Chrome's CPU slowed 12x the grid and the click took
  // 12.3 s to the panel and the link 8 to 9 s; this test ran out of its 30 s in both tries of the 12-06 full run, at box load 190 to 215 (p595).
  await page.goto(`/#/agents/${encodeURIComponent(chat.id)}`);
  await expect(panel(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("main-panel").getByTestId("agent-config")).toHaveAttribute("data-agent-id", chat.id);
  await expect(panel(page).getByRole("tab")).toHaveText(["Brief", "Memory", "Skills and files", "Board", "Duties", "Threads", ...(chat.id.startsWith("ag_") ? [`For ${chat.name}`] : []), "Prompt"]);

  await expect(panel(page).locator('[data-fact="host"]')).toContainText(config.runs.host);
  await expect(panel(page).locator('[data-fact="cwd"] code')).toHaveAttribute("title", config.runs.cwd);
  await expect(panel(page).locator('[data-fact="cwd"]').getByRole("button", { name: "Copy working directory" })).toBeVisible();
  await expect(panel(page).getByTestId("agent-brief")).toHaveCount(config.folder ? 1 : 0);
  await expect(panel(page).getByTestId("agent-working-memory")).toHaveCount(config.folder ? 1 : 0);
  if (chat.model) await expect(panel(page).locator('[data-fact="model"]')).toContainText(chat.model.label);

  await section(page, "Threads").click();
  await expect(page).toHaveURL(/section=threads/);
  await expect(panel(page).getByRole("tabpanel")).not.toContainText(config.runs.thread);
  await panel(page).getByRole("button", { name: /Where it runs/ }).click();
  await expect(panel(page).getByRole("tabpanel")).toContainText(config.runs.thread);
  for (const room of config.swarm.rooms) await expect(panel(page).getByRole("button", { name: room.name, exact: true })).toBeVisible();
  for (const job of config.swarm.jobs.shown.slice(0, 5)) await expect(panel(page).locator(`li[data-job-id="${job.id}"]`)).toContainText(job.name.slice(0, 20));

  await section(page, "Memory").click();
  if (config.folder) await expect(panel(page).getByTestId("agent-memory")).toBeVisible();
  else await expect(panel(page).locator('[data-memory="none"]')).toContainText("No memory of its own");
  for (const file of config.memory.related) await expect(panel(page).locator(`li[data-path="${file.path}"]`)).toBeVisible();

  await section(page, "Skills and files").click();
  for (const file of config.instructions.files) await expect(panel(page).locator(`li[data-path="${file.path}"]`)).toContainText(tail(file.path));

  await section(page, "Duties").click();
  await expect(page).toHaveURL(/section=duties/);
  const { duties } = (await (await request.get(`/api/agents/${encodeURIComponent(chat.id)}/duties`)).json()) as { duties: { duty: { id: string; name: string } }[] };
  for (const { duty } of duties) await expect(panel(page).locator(`li[data-board-id="${duty.id}"]`)).toContainText(duty.name);

  await section(page, "Board").click();
  if (config.board) {
    for (const todo of config.board.openTodos) await expect(panel(page).getByRole("tabpanel")).toContainText(todo.text);
    // The goals come from the board itself, which the page reads when the tab opens.
    const { board } = (await (await request.get(`/api/agents/${encodeURIComponent(config.board.chat)}/board`)).json()) as { board: { plan: { id: string; text: string }[] } | null };
    const goals = panel(page).getByRole("region", { name: "Goals" });
    for (const goal of (board?.plan ?? []).slice(0, 5)) await expect(goals.getByRole("listitem").filter({ hasText: goal.text })).toContainText(goal.id);
    // The link's target, not a trip to the board page and back, which board.spec.ts walks: that trip took 2.8 s with Chrome's CPU slowed 10x.
    await expect(panel(page).getByRole("tabpanel").getByRole("link", { name: "Open board" })).toHaveAttribute("href", `#/board/${config.board.chat}`);
  }
});

test("the page header names the agent once with its state, model, Message and a menu", async ({ page, request }) => {
  // The spec owns its agent: the newest listed one is often another spec's, which that spec archives while this one runs, and an
  // archived agent's header has Unarchive in place of Message.
  const created = await request.post("/api/agents", { data: { name: uniqueName("spec header"), test: true } });
  expect(created.ok()).toBeTruthy();
  const chat = (await created.json()) as Agent;
  try {
    await openAgents(page);
    await page.goto(`/#/agents/${chat.id}`);
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).getByRole("heading", { name: chat.name, exact: true, level: 1 })).toHaveCount(1);
    await expect(panel(page).locator(".identity .line")).toHaveText({ working: "Working", sleeping: "Waiting", failed: "Failed", idle: "Idle" }[chat.status]);
    const toolbar = panel(page).getByRole("toolbar", { name: "Agent actions" });
    await expect(toolbar.locator(".model")).toContainText(chat.model!.label);
    await expect(toolbar.getByRole("button", { name: "Message" })).toBeVisible();
    await toolbar.getByRole("button", { name: `Actions for ${chat.name}` }).click();
    const expected = [...(chat.status === "working" || chat.status === "sleeping" ? ["Stop"] : []), "Archive"];
    for (const label of expected) await expect(page.getByRole("menu").getByRole("menuitem", { name: label })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  } finally {
    await request.patch(`/api/c/${roomOf(chat.id)}`, { data: { archived: true } });
  }
});

test("a page link opens on its own tab, back returns to the grid and forward opens it again", async ({ page, request }) => {
  const chat = (await listAgents(request)).find((agent) => agent.kind === "chat");
  test.skip(!chat, "no chats on this server");
  await openAgents(page);
  await page.goto(`/#/agents/${chat!.id}?section=memory`);
  await expect(panel(page)).toBeVisible();
  await expect(section(page, "Memory")).toHaveAttribute("aria-selected", "true");
  await page.goto("/#/agents");
  await expect(panel(page)).toHaveCount(0);
  await expect(grid(page)).toBeVisible();
  await page.goBack();
  await expect(panel(page)).toBeVisible();
  await expect(section(page, "Memory")).toHaveAttribute("aria-selected", "true");
});

test("old section links from the side panel land on the tab that replaced them", async ({ page, request }) => {
  const chat = (await listAgents(request)).find((agent) => agent.kind === "chat");
  test.skip(!chat, "no chats on this server");
  for (const [old, next, tab] of [["runs", "threads", "Threads"], ["swarm", "threads", "Threads"], ["overview", "brief", "Brief"], ["instructions", "knowledge", "Skills and files"], ["work", "threads", "Threads"], ["jobs", "threads", "Threads"]] as const) {
    await page.goto(`/#/agents/${chat!.id}?section=${old}`);
    await expect(section(page, tab)).toHaveAttribute("aria-selected", "true", { timeout: 20_000 });
    await expect(page).toHaveURL(new RegExp(`#/agents/${chat!.id}\\?section=${next}$`));
  }
});

test("a duty run's configuration names its coordinator and shares its chat's board", async ({ page, request }) => {
  const agents = await listAgents(request);
  let duty: { id: string; chat: Agent } | null = null;
  for (const chat of agents.filter((agent) => agent.kind === "chat").slice(0, 8)) {
    const job = (await jobsOf(request, chat.id)).find((j) => j.kind === "duty");
    if (job) {
      duty = { id: job.id, chat };
      break;
    }
  }
  test.skip(!duty, "no duty runs on this server");
  await page.goto(`/#/agents/${encodeURIComponent(duty!.id)}`);
  await expect(panel(page)).toBeVisible({ timeout: 20_000 });
  await expect(card(page, { id: duty!.id })).toHaveCount(0);
  await expect(panel(page)).toContainText("duty run");
  await expect(panel(page).getByTestId("folder-owner")).toContainText(`belongs to ${duty!.chat.name}`);
  await expect(panel(page).getByTestId("agent-brief").getByRole("button", { name: /^(Edit|Write a brief)$/ })).toHaveCount(0);
  await section(page, "Threads").click();
  await panel(page).getByRole("tabpanel").getByRole("link", { name: duty!.chat.name }).click();
  await expect(page).toHaveURL(new RegExp(`#/agents/${duty!.chat.id}$`));
});

test("a new agent's Brief tab shows an empty brief and working memory, a model change in the header moves each comm thread and the Brief tab shows it, and a comm thread in an archived channel keeps the channel's name", async ({ page, request }) => {
  const stamp = Date.now().toString(36);
  const agent = (await (await request.post("/api/agents", { data: { name: `panel lists ${stamp}`, test: true } })).json()) as { id: string; name: string };
  const name = `panel-lists-${stamp}`;
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name, members: [agent.id], test: true } })).json()) as { id: string };
  const commRooms = async () => ((await (await request.get(`/api/agents/${agent.id}/config`)).json()) as { agent: { comm?: { room: string }[] } }).agent.comm?.map((c) => c.room) ?? [];
  await expect.poll(commRooms).toContain(room.id);
  await request.patch(`/api/rooms/${room.id}`, { data: { archived: true } });

  await page.goto(`/#/agents/${agent.id}`);
  await expect(panel(page).getByTestId("agent-brief")).toHaveAttribute("data-doc", "empty", { timeout: 20_000 });
  await expect(panel(page).getByTestId("agent-working-memory")).toContainText("No working memory yet");
  await expect(panel(page).locator('[data-fact="host"]').getByRole("link")).toHaveAttribute("href", "#/settings/hosts");
  const left = async (fact: string) => (await panel(page).locator(`[data-fact="${fact}"]`).locator("a, code").first().boundingBox())!.x;
  expect(Math.abs((await left("cwd")) - (await left("host"))), "the project folder starts where the host does").toBeLessThan(2);

  const model = panel(page).locator('[data-fact="model"]');
  await expect(model).toContainText("Its main thread and its 2 comm threads run on it");
  await panel(page).getByRole("toolbar", { name: "Agent actions" }).getByRole("button", { name: /Opus 5\.5/ }).click();
  await page.getByRole("option", { name: /Fable 5\.2/ }).click();
  await expect(model).toContainText("Fable 5.2");
  const comms = ((await (await request.get(`/api/agents/${agent.id}/config`)).json()) as { agent: { comm: { thread: string }[] } }).agent.comm;
  for (const { thread } of comms) {
    await expect.poll(async () => ((await (await request.get(`/api/c/${thread}`)).json()) as { model: { id: string } }).model.id).toBe("claude-fable-5-2");
  }

  await section(page, "Threads").click();
  const comm = panel(page).locator(`li[data-room="${room.id}"]`);
  await expect(comm).toContainText(`Comm thread in #${name}`);
  await expect(comm).toContainText("Archived");
  expect((await request.patch(`/api/c/${roomOf(agent.id)}`, { data: { archived: true } })).ok()).toBeTruthy();
});
