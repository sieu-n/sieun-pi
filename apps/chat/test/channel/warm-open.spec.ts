import { expect, type Page, test } from "@playwright/test";
import { conversation, open, row, timingLines, VENT, VENT_JOB } from "./helpers";

/**
 * The owner reads :5184 from Korea at a 197 ms round trip (11-19). On that day a room's first page took him 403 to 455 ms and a thread's
 * replies 648 ms, with nothing on the screen until they came. The page now reads the sidebar's rooms and a channel's threads ahead, so an
 * open shows them from the page's cache. These specs hold every later read of a conversation, so only that cache can fill the screen.
 */
const held = /\/api\/c\/[^/]+(\/items|\/replies\/[^/]+)?(\?.*)?$/;

/** Whether the page cache keeps a page for `key` in IndexedDB (page-db.ts), which it does only once the whole read ahead is in. */
const keptPage = (page: Page, cache: string, key: string) =>
  page.evaluate(([cache, key]) => new Promise<boolean>((resolve) => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(false);
    opened.onsuccess = () => {
      const db = opened.result;
      if (!db.objectStoreNames.contains("pages")) return resolve(false);
      const got = db.transaction("pages").objectStore("pages").get([cache, key]);
      got.onsuccess = () => resolve(got.result !== undefined);
      got.onerror = () => resolve(false);
    };
  }), [cache, key] as const);

/**
 * The first room but `except` whose sidebar row shows on the screen: a page reads ahead the rows it showed (api/opened.ts), and the
 * fixture's sidebar grows with each spec's channels.
 */
const roomOnScreen = (page: Page, except: string) =>
  page.evaluate((except) => [...document.querySelectorAll<HTMLElement>("a[data-sidebar-row]")].filter((link) => /^#\/c\/(ch|dm|so)_[^/?]+$/.test(link.getAttribute("href") ?? "") && link.getAttribute("href") !== `#/c/${except}`).find((link) => {
    let box: HTMLElement | null = link.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY !== "visible")) box = box.parentElement;
    const row = link.getBoundingClientRect();
    const view = box?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
    return row.bottom > view.top && row.top < Math.min(view.bottom, innerHeight);
  })?.getAttribute("href")?.slice(4), except);

test("a channel thread and a room the owner has not opened yet show their messages with no call in front of them", async ({ page }) => {
  const warmed = page.waitForResponse((r) => r.url().includes("/api/c/ch_cutover/replies/p1"));
  await open(page, "#/c/ch_cutover");
  await warmed;
  const dm = (await roomOnScreen(page, "ch_cutover"))!;
  expect(dm).toBeTruthy();
  await expect.poll(() => keptPage(page, "replies", "ch_cutover\u0000p1")).toBe(true);
  await expect.poll(() => keptPage(page, "timeline", dm)).toBe(true);

  const asked: string[] = [];
  await page.route(held, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).pathname);
  });

  await row(page, "p1").locator("[data-thread-pill]").click();
  const pane = page.getByTestId("thread-pane");
  await expect(pane.locator("[data-message-id]").first()).toHaveAttribute("data-message-id", "p1");
  await expect(pane).toContainText("The crawler still uses the old relay port.");

  await page.locator(`a[href="#/c/${dm}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`#/c/${dm}`));
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible();
  // The thread's open asked for a refresh, and the screen filled while that call hung. The room the socket kept current since its read
  // ahead asks for none of its posts (stores.svelte.ts `current`).
  expect(asked).toContain("/api/c/ch_cutover/replies/p1");
  expect(asked).not.toContain(`/api/c/${dm}/items`);
});

test("a read ahead and an unchanged refresh are logged as background, and a first open as a wait", async ({ page }) => {
  // A beacon's body cannot be read here, so the last batch goes out as the fetch the page falls back to.
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  await open(page, "#/c/ch_cutover");
  const dm = (await roomOnScreen(page, "ch_cutover"))!;
  expect(dm).toBeTruthy();
  await expect.poll(() => keptPage(page, "timeline", dm), { timeout: 30_000 }).toBe(true);
  await page.locator(`a[href="#/c/${dm}"]`).first().click();
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible();

  // The page posts its last batch of waits as it goes away. The refresh's line is kept once its body is read, after the answer's headers
  // came, so each pagehide posts what the page holds by then until that line is among them.
  const samples: { p: string; bg?: string }[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/timings")) samples.push(...timingLines<{ p: string; bg?: string }>(r.postDataJSON()));
  });
  const of = (path: string) => samples.filter((s) => s.p === path).map((s) => s.bg ?? "waited");
  await expect.poll(async () => {
    await page.evaluate(() => dispatchEvent(new Event("pagehide")));
    return of(`/api/c/${dm}/items`).length;
  }).toBeGreaterThanOrEqual(1);
  expect(of("/api/c/ch_cutover/items")).toEqual(["waited"]);
  // The socket kept the room current since its read ahead, so its open read no posts (stores.svelte.ts `current`).
  expect(of(`/api/c/${dm}/items`)).toEqual(["ahead"]);
  expect(of("/api/c/ch_cutover/replies/p1")).toEqual(["ahead"]);
});

test("a job pill opens from a short page read ahead, and its refresh asks for the same short page", async ({ page }) => {
  const job = `/api/c/${encodeURIComponent(VENT_JOB)}`;
  const ahead = page.waitForResponse((r) => new URL(r.url()).pathname === `${job}/items`);
  await open(page, `#/c/${VENT}`);
  // A page reads ahead the job pills on its screen.
  await row(page, "t12").locator("[data-thread-pill]").scrollIntoViewIfNeeded();
  expect(new URL((await ahead).url()).searchParams.get("limit")).toBe("10");
  // The read ahead also reads the job's header, and an open while that call is on its way takes the read over instead of refreshing.
  await expect.poll(() => keptPage(page, "timeline", VENT_JOB)).toBe(true);

  const asked: string[] = [];
  await page.route((url) => url.pathname.startsWith(job), (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).search);
  });
  await row(page, "t12").locator("[data-thread-pill]").click();
  const pane = page.getByTestId("thread-pane");
  await expect(pane.locator("[data-message-id]").first()).toBeVisible();
  expect(asked).toContain("?limit=10");
});
