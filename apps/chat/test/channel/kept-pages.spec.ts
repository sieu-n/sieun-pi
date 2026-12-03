import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { composerInput, conversation, open, row, tag, timingLines } from "./helpers";

/**
 * A new release reloads the page when the owner switches away (reload.ts). On 11-20, 197 ms from the box, four such loads from 06:43 to
 * 06:58 KST each waited 204 to 222 ms for the room's items and for the replies of the thread that was open, with nothing on the screen.
 * The page now keeps its pages in IndexedDB (page-db.ts), so a load shows them at once, and it reads ahead the rooms Cmd K lists.
 */
const held = /\/api\/c\/[^/]+(\/items|\/replies\/[^/]+)?(\?.*)?$/;

/**
 * The records IndexedDB holds for the next page load (page-db.ts), each with its value as JSON. A page is one whole record and a patch
 * record for each item that changed since it was written whole (page-store.ts): a patch comes back under its page's cache and key, as a
 * load folds it into that page.
 */
const keptPages = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ cache: string; key: string; json: string }[]>((resolve, reject) => {
        const request = indexedDB.open("chat.pages");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const all = request.result.transaction("pages").objectStore("pages").getAll();
          all.onerror = () => reject(all.error);
          all.onsuccess = () => {
            request.result.close();
            resolve((all.result as { cache: string; key: string; value: { page?: unknown } | null }[]).map((kept) => {
              const patch = kept.cache.endsWith(".patch") && typeof kept.value?.page === "string";
              return { cache: patch ? kept.cache.slice(0, -".patch".length) : kept.cache, key: patch ? (kept.value!.page as string) : kept.key, json: JSON.stringify(kept.value) };
            }));
          };
        };
      }),
  );

/** Whether IndexedDB holds the page of `cache` under a key `key` accepts, with `text` in it or in one of its patches. */
const keeps = async (page: Page, cache: string, key: (key: string) => boolean, text: string) =>
  (await keptPages(page)).some((kept) => kept.cache === cache && key(kept.key) && kept.json.includes(text));

type Sample = { p: string; bg?: string; why?: string };

/** The timing lines the page posts from now on; the spec turns `sendBeacon` off, so each batch is a fetch. */
const timings = (page: Page): Sample[] => {
  const samples: Sample[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/api/timings")) samples.push(...timingLines<Sample>(r.postDataJSON()));
  });
  return samples;
};

/** Sends the page's batch of timing lines, as it does when the page goes away. */
const flush = (page: Page) => page.evaluate(() => dispatchEvent(new Event("pagehide")));

test("a reload shows the room and its open thread from the pages the last load kept, and logs their reads as refreshes", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  const read = Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/c/ch_general/items")),
    page.waitForResponse((r) => r.url().includes("/api/c/ch_general/replies/")),
  ]);
  await open(page, "#/c/ch_general");
  const pill = conversation(page).locator("[data-thread-pill]").first();
  await pill.click();
  const pane = page.getByTestId("thread-pane");
  await expect(pane.locator("[data-message-id]").nth(1)).toBeVisible();
  await read;
  await expect.poll(() => keeps(page, "timeline", (key) => key === "ch_general", '"kind":"message"')).toBe(true);
  await expect.poll(() => keeps(page, "replies", (key) => key.startsWith("ch_general\u0000"), '"root":{')).toBe(true);

  // Every read of a conversation hangs for a moment after the reload, so only the kept pages can fill the screen.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const asked: string[] = [];
  await page.route(held, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).pathname);
    await gate;
    await route.fallback();
  });
  await page.reload();
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible();
  await expect(pane.locator("[data-message-id]").nth(1)).toBeVisible();
  // The page asks for Later and the read mark first, so the refreshes may leave just after the kept pages show.
  await expect.poll(() => asked).toContain("/api/c/ch_general/items");
  await expect.poll(() => asked.some((path) => path.startsWith("/api/c/ch_general/replies/"))).toBe(true);

  const refreshed = Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/c/ch_general/items")),
    page.waitForResponse((r) => r.url().includes("/api/c/ch_general/replies/")),
  ]);
  const samples = timings(page);
  release();
  await refreshed;
  const logged = (path: (p: string) => boolean) => samples.some((s) => path(s.p));
  await expect
    .poll(async () => {
      await flush(page);
      return ["/api/c/ch_general/items", "/api/c/ch_general"].every((path) => logged((p) => p === path)) && logged((p) => p.startsWith("/api/c/ch_general/replies/"));
    })
    .toBe(true);
  const of = (match: (path: string) => boolean) => samples.filter((s) => match(s.p)).map((s) => s.bg ?? "waited");
  expect(of((path) => path === "/api/c/ch_general/items")).toEqual(["shown"]);
  expect(of((path) => path.startsWith("/api/c/ch_general/replies/"))).toContain("shown");
  expect(of((path) => path.startsWith("/api/c/ch_general/replies/"))).not.toContain("waited");
});

/** Pastes a small PNG into a composer, as a screenshot from his clipboard. */
const pasteDot = (input: Locator) =>
  input.evaluate((el) => {
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "dot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });

/**
 * A post sent with an image from this page draws that image from the page's own bytes, a blob: URL that dies with the page. On 11-29 at
 * 13:33 UTC a release reloaded the owner's page on #1128-api-portal-v2-dev, where he had sent three posts with screenshots an hour before:
 * the kept room page held those blob: URLs, so its images drew broken and the read that brought the server's URLs logged as a wait of
 * 241 ms for the items and 360 ms for the header (requests/2026-11-29.jsonl, page v5xetu4v). The next reload, of a page that had read the
 * room from the server, logged the same read as a refresh.
 */
test("a reload after a send with an image shows the room and its thread from the kept pages, each image by the server's address", async ({ page, request }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  const word = tag();
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `kept-image-${word}`, members: [], test: true } })).json()) as { id: string };
  await open(page, `#/c/${room.id}`);
  const input = composerInput(conversation(page));
  await input.click();
  await pasteDot(input);
  await expect(conversation(page).locator(".thumb img")).toBeVisible();
  await page.keyboard.type(`root ${word}`);
  await page.keyboard.press("Enter");
  const root = row(page, "p1");
  // The post draws the page's copy until the server's sized copy is decoded (sent-previews.svelte.ts), then that copy.
  await expect(root.locator(".images img")).toHaveAttribute("src", /^(blob:|\/api\/uploads\/)/);

  await page.evaluate((id) => (location.hash = `#/c/${id}?thread=p1`), room.id);
  const pane = page.getByTestId("thread-pane");
  const reply = composerInput(pane);
  await reply.click();
  await pasteDot(reply);
  await expect(pane.locator(".thumb img")).toBeVisible();
  await page.keyboard.type(`reply ${word}`);
  await page.keyboard.press("Enter");
  const answer = pane.locator('[data-message-id="p2"]');
  await expect(answer.locator(".images img")).toHaveAttribute("src", /^(blob:|\/api\/uploads\/)/);
  await expect.poll(() => keeps(page, "timeline", (key) => key === room.id, '"replies":1')).toBe(true);
  await expect.poll(() => keeps(page, "replies", (key) => key === `${room.id}\u0000p1`, `reply ${word}`)).toBe(true);
  const kept = (await keptPages(page)).filter((kept) => kept.key.startsWith(room.id));
  expect.soft(kept.filter((kept) => kept.json.includes("blob:")).map((kept) => kept.cache)).toEqual([]);

  // Every read of the room hangs after the reload, so only the kept pages can draw its images.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const asked: string[] = [];
  await page.route(held, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).pathname);
    await gate;
    await route.fallback();
  });
  await page.reload();
  await expect.soft(root.locator(".images img")).toHaveAttribute("data-src", /^\/api\/uploads\//);
  await expect.soft(answer.locator(".images img")).toHaveAttribute("data-src", /^\/api\/uploads\//);
  await expect.poll(() => asked).toContain(`/api/c/${room.id}/items`);
  await expect.poll(() => asked).toContain(`/api/c/${room.id}/replies/p1`);

  const samples = timings(page);
  release();
  const of = (path: string) => samples.filter((s) => s.p === path).map((s) => s.bg ?? "waited");
  const paths = [`/api/c/${room.id}/items`, `/api/c/${room.id}`, `/api/c/${room.id}/replies/p1`];
  await expect
    .poll(async () => {
      await flush(page);
      return paths.every((path) => of(path).length > 0);
    })
    .toBe(true);
  expect(Object.fromEntries(paths.map((path) => [path, of(path)]))).toEqual(Object.fromEntries(paths.map((path) => [path, ["shown"]])));
});

test("a load that draws a kept room page without its newest post logs the room's read as his wait and names the post", async ({ page, request }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  const word = tag();
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `kept-why-${word}`, members: [], test: true } })).json()) as { id: string };
  const send = (text: string) => request.post(`/api/c/${room.id}/send`, { data: { text, requestId: crypto.randomUUID() } });
  expect((await send(`first ${word}`)).ok()).toBe(true);
  await open(page, `#/c/${room.id}`);
  await expect.poll(() => keeps(page, "timeline", (key) => key === room.id, `first ${word}`)).toBe(true);
  // The page is away while the post lands, as a page whose socket brought nothing before its reload.
  await page.goto("about:blank");
  expect((await send(`second ${word}`)).ok()).toBe(true);
  const samples = timings(page);
  await open(page, `#/c/${room.id}`);
  await expect(row(page, "p2")).toBeVisible();
  const items = () => samples.filter((s) => s.p === `/api/c/${room.id}/items`);
  await expect
    .poll(async () => {
      await flush(page);
      return items().length;
    })
    .toBeGreaterThan(0);
  expect(items().map((s) => [s.bg ?? "waited", s.why])).toEqual([["waited", "+p2"]]);
});

test("a reload reads the open room's header once, as the room's own refresh", async ({ page }) => {
  await open(page, "#/c/ch_general");
  await expect.poll(() => keeps(page, "timeline", (key) => key === "ch_general", '"kind":"message"')).toBe(true);
  const headers: string[] = [];
  page.on("request", (r) => (new URL(r.url()).pathname === "/api/c/ch_general" && r.method() === "GET" ? headers.push(r.url()) : undefined));
  await page.reload();
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
  // A second read of the header beside the room's refresh, once asked by the sidebar's test room check, made Chrome hold the refresh.
  expect(headers).toHaveLength(1);
});

test("a room Cmd K lists is read before the owner picks it", async ({ page, request }) => {
  const sidebar = (await (await request.get("/api/sidebar")).json()) as Record<"solo" | "channels", { id: string; name: string; lastActivityAt: number }[]>;
  const asked: string[] = [];
  await page.route(/\/api\/c\/[^/]+\/items(\?.*)?$/, async (route) => {
    if (route.request().method() === "GET") asked.push(new URL(route.request().url()).pathname);
    await route.fallback();
  });
  await open(page, "#/c/ch_general");
  // A room the page does not read ahead (api/opened.ts): one whose sidebar row is off the screen, which the page never opened.
  const shown = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("a[data-sidebar-row][href^='#/c/']")].filter((link) => {
    let box: HTMLElement | null = link.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY !== "visible")) box = box.parentElement;
    const row = link.getBoundingClientRect();
    const view = box?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
    return row.bottom > view.top && row.top < Math.min(view.bottom, innerHeight);
  }).map((link) => link.getAttribute("href")!.slice(4)));
  const last = [...sidebar.solo, ...sidebar.channels].filter((room) => room.id !== "ch_general" && !shown.includes(room.id))
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0]!;
  expect(last, `rows on screen: ${shown.join(", ")}`).toBeTruthy();
  expect(asked).not.toContain(`/api/c/${last.id}/items`);
  await page.keyboard.press("Control+k");
  const palette = page.locator("[data-search-palette]");
  await palette.getByRole("combobox").fill(last.name);
  const hit = palette.locator("[data-search-result]").filter({ hasText: last.name }).nth(0);
  await expect(hit).toBeVisible();
  await expect.poll(() => asked).toContain(`/api/c/${last.id}/items`);
});

test("a message hit Cmd K lists is read before the owner picks it, so it opens at its message with no call in front of it", async ({ page, request }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  // Its own room and post, so the list holds one hit and the reads to wait for are this room's alone: on the shared fixture server other
  // specs' posts and the fixture agents' replies kept the page's network busy, and a wait for network idle ran out at 30 s.
  const word = `hit${tag()}`;
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `kept-hit-${word}`, members: [] } })).json()) as { id: string };
  const sent = await request.post(`/api/c/${room.id}/send`, { data: { text: `a post ${word}`, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  const reads = { started: 0, answered: 0, failed: 0 };
  const ofRoom = (r: Request) => r.method() === "GET" && [`/api/c/${room.id}`, `/api/c/${room.id}/items`].includes(new URL(r.url()).pathname);
  page.on("request", (r) => void (ofRoom(r) && reads.started++));
  page.on("requestfinished", (r) => void (ofRoom(r) && reads.answered++));
  page.on("requestfailed", (r) => void (ofRoom(r) && reads.failed++));
  const samples = timings(page);
  await open(page, "#/c/ch_general");
  const ahead = page.waitForResponse((r) => r.url().includes(`/api/c/${room.id}/items`) && new URL(r.url()).searchParams.has("around"));
  await page.keyboard.press("Control+k");
  const palette = page.locator("[data-search-palette]");
  await palette.getByRole("combobox").fill(word);
  const hit = palette.locator('[data-key^="hit:"]');
  await expect(hit).toHaveCount(1);
  const around = new URL((await ahead).url());
  // Each read of a page is one items call and one header call. Once every call of the room answered, the page logged each, and each items
  // line has its header line, the page kept the page around the hit, in the turn its read logged its last line.
  await expect
    .poll(async () => {
      await flush(page);
      const lines = (path: string) => samples.filter((s) => s.p === path).length;
      const [items, header] = [lines(`/api/c/${room.id}/items`), lines(`/api/c/${room.id}`)];
      return reads.started === reads.answered + reads.failed && items + header === reads.answered && items > 0 && header >= items;
    })
    .toBe(true);

  const asked: string[] = [];
  await page.route(held, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).search);
  });
  await hit.click();
  await expect(page).toHaveURL(/\?m=/);
  await expect(conversation(page).getByText(`a post ${word}`)).toBeVisible();
  expect(asked.some((search) => search.includes("around="))).toBe(true);
  expect(around.pathname).toMatch(/\/items$/);
});

test("a reload after live posts shows them from the page it kept, so the reads behind it change nothing on the screen", async ({ page, request }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  const word = tag();
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `kept-live-${word}`, members: [], test: true } })).json()) as { id: string };
  const send = async (text: string, threadRoot?: string) => {
    const response = await request.post(`/api/c/${room.id}/send`, { data: { text, requestId: crypto.randomUUID(), ...(threadRoot ? { threadRoot } : {}) } });
    expect(response.ok()).toBe(true);
  };
  await send(`root ${word}`);
  const root = ((await (await request.get(`/api/c/${room.id}/items`)).json()) as { items: { id: string }[] }).items[0]!.id;
  await send(`first reply ${word}`, root);
  await open(page, `#/c/${room.id}?thread=${root}`);
  const pane = page.getByTestId("thread-pane");
  await expect(pane.getByText(`first reply ${word}`)).toBeVisible();
  // The owner switches away, and agents post while he is away.
  await page.evaluate(() => dispatchEvent(new Event("blur")));
  await send(`later post ${word}`);
  await send(`later reply ${word}`, root);
  await expect(conversation(page).getByText(`later post ${word}`)).toBeVisible();
  await expect(pane.getByText(`later reply ${word}`)).toBeVisible();

  // A new release reloads the tab while he is away (reload.ts), with no event of its own before it goes.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(held, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    await route.fallback();
  });
  await expect.poll(() => keeps(page, "timeline", (key) => key === room.id, `later post ${word}`)).toBe(true);
  await expect.poll(() => keeps(page, "replies", (key) => key === `${room.id}\u0000${root}`, `later reply ${word}`)).toBe(true);
  await page.evaluate(() => location.reload());
  // The reload mounts the whole app again, as open() does, so it gets open()'s budget for a mount: in a run at box load 150 to 800 on
  // 11-23 the first open took 4.8 s and the reload 6.7 s until the kept page painted, with every read still held (trace of acpw-a4aa83).
  await expect(conversation(page).getByText(`later post ${word}`)).toBeVisible({ timeout: 15_000 });
  await expect(pane.getByText(`later reply ${word}`)).toBeVisible();

  const refreshed = Promise.all([
    page.waitForResponse((r) => r.url().includes(`/api/c/${room.id}/items`)),
    page.waitForResponse((r) => r.url().includes(`/api/c/${room.id}/replies/${root}`)),
  ]);
  const samples = timings(page);
  release();
  await refreshed;
  const of = (path: string) => samples.filter((s) => s.p === path).map((s) => s.bg ?? "waited");
  await expect
    .poll(async () => {
      await flush(page);
      return [of(`/api/c/${room.id}/items`), of(`/api/c/${room.id}/replies/${root}`)];
    })
    .toEqual([["shown"], ["shown"]]);
});

test("a room and a thread that got posts while the owner was elsewhere open with those posts, kept from the socket", async ({ page, request }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  const word = tag();
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `kept-follow-${word}`, members: [] } })).json()) as { id: string };
  const send = async (text: string, threadRoot?: string) => {
    const response = await request.post(`/api/c/${room.id}/send`, { data: { text, requestId: crypto.randomUUID(), ...(threadRoot ? { threadRoot } : {}) } });
    expect(response.ok()).toBe(true);
  };
  await send(`root ${word}`);
  const root = ((await (await request.get(`/api/c/${room.id}/items`)).json()) as { items: { id: string }[] }).items[0]!.id;
  await send(`first reply ${word}`, root);
  await open(page, `#/c/${room.id}?thread=${root}`);
  const pane = page.getByTestId("thread-pane");
  await expect(pane.getByText(`first reply ${word}`)).toBeVisible();
  await page.evaluate(() => (location.hash = "#/c/ch_general"));
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible();

  // Agents post in the room and its thread while he reads another one.
  await send(`later post ${word}`);
  await send(`later reply ${word}`, root);
  await expect.poll(() => keeps(page, "timeline", (key) => key === room.id, `later post ${word}`)).toBe(true);
  await expect.poll(() => keeps(page, "replies", (key) => key === `${room.id}\u0000${root}`, `later reply ${word}`)).toBe(true);

  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(held, async (route) => {
    if (route.request().method() !== "GET" || !route.request().url().includes(`/api/c/${room.id}`)) return route.fallback();
    await gate;
    await route.fallback();
  });
  const refreshed = Promise.all([
    page.waitForResponse((r) => r.url().includes(`/api/c/${room.id}/items`)),
    page.waitForResponse((r) => r.url().includes(`/api/c/${room.id}/replies/${root}`)),
  ]);
  await page.evaluate(([id, thread]) => (location.hash = `#/c/${id}?thread=${thread}`), [room.id, root]);
  await expect(conversation(page).getByText(`later post ${word}`)).toBeVisible();
  await expect(pane.getByText(`later reply ${word}`)).toBeVisible();

  const samples = timings(page);
  release();
  await refreshed;
  const last = (path: string) => samples.filter((s) => s.p === path).map((s) => s.bg ?? "waited").at(-1);
  await expect
    .poll(async () => {
      await flush(page);
      return [last(`/api/c/${room.id}/items`), last(`/api/c/${room.id}/replies/${root}`)];
    })
    .toEqual(["shown", "shown"]);
});

test("a channel he just made opens from the page its create call sent, with no read in front of it", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  await open(page, "#/c/new?kind=channel", "main-panel");
  const name = `fresh ${tag()}`;
  await page.getByLabel("Name").fill(name);
  await page.getByLabel(/Purpose/).fill("A fresh room");
  // Every read of a new channel hangs, so only the create call's own page can fill the screen.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/c\/ch_[^/]+(\/items)?(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    await route.fallback();
  });
  await page.getByTestId("main-panel").getByRole("button", { name: "Create channel" }).click();
  await expect(page).toHaveURL(/#\/c\/ch_/);
  const id = /#\/c\/(ch_[^/?]+)/.exec(page.url())![1]!;
  const slug = name.replace(" ", "-");
  await expect(page.getByTestId("conversation-title")).toHaveText(slug);
  await expect(page.getByTestId("channel-intro")).toContainText("A fresh room");

  const refreshed = page.waitForResponse((r) => r.url().includes(`/api/c/${id}/items`));
  const samples = timings(page);
  release();
  await refreshed;
  await expect
    .poll(async () => {
      await flush(page);
      return samples.filter((s) => s.p === `/api/c/${id}/items`).map((s) => s.bg ?? "waited");
    })
    .toEqual(["shown"]);
});
