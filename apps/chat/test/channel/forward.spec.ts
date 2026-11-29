import { expect, test, type Page } from "@playwright/test";
import { open, row, tag } from "./helpers.ts";

/** Slack's Forward message on a post's hover bar, and the quote card the forward draws in the room it went to, in a fixture channel and DM. */
const ROOM = "ch_cutover";
// On 11-03 at a box load of 326 the post specs took 18 to 33 s each against the 30 s default, while the fixture agents streamed their replies.
test.describe.configure({ timeout: 60_000 });

async function post(request: import("@playwright/test").APIRequestContext, text: string, room = ROOM): Promise<string> {
  const response = await request.post(`/api/c/${room}/send`, { data: { text, requestId: crypto.randomUUID() } });
  return ((await response.json()) as { item: { id: string } }).item.id;
}

test("the owner forwards a channel post into a DM with a note, and the DM shows it as a quote card with View message", async ({ page, request }) => {
  const word = tag();
  const id = await post(request, `relay is up ${word}`);
  await open(page, `#/c/${ROOM}`);
  const source = row(page, id);
  const dialog = page.locator("[data-forward-dialog]");
  await expect(async () => {
    if (await dialog.isVisible()) return;
    await page.keyboard.press("Escape");
    await source.hover();
    await source.locator("[data-forward-message]").click({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Forward this message" })).toBeVisible();
  await expect(dialog.locator("[data-forward]")).toContainText(`relay is up ${word}`);

  const send = page.locator("[data-forward-send]");
  await expect(send).toBeDisabled();
  const to = page.getByRole("combobox", { name: "To:" });
  await to.fill("vent");
  await to.press("Enter");
  await expect(dialog.getByRole("button", { name: "Remove Vent" })).toBeVisible();
  const note = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(note).toBeFocused();
  await note.fill(`see this ${word}`);
  await note.press("Enter");
  // The toast hides after 4 s (toast.svelte.ts), so its View is the first thing the test does with it: at a box load of 180 to 280 on
  // 11-30 two checks in front of the click took 1.8 and 3.2 s of those 4 s, and the click found the toast gone in 2 of 10 runs.
  await page.getByRole("status").filter({ hasText: "Message forwarded to Vent" }).getByRole("button", { name: "View" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/c\/dm_vent/);
  const card = page.locator(`[data-forward="${ROOM}:${id}"]`).last();
  await expect(card).toContainText(`relay is up ${word}`);
  await expect(card).toContainText("Posted in #pi-cutover");
  await expect(page.getByText(`see this ${word}`, { exact: true })).toBeVisible();
  await card.locator("[data-forward-view]").click();
  await expect(page).toHaveURL(new RegExp(`#/c/${ROOM}\\?m=${id}`));
});

test("a post forwards into its own room when the sidebar does not list it, such as a test channel", async ({ page, request }) => {
  const word = tag();
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `fwd-${word}`, agenda: "forward", members: [], test: true } })).json()) as { id: string; name: string };
  const id = await post(request, `keep this ${word}`, room.id);
  await open(page, `#/c/${room.id}`);
  const source = row(page, id);
  const dialog = page.locator("[data-forward-dialog]");
  await expect(async () => {
    if (await dialog.isVisible()) return;
    await page.keyboard.press("Escape");
    await source.hover();
    await source.locator("[data-forward-message]").click({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
  const to = page.getByRole("combobox", { name: "To:" });
  await to.fill(room.name);
  await expect(page.getByRole("option", { name: room.name })).toBeVisible();
  await to.press("Enter");
  await expect(dialog.getByRole("button", { name: `Remove ${room.name}` })).toBeVisible();
  await page.locator("[data-forward-send]").click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(`main [data-forward="${room.id}:${id}"]`)).toBeVisible();
  await request.patch(`/api/rooms/${room.id}`, { data: { archived: true } });
});

/** Whether the page keeps a page of the room's timeline (stores.svelte.ts `PageCache.remember`, which also writes it to IndexedDB). */
const keptPage = (page: Page, key: string) =>
  page.evaluate((key) => new Promise<boolean>((resolve) => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(false);
    opened.onsuccess = () => {
      const db = opened.result;
      if (!db.objectStoreNames.contains("pages")) return resolve(false);
      const got = db.transaction("pages").objectStore("pages").get(["timeline", key]);
      got.onsuccess = () => resolve(got.result !== undefined);
      got.onerror = () => resolve(false);
    };
  }), key);

// On 11-30 the first test's forward into Vent's DM never showed there in 1 of 12 folder runs (~/work/send-scroll-red/runs/folder-channel-3.log):
// it landed while the page read the DM ahead. The read's answer, built before the forward, replaced the kept page after the socket had
// brought the forward's post, the page counted the DM as kept current, and its open read nothing. This test holds that answer until
// the socket brought the post.
test("a forward that lands while the page reads its room ahead shows in that room", async ({ page, request }) => {
  const word = tag();
  const make = async (name: string, extra: Record<string, unknown> = {}) =>
    (await (await request.post("/api/rooms", { data: { kind: "channel", name, agenda: "forward", members: [], ...extra } })).json()) as { id: string; name: string };
  // The page reads ahead and follows the 40 sidebar rooms with the newest activity, so the room the forward goes to is a listed one of
  // this test's own with a post, and the room it comes from is a test room the page opens by its address.
  const from = await make(`fwd-from-${word}`, { test: true });
  const to = await make(`fwd-to-${word}`);
  try {
    const id = await post(request, `relay is up ${word}`, from.id);
    await post(request, `quiet first post ${word}`, to.id);

    let built!: () => void;
    const readBuilt = new Promise<void>((resolve) => (built = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    await page.route((url) => url.pathname === `/api/c/${to.id}/items` && !url.search, async (route) => {
      if (held++) return route.continue();
      const answer = await route.fetch();
      built();
      await released;
      await route.fulfill({ response: answer });
    });
    const watched: string[] = [];
    let arrived = false;
    page.on("websocket", (ws) => {
      ws.on("framesent", (frame) => {
        const sent = String(frame.payload);
        if (sent.includes('"type":"watch"')) watched.push((JSON.parse(sent) as { conversation: string }).conversation);
      });
      ws.on("framereceived", (frame) => {
        const got = String(frame.payload);
        if (got.includes('"type":"items"') && got.includes(`see this ${word}`)) arrived = true;
      });
    });

    await open(page, `#/c/${from.id}`);
    const source = row(page, id);
    await readBuilt;
    expect(watched, "the page follows the room the forward goes to").toContain(to.id);

    const dialog = page.locator("[data-forward-dialog]");
    await expect(async () => {
      if (await dialog.isVisible()) return;
      await page.keyboard.press("Escape");
      await source.hover();
      await source.locator("[data-forward-message]").click({ timeout: 5_000 });
    }).toPass({ timeout: 30_000 });
    const field = page.getByRole("combobox", { name: "To:" });
    await field.fill(to.name);
    await expect(page.getByRole("option", { name: to.name })).toBeVisible();
    await field.press("Enter");
    await expect(dialog.getByRole("button", { name: `Remove ${to.name}` })).toBeVisible();
    const note = page.getByRole("textbox", { name: "Message", exact: true });
    await expect(note).toBeFocused();
    await note.fill(`see this ${word}`);
    await note.press("Enter");
    await expect(page.getByText(`Message forwarded to #${to.name}`)).toBeVisible();
    await expect.poll(() => arrived, { message: "the socket brought the forward's post while the read ahead was held" }).toBe(true);

    release();
    await expect.poll(() => keptPage(page, to.id), { message: "the page kept the read ahead's answer" }).toBe(true);

    await page.evaluate((id) => { location.hash = `#/c/${id}`; }, to.id);
    await expect(page.getByTestId("conversation-title")).toContainText(to.name);
    const card = page.locator(`[data-forward="${from.id}:${id}"]`).last();
    await expect(card).toContainText(`relay is up ${word}`);
    await expect(page.getByText(`see this ${word}`, { exact: true })).toBeVisible();
  } finally {
    await request.patch(`/api/rooms/${to.id}`, { data: { archived: true } });
    await request.patch(`/api/rooms/${from.id}`, { data: { archived: true } });
  }
});
