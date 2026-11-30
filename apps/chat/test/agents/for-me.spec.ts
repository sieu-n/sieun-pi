import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { archiveAgent, uniqueName } from "./helpers.ts";

/**
 * The For <agent> tab on an agent's page: a new DM post shows on its Pending list over the live socket, the owner marks it completed and
 * back, and the row links to the post in its room.
 *
 * Each test makes a test agent and posts to it with "quiet", which a fixture agent does not answer. A fixture agent answers any other post
 * 0.9 to 1.0 s later, and an agent's answer completes its For item (server/for-me.ts), so a row a test still works on left Pending: on
 * Vent's DM this failed in 2 of 3 folder runs at load 118 to 162 (~/work/p445-agents-reds/cfg92/runs/fm-forced-head.log).
 */
test.describe.configure({ retries: 1 });

const forTab = (page: Page) => page.getByTestId("agent-for-me");
const row = (page: Page, id: string) => forTab(page).locator(`[data-item-id="${id}"]`);

type Made = { id: string; name: string; room: string };
async function makeAgent(request: APIRequestContext, prefix: string): Promise<Made> {
  const created = await request.post("/api/agents", { data: { name: uniqueName(prefix), test: true } });
  expect(created.ok()).toBeTruthy();
  const agent = (await created.json()) as { id: string; name: string; room?: string };
  return { id: agent.id, name: agent.name, room: agent.room ?? `dm_${agent.id.slice(3)}` };
}
/** Posts to the agent's DM as the owner and answers the post's id and its For item's. */
async function ask(request: APIRequestContext, agent: Made, text: string): Promise<{ post: string; id: string }> {
  const sent = await request.post(`/api/c/${agent.room}/send`, { data: { text, requestId: uniqueName("for-me") } });
  expect(sent.ok()).toBeTruthy();
  const post = ((await sent.json()) as { item: { id: string } }).item.id;
  return { post, id: `${agent.room}/${post}` };
}

test("a DM post lands on an agent's Pending list live, marks completed and back, and opens at the post", async ({ page, request }) => {
  const agent = await makeAgent(request, "for live");
  try {
    await page.goto(`/#/agents/${agent.id}?section=for`);
    await expect(page.getByTestId("agent-config").getByRole("tab", { name: `For ${agent.name}` })).toHaveAttribute("aria-selected", "true", { timeout: 20_000 });
    await expect(forTab(page).getByRole("tab", { name: /^Pending/ })).toHaveAttribute("aria-selected", "true");

    const text = uniqueName("quiet: check the relay logs");
    const { post, id } = await ask(request, agent, text);

    await expect(row(page, id)).toContainText(text);
    await expect(row(page, id).locator("a[data-for-me-open]")).toHaveAttribute("href", `#/c/${agent.room}?m=${post}`);

    await row(page, id).getByRole("button", { name: "Mark completed" }).click();
    await expect(row(page, id)).toHaveCount(0);
    const marked = (await (await request.get(`/api/agents/${agent.id}/for-me?status=completed`)).json()) as { items: { id: string }[] };
    expect(marked.items.map((item) => item.id)).toContain(id);

    await forTab(page).getByRole("tab", { name: /^Completed/ }).click();
    await expect(row(page, id)).toHaveAttribute("data-status", "completed");
    await row(page, id).getByRole("button", { name: "Mark pending again" }).click();
    await expect(row(page, id)).toHaveCount(0);

    await forTab(page).getByRole("tab", { name: /^Pending/ }).click();
    await row(page, id).locator("a[data-for-me-open]").click();
    await expect(page).toHaveURL(new RegExp(`#/c/${agent.room}\\?m=${post}$`));
    await expect(page.locator(`[data-message-id="${post}"]`)).toBeVisible();
  } finally {
    await archiveAgent(request, agent.id);
  }
});

/**
 * A read of the list that is on its way when a post's for_me event comes may have left the server before the post, so the event's refresh
 * reads the list again (kept.svelte.ts `fetch`, `since`). Until 11-30 the refresh took the read on its way as its answer, and the post
 * stayed off the list until some later read (~/work/p445-agents-reds/cfg92/runs/fm-race-old.log).
 */
test("a post whose event comes while an older read of the list is on its way shows on Pending", async ({ page, request }) => {
  const agent = await makeAgent(request, "for race");
  try {
    await page.goto(`/#/agents/${agent.id}?section=for`);
    // The empty list is on the screen before the first post, so a page that never drew the tab fails here and not at the post's row.
    await expect(forTab(page).getByTestId("for-me-empty")).toBeVisible({ timeout: 20_000 });
    const first = await ask(request, agent, uniqueName("quiet: first ask"));
    await expect(row(page, first.id)).toBeVisible();

    // The next read of the Pending list gets the server's answer at once, and the spec holds it in the browser.
    let armed = true;
    let fetched = () => {};
    const left = new Promise<void>((resolve) => (fetched = resolve));
    let land = () => {};
    const gate = new Promise<void>((resolve) => (land = resolve));
    await page.route((url) => url.pathname === `/api/agents/${agent.id}/for-me` && url.searchParams.get("status") === "pending", async (route) => {
      if (!armed) return route.continue();
      armed = false;
      const response = await route.fetch();
      fetched();
      await gate;
      await route.fulfill({ response });
    });
    // Another client's Mark completed changes the list, which makes the page read it: that read is the held one.
    expect((await request.post(`/api/agents/${agent.id}/for-me`, { data: { messageId: first.id, completed: true } })).ok()).toBeTruthy();
    await left;
    const second = await ask(request, agent, uniqueName("quiet: second ask"));
    await expect(row(page, second.id)).toBeVisible();
    land();
    await expect(row(page, first.id)).toHaveCount(0);
    await expect(row(page, second.id)).toBeVisible();
  } finally {
    await archiveAgent(request, agent.id);
  }
});

/**
 * A post can land after the tab's list read was answered and before the server holds the page's `for:<agent>` watch, and no event of that
 * post reaches the page. The server answers each such watch with a for_me event (app.ts `command`), which makes the tab read the list
 * again. The spec holds the page's watch frame to make that order: on a server whose watch sends no answer the row never came
 * (~/work/p445-agents-reds/cfg92/runs/gap-no-watch-answer.log).
 */
test("a post that lands before the tab's watch reaches the server shows on Pending once it does", async ({ page, request }) => {
  const agent = await makeAgent(request, "for gap");
  type HeldWatch = { release: () => void; held: number; hellos: number };
  const heldWatch = (key: "held" | "hellos") => page.evaluate((k) => (window as unknown as { heldForWatch: HeldWatch }).heldForWatch[k], key);
  try {
    await page.addInitScript(() => {
      const Real = WebSocket;
      let release = () => {};
      const free = new Promise<void>((resolve) => (release = resolve));
      const held = { release, held: 0, hellos: 0 };
      (window as unknown as { heldForWatch: typeof held }).heldForWatch = held;
      class Held extends Real {
        constructor(url: string | URL) {
          super(url);
          this.addEventListener("message", (event) => {
            if (String(event.data).startsWith('{"type":"hello"')) held.hellos += 1;
          });
        }
        override send(data: string): void {
          const sent = JSON.parse(data) as { type: string; conversation?: string };
          if (sent.type !== "watch" || !sent.conversation?.startsWith("for:")) return super.send(data);
          held.held += 1;
          void free.then(() => super.send(data));
        }
      }
      (window as unknown as { WebSocket: unknown }).WebSocket = Held;
    });
    await page.goto(`/#/agents/${agent.id}`);
    await expect(page.getByTestId("agent-config").getByRole("tab", { name: "Brief" })).toHaveAttribute("aria-selected", "true", { timeout: 20_000 });
    await expect.poll(() => heldWatch("hellos")).toBeGreaterThan(0);
    await page.getByTestId("agent-config").getByRole("tab", { name: `For ${agent.name}` }).click();
    await expect(forTab(page).getByTestId("for-me-empty")).toBeVisible();
    await expect.poll(() => heldWatch("held")).toBeGreaterThan(0);
    const { id } = await ask(request, agent, uniqueName("quiet: asked before the watch"));
    await page.evaluate(() => (window as unknown as { heldForWatch: HeldWatch }).heldForWatch.release());
    await expect(row(page, id)).toBeVisible();
  } finally {
    await archiveAgent(request, agent.id);
  }
});

test("Mark all completed clears a test agent's Pending list with an Undo, and j, k and e work the rows from the keyboard", async ({ page, request }) => {
  const agent = (await (await request.post("/api/agents", { data: { name: uniqueName("for list"), test: true } })).json()) as { id: string; room: string };
  const room = agent.room ?? `dm_${agent.id.slice(3)}`;
  const posted: string[] = [];
  for (const text of ["quiet: first ask", "quiet: second ask", "quiet: third ask"]) {
    const sent = await request.post(`/api/c/${room}/send`, { data: { text: uniqueName(text), requestId: uniqueName("for-all") } });
    expect(sent.ok()).toBeTruthy();
    posted.push(`${room}/${((await sent.json()) as { item: { id: string } }).item.id}`);
  }
  await page.goto(`/#/agents/${agent.id}?section=for`);
  for (const id of posted) await expect(row(page, id)).toBeVisible({ timeout: 20_000 });

  await page.keyboard.press("j");
  await expect(row(page, posted[2]!).locator("a[data-for-me-open]")).toBeFocused();
  await page.keyboard.press("j");
  await page.keyboard.press("k");
  await expect(row(page, posted[2]!).locator("a[data-for-me-open]")).toBeFocused();
  await page.keyboard.press("e");
  await expect(row(page, posted[2]!)).toHaveCount(0);
  await expect(row(page, posted[1]!).locator("a[data-for-me-open]")).toBeFocused();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, posted[2]!)).toBeVisible();

  await forTab(page).getByRole("button", { name: "Mark all completed" }).click();
  await expect(forTab(page).getByTestId("for-me-empty")).toContainText("All caught up");
  for (const id of posted) await expect(row(page, id)).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  for (const id of posted) await expect(row(page, id)).toBeVisible();

  await forTab(page).getByRole("button", { name: "Mark all completed" }).click();
  await expect(forTab(page).getByTestId("for-me-empty")).toBeVisible();
  const left = (await (await request.get(`/api/agents/${agent.id}/for-me?status=pending`)).json()) as { items: unknown[] };
  expect(left.items).toHaveLength(0);
  await archiveAgent(request, agent.id);
});

test("a job's page has no For tab", async ({ page, request }) => {
  const jobs = (await (await request.get("/api/jobs")).json()) as { id: string; archived: boolean }[];
  const job = jobs.find((item) => !item.archived);
  test.skip(!job, "no jobs on this server");
  await page.goto(`/#/agents/${encodeURIComponent(job!.id)}`);
  await expect(page.getByTestId("agent-config").getByRole("tab", { name: "Brief" })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("agent-config").getByRole("tab", { name: /^For / })).toHaveCount(0);
});
