/**
 * Settings > Skills draws its kept answers at once and reads them again behind (pages/skills/kept.svelte.ts). In the p155 rig at the
 * owner's 200 ms round trip on 11-23, every open read GET /api/skills (252 KB as brotli) beside GET /api/skills/inventory and waited for
 * both: 1,094 and 642 ms at p50, 1,471 and 1,410 ms at p90, though the `current` layout, the default then, draws only the inventory
 * (~/work/p155-sweep/fix-skills/notes.md). Since the owner picked `tree` on 11-23, an open with no layout draws only the view.
 */
import { expect, test, type Page } from "@playwright/test";

/** Holds every answer of `path` for `ms` before it goes on. */
async function slow(page: Page, path: string, ms: number): Promise<void> {
  await page.route(url => url.pathname === path, async route => {
    await new Promise(resolve => setTimeout(resolve, ms));
    await route.continue();
  });
}

/** Whether the page stored a skills answer in IndexedDB for the next page load. */
const storedKeys = (page: Page) => page.evaluate(() => new Promise<string[]>(resolve => {
  const open = indexedDB.open("chat.skills", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("answers");
  open.onsuccess = () => {
    const keys = open.result.transaction("answers", "readonly").objectStore("answers").getAllKeys();
    keys.onsuccess = () => {
      open.result.close();
      resolve((keys.result as string[]).sort());
    };
  };
}));

test("the current layout waits on the inventory alone, and the view goes ahead after it", async ({ page }) => {
  const at: Record<string, number> = {};
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/skills") at.view ??= Date.now();
  });
  page.on("requestfinished", request => {
    if (new URL(request.url()).pathname === "/api/skills/inventory") at.inventory ??= Date.now();
  });
  await page.goto("/#/settings/skills?layout=current");
  await expect(page.getByTestId("skills-summary")).toContainText("skills");
  await expect.poll(() => at.view ?? 0).toBeGreaterThan(0);
  expect(at.view).toBeGreaterThanOrEqual(at.inventory!);
  // The view read ahead is kept, so a switch to a layout that draws it shows it with no wait.
  await expect.poll(() => storedKeys(page)).toEqual(["inventory", "text", "view"]);
  await slow(page, "/api/skills", 4000);
  await slow(page, "/api/skills/text", 4000);
  await page.getByRole("tablist", { name: "Layout", exact: true }).getByRole("tab", { name: "Kinds", exact: true }).click();
  await expect(page.getByTestId("skills-kinds")).toBeVisible({ timeout: 1500 });
});

test("the app reads the Skills view and texts ahead once idle, so a fresh profile's first open of Settings > Skills waits on nothing", async ({ page }) => {
  await page.goto("/");
  await expect.poll(() => storedKeys(page), { timeout: 15_000 }).toEqual(["text", "view"]);
  await slow(page, "/api/skills", 4000);
  await slow(page, "/api/skills/text", 4000);
  await page.goto("/#/settings/skills");
  await expect(page.getByTestId("tree-folder")).toBeVisible({ timeout: 1500 });
  await page.getByRole("tablist", { name: "Layout", exact: true }).getByRole("tab", { name: "Kinds", exact: true }).click();
  await expect(page.getByTestId("skills-kinds")).toBeVisible({ timeout: 1500 });
});

test("the default tree reads only the view, and a second open and a page load draw the kept view while its read is on its way", async ({ page }) => {
  const paths: string[] = [];
  page.on("request", request => void paths.push(new URL(request.url()).pathname));
  await page.goto("/#/settings/skills");
  await expect(page.getByTestId("tree-folder")).toBeVisible();
  await expect.poll(() => storedKeys(page)).toEqual(["text", "view"]);
  expect(paths).not.toContain("/api/skills/inventory");
  await slow(page, "/api/skills", 4000);
  await page.goto("/#/settings/keyboard");
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/skills", { timeout: 10_000 });
  await page.goto("/#/settings/skills");
  await expect(page.getByTestId("tree-folder")).toBeVisible({ timeout: 1500 });
  const answer = await refresh;
  expect(new URL(answer.url()).searchParams.get("since")).toMatch(/^[\w-]{20,}$/);
  expect(await answer.json()).toMatchObject({ same: true });
  await page.reload();
  await expect(page.getByTestId("tree-folder")).toBeVisible({ timeout: 2500 });
});

test("a second open and a page load draw the kept inventory while its read is on its way", async ({ page }) => {
  await page.goto("/#/settings/skills?layout=current");
  await expect(page.getByTestId("skills-summary")).toContainText("skills");
  await expect.poll(() => storedKeys(page)).toContain("inventory");
  await slow(page, "/api/skills/inventory", 4000);
  await page.goto("/#/settings/keyboard");
  // The refresh asks for the changes since the version the page holds, and an unchanged inventory answers `same`.
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/skills/inventory", { timeout: 10_000 });
  await page.goto("/#/settings/skills?layout=current");
  await expect(page.getByTestId("skills-summary")).toContainText("skills", { timeout: 1500 });
  const answer = await refresh;
  expect(new URL(answer.url()).searchParams.get("since")).toMatch(/^[\w-]{20,}$/);
  expect(await answer.json()).toMatchObject({ same: true });
  await page.reload();
  await expect(page.getByTestId("skills-summary")).toContainText("skills", { timeout: 2500 });
});

/**
 * Passes the page's live socket through to the server. The returned function closes the open socket, so the page opens a new one, and
 * resolves once the new socket's hello reached the page.
 */
async function droppable(page: Page): Promise<() => Promise<void>> {
  let close = () => {};
  let hellos = 0;
  await page.routeWebSocket(/\/api\/live/, ws => {
    const server = ws.connectToServer();
    close = () => void ws.close();
    ws.onMessage(message => server.send(message));
    server.onMessage(message => {
      if (String(message).startsWith('{"type":"hello"')) hellos += 1;
      ws.send(message);
    });
  });
  return async () => {
    await expect.poll(() => hellos, { timeout: 10_000 }).toBeGreaterThan(0);
    const before = hellos;
    close();
    await expect.poll(() => hellos, { timeout: 10_000 }).toBeGreaterThan(before);
  };
}

/** The Skills reads the page sent so far, by path. */
function skillsReads(page: Page): () => Record<"view" | "text", number> {
  const seen: string[] = [];
  page.on("request", request => void seen.push(new URL(request.url()).pathname));
  return () => ({ view: seen.filter(path => path === "/api/skills").length, text: seen.filter(path => path === "/api/skills/text").length });
}

test("a page that holds the Skills view reads it ahead once, however often its socket opens again and through a new post", async ({ page, request }) => {
  const made = (await (await request.post("/api/rooms", { data: { name: `skills-kept-${Math.random().toString(36).slice(2, 8)}`, kind: "channel", test: true } })).json()) as { id: string };
  const drop = await droppable(page);
  const reads = skillsReads(page);
  await page.goto("/");
  await expect.poll(() => storedKeys(page), { timeout: 15_000 }).toEqual(["text", "view"]);
  expect(reads()).toEqual({ view: 1, text: 1 });
  // On 11-29 the owner's socket opened again 5 times in the 3 min from 21:45 KST, and each hello read both ahead again.
  for (let i = 0; i < 3; i++) {
    await drop();
    await page.waitForTimeout(1000);
  }
  expect((await request.post(`/api/c/${made.id}/send`, { data: { text: "a new post", requestId: crypto.randomUUID() } })).ok()).toBe(true);
  await page.waitForTimeout(1000);
  expect(reads()).toEqual({ view: 1, text: 1 });
  await request.patch(`/api/c/${made.id}`, { data: { archived: true } });
});

test("the open Skills page reads what it shows again once when its socket opens again", async ({ page }) => {
  const drop = await droppable(page);
  const reads = skillsReads(page);
  await page.goto("/#/settings/skills");
  await expect(page.getByTestId("tree-folder")).toBeVisible();
  await expect.poll(() => storedKeys(page)).toEqual(["text", "view"]);
  await page.waitForTimeout(1000);
  const before = reads();
  const refresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/skills", { timeout: 10_000 });
  await drop();
  expect(await (await refresh).json()).toMatchObject({ same: true });
  await page.waitForTimeout(1000);
  expect(reads()).toEqual({ view: before.view + 1, text: before.text + 1 });
  await expect(page.getByTestId("tree-folder")).toBeVisible();
});
