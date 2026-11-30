import type { Page } from "@playwright/test";
import { HARNESS_AGENT, expect, resetFixture, test } from "./helpers";

/**
 * What a reopen of the live socket reads again. On 11-28 the owner's socket reopened 6 times in 30 minutes; each reopen read GET /api/later
 * 3 times, once per Saved tab, and read his open board over the socket again, agent factory's 122 KB with br, while it had not changed
 * (~/work/p155-own-waits/summary.md). The page's socket is wrapped so a test can close it, read its frames and hold its board events back.
 */
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });

const AGENT = `/api/agents/${HARNESS_AGENT}`;
/** The board as the page reads it, without its finished steps' notes (shared/board-notes.ts). */
const BOARD = `${AGENT}/board?notes=open`;
/** The duties as the page reads them, each row as its card draws it (shared/duty-card.ts). */
const DUTIES = `${AGENT}/duties?view=card`;

type Frame = { out: boolean; text: string };
const WRAP = () => {
  const w = window as unknown as { __frames: Frame[]; __sockets: WebSocket[]; __holdBoards: boolean };
  w.__frames = [];
  w.__sockets = [];
  w.__holdBoards = false;
  class Wrapped extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      w.__sockets.push(this);
    }
    override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      w.__frames.push({ out: true, text: String(data) });
      super.send(data);
    }
    override set onmessage(handler: ((event: MessageEvent) => void) | null) {
      super.onmessage = handler && ((event: MessageEvent) => {
        const text = String(event.data);
        // A page whose socket is down gets no board event and no board read ahead over it either (kept.svelte.ts reads ahead there).
        if (w.__holdBoards && (text.startsWith('{"type":"board"') || (text.startsWith('{"type":"answer"') && text.includes('"board":')))) return;
        w.__frames.push({ out: false, text });
        handler.call(this, event);
      });
    }
    override get onmessage(): ((event: MessageEvent) => void) | null {
      return super.onmessage;
    }
  }
  window.WebSocket = Wrapped;
};

const frames = (page: Page) => page.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
/** Closes the page's open socket, as a dropped network does, and waits for the next one to open. */
async function reopen(page: Page): Promise<void> {
  const before = await page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.length);
  await page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.at(-1)!.close());
  await expect.poll(() => page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.filter(s => s.readyState === 1).length)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { __sockets: WebSocket[] }).__sockets.length)).toBeGreaterThan(before);
}
/** The socket reads the page sent for `path` since frame `from`, each with the answer the server sent. */
async function socketReads(page: Page, path: string, from: number): Promise<{ tag?: string; same?: true; value?: unknown }[]> {
  const all = (await frames(page)).slice(from);
  const sent = all.filter(f => f.out).map(f => JSON.parse(f.text) as { type: string; id: number; path: string; tag?: string }).filter(c => c.type === "read" && c.path === path);
  const answers = all.filter(f => !f.out && f.text.startsWith('{"type":"answer"')).map(f => JSON.parse(f.text) as { id: number; same?: true; value?: unknown });
  return sent.map(read => ({ ...(read.tag ? { tag: read.tag } : {}), ...answers.find(a => a.id === read.id) }));
}

test("a reopen reads Saved once, and its three tabs still list their rows", async ({ page, request, chatServer }) => {
  const posts = ((await (await request.get(`${chatServer}/api/c/ch_cutover/items`)).json()) as { items: { id: string; kind: string }[] }).items
    .filter(item => item.kind === "message" && item.id.startsWith("p")).slice(-3).map(item => item.id);
  expect(posts).toHaveLength(3);
  for (const post of posts) expect((await request.post(`${chatServer}/api/later`, { data: { room: "ch_cutover", post } })).ok()).toBe(true);
  await request.patch(`${chatServer}/api/later/ch_cutover:${posts[1]}`, { data: { state: "archived" } });
  await request.patch(`${chatServer}/api/later/ch_cutover:${posts[2]}`, { data: { state: "done" } });

  await page.addInitScript(WRAP);
  const reads: string[] = [];
  page.on("request", r => {
    if (r.method() === "GET" && new URL(r.url()).pathname === "/api/later") reads.push(r.url());
  });
  await page.goto("/#/c/saved");
  const tabs = page.getByTestId("later-page");
  await expect(tabs.locator(`[data-later-id="ch_cutover:${posts[0]}"]`)).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1_000);
  // The load's read and the first hello's, which reads what the socket may have missed before it opened.
  expect(reads.length).toBeLessThanOrEqual(2);

  const before = reads.length;
  const from = (await frames(page)).length;
  await reopen(page);
  // The reopen's read goes over the socket with the held list's tag, and over HTTP only when that read fails (later.svelte.ts `recheck`).
  const again = async () => reads.length - before + (await socketReads(page, "/api/later", from)).length;
  await expect.poll(again).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  expect(await again()).toBe(1);

  await tabs.getByRole("tab", { name: "Archived" }).click();
  await expect(tabs.locator(`[data-later-id="ch_cutover:${posts[1]}"]`)).toBeVisible();
  await tabs.getByRole("tab", { name: "Completed" }).click();
  await expect(tabs.locator(`[data-later-id="ch_cutover:${posts[2]}"]`)).toBeVisible();
});

test("a reopen reads an open board and its duties over the socket with no answer when they did not change", async ({ page }) => {
  await page.addInitScript(WRAP);
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime", { timeout: 20_000 });
  await page.waitForLoadState("networkidle");
  const from = (await frames(page)).length;
  await reopen(page);
  await expect.poll(async () => (await socketReads(page, BOARD, from)).filter(read => "same" in read || "value" in read)).toHaveLength(1);
  await expect.poll(async () => (await socketReads(page, DUTIES, from)).filter(read => "same" in read || "value" in read)).toHaveLength(1);
  for (const path of [BOARD, DUTIES]) {
    const [read] = await socketReads(page, path, from);
    expect(read!.same, path).toBe(true);
    expect(read!.value, path).toBeUndefined();
  }
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime");
});

test("a reopen brings a board change the page missed while its socket was down", async ({ page, request, chatServer }) => {
  await page.addInitScript(WRAP);
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime", { timeout: 20_000 });
  await page.waitForLoadState("networkidle");
  // The page misses the change's event, as a page whose socket was down does.
  await page.evaluate(() => { (window as unknown as { __holdBoards: boolean }).__holdBoards = true; });
  // kept-panels.spec and board-event-delta.spec add a step of the same words on this worker's server, so this one names its own.
  const step = "Move the night alerts to the reopen pager channel.";
  expect((await request.post(`${chatServer}${AGENT}/board`, { data: { actor: "agent", ops: [{ op: "plan_add", text: step }] } })).ok()).toBe(true);
  await page.waitForTimeout(500);
  await expect(page.getByText(step)).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { __holdBoards: boolean }).__holdBoards = false; });
  const from = (await frames(page)).length;
  await reopen(page);
  await expect(page.getByText(step).first()).toBeVisible();
  const [read] = await socketReads(page, BOARD, from);
  expect(read?.same).toBeUndefined();
});

test("a board closed during a reopen opens again over the socket with no answer when it did not change", async ({ page }) => {
  await page.addInitScript(WRAP);
  const reads: string[] = [];
  page.on("request", r => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "GET" && (path === `${AGENT}/board` || path === `${AGENT}/duties`)) reads.push(path);
  });
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime", { timeout: 20_000 });
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => { location.hash = "#/c/ch_general"; });
  await expect(page.getByRole("region", { name: "Duties" })).toBeHidden();
  await reopen(page);
  await page.waitForTimeout(1_000);
  const before = reads.length;
  const from = (await frames(page)).length;
  await page.evaluate(hash => { location.hash = hash; }, `#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime");
  await expect.poll(async () => (await socketReads(page, BOARD, from)).filter(read => "same" in read || "value" in read)).toHaveLength(1);
  await page.waitForTimeout(500);
  expect(reads.slice(before)).toEqual([]);
  for (const path of [BOARD, DUTIES]) {
    const [read] = await socketReads(page, path, from);
    expect(read?.same, path).toBe(true);
  }
});

// WebKit sends his calls on the page's one HTTP connection, so a board read ahead there delayed his next call: at a 200 ms round trip his
// small call took 670 to 870 ms behind two 121 KB answers (~/work/p155-own-waits/abort-*.log). A read ahead now goes over the socket.
test("a reload reads the kept board and duties ahead over the socket with no answer when they did not change, and none over HTTP", async ({ page }) => {
  await page.addInitScript(WRAP);
  await page.goto(`/#/agents`);
  await expect(page.locator(`[role="gridcell"][data-agent-id="${HARNESS_AGENT}"]`)).toBeVisible({ timeout: 20_000 });
  await page.waitForLoadState("networkidle");
  // The answers are stored for the next load once the page is idle.
  await page.waitForTimeout(1_500);
  const reads: string[] = [];
  page.on("request", r => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "GET" && (path === `${AGENT}/board` || path === `${AGENT}/duties`)) reads.push(path);
  });
  await page.reload();
  await expect(page.locator(`[role="gridcell"][data-agent-id="${HARNESS_AGENT}"]`)).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await socketReads(page, BOARD, 0)).filter(read => "same" in read || "value" in read), { timeout: 15_000 }).toHaveLength(1);
  await expect.poll(async () => (await socketReads(page, DUTIES, 0)).filter(read => "same" in read || "value" in read), { timeout: 15_000 }).toHaveLength(1);
  await page.waitForLoadState("networkidle");
  expect(reads).toEqual([]);
  for (const path of [BOARD, DUTIES]) {
    const [read] = await socketReads(page, path, 0);
    expect(read?.tag, path).toBeTruthy();
  }
  // The board did not change, so its answer came with no body. A duty's card moves with the clock, so the duties may come whole.
  expect((await socketReads(page, BOARD, 0))[0]?.same).toBe(true);
});
