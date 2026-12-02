import { expect, test, type Page } from "@playwright/test";
import { open, tag } from "./helpers.ts";

/**
 * New thread replies in the channel view and the sidebar (#sw-factory-build p282, server/group-rooms.ts `summary` and `readThread`): a
 * reply he has not read shows on its root's reply line as "N new" with the sidebar's unread dot, and makes the channel's sidebar row bold
 * with a dot, in an open section and a folded one. Opening the channel leaves both, opening the thread clears both, Mark as read on the
 * row's menu clears every thread, All unreads lists the root with its lit line, and a thread above the loaded feed has a bar that opens
 * it. Each run makes its own channel with Vent as its member, whose fixture comm thread answers every post in its thread.
 */
async function channel(page: Page, members = ["ag_vent"]): Promise<{ room: string; name: string }> {
  const name = `threads-${tag()}`;
  const made = (await (await page.request.post("/api/rooms", { data: { kind: "channel", name, members } })).json()) as { id: string };
  return { room: made.id, name };
}

// One at a time: the first test folds the Channels section, which the server keeps for every page, and a folded section hides a read row.
test.describe.configure({ mode: "default" });

type Sent = { item: { id: string } };
const send = async (page: Page, room: string, data: Record<string, unknown>): Promise<string> =>
  ((await (await page.request.post(`/api/c/${room}/send`, { data: { requestId: crypto.randomUUID(), ...data } })).json()) as Sent).item.id;

/** Waits until the thread of `root` holds `count` replies of Vent. */
async function ventReplies(page: Page, room: string, root: string, count = 1): Promise<void> {
  await expect.poll(async () => {
    const thread = (await (await page.request.get(`/api/c/${room}/replies/${root}`)).json()) as { items: { author: { id: string } }[] };
    return thread.items.filter((item) => item.author.id !== "owner").length;
  }, { timeout: 15_000 }).toBe(count);
}

/** Posts as the owner and waits for Vent's answer in the post's thread. */
async function askInThread(page: Page, room: string, text: string): Promise<string> {
  const root = await send(page, room, { text });
  await ventReplies(page, room, root);
  return root;
}

const sidebarRow = (page: Page, room: string) => page.locator(`[data-sidebar-row][href$="${room}"]`);
const pill = (page: Page, root: string) => page.locator(`section.conversation [data-message-id="${root}"] [data-thread-pill]`);

test("a new reply makes the channel's row bold with a dot, in a folded section too", async ({ page }) => {
  const { room, name } = await channel(page);
  await open(page, "#/c/ch_general");
  const row = sidebarRow(page, room);
  await expect(row).toBeVisible();
  await expect(row).not.toHaveAttribute("data-unread", "true");

  await askInThread(page, room, `is the relay up? ${name}`);
  await expect(row).toHaveAttribute("data-unread", "true");
  await expect(row).toHaveCSS("font-weight", "500");
  await expect(row.locator(".trail .dot")).toBeVisible();

  const section = page.locator("[data-section]").filter({ has: row });
  const fold = section.locator("[data-fold]");
  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  try {
    await expect(row, "a folded section keeps the unread row").toBeVisible();
    await expect(row).toHaveAttribute("data-unread", "true");
  } finally {
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "true");
  }
  await page.request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});

test("a new reply lights its root's reply line, opening the channel leaves it and the row, and opening the thread clears both", async ({ page }) => {
  const { room, name } = await channel(page);
  const root = await askInThread(page, room, `is the relay up? ${name}`);
  // Reaching the channel's bottom reads the channel, which posts its read mark.
  const roomRead = page.waitForResponse((res) => res.url().endsWith(`/api/c/${room}/read`) && res.request().method() === "POST");
  await open(page, `#/c/${room}`);
  const row = sidebarRow(page, room);
  const line = pill(page, root);
  await expect(line).toHaveAttribute("data-unread", "true");
  await expect(line).toHaveAccessibleName("1 reply, 1 new");
  await expect(line.locator("[data-thread-new]")).toHaveText("1 new");
  await expect(line.locator("[data-thread-new]")).toHaveCSS("font-weight", "500");
  await expect(line.locator("[data-thread-new] .dot")).toBeVisible();
  await roomRead;
  await expect(line, "the channel's own read leaves the thread new").toHaveAttribute("data-unread", "true");
  await expect(row, "the open channel's row stays bold while a thread holds new replies").toHaveAttribute("data-unread", "true");
  const lit = await line.boundingBox();

  await line.click();
  await expect(page.getByTestId("thread-pane")).toBeVisible();
  await expect(line).not.toHaveAttribute("data-unread", "true");
  await expect(line.locator("[data-thread-new]")).toHaveCount(0);
  await expect(row).not.toHaveAttribute("data-unread", "true");
  expect((await line.boundingBox())!.height, "the reply line keeps its height when it clears").toBe(lit!.height);

  // A reply that comes while the thread is open and the window shows reads with it.
  await send(page, room, { text: `and the canary? ${name}`, threadRoot: root });
  await ventReplies(page, room, root, 2);
  await expect(line).toHaveAccessibleName("3 replies");
  await expect(line).not.toHaveAttribute("data-unread", "true");
  await expect(row).not.toHaveAttribute("data-unread", "true");
  await page.request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});

test("Mark as read on the channel's menu clears every thread's new replies", async ({ page }) => {
  const { room, name } = await channel(page);
  const first = await askInThread(page, room, `one ${name}`);
  const second = await askInThread(page, room, `two ${name}`);
  await open(page, `#/c/${room}`);
  await expect(pill(page, first)).toHaveAttribute("data-unread", "true");
  await expect(pill(page, second)).toHaveAttribute("data-unread", "true");
  const row = sidebarRow(page, room);
  await expect(row).toHaveAttribute("data-unread", "true");

  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mark as read" }).click();
  await expect(pill(page, first)).not.toHaveAttribute("data-unread", "true");
  await expect(pill(page, second)).not.toHaveAttribute("data-unread", "true");
  await expect(row).not.toHaveAttribute("data-unread", "true");
  await page.request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});

test("All unreads lists a room that is new only through a thread reply, with the root and its lit reply line", async ({ page }) => {
  const { room, name } = await channel(page);
  const root = await askInThread(page, room, `where is the log? ${name}`);
  await page.request.post(`/api/c/${room}/read`, { data: {} });
  await page.goto("/#/c/unreads");
  const section = page.locator(`[data-unread-room="${room}"]`);
  await expect(section.locator(`[data-message-id="${root}"]`)).toContainText(`where is the log? ${name}`);
  await expect(section.locator("[data-thread-pill]")).toHaveAttribute("data-unread", "true");
  await expect(section.locator(".room-head")).toContainText("1 new");

  await section.locator("[data-thread-pill]").click();
  await expect(page).toHaveURL(new RegExp(`#/c/${room}\\?thread=${root}`));
  await expect(page.getByTestId("thread-pane")).toBeVisible();
  await expect(sidebarRow(page, room)).not.toHaveAttribute("data-unread", "true");
  await page.request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});

test("a thread above the loaded feed with new replies has a bar that opens it", async ({ page }) => {
  // 62 sends come before the page opens.
  test.setTimeout(90_000);
  // The posts go in before Vent joins, and the first is 60 posts above the channel's newest page of 50. Vent joins on mentions only, because
  // a member that wakes on every post gets each post no agent heard (group-rooms.ts `hand`) and would answer all 61.
  const { room, name } = await channel(page, []);
  const root = await send(page, room, { text: `old question ${name}` });
  for (let n = 1; n <= 60; n++) await send(page, room, { text: `post ${n} of ${name}` });
  await page.request.post(`/api/rooms/${room}/members`, { data: { agents: ["ag_vent"], wakeOn: "none" } });
  await send(page, room, { text: `@Vent any news? ${name}`, threadRoot: root, mentions: ["ag_vent"] });
  await ventReplies(page, room, root);

  await open(page, `#/c/${room}`);
  await expect(page.locator(`section.conversation [data-message-id="${root}"]`)).toHaveCount(0);
  const row = sidebarRow(page, room);
  await expect(row).toHaveAttribute("data-unread", "true");
  const bar = page.getByTestId("older-threads-bar");
  await expect(bar).toContainText("1 older thread has new replies");

  await bar.getByRole("button", { name: /older thread/ }).click();
  await expect(page.getByTestId("thread-pane")).toContainText(`old question ${name}`);
  await expect(bar).toHaveCount(0);
  await expect(row).not.toHaveAttribute("data-unread", "true");
  await page.request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});
