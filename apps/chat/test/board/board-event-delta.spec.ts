import { HARNESS_AGENT, expect, resetFixture, test } from "./helpers";

/**
 * The socket's board event used to carry the whole board to every open page on each change: 219 KB of JSON for agent factory's board
 * on 11-23 (~/work/p231-slow-calls/p231-board-event). The page names the boards it holds when its socket opens, and an event for a board it holds is
 * what changed, which it applies to its kept board with no read.
 */
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });

test("an agent's board change reaches an open board as what changed, and the page shows the server's board with no read", async ({ page, request, chatServer }) => {
  // helpers.ts routes the socket to the worker's server, which hides its frames from page.on("websocket"), so the page keeps them itself.
  await page.addInitScript(() => {
    const seen: string[] = ((window as unknown as { liveFrames: string[] }).liveFrames = []);
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", event => seen.push(String(event.data)));
      }
    };
  });
  const frames = async () => (await page.evaluate(() => (window as unknown as { liveFrames: string[] }).liveFrames))
    .filter(text => text.startsWith('{"type":"board"') && text.includes(`"chatId":"${HARNESS_AGENT}"`));
  const boardReads: string[] = [];
  page.on("request", r => {
    if (r.method() === "GET" && new URL(r.url()).pathname === `/api/agents/${HARNESS_AGENT}/board`) boardReads.push(r.url());
  });
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await expect(page.getByText("Pick the day for the production cutover.").first()).toBeVisible({ timeout: 15_000 });
  await page.waitForLoadState("networkidle");
  const readsBefore = boardReads.length;

  const step = "Move the night alerts to the pager channel.";
  const added = await request.post(`${chatServer}/api/agents/${HARNESS_AGENT}/board`, { data: { actor: "agent", ops: [{ op: "plan_add", text: step }] } });
  expect(added.ok()).toBe(true);
  await expect(page.getByText(step).first()).toBeVisible();
  await page.waitForTimeout(500);

  const got = await frames();
  expect(got.length).toBeGreaterThan(0);
  const event = JSON.parse(got.at(-1)!) as { board?: unknown; delta?: { plan: { text: string }[] } };
  expect(event.board).toBeUndefined();
  expect(event.delta?.plan.map(item => item.text)).toContain(step);
  expect(boardReads.slice(readsBefore)).toEqual([]);

  // The kept board the page built from the delta is the server's board.
  const server = await (await request.get(`${chatServer}/api/agents/${HARNESS_AGENT}/board?notes=open`)).json();
  const kept = await page.evaluate(path => new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open("chat.pages");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const all = open.result.transaction("pages").objectStore("pages").getAll();
      all.onsuccess = () => resolve((all.result as { cache: string; key: string; value: unknown }[]).find(p => p.cache === "kept" && p.key === path)?.value);
    };
  }), `/api/agents/${HARNESS_AGENT}/board?notes=open`);
  expect(kept).toEqual(server);
});

test("a board read that answers before the socket opens still gets the next change as what changed", async ({ page, request, chatServer }) => {
  // The page's socket stays CONNECTING to the page until the test lets it open, so the board's HTTP read answers first, as a slow socket
  // open after a page load or a drop does. The socket's URL was built before that read, so it names no board.
  await page.addInitScript(() => {
    const state: { urls: string[]; frames: string[]; release: () => void } = { urls: [], frames: [], release: () => undefined };
    (window as unknown as { held: typeof state }).held = state;
    const waiting: (() => void)[] = [];
    // No class field: Playwright compiles this script with a helper the page does not have.
    const states = new WeakMap<WebSocket, number>();
    const openers = new WeakMap<WebSocket, ((this: WebSocket, event: Event) => unknown) | null>();
    let released = false;
    state.release = () => {
      released = true;
      for (const open of waiting.splice(0)) open();
    };
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        state.urls.push(String(url));
        this.addEventListener("message", event => state.frames.push(String(event.data)));
        super.onopen = event => {
          const open = () => openers.get(this)?.call(this, event);
          if (released) open();
          else waiting.push(open);
        };
      }
      // Playwright's routed socket (helpers.ts) keeps its state by setting readyState, which the getter then reads.
      set readyState(value: number) {
        states.set(this, value);
      }
      get readyState(): number {
        const state = states.has(this) ? states.get(this)! : super.readyState;
        return !released && state === WebSocket.OPEN ? WebSocket.CONNECTING : state;
      }
      set onopen(opener: ((this: WebSocket, event: Event) => unknown) | null) {
        openers.set(this, opener);
      }
      get onopen(): ((this: WebSocket, event: Event) => unknown) | null {
        return openers.get(this) ?? null;
      }
    };
  });
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await expect(page.getByText("Pick the day for the production cutover.").first()).toBeVisible({ timeout: 15_000 });
  const urls = await page.evaluate(() => (window as unknown as { held: { urls: string[] } }).held.urls);
  expect(urls.length).toBeGreaterThan(0);
  expect(new URL(urls[0]!).searchParams.getAll("boards").join(",")).not.toContain(HARNESS_AGENT);
  await page.evaluate(() => (window as unknown as { held: { release: () => void } }).held.release());
  await page.waitForLoadState("networkidle");

  const step = "Move the morning report to the ops channel.";
  const added = await request.post(`${chatServer}/api/agents/${HARNESS_AGENT}/board`, { data: { actor: "agent", ops: [{ op: "plan_add", text: step }] } });
  expect(added.ok()).toBe(true);
  await expect(page.getByText(step).first()).toBeVisible();
  const got = (await page.evaluate(() => (window as unknown as { held: { frames: string[] } }).held.frames))
    .filter(text => text.startsWith('{"type":"board"') && text.includes(`"chatId":"${HARNESS_AGENT}"`));
  const event = JSON.parse(got.at(-1)!) as { board?: unknown; delta?: { plan: { text: string }[] } };
  expect(event.board).toBeUndefined();
  expect(event.delta?.plan.map(item => item.text)).toContain(step);
});
