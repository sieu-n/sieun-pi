import { expect, test as base, type APIRequestContext, type Page } from "@playwright/test";
import { archiveAgent, listAgents, uniqueName, type Agent } from "./helpers.ts";

/**
 * An agent's page at its first live socket. Until 11-30 a load of #/agents/<id>?section=prompt read the agent's config and its prompt
 * outline over HTTP and both again over the socket about 25 ms later, when the socket opened: neither read named the events that change
 * it (client.ts `Read.fed`), so the socket's open read each again (kept.svelte.ts `missed`), and each outline read builds the prompt on
 * the server (~/work/p445-agents-reds/prompt/probe7.log). No event changes either kept answer. The config's page reads it again when the
 * live card differs from the card the config names (AgentConfigPanel.svelte), which also covers a run that started between the config's
 * answer and the socket's join. A socket that opens again after a drop still reads both.
 */

/** What the page's held WebSocket notes and takes, under `window.heldAgentLive`. */
type HeldLive = { reads: string[]; opens: number; hellos: number; join: () => void; drop: () => void; inject: (text: string) => void };
const heldLive = (page: Page) => ({
  socketReads: (path: string) => page.evaluate((p) => (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive.reads.filter((read) => read === p).length, path),
  hellos: () => page.evaluate(() => (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive.hellos),
  /** Lets the page's first socket connect, and waits for its hello. */
  join: async () => {
    await page.evaluate(() => (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive.join());
    await expect.poll(() => page.evaluate(() => (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive.hellos)).toBe(1);
  },
  /** Closes the page's socket as a network drop does; the page opens the next one itself. */
  drop: () => page.evaluate(() => (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive.drop()),
  /** Hands the page a live event as if the server had sent it. */
  inject: (event: unknown) => page.evaluate((text) => (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive.inject(text), JSON.stringify(event)),
});

/**
 * The page's WebSocket waits for `join`, as on a link where the socket's new connection takes longer than a read on the page's open one.
 * A routed socket (page.routeWebSocket) opens on the page at once, before any view reads, so the page's own WebSocket waits here.
 */
async function holdSocket(page: Page, played: string[] = []): Promise<void> {
  await page.addInitScript((played) => {
    const Real = WebSocket;
    let join = () => {};
    const joined = new Promise<void>((resolve) => (join = resolve));
    let current: Held | undefined;
    const held: HeldLive = {
      reads: [], opens: 0, hellos: 0, join,
      drop: () => current?.real?.close(),
      inject: (text) => current?.onmessage?.(new MessageEvent("message", { data: text })),
    };
    (window as unknown as { heldAgentLive: HeldLive }).heldAgentLive = held;
    class Held {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      real: WebSocket | undefined;
      constructor(url: string | URL) {
        current = this;
        void joined.then(() => {
          if (this.readyState === 3) return;
          const real = (this.real = new Real(url));
          real.onopen = (event) => ((this.readyState = 1), (held.opens += 1), this.onopen?.(event));
          real.onmessage = (event) => {
            const text = String(event.data);
            if (text.startsWith('{"type":"hello"')) held.hellos += 1;
            // The page watches the work thread of an agent it has a card of, and the server answers a watch with the thread's status,
            // idle here. A spec that plays the agent's run keeps the server's word on it out.
            if (text.startsWith('{"type":"status"') && played.includes((JSON.parse(text) as { conversation: string }).conversation)) return;
            this.onmessage?.(event);
          };
          real.onclose = (event) => ((this.readyState = 3), this.onclose?.(event));
        });
      }
      send(data: string): void {
        const sent = JSON.parse(data) as { type: string; path?: string };
        if (sent.type === "read" && sent.path !== undefined) held.reads.push(sent.path);
        this.real?.send(data);
      }
      close(): void {
        this.readyState = 3;
        this.real?.close();
      }
    }
    (window as unknown as { WebSocket: unknown }).WebSocket = Held;
  }, played);
}

const pathsOf = (id: string) => ({ config: `/api/agents/${encodeURIComponent(id)}/config`, outline: `/api/agents/${encodeURIComponent(id)}/prompt/outline` });
const pathOf = (url: string): string => new URL(url).pathname + new URL(url).search;

/** Counts the page's GETs of an agent's config and prompt outline. */
function countHttp(page: Page, id: string): { config: () => number; outline: () => number } {
  const paths = pathsOf(id);
  const seen: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "GET") seen.push(pathOf(sent.url()));
  });
  return { config: () => seen.filter((path) => path === paths.config).length, outline: () => seen.filter((path) => path === paths.outline).length };
}

/** Starts the server's prompt builder, so the page's outline read answers with a build and no `pending` answer asks for a second one. */
async function builderWarm(request: APIRequestContext, id: string): Promise<void> {
  expect((await request.get(pathsOf(id).outline)).ok()).toBe(true);
}

/** The spec owns its agent, a test agent, which no hello lists and no other spec's post starts a run of. */
type OwnAgent = Agent & { thread: string; room: string };
const test = base.extend<{ agent: OwnAgent }>({
  agent: async ({ request }, use) => {
    const made = await request.post("/api/agents", { data: { name: uniqueName("spec first socket"), test: true } });
    expect(made.ok()).toBeTruthy();
    const agent = (await made.json()) as OwnAgent;
    await builderWarm(request, agent.id);
    await use(agent);
    await archiveAgent(request, agent.id);
  },
});
// A fresh server's first prompt read starts its builder, 13.6 s and over 20.9 s at box load 184 to 439 on 11-29 (prompt.spec.ts).
test.describe.configure({ timeout: 90_000 });

test("a socket that opens while the Prompt tab's reads are on their way reads neither the config nor the outline again", async ({ page, agent }) => {
  const paths = pathsOf(agent.id);
  const http = countHttp(page, agent.id);
  const live = heldLive(page);
  await holdSocket(page);
  // Both answers wait in the browser until the socket's hello came, so the socket opens with both reads on their way.
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  for (const path of [paths.config, paths.outline]) {
    await page.route((url) => url.pathname + url.search === path, async (route) => {
      await released;
      await route.continue();
    });
  }
  const asked = Promise.all([paths.config, paths.outline].map((path) => page.waitForRequest((sent) => pathOf(sent.url()) === path)));
  const landed = Promise.all([paths.config, paths.outline].map((path) => page.waitForResponse((answer) => pathOf(answer.url()) === path)));
  await page.goto(`/#/agents/${encodeURIComponent(agent.id)}?section=prompt`);
  await asked;
  await live.join();
  release();
  await landed;
  await expect(page.getByTestId("agent-config").getByRole("tabpanel").locator('section[data-kind="work"]')).toBeVisible();
  await page.waitForTimeout(1500);
  expect({ config: http.config(), outline: http.outline() }).toEqual({ config: 1, outline: 1 });
  expect({ config: await live.socketReads(paths.config), outline: await live.socketReads(paths.outline) }).toEqual({ config: 0, outline: 0 });
});

test("a socket that opens after the Prompt tab's reads landed reads neither again, and a socket that opens again reads both once", async ({ page, agent }) => {
  const paths = pathsOf(agent.id);
  const http = countHttp(page, agent.id);
  const live = heldLive(page);
  await holdSocket(page);
  const landed = Promise.all([paths.config, paths.outline].map((path) => page.waitForResponse((answer) => pathOf(answer.url()) === path)));
  await page.goto(`/#/agents/${encodeURIComponent(agent.id)}?section=prompt`);
  await landed;
  await live.join();
  await page.waitForTimeout(1500);
  expect({ config: http.config(), outline: http.outline() }).toEqual({ config: 1, outline: 1 });
  expect({ config: await live.socketReads(paths.config), outline: await live.socketReads(paths.outline) }).toEqual({ config: 0, outline: 0 });

  // After a drop the page may have missed events, so each open panel reads again over the new socket.
  await live.drop();
  await expect.poll(() => live.hellos(), { timeout: 20_000 }).toBe(2);
  await expect.poll(() => live.socketReads(paths.config)).toBe(1);
  await expect.poll(() => live.socketReads(paths.outline)).toBe(1);
  await page.waitForTimeout(1000);
  expect({ config: await live.socketReads(paths.config), outline: await live.socketReads(paths.outline) }).toEqual({ config: 1, outline: 1 });
  expect({ config: http.config(), outline: http.outline() }).toEqual({ config: 1, outline: 1 });
});

test("a live card that differs from the card the config names reads the config once more", async ({ page, agent }) => {
  const paths = pathsOf(agent.id);
  const http = countHttp(page, agent.id);
  const live = heldLive(page);
  await holdSocket(page, [agent.id, agent.thread, agent.room]);
  const landed = page.waitForResponse((answer) => pathOf(answer.url()) === paths.config);
  await page.goto(`/#/agents/${encodeURIComponent(agent.id)}`);
  await landed;
  await live.join();
  // The config was built while the agent was idle. Its run started before the socket joined, so the first card the page gets is working.
  await live.inject({ type: "agent", agent: { ...agent, status: "working" } });
  await expect(page.getByTestId("agent-config").locator(".line")).toHaveAttribute("data-status", "working");
  await expect.poll(() => http.config()).toBe(2);
  // The same card again, and its sleeping twin, read nothing more.
  await live.inject({ type: "agent", agent: { ...agent, status: "sleeping" } });
  await live.inject({ type: "agent", agent: { ...agent, status: "working" } });
  await page.waitForTimeout(1500);
  expect(http.config()).toBe(2);
  expect(await live.socketReads(paths.config)).toBe(0);
});

test("an agent the hello lists has its config read once when its live card is the card the config names", async ({ page, request }) => {
  const listed = (await listAgents(request)).find((agent) => agent.id.startsWith("ag_") && agent.kind === "chat");
  test.skip(!listed, "no registered agent on this server");
  const paths = pathsOf(listed!.id);
  const http = countHttp(page, listed!.id);
  const live = heldLive(page);
  await holdSocket(page);
  const landed = page.waitForResponse((answer) => pathOf(answer.url()) === paths.config);
  await page.goto(`/#/agents/${encodeURIComponent(listed!.id)}`);
  const config = (await (await landed).json()) as { agent: Agent };
  await live.join();
  await expect(page.getByTestId("agent-config").locator(".line")).toHaveAttribute("data-status", /.+/);
  await page.waitForTimeout(1500);
  // The fixture server is shared: another spec's post may start this agent's run between the config's answer and the socket's join,
  // which is a card the config does not name and reads once more.
  const shown = await page.getByTestId("agent-config").locator(".line").getAttribute("data-status");
  const flat = (status: string | null) => (status === "sleeping" ? "working" : status);
  expect(http.config()).toBe(flat(shown) === flat(config.agent.status) ? 1 : 2);
  expect(await live.socketReads(paths.config)).toBe(0);
});
