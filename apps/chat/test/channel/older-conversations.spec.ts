import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { archiveAgent, uniqueName, type Agent } from "../agents/helpers.ts";
import { fakeLive } from "../fake-live.ts";

/**
 * A hello's conversation list holds every room and root chat, and of the job rows only those of runs and of jobs changed in the last
 * 72 h (server/hello-lists.ts `helloConversations`): on 12-05 the live list held 13,786 rows in 4.9 MB of JSON, and 7,420 job rows had not
 * changed in 72 h. A view that names one conversation reads an older job's row from the server (stores.svelte.ts `conversations.find`).
 * The proxy here leaves one job out of the page's hello, as the window does for one older than 72 h, since a fixture's jobs are all new.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };

const mod = process.platform === "darwin" ? "Meta" : "Control";

// Chrome drops in-flight loads with ERR_NETWORK_CHANGED when the box's interfaces change, so one rerun covers that.
test.describe.configure({ retries: 1 });

/** Puts a proxy on the page's socket that leaves the job `id` out of the jobs and conversations of each hello, `lists`, `list_part` and `buckets`. */
async function leaveOut(page: Page, id: string): Promise<void> {
  await fakeLive(page, {
    whole: true,
    arg: id,
    fromServer: (text, _socket, id) => {
      const type = /^\{"type":"([a-z_]+)"/.exec(text)?.[1];
      if (type !== "hello" && type !== "lists" && type !== "list_part" && type !== "buckets") return text;
      const event = JSON.parse(text) as Json & { jobs?: Row[]; conversations?: Row[] };
      const keep = (rows: Row[] | undefined) => rows?.filter((row) => row.id !== id);
      return JSON.stringify({ ...event, ...(event.jobs ? { jobs: keep(event.jobs) } : {}), ...(event.conversations ? { conversations: keep(event.conversations) } : {}) });
    },
  });
}

async function made(request: APIRequestContext, data: Record<string, unknown>): Promise<Agent & { room: string }> {
  const response = await request.post("/api/agents", { data });
  expect(response.ok(), `POST /api/agents ${JSON.stringify(data)}: ${response.status()}`).toBe(true);
  return (await response.json()) as Agent & { room: string };
}

/** Opens the job thread the hello left out at its own link, as a search hit or a pasted link opens it. */
async function openOlder(page: Page, request: APIRequestContext, prefix: string): Promise<{ agent: Agent; older: Agent }> {
  const agent = await made(request, { kind: "chat", name: uniqueName(prefix) });
  const older = await made(request, { kind: "job", parent: agent.id, name: uniqueName("older job") });
  await leaveOut(page, older.id);
  await page.goto(`/#/c/${encodeURIComponent(older.id)}`);
  await expect(page.getByTestId("nav-capsule")).toBeVisible({ timeout: 20_000 });
  return { agent, older };
}

test("a job thread the hello left out opens at its link and the page title names it", async ({ page, request }) => {
  test.setTimeout(120_000);
  const { agent, older } = await openOlder(page, request, "older conversation title");
  try {
    await expect(page.getByTestId("main-panel").getByText(older.name, { exact: true }).first()).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => page.title(), { timeout: 20_000 }).toContain(older.name);
  } finally {
    await archiveAgent(request, agent.id);
  }
});

test("Cmd K in a job thread the hello left out offers Search in its name, and the results page's In chip names it", async ({ page, request }) => {
  test.setTimeout(120_000);
  const { agent, older } = await openOlder(page, request, "older conversation search");
  try {
    await page.keyboard.press(`${mod}+k`);
    const palette = page.locator("[data-search-palette]");
    // The palette is a chunk of its own (lib/shell/lazy-pages.svelte.ts), which at box load lands seconds after the press.
    await palette.getByRole("combobox").waitFor({ state: "attached" });
    await expect(palette.getByRole("combobox")).toBeFocused();
    await palette.getByRole("combobox").fill("relay");
    await expect(palette.getByRole("option", { name: `Search in ${older.name}` })).toBeVisible({ timeout: 20_000 });

    await page.goto(`/#/search?q=relay&in=${encodeURIComponent(older.id)}`);
    await expect(page.locator("[data-chip=in]").first()).toHaveText(`In: ${older.name}`, { timeout: 20_000 });
  } finally {
    await archiveAgent(request, agent.id);
  }
});
