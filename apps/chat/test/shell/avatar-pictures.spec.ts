import { expect, test, type Page } from "@playwright/test";
import { open } from "../channel/helpers.ts";

/**
 * An event that moves no agent's picture makes no new picture. Under a shot of his Mac's memory panel the owner asked "why so fucking
 * fat" (#sw-factory-build p267, 11-30). On 12-01 `heap` listed 9,020 SVG roots in his page's process with 1,257 of them drawn, 660,447
 * SVG objects in all: every agent avatar on a page reads its color and symbol from `pictureStyle.assigned` (lib/ui/Avatar.svelte), which
 * was built again as a map of new objects at each change of the agent list, so each `agent`, `status` and `times` event that touched an
 * agent made every avatar clone a new picture and left the old one to the next collection.
 *
 * The page here shows an agent's DM. It then takes 60 events on its live socket that change an agent's time or status and nothing a
 * picture reads, then one that renames an agent.
 */
type Agent = { id: string; name: string; updatedAt: number; status: string; archived: boolean; thread?: string };
type Feed = { socket?: WebSocket; clones: number };

const feed = (page: Page) => page.evaluate(() => (window as unknown as { avatarFeed: Feed }).avatarFeed.clones);
/** Hands the page each frame in a task of its own, as its socket does, so the page draws after each one. */
const send = (page: Page, frames: unknown[]) =>
  page.evaluate(async (list) => {
    const { socket } = (window as unknown as { avatarFeed: Feed }).avatarFeed;
    for (const frame of list) {
      socket!.dispatchEvent(new MessageEvent("message", { data: frame }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }, frames.map((frame) => JSON.stringify(frame)));

test("60 agent, status and times events that move no picture make no new picture", async ({ page }) => {
  let agents: Agent[] = [];
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = String(message);
      if (text.startsWith('{"type":"hello"')) agents = (JSON.parse(text) as { agents: Agent[] }).agents.filter((agent) => !agent.archived);
      ws.send(text);
    });
  });
  await page.addInitScript(() => {
    const state: Feed = { clones: 0 };
    (window as unknown as { avatarFeed: Feed }).avatarFeed = state;
    const clone = Node.prototype.cloneNode;
    Node.prototype.cloneNode = function (this: Node, deep?: boolean) {
      const copy = clone.call(this, deep);
      if (copy instanceof SVGSVGElement && copy.hasAttribute("data-picture")) state.clones++;
      return copy;
    };
    const Real = WebSocket;
    (window as unknown as { WebSocket: unknown }).WebSocket = class extends Real {
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname === "/api/live") state.socket = this;
      }
    };
  });
  await open(page, "#/c/dm_vent");
  await expect.poll(() => agents.length, "the hello lists the agents").toBeGreaterThan(1);
  const shown = () => page.locator(".avatar .figure svg[data-picture]").count();
  await expect.poll(shown, "agent avatars on the page").toBeGreaterThan(5);
  // The page's own draws end before the count starts: the count of pictures made stands still for a second.
  let before = -1;
  await expect.poll(async () => { const now = await feed(page); const still = now === before; before = now; return still; }, { intervals: [1000] }).toBe(true);
  const avatars = await shown();

  const frames: unknown[] = [];
  for (let n = 0; n < 20; n++) {
    const agent = agents[n % agents.length]!;
    frames.push({ type: "agent", agent: { ...agent, updatedAt: agent.updatedAt + n + 1 } });
    frames.push({ type: "times", at: agent.updatedAt + n + 100, ids: [agent.id] });
    frames.push({ type: "status", conversation: agent.thread ?? agent.id, status: n % 2 ? "idle" : "working" });
  }
  await send(page, frames);
  await page.waitForTimeout(1000);
  const made = (await feed(page)) - before;
  console.log(`avatar-pictures: ${avatars} agent avatars on the page, ${made} pictures made by ${frames.length} events that move none`);
  // A status can draw a row the page did not show, with its own avatar, so a few are let through.
  expect(made, `pictures made by ${frames.length} events with ${avatars} avatars on the page`).toBeLessThan(avatars);

  // A rename builds the assignments again. An avatar that shows the new name may draw again, and no other agent's does.
  const renamed = agents.find((agent) => agent.id === "ag_vent") ?? agents[0]!;
  const own = await page.locator(`.avatar[title="${renamed.name}"] .figure svg[data-picture]`).count();
  before = await feed(page);
  await send(page, [{ type: "agent", agent: { ...renamed, name: `${renamed.name} two` } }]);
  await page.waitForTimeout(1000);
  const afterRename = (await feed(page)) - before;
  console.log(`avatar-pictures: a rename of ${renamed.name} (${own} avatars) made ${afterRename} pictures`);
  expect(afterRename, "pictures made by one agent's rename").toBeLessThanOrEqual(own);
});
