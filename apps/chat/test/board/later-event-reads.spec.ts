import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./helpers";

/**
 * What a Later write made elsewhere costs a page: nothing but its event. On 11-29 the route sweep saved, reminded, checked off and removed
 * posts of its test room 114 times in two windows of two minutes, each write reached the owner's page as a bare `later` event, and the
 * page read GET /api/later for each as a call of his: 107 reads, the slowest 1,133 ms (~/work/d2-later-reads/summary.md). The event now
 * carries the row, a test room's goes only to pages that show test-room posts (`?test=1`), and the page's own writes read nothing either.
 */
test.describe.configure({ mode: "serial" });

type Sent = { type: string; path?: string };
/** Keeps every frame the page sends over its live socket, so a read of the list over it is counted as one over HTTP is. */
const KEEP_SENT = () => {
  const w = window as unknown as { __sent: string[] };
  w.__sent = [];
  class Kept extends WebSocket {
    override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      w.__sent.push(String(data));
      super.send(data);
    }
  }
  window.WebSocket = Kept;
};

/** Counts the page's reads of the Saved list from now on, over HTTP and over the socket. */
async function laterReads(page: Page): Promise<() => Promise<number>> {
  let http = 0;
  page.on("request", r => {
    if (r.method() === "GET" && new URL(r.url()).pathname === "/api/later") http += 1;
  });
  const socket = () => page.evaluate(() => (window as unknown as { __sent: string[] }).__sent.map(text => JSON.parse(text) as Sent).filter(c => c.type === "read" && c.path?.startsWith("/api/later")).length);
  const from = await socket();
  return async () => http + (await socket()) - from;
}

/** A second client of the server: another tab, the Mac app or a walk. */
function client(request: APIRequestContext, server: string) {
  const call = async <T>(method: string, path: string, data?: unknown): Promise<T> => {
    const response = await request.fetch(server + path, { method, ...(data === undefined ? {} : { data }) });
    if (!response.ok()) throw new Error(`${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json() as Promise<T>;
  };
  return {
    /** A channel with no members and `count` posts; `test` makes it a walk's test room. */
    async room(test: boolean, count: number): Promise<{ id: string; posts: string[] }> {
      const name = `later-reads-${Math.random().toString(36).slice(2, 8)}`;
      const { id } = await call<{ id: string }>("POST", "/api/rooms", { kind: "channel", name, members: [], ...(test ? { test: true } : {}) });
      const posts: string[] = [];
      for (let n = 1; n <= count; n++) posts.push((await call<{ item: { id: string } }>("POST", `/api/c/${id}/send`, { text: `${name} post ${n}`, requestId: crypto.randomUUID() })).item.id);
      return { id, posts };
    },
    save: (room: string, post: string) => call("POST", "/api/later", { room, post }),
    patch: (room: string, post: string, patch: Record<string, unknown>) => call("PATCH", `/api/later/${encodeURIComponent(`${room}:${post}`)}`, patch),
    unsave: (room: string, post: string) => call("DELETE", `/api/later/${encodeURIComponent(`${room}:${post}`)}`),
  };
}

const settled = async (page: Page): Promise<void> => {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1_000);
};

test("ten Later writes of another client and the page's own two change its Saved list with no read of it", async ({ page, request, chatServer }) => {
  const other = client(request, chatServer);
  const walk = await other.room(true, 2);
  const real = await other.room(false, 3);
  const row = (room: { id: string; posts: string[] }, n: number) => page.locator(`[data-later-id="${room.id}:${room.posts[n]}"]`);

  await page.addInitScript(KEEP_SENT);
  const first = page.waitForResponse(r => new URL(r.url()).pathname === "/api/later");
  await page.goto("/#/c/ch_general");
  await first;
  await settled(page);
  const reads = await laterReads(page);

  await other.save(walk.id, walk.posts[0]!);
  await other.save(walk.id, walk.posts[1]!);
  await other.patch(walk.id, walk.posts[0]!, { state: "done" });
  await other.patch(walk.id, walk.posts[1]!, { remindAt: Date.now() + 3_600_000 });
  await other.unsave(walk.id, walk.posts[1]!);
  for (const post of real.posts) await other.save(real.id, post);
  await other.patch(real.id, real.posts[1]!, { state: "done" });
  await other.unsave(real.id, real.posts[2]!);
  await page.waitForTimeout(1_000);
  expect(await reads(), "reads of /api/later after ten writes elsewhere").toBe(0);

  // The list the page holds has the real room's changes and none of the test room's.
  await page.evaluate(() => { location.hash = "#/c/saved"; });
  const saved = page.getByTestId("later-page");
  await expect(row(real, 0)).toBeVisible();
  await expect(row(real, 2)).toHaveCount(0);
  await expect(row(walk, 0)).toHaveCount(0);
  await saved.getByRole("tab", { name: /^Completed/ }).click();
  await expect(row(real, 1)).toBeVisible();
  await expect(row(walk, 0)).toHaveCount(0);

  // His own check-off and remove have their calls' answers and events, and read nothing more.
  await saved.getByRole("tab", { name: /^In progress/ }).click();
  await row(real, 0).hover();
  await row(real, 0).locator("[data-later-done]").click();
  await expect(row(real, 0)).toHaveCount(0);
  await saved.getByRole("tab", { name: /^Completed/ }).click();
  await expect(row(real, 0)).toBeVisible();
  await row(real, 0).hover();
  await row(real, 0).locator("[data-later-remove]").click();
  await expect(row(real, 0)).toHaveCount(0);
  await expect(row(real, 1)).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(await reads(), "reads of /api/later after his own two writes").toBe(0);
  await other.unsave(real.id, real.posts[1]!);
  await other.unsave(walk.id, walk.posts[0]!);
});

test("a page that shows test-room posts gets a test room's Later writes with no read", async ({ page, request, chatServer }) => {
  const other = client(request, chatServer);
  const walk = await other.room(true, 1);
  const row = page.locator(`[data-later-id="${walk.id}:${walk.posts[0]}"]`);

  await page.addInitScript(KEEP_SENT);
  await page.goto("/#/c/saved?test=1");
  await expect(page.getByTestId("later-page")).toBeVisible();
  await settled(page);
  const reads = await laterReads(page);

  await other.save(walk.id, walk.posts[0]!);
  await expect(row).toBeVisible();
  await other.unsave(walk.id, walk.posts[0]!);
  await expect(row).toHaveCount(0);
  expect(await reads()).toBe(0);
});
