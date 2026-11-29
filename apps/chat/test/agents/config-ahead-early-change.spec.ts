import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { card, openAgents, roomOf, uniqueName } from "./helpers.ts";

/**
 * An agent that changes soon after the Agents grid read it ahead is read again once `READ_AGAIN_MS` passed since that read left the page.
 * Until 11-29 it was not: the read-ahead queue timed its second read from when it picked the agent (read-ahead.ts `readAt.when`), the kept
 * answer refused a read ahead until `READ_AGAIN_MS` after its last read left the lane (kept.svelte.ts `Kept.ahead`, `sent`), which is
 * later by the read's wait in the lane, and the queue counted the refused read as a read. In 3 of 3 real-clock runs a change 1 s after the
 * first read brought no config and no For read in the next 115 s, and a second change at 105.8 s was read at 200.4 s
 * (~/work/web-checks-daily/agents-spec/probe3.log). A card opened in between drew the answer from before the change until its own read
 * landed.
 *
 * The spec renames its own agent right after the first read and reads when the page asked for the agent's two paths on the page's clock.
 * The clock runs `READ_AGAIN_MS` timer by timer (`page.clock.runFor`), so the queue's timer fires at its due time as it does on a real
 * clock; a jump (`fastForward`) lands past both clocks and passed on the old code. With AHEAD_REAL_CLOCK=1 the same walk runs on the real
 * clock too, about 2 min.
 */

/** The least time between two reads ahead of one agent, `READ_AGAIN_MS` in web/src/lib/api/read-ahead.ts. */
const READ_AGAIN_MS = 100_000;

type Listed = { id: string; name: string };
type Asked = { config: number[]; for: number[] };

/** Notes the page clock at each GET the page starts for the agent's configuration and its For list, before the page's first script. */
async function noteReads(page: Page, agent: string): Promise<void> {
  await page.addInitScript((base) => {
    const asked: Asked = { config: [], for: [] };
    (window as unknown as { asked: Asked }).asked = asked;
    const send = window.fetch;
    window.fetch = (input, init) => {
      const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      if ((init?.method ?? "GET") === "GET") {
        if (path === `${base}/config`) asked.config.push(Date.now());
        else if (path === `${base}/for-me`) asked.for.push(Date.now());
      }
      return send(input, init);
    };
  }, `/api/agents/${encodeURIComponent(agent)}`);
}

/**
 * Answers each ping of the page's socket in the page. `runFor` runs 100 s of the page's clock in about a second, and the page drops a socket
 * that heard nothing in the 1.5 s of its clock after a ping (live.svelte.ts `tick`), which is less real time than the server's pong takes on
 * a busy box. The socket that opens next ends each kept answer's hold (kept.svelte.ts `lapsed`), so the queue times the second read from its
 * own pick of the first, earlier by that read's wait in the lane: 99,823 ms in 1 of 3 runs on 11-29 (~/work/p431-lists-twice/diag-base-3.log).
 */
async function answerPings(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      send.call(this, data);
      if (data === '{"type":"ping"}') this.dispatchEvent(new MessageEvent("message", { data: '{"type":"pong"}' }));
    };
  });
}

const asked = (page: Page): Promise<Asked> => page.evaluate(() => (window as unknown as { asked: Asked }).asked);
const counts = async (page: Page) => {
  const reads = await asked(page);
  return { config: reads.config.length, for: reads.for.length };
};

/** Renames the agent the way the page does (client.ts `renameAgent`) and waits until the grid, which hears of it over the socket, shows it. */
async function rename(page: Page, request: APIRequestContext, agent: Listed): Promise<void> {
  const name = uniqueName("spec ahead early");
  expect((await request.patch(`/api/c/${roomOf(agent.id)}`, { data: { name } })).ok()).toBe(true);
  await expect(card(page, agent)).toContainText(name);
}

/** `pass` lets `READ_AGAIN_MS` of the page's clock go by. */
async function walk(page: Page, request: APIRequestContext, pass: () => Promise<void>): Promise<void> {
  const agent = (await (await request.post("/api/agents", { data: { name: uniqueName("spec ahead early") } })).json()) as Listed;
  await noteReads(page, agent.id);
  try {
    await openAgents(page);
    await expect.poll(() => counts(page), { timeout: 15_000, message: "the grid reads the new agent ahead once" }).toEqual({ config: 1, for: 1 });

    await rename(page, request, agent);
    await pass();
    await expect.poll(() => counts(page), { timeout: 10_000, message: "a change made right after the first read is read ahead once READ_AGAIN_MS passed" }).toEqual({ config: 2, for: 2 });

    // The next change waits its own READ_AGAIN_MS, so no path is read 3 times in 3 min.
    await rename(page, request, agent);
    await pass();
    await expect.poll(() => counts(page), { timeout: 10_000, message: "a change made right after the second read is read ahead in its turn" }).toEqual({ config: 3, for: 3 });

    const reads = await asked(page);
    for (const [what, at] of Object.entries(reads)) {
      const gaps = at.slice(1).map((when, index) => when - at[index]!);
      // Date.now and performance.now, which the page times the gap with, round apart by under 2 ms.
      expect(Math.min(...gaps), `${what} reads at ${at.join(", ")}`).toBeGreaterThanOrEqual(READ_AGAIN_MS - 2);
      // Each wait of the walk for the grid to show a rename, for a read to land and for the box adds to the page's clock.
      expect(Math.max(...gaps), `${what} reads at ${at.join(", ")}`).toBeLessThan(READ_AGAIN_MS + 20_000);
    }
  } finally {
    await request.patch(`/api/c/${roomOf(agent.id)}`, { data: { archived: true, test: true } });
  }
}

test("an agent renamed right after the grid read it ahead is read again once READ_AGAIN_MS passed, and reads of a path stay that far apart", async ({ page, request }) => {
  await page.clock.install();
  await answerPings(page);
  await walk(page, request, () => page.clock.runFor(READ_AGAIN_MS));
});

test("the same on the real clock", async ({ page, request }) => {
  test.skip(!process.env.AHEAD_REAL_CLOCK, "takes about 4 min; set AHEAD_REAL_CLOCK=1");
  test.setTimeout(300_000);
  await walk(page, request, () => page.waitForTimeout(READ_AGAIN_MS));
});
