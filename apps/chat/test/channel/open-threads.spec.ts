import { expect, test, type Page } from "@playwright/test";
import { composerInput, conversation, open, row, tag, VENT } from "./helpers.ts";

/**
 * The header's Open threads button of a channel and a Solo room (owner, #sw-factory-build p282: "i want a button to see only Non-completed
 * threads"): it shows only the root posts he has not marked done, with their count, his choice holds with the room, and the page the room
 * keeps stays the whole feed. Each run makes its own room on the fixture server.
 */
type Room = { room: string; name: string; posts: string[]; send: (text: string, threadRoot?: string) => Promise<string>; done: (post: string, done?: boolean) => Promise<void> };

async function channel(page: Page, count = 5, kind: "channel" | "solo" = "channel"): Promise<Room> {
  const name = `open-threads-${tag()}`;
  const made = await page.request.post("/api/rooms", { data: kind === "channel" ? { kind, name, members: [] } : { kind, name, agenda: `agenda of ${name}`, members: [VENT] } });
  const room = ((await made.json()) as { id: string }).id;
  const send = async (text: string, threadRoot?: string) =>
    ((await (await page.request.post(`/api/c/${room}/send`, { data: { text, requestId: crypto.randomUUID(), threadRoot } })).json()) as { item: { id: string } }).item.id;
  const done = async (post: string, value = true) => {
    await page.request.post(`/api/c/${room}/posts/${post}/done`, { data: { done: value } });
  };
  const posts: string[] = [];
  for (let n = 1; n <= count; n++) posts.push(await send(`thread ${n} of ${name}: is lane ${n} through?`));
  return { room, name, posts, send, done };
}

const button = (page: Page) => page.getByTestId("open-threads").getByRole("button");
const shownIds = (page: Page) => conversation(page).getByTestId("timeline").locator("li[data-message-id][data-kind]").evaluateAll((rows) => rows.map((el) => el.getAttribute("data-message-id")));

test("the button shows only the threads not marked done, with their count, and off brings the whole feed back at its newest post", async ({ page }) => {
  const { room, posts, send, done } = await channel(page);
  const [p1, p2, p3, p4, p5] = posts as [string, string, string, string, string];
  await send("a reply in the first thread", p1);
  await done(p2);
  await done(p4);
  await open(page, `#/c/${room}`);
  await expect(button(page)).toHaveText("3 open threads");
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  expect(await shownIds(page)).toEqual(posts);

  await button(page).click();
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, p2)).toHaveCount(0);
  expect(await shownIds(page)).toEqual([p1, p3, p5]);
  await expect(row(page, p1).locator("[data-thread-pill]")).toBeVisible();
  await expect(page.getByTestId("channel-intro")).toHaveCount(0);
  await expect(button(page)).toHaveText("3 open threads");

  await button(page).click();
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  await expect(row(page, p4)).toBeVisible();
  expect(await shownIds(page)).toEqual(posts);
  await expect(row(page, p5)).toBeInViewport();
});

test("his choice holds across a reload and in a second browser", async ({ page, browser }) => {
  // Three page loads: at a box load of 160 to 210 on 11-30 this test ran past the 30 s default twice and passed in 10 s on a quiet box.
  test.setTimeout(90_000);
  const { room, posts, done } = await channel(page);
  await done(posts[1]!);
  await open(page, `#/c/${room}`);
  await button(page).click();
  await expect(row(page, posts[1]!)).toHaveCount(0);

  await page.reload();
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, posts[0]!)).toBeVisible();
  await expect(row(page, posts[1]!)).toHaveCount(0);
  await expect(button(page)).toHaveText("4 open threads");

  const second = await (await browser.newContext({ baseURL: new URL(page.url()).origin })).newPage();
  await open(second, `#/c/${room}`);
  await expect(button(second)).toHaveAttribute("aria-pressed", "true");
  await expect(row(second, posts[1]!)).toHaveCount(0);
  await second.context().close();
});

test("the filter holds across a room switch, and the page the room keeps stays the whole feed", async ({ page }) => {
  // Three page loads: at a box load of 160 to 210 on 11-30 this test ran past the 30 s default twice and passed in 10 s on a quiet box.
  test.setTimeout(90_000);
  const { room, posts, done } = await channel(page);
  const other = await channel(page, 1);
  await done(posts[1]!);
  await open(page, `#/c/${room}`);
  await button(page).click();
  await expect(row(page, posts[1]!)).toHaveCount(0);

  await page.evaluate((id) => (location.hash = `#/c/${id}`), other.room);
  await expect(row(page, other.posts[0]!)).toBeVisible();
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  await page.evaluate((id) => (location.hash = `#/c/${id}`), room);
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, posts[4]!)).toBeVisible();
  await expect(row(page, posts[1]!)).toHaveCount(0);

  // Off draws the done thread from the page the room kept, with no read of the feed: the kept page never was the filtered list.
  const feedReads: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === `/api/c/${room}/items`) feedReads.push(request.url());
  });
  await button(page).click();
  await expect(row(page, posts[1]!)).toBeVisible();
  expect(await shownIds(page)).toEqual(posts);
  expect(feedReads).toEqual([]);
  await page.reload();
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  await expect(row(page, posts[1]!)).toBeVisible();
});

test("with the filter on a new post arrives, a thread he marks done leaves with Undo, and his reply reopens a done thread", async ({ page }) => {
  const { room, posts, send, done } = await channel(page, 3);
  const [p1, p2, p3] = posts as [string, string, string];
  await done(p1);
  await open(page, `#/c/${room}`);
  await button(page).click();
  await expect(button(page)).toHaveText("2 open threads");

  const arrived = await send("a post that arrives while the filter is on");
  await expect(row(page, arrived)).toBeVisible();
  await expect(button(page)).toHaveText("3 open threads");

  await composerInput(conversation(page)).fill("his own post with the filter on");
  await page.keyboard.press("Enter");
  await expect(conversation(page).getByTestId("timeline").getByText("his own post with the filter on")).toBeVisible();
  await expect(button(page)).toHaveText("4 open threads");

  const second = row(page, p2);
  await second.hover();
  await second.getByRole("toolbar", { name: "Message actions" }).locator("[data-thread-done-toggle]").click();
  await expect(row(page, p2)).toHaveCount(0);
  await expect(button(page)).toHaveText("3 open threads");
  await expect(page.getByText("Thread marked done")).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, p2)).toBeVisible();
  await expect(button(page)).toHaveText("4 open threads");

  await expect(row(page, p1)).toHaveCount(0);
  await send("his reply reopens the first thread", p1);
  await expect(row(page, p1)).toBeVisible();
  expect((await shownIds(page)).slice(0, 3)).toEqual([p1, p2, p3]);
  await expect(button(page)).toHaveText("5 open threads");
});

test("a room with every thread done says so and offers the whole feed", async ({ page }) => {
  const { room, name, posts, done } = await channel(page, 2);
  for (const post of posts) await done(post);
  await open(page, `#/c/${room}`);
  await expect(button(page)).toHaveText("0 open threads");
  await button(page).click();
  const feed = conversation(page).getByTestId("timeline");
  await expect(feed.getByText("No open threads")).toBeVisible();
  await expect(feed.getByText(`Every thread in #${name} is marked done.`)).toBeVisible();
  await feed.getByRole("button", { name: "Show all messages" }).click();
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  expect(await shownIds(page)).toEqual(posts);
});

test("a link to a post in a done thread shows the post with the filter on, and the room's next open is filtered again", async ({ page }) => {
  const { room, posts, done } = await channel(page, 4);
  await done(posts[1]!);
  await page.request.put(`/api/c/${room}/prefs`, { data: { openOnly: true } });
  await open(page, `#/c/${room}?m=${posts[1]}`);
  await expect(row(page, posts[1]!)).toBeVisible();
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  expect(await shownIds(page)).toEqual(posts);

  await page.evaluate((id) => (location.hash = `#/c/${id}`), room);
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, posts[1]!)).toHaveCount(0);
  await expect(row(page, posts[3]!)).toBeVisible();
});

test("open threads above the first page come in as he scrolls up", async ({ page }) => {
  const { room, posts, done } = await channel(page, 56);
  await done(posts[54]!);
  await page.request.put(`/api/c/${room}/prefs`, { data: { openOnly: true } });
  await open(page, `#/c/${room}`);
  await expect(button(page)).toHaveText("55 open threads");
  await expect(row(page, posts[55]!)).toBeVisible();
  await expect(row(page, posts[54]!)).toHaveCount(0);
  await expect.poll(async () => {
    await conversation(page).getByTestId("timeline").evaluate((el) => el.scrollTo({ top: 0 }));
    return row(page, posts[0]!).count();
  }).toBe(1);
  expect(await shownIds(page)).toEqual(posts.filter((id) => id !== posts[54]));
});

test("a Solo room has the button and a DM has none", async ({ page }) => {
  // A Solo room's member answers every post, so this test reads only the posts it made.
  const { room, posts, done } = await channel(page, 2, "solo");
  await done(posts[0]!);
  await open(page, `#/c/${room}`);
  await expect(row(page, posts[0]!)).toBeVisible();
  await button(page).click();
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, posts[0]!)).toHaveCount(0);
  await expect(row(page, posts[1]!)).toBeVisible();

  await open(page, "#/c/dm_vent");
  await expect(conversation(page).getByTestId("pins-button")).toBeVisible();
  await expect(page.getByTestId("open-threads")).toHaveCount(0);
});
