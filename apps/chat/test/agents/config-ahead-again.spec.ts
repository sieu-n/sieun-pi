import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { card, openAgents, roomOf, uniqueName } from "./helpers.ts";

/**
 * The Agents grid reads each card's page ahead, its configuration and its For list, and reads them again once the agent changed
 * (AgentsPage.svelte `panelsAhead("agents", ...)`). From 11-25 to 11-29 the grid sent `working` where the read ahead takes the run's
 * `status` (567689fae), so no agent counted as at rest and each was read once per page load: a card opened hours later showed that first
 * answer until its own read landed (fix b5a20c318). This spec renames an agent while the grid shows and counts the reads of that agent's two
 * paths, which go over HTTP since neither is a `live` read (kept.svelte.ts).
 *
 * The agent is the spec's own, and it is no test agent while the grid shows, since the grid lists none of those (server/threads.ts
 * `agents`). The spec turns it into one as it archives it, so no owner list keeps it.
 *
 * Two reads ahead of one agent are at least `READ_AGAIN_MS` apart (read-ahead.ts), so the page's clock jumps that far instead of the spec
 * waiting 100 s. The rename comes after the jump because that order also holds on a real clock: on 11-29 a change 102 s after the first
 * read was read 61 ms later, while a change 1 s after it was not read in the next 115 s in 3 of 3 runs, a case this spec leaves out
 * (~/work/web-checks-daily/agents-spec/probe2.log and probe3.log).
 */

/** The least time between two reads ahead of one agent, `READ_AGAIN_MS` in web/src/lib/api/read-ahead.ts. */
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

test("an agent renamed while the Agents grid shows has its configuration and For list read ahead again, with no reload", async ({ page, request }) => {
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
    expect(reads, "an agent that did not change is not read again").toEqual({ config: 1, for: 1 });

    // The rename goes the way the page's own does (client.ts `renameAgent`), and the grid hears of it over the live socket.
    const renamed = uniqueName("spec ahead renamed");
    expect((await request.patch(`/api/c/${room}`, { data: { name: renamed } })).ok()).toBe(true);
    expect((await listed(request, agent.id)).updatedAt).toBeGreaterThan(before.updatedAt);
    await expect(card(page, agent)).toContainText(renamed);

    await expect.poll(() => reads, { message: "the renamed agent's configuration and For list are read ahead a second time" }).toEqual({ config: 2, for: 2 });
    await expect(page).toHaveURL(/#\/agents$/);
    expect(await page.evaluate(() => (window as unknown as { sameLoad?: true }).sameLoad), "the page did not load again").toBe(true);
  } finally {
    await request.patch(`/api/c/${room}`, { data: { archived: true, test: true } });
  }
});
