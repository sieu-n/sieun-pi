import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { composerInput, conversation, open, tag } from "./helpers";

/**
 * His post that reached no agent says so under it and offers the room's member picker, and the agent he adds gets the post. On 11-30
 * #ops-playground had no agent member: his p13, a root post that named nobody, and p14 under it sat 14 hours with nothing on the page
 * (~/work/p480-account-wait/no-agent-heard.md). Each test makes a walk's test room and test agent of its own.
 */

const lines = (scope: Page | ReturnType<Page["locator"]>) => scope.locator("[data-unheard]");
const own = (page: Page, word: string) => conversation(page).locator("[data-own-post]").filter({ hasText: word });

async function agentOf(request: APIRequestContext, name: string): Promise<{ id: string; room: string; name: string }> {
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name, test: true } })).json()) as { id: string; room: string };
  return { ...agent, name };
}

async function channelOf(request: APIRequestContext, members: string[] = []): Promise<{ id: string; name: string }> {
  return (await (await request.post("/api/rooms", { data: { kind: "channel", name: `heard-${tag()}`, members, test: true } })).json()) as { id: string; name: string };
}

async function say(page: Page, text: string): Promise<void> {
  await composerInput(conversation(page)).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

test("his post in a channel with no agent says no agent heard it, and the agent he adds from that line gets the post and answers under it", async ({ page, request }) => {
  const agent = await agentOf(request, `listener ${tag()}`);
  const room = await channelOf(request);
  await open(page, `#/c/${room.id}`);
  const word = tag();
  await say(page, `can you make it take any handle ${word}`);
  const post = own(page, word);
  await expect(lines(post)).toHaveText("No agent heard this · Add an agent");
  await expect(lines(conversation(page))).toHaveCount(1);

  await post.getByRole("button", { name: "Add an agent" }).click();
  const picker = page.getByRole("dialog", { name: `Add people to #${room.name}` });
  await picker.getByRole("option", { name: new RegExp(agent.name) }).click();
  await picker.getByRole("button", { name: "Add", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(page.getByText(`Added ${agent.name} to #${room.name}`)).toBeVisible();
  await expect(lines(conversation(page))).toHaveCount(0);
  await expect(conversation(page).getByText(`You added ${agent.name}`)).toBeVisible();
  // The fixture's agent answers the late post it was handed in two messages under it (server/host/fixture.ts `messagesFor`), so "1 reply"
  // shows for about 0.4 s, and a page that gets both posts in one update never shows it. The wait is on the answer's last post.
  await expect(post.getByRole("button", { name: /^2 replies/ })).toBeVisible({ timeout: 15_000 });
  await expect(lines(conversation(page))).toHaveCount(0);
});

test("a root post and his reply under it both say so after a reload, in the channel and in the thread, and one add from the thread ends both", async ({ page, request }) => {
  const agent = await agentOf(request, `late ${tag()}`);
  const room = await channelOf(request);
  const word = tag();
  const root = (await (await request.post(`/api/c/${room.id}/send`, { data: { text: `quiet: the root ${word}`, requestId: `root-${word}` } })).json()) as { item: { id: string } };
  expect((await request.post(`/api/c/${room.id}/send`, { data: { text: `quiet: the reply ${word}`, requestId: `reply-${word}`, threadRoot: root.item.id } })).ok()).toBe(true);
  await open(page, `#/c/${room.id}`);
  const post = own(page, `the root ${word}`);
  await expect(lines(post)).toHaveCount(1);
  await post.locator("[data-thread-pill]").click();
  const pane = page.getByTestId("thread-pane");
  await expect(lines(pane)).toHaveCount(2);

  await pane.locator("[data-own-post]").filter({ hasText: `the reply ${word}` }).getByRole("button", { name: "Add an agent" }).click();
  const picker = page.getByRole("dialog", { name: `Add people to #${room.name}` });
  await picker.getByRole("option", { name: new RegExp(agent.name) }).click();
  await picker.getByRole("button", { name: "Add", exact: true }).click();
  await expect(lines(pane)).toHaveCount(0);
  await expect(lines(conversation(page))).toHaveCount(0);
  const stored = (await (await request.get(`/api/c/${room.id}/replies/${root.item.id}`)).json()) as { root: { deliveries: { target: string }[] }; items: { deliveries: { target: string }[] }[] };
  expect([stored.root, ...stored.items].map((item) => item.deliveries.map((d) => d.target))).toEqual([[agent.id], [agent.id]]);
});

test("a post that reached a member shows no such line, and neither does a DM post", async ({ page, request }) => {
  const agent = await agentOf(request, `member ${tag()}`);
  const room = await channelOf(request, [agent.id]);
  await open(page, `#/c/${room.id}`);
  const word = tag();
  await say(page, `quiet: to a member ${word}`);
  await expect(own(page, word)).toHaveAttribute("data-message-id", /^p\d+$/);
  await expect(lines(conversation(page))).toHaveCount(0);

  await open(page, `#/c/${agent.room}`);
  const direct = tag();
  await say(page, `quiet: to its DM ${direct}`);
  await expect(conversation(page).locator("[data-own-post]").filter({ hasText: direct })).toHaveAttribute("data-message-id", /^p\d+$/);
  await expect(lines(conversation(page))).toHaveCount(0);
});
