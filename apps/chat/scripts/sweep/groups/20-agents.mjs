// p155 sweep group 20: the Agents view, an agent's page and its tabs, its board with duties, check-in and jobs, the Board list, For you,
// Settings > Hosts (through the Host link on an agent's page) and the New agent dialog up to the point before it creates.
// Each rep walks one real agent by clicks, reads only, the agents taken in turn. The fixture agent, which no list shows, is opened by its
// address, and only its board takes a write (a step added once, then renamed each rep, POST /api/agents/:id/board).
//
// Why each step is there (apps/chat/web/src):
//   Agents tab and its page mount: GET /api/agents, /api/agents?archived=1, /api/models (pages/agents/AgentsPage.svelte views).
//   New agent dialog: GET /api/agent-hosts and /api/projects, once per mount of the Agents page (CreateAgentDialog.svelte keeps both), so
//   each rep remounts the page by leaving it first.
//   Agent card: GET /api/agents/:id/config and, for a chat agent, /api/agents/:id/duties (AgentConfigPanel.svelte).
//   "For <name>" tab: GET /api/agents/:id/for-me (AgentForMe.svelte).
//   Host link on Overview: #/settings/hosts, which polls GET /api/hosts every 2 s (pages/hosts/HostsPage.svelte).
//   Board tab > Open board: GET /api/agents/:id/board, /duties, /check-in, /agents (BoardPanel.svelte, BoardStore).
//   Done fold on that board, then a finished step's note: GET /api/agents/:id/board/notes and /board/notes/:step (PlanTree.svelte).
//   Board list: GET /api/boards, read once per page load (boards.svelte.ts `start`), so each rep reloads on the Board list as he does.
//   For you button: GET /api/for-you, read on each mount (ForYouPage.svelte).

const QUIET = 1000;

export default async function run(ctx) {
  const { page, fixture, settle, go, mark, reps } = ctx;
  const nav = page.locator('nav[aria-label="Pages"]');
  const main = page.locator("main").first();

  /** Clicks as the owner does; a toast over the target gets a forced click after 4 s. */
  async function tap(locator) {
    await locator.waitFor({ state: "visible", timeout: 15000 });
    try {
      await locator.click({ timeout: 4000 });
    } catch {
      await locator.click({ force: true, timeout: 4000 });
    }
  }
  const topTab = name => nav.getByRole("tab", { name, exact: true });
  const pageTab = name => page.getByRole("tablist", { name: "Configuration sections" }).getByRole("tab", { name });
  const step = async (name, action, quiet = QUIET) => {
    mark(name);
    await action();
    await settle(quiet, 8000);
  };

  // The real agents, in the order the grid shows them; read from the screen, not over the API.
  await step("agents:tab", () => tap(topTab("Agents")));
  await step("agents:all", () => tap(page.locator("[data-sidebar-row]", { hasText: "All agents" }).first()));
  await page.locator('[role="gridcell"][data-agent-id]').first().waitFor({ timeout: 30000 });
  const ids = await page.locator('[role="gridcell"][data-agent-id]').evaluateAll(cells => cells.map(c => c.dataset.agentId));
  mark("agents:list", { agents: ids.length });

  for (let rep = 0; rep < reps; rep++) {
    const id = ids[rep % ids.length];
    // Agents: from For you (or the first pass's grid) the Agents tab mounts the page again; All agents shows the grid.
    await step(`r${rep}:agents`, () => tap(topTab("Agents")));
    await step(`r${rep}:all-agents`, () => tap(page.locator("[data-sidebar-row]", { hasText: "All agents" }).first()));

    // New agent dialog, closed with Escape before anything is typed, so nothing is created.
    await step(`r${rep}:new-agent`, () => tap(main.getByRole("button", { name: "New agent" })));
    await page.getByRole("dialog", { name: "Create agent" }).waitFor({ timeout: 10000 }).catch(() => {});
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);

    // One agent's page and its For tab.
    await step(`r${rep}:agent ${id}`, () => tap(page.locator(`[role="gridcell"][data-agent-id="${id}"]`)));
    await page.locator(`[data-testid="agent-config"][data-agent-id="${id}"]`).waitFor({ timeout: 20000 });

    // Settings > Hosts through the Host fact on Overview, its first read and one 2 s poll, then back.
    const host = page.locator('[data-fact="host"] a').first();
    if (await host.isVisible().catch(() => false)) {
      mark(`r${rep}:hosts`);
      await tap(host);
      await page.waitForTimeout(2600);
      await step(`r${rep}:hosts-back`, () => page.goBack());
      await page.locator(`[data-testid="agent-config"][data-agent-id="${id}"]`).waitFor({ timeout: 20000 });
    }
    await step(`r${rep}:for`, () => tap(pageTab(/^For /)));

    // Its board, through the Board tab's Open board.
    await step(`r${rep}:board-tab`, () => tap(pageTab("Board")));
    const open = main.getByRole("link", { name: "Open board" }).or(main.getByRole("button", { name: "Open board" })).first();
    if (await open.isVisible().catch(() => false)) {
      await step(`r${rep}:open-board`, () => tap(open));
      await page.locator(`.board[data-chat="${id}"]`).waitFor({ timeout: 20000 }).catch(() => {});
      // Its Done fold, which reads each finished step's first sentence, and one finished step's whole note (PlanTree.svelte):
      // GET /api/agents/:id/board/notes and /board/notes/:step. A board with no finished step, or none with a cut note, skips its part.
      const done = main.locator('section[aria-label="Done"] button.fold-group').first();
      if (await done.isVisible().catch(() => false)) {
        if ((await done.getAttribute("aria-expanded")) !== "true") await step(`r${rep}:done-fold`, () => tap(done));
        const note = main.locator('section[aria-label="Done"] button.note:not([disabled])').first();
        if (await note.waitFor({ state: "visible", timeout: 5000 }).then(() => true, () => false)) {
          await note.scrollIntoViewIfNeeded().catch(() => {});
          await step(`r${rep}:done-note`, () => tap(note));
        }
      }
    }

    // The Board list: the Board tab, a reload there as the owner reloads, then For you.
    await step(`r${rep}:boards`, () => tap(topTab("Board")));
    if (!(await page.getByRole("heading", { name: "All boards" }).isVisible().catch(() => false))) {
      await step(`r${rep}:all-boards`, () => tap(page.locator("[data-sidebar-row]", { hasText: "All boards" }).first()));
    }
    // A reload reads ahead every agent's panels for about 20 s; the walk goes on once the list shows, as he does.
    mark(`r${rep}:reload`);
    await page.reload();
    await page.locator("a.plan[data-chat]").first().waitFor({ timeout: 30000 }).catch(() => {});
    await settle(800, 4000);
    await step(`r${rep}:for-you`, () => tap(page.getByRole("link", { name: /^For you/ }).first()));

    // The fixture agent: its page and For tab on the first rep only (the real agents fire those routes), then its board with one write.
    if (rep === 0) {
      await step(`r${rep}:fixture-agent`, () => go(`#/agents/${fixture.agent}`, QUIET));
      await page.locator(`[data-testid="agent-config"][data-agent-id="${fixture.agent}"]`).waitFor({ timeout: 20000 });
      await step(`r${rep}:fixture-for`, () => tap(pageTab(/^For /)));
    }
    await step(`r${rep}:fixture-board`, () => go(`#/board/${fixture.agent}`, QUIET));
    await editFixtureBoard(rep);
  }

  /** Adds a step to the empty fixture board once, and renames its first step on every later rep, each through the screen. */
  async function editFixtureBoard(rep) {
    const board = page.locator(`.board[data-chat="${fixture.agent}"]`);
    await board.waitFor({ timeout: 20000 });
    await page.waitForFunction(() => !document.body.innerText.includes("Loading board…"), null, { timeout: 20000 }).catch(() => {});
    const text = `sweep step r${rep} ${Date.now().toString(36)}`;
    const first = board.locator("[data-step] .text").first();
    mark(`r${rep}:fixture-edit`);
    if (await first.isVisible().catch(() => false)) {
      await first.dblclick();
      const input = board.getByRole("textbox", { name: /^Rename / });
      await input.waitFor({ timeout: 10000 });
      await input.fill(text);
      await input.press("Enter");
    } else {
      const add = board.getByRole("button", { name: "Add a step" }).or(board.getByRole("button", { name: "Add step" })).first();
      await tap(add);
      const input = board.getByRole("textbox", { name: "New step" });
      await input.waitFor({ timeout: 10000 });
      await input.fill(text);
      await input.press("Enter");
      await board.locator("[data-step] .text", { hasText: text }).waitFor({ timeout: 15000 }).catch(() => {});
      await input.press("Escape").catch(() => {});
    }
    await settle(QUIET, 8000);
  }
}
