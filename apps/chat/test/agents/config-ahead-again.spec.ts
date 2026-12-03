import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { agentPage, card, openAgents, roomOf, uniqueName } from "./helpers.ts";

/**
 * The Agents grid reads each card's page ahead, its configuration and its For list (AgentsPage.svelte `panelsAhead("agents", ...)`), so a
 * card opens with its configuration on the screen. Since 12-03 (b6dd348e6) a panel read no event keeps current is read ahead once a page,
 * and again only when its panel opens (kept.svelte.ts `Kept.open`) or the socket comes back (stores.svelte.ts `readOnce`). Until then each
 * was read again `READ_AGAIN_MS` after its agent's activity moved, and on live release-4d8b1ea that was 597 of a page's 832 calls in 27 min.
 * This spec renames an agent while the grid shows, checks that the rename reads neither path ahead again, and then opens the card, whose
 * configuration is read behind it with no reload. Both paths go over HTTP, since neither is a `live` read (kept.svelte.ts).
 *
 * The agent is the spec's own, and it is no test agent while the grid shows, since the grid lists none of those (server/threads.ts
 * `agents`). The spec turns it into one as it archives it, so no owner list keeps it.
 *
 * The page's clock jumps `READ_AGAIN_MS` before and after the rename, so the grid would have read the agent again under the rule before
 * 12-03: on 11-29 a change 102 s after the first read was read 61 ms later (~/work/web-checks-daily/agents-spec/probe2.log).
 */

/** The least time between two reads ahead of one item, `READ_AGAIN_MS` in web/src/lib/api/read-ahead.ts. */
const READ_AGAIN_MS = 100_000;

type Listed = { id: string; name: string; updatedAt: number };

/** The agent as the server lists it, whose `updatedAt` the read ahead compares with the one it last read (read-ahead.ts `next`). */
async function listed(request: APIRequestContext, id: string): Promise<Listed> {
  const agents = (await (await request.get("/api/agents")).json()) as Listed[];
  const found = agents.find((agent) => agent.id === id);
  expect(found, `${id} is in GET /api/agents`).toBeDefined();
  return found!;
}

/** How many reads of the agent's configuration and of its For list the page finished, whatever other agents' reads go on beside them. */
function readsOf(page: Page, agent: string): { config: number; for: number } {
  const reads = { config: 0, for: 0 };
  const base = `/api/agents/${encodeURIComponent(agent)}`;
  page.on("requestfinished", (request) => {
    if (request.method() !== "GET") return;
    const path = new URL(request.url()).pathname;
    if (path === `${base}/config`) reads.config += 1;
    else if (path === `${base}/for-me`) reads.for += 1;
  });
  return reads;
}

test("an agent renamed while the Agents grid shows is not read ahead again, and its configuration is read when its card opens, with no reload", async ({ page, request }) => {
  const agent = (await (await request.post("/api/agents", { data: { name: uniqueName("spec ahead again") } })).json()) as Listed;
  const room = roomOf(agent.id);
  const reads = readsOf(page, agent.id);
  try {
    await page.clock.install();
    await openAgents(page);
    // The lane sends reads ahead 2 at a time behind the sidebar's, and they settled 11.5 s after a load in the walk of
    // ~/work/p155-readahead/lane-summary.md; in 11 probe runs on 11-29 at box load 27 this agent's two left 0.6 to 1.1 s after the goto.
    await expect.poll(() => reads, { timeout: 15_000, message: "the grid reads the new agent ahead once" }).toEqual({ config: 1, for: 1 });
    await page.evaluate(() => { (window as unknown as { sameLoad?: true }).sameLoad = true; });

    await page.clock.fastForward(READ_AGAIN_MS);
    const before = await listed(request, agent.id);

    // The rename goes the way the page's own does (client.ts `renameAgent`), and the grid hears of it over the live socket.
    const renamed = uniqueName("spec ahead renamed");
    expect((await request.patch(`/api/c/${room}`, { data: { name: renamed } })).ok()).toBe(true);
    expect((await listed(request, agent.id)).updatedAt).toBeGreaterThan(before.updatedAt);
    await expect(card(page, agent)).toContainText(renamed);
    await page.clock.fastForward(READ_AGAIN_MS);
    // Under the rule before 12-03 the second reads left within 61 ms of the change; 2 s of real time leaves them room to show.
    await page.waitForTimeout(2_000);
    expect(reads, "the rename reads neither path ahead again").toEqual({ config: 1, for: 1 });

    await card(page, agent).click({ position: { x: 40, y: 120 } });
    await expect(page).toHaveURL(new RegExp(`#/agents/${encodeURIComponent(agent.id)}`));
    await expect(agentPage(page)).toContainText(renamed);
    await expect.poll(() => reads.config, { message: "the opened card reads its configuration behind what it shows" }).toBe(2);
    expect(await page.evaluate(() => (window as unknown as { sameLoad?: true }).sameLoad), "the page did not load again").toBe(true);
  } finally {
    await request.patch(`/api/c/${room}`, { data: { archived: true, test: true } });
  }
});
