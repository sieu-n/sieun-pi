import { expect, test, type Page } from "@playwright/test";
import { open } from "../channel/helpers.ts";

/**
 * A sidebar the shell keeps mounted behind another root's (lib/shell/NavPage.svelte) changes no node while it is hidden, and shows the
 * newest state as soon as it shows again. On 12-01 the owner's aged page under a recorded busy socket (run p495-sbar2) changed about 200
 * nodes of the hidden Agents sidebar in each 28 s typing round, as every `agent`, `status` and `times` event moved its rows.
 *
 * Page `hid` opens a room, the Agents and Board roots, and the room again. Page `shown` stays on the Agents root. Both take the same 100
 * events, each in a task of its own. `fresh` never opened another root, so the log gives the handler time with and without hidden sidebars.
 */
type Agent = { id: string; name: string; updatedAt: number; status: string; archived: boolean; thread?: string; preview?: string };
type Feed = { socket?: WebSocket; changed: string[] };
const EVENTS = 100;

async function feedPage(page: Page, hello: (agents: Agent[]) => void): Promise<void> {
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = String(message);
      if (text.startsWith('{"type":"hello"')) hello((JSON.parse(text) as { agents: Agent[] }).agents.filter((agent) => !agent.archived));
      ws.send(text);
    });
  });
  await page.addInitScript(() => {
    const state: Feed = { changed: [] };
    (window as unknown as { hiddenFeed: Feed }).hiddenFeed = state;
    const Real = WebSocket;
    (window as unknown as { WebSocket: unknown }).WebSocket = class extends Real {
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname === "/api/live") state.socket = this;
      }
    };
  });
}

const go = async (page: Page, hash: string, root: string) => {
  await page.evaluate((h) => { location.hash = h; }, hash);
  await expect(page.getByTestId("sidebar")).toHaveAttribute("data-root", root);
  await expect(page.getByTestId("sidebar").locator("[data-sidebar-row]").first()).toBeVisible({ timeout: 15_000 });
};

/** Records each change under a hidden sidebar, as its root and the changed node's last four parents, from now on. */
const watchHidden = (page: Page) =>
  page.evaluate(() => {
    const state = (window as unknown as { hiddenFeed: Feed }).hiddenFeed;
    const where = (node: Node): string | null => {
      let element: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement;
      const parts: string[] = [];
      while (element && element.nodeName !== "NAV") {
        parts.unshift(element.nodeName.toLowerCase() + [...element.classList].filter((name) => !name.startsWith("svelte-")).map((name) => `.${name}`).join(""));
        element = element.parentElement;
      }
      if (!element?.closest(".nav-page[hidden]")) return null;
      return `${element.getAttribute("data-root")}: ${parts.slice(-4).join(" > ")}`;
    };
    new MutationObserver((records) => {
      for (const record of records) {
        const at = where(record.target);
        if (at) state.changed.push(`${record.type}${record.attributeName ? `@${record.attributeName}` : ""} ${at}`);
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  });

/** Hands the page each frame in a task of its own, as its socket does, and returns the ms of each handler with the effects it queued. */
const send = (page: Page, frames: string[]) =>
  page.evaluate(async (list) => {
    const { socket } = (window as unknown as { hiddenFeed: Feed }).hiddenFeed;
    const spent: number[] = [];
    for (const frame of list) {
      const start = performance.now();
      socket!.dispatchEvent(new MessageEvent("message", { data: frame }));
      await new Promise((resolve) => queueMicrotask(() => resolve(null)));
      spent.push(performance.now() - start);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return spent;
  }, frames);

/** The Agents sidebar on the screen: each section with its rows' label, title and working mark. */
const agentsSidebar = (page: Page) =>
  page.getByTestId("sidebar").evaluate((nav) =>
    [...nav.querySelectorAll("section[data-section]")].map((section) => ({
      section: section.getAttribute("data-section"),
      rows: [...section.querySelectorAll("a[data-sidebar-row]")].map((row) => `${row.textContent?.trim()} | ${row.getAttribute("title")} | ${row.hasAttribute("data-working")}`),
    })),
  );

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

test("a hidden sidebar changes no node under 100 agent, status and times events, and shows the newest state when it shows again", async ({ browser }) => {
  test.setTimeout(120_000);
  let agents: Agent[] = [];
  const context = await browser.newContext();
  const [hid, shown, fresh] = [await context.newPage(), await context.newPage(), await context.newPage()];
  await feedPage(hid, (list) => (agents = list));
  await feedPage(shown, () => {});
  await feedPage(fresh, () => {});
  await open(hid, "#/c/dm_vent");
  await open(fresh, "#/c/dm_vent");
  await shown.goto("/#/agents");
  await expect.poll(() => agents.length, "the hello lists the agents").toBeGreaterThan(3);
  await go(hid, "#/agents", "agents");
  await go(hid, "#/board", "board");
  await go(hid, "#/c/dm_vent", "messages");
  await go(shown, "#/agents", "agents");
  await expect(hid.locator('.nav-page[hidden] nav[data-root="agents"] section[data-section]').first()).toBeAttached();
  await watchHidden(hid);

  const frames: string[] = [];
  for (let n = 0; frames.length < EVENTS; n++) {
    const agent = agents[n % agents.length]!;
    frames.push(JSON.stringify({ type: "agent", agent: { ...agent, updatedAt: agent.updatedAt + n + 1, preview: `preview ${n}` } }));
    frames.push(JSON.stringify({ type: "times", at: agent.updatedAt + n + 100, ids: [agent.id] }));
    frames.push(JSON.stringify({ type: "status", conversation: agent.thread ?? agent.id, status: n % 2 ? "idle" : "working" }));
  }
  frames.length = EVENTS;
  const spentHid = await send(hid, frames);
  const spentFresh = await send(fresh, frames);
  await send(shown, frames);
  await hid.waitForTimeout(500);
  const changed = await hid.evaluate(() => (window as unknown as { hiddenFeed: Feed }).hiddenFeed.changed);
  const counts = new Map<string, number>();
  for (const one of changed) counts.set(one, (counts.get(one) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([at, n]) => `${n} ${at}`);
  console.log(`hidden-sidebars: ${changed.length} changes under hidden sidebars; handler ms for ${EVENTS} events with the Agents and Board sidebars hidden ${sum(spentHid).toFixed(1)}, without ${sum(spentFresh).toFixed(1)}\n${top.join("\n")}`);
  expect(changed.length, `nodes changed under a hidden sidebar by ${EVENTS} events:\n${top.join("\n")}`).toBe(0);

  await go(hid, "#/agents", "agents");
  const want = await agentsSidebar(shown);
  expect(want.flatMap((section) => section.rows).some((row) => row.includes("preview")), "the shown sidebar took the events").toBe(true);
  expect(await agentsSidebar(hid), "the Agents sidebar on its first frame back").toEqual(want);
  await context.close();
});
