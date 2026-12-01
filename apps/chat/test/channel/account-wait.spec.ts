import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { composerInput, conversation, open, tag } from "./helpers";

/**
 * A turn that waits for a model account says so on the room's waiting line, with the minutes. On 11-30 API portal's comm thread waited
 * from 05:08 KST, and the owner's "@API portal done?" (#1128-api-portal-v2-dev p151, 05:39 KST) had no reply and no sign on the page
 * until 06:33 KST. The fixture's agents wait on the words "account wait": 4 s, "long" for 30 s, and "12 min" since 12 minutes before
 * the send (server/host/fixture.ts).
 */

const line = (page: Page) => conversation(page).getByTestId("account-wait-line");
const minutes = (page: Page) => conversation(page).getByTestId("account-wait-time");

async function agentOf(request: APIRequestContext, name: string): Promise<{ id: string; room: string; name: string }> {
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name, test: true } })).json()) as { id: string; room: string };
  return { ...agent, name };
}

async function channelOf(request: APIRequestContext, members: string[]): Promise<string> {
  return ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `wait-${tag()}`, members, test: true } })).json()) as { id: string }).id;
}

async function say(page: Page, text: string): Promise<void> {
  await composerInput(conversation(page)).click();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}

test("a channel names the member whose turn waits for a model account, with the minutes, until its turn starts", async ({ page, request }) => {
  const agent = await agentOf(request, `portal ${tag()}`);
  const room = await channelOf(request, [agent.id]);
  await open(page, `#/c/${room}`);
  const word = tag();
  await say(page, `account wait 12 min ${word}`);
  await expect(line(page)).toHaveText(`${agent.name} waits for a model account`, { timeout: 8_000 });
  await expect(minutes(page)).toHaveText("· 12 min");
  // The fixture's wait ends 4 s after the send: the answer comes as a reply under his post, and the line is gone.
  await expect(conversation(page).locator("[data-own-post]").filter({ hasText: word }).getByRole("button", { name: /^1 reply/ })).toBeVisible({ timeout: 15_000 });
  await expect(line(page)).toHaveCount(0, { timeout: 4_000 });
});

test("a DM names its agent the same way, the minutes count up on the page's own clock, and Stop ends the wait", async ({ page, request }) => {
  const agent = await agentOf(request, `dm ${tag()}`);
  await page.clock.install();
  await open(page, `#/c/${agent.room}`);
  await say(page, `account wait long 12 min ${tag()}`);
  await expect(line(page)).toHaveText(`${agent.name} waits for a model account`, { timeout: 8_000 });
  await expect(minutes(page)).toHaveText("· 12 min");
  await page.clock.fastForward(60_000);
  await expect(minutes(page)).toHaveText("· 13 min");
  await page.clock.fastForward(48 * 60_000);
  await expect(minutes(page)).toHaveText("· 1 h 1 min");
  await page.getByTestId("stop").click();
  await expect(line(page)).toHaveCount(0, { timeout: 6_000 });
});

test("a wait that began before he opened the room shows at the open, and before its first minute the room reads as it did", async ({ page, request }) => {
  const agent = await agentOf(request, `late ${tag()}`);
  const room = await channelOf(request, [agent.id]);
  expect((await request.post(`/api/c/${room}/send`, { data: { text: `account wait long 3 min ${tag()}`, requestId: `late-${tag()}` } })).ok()).toBe(true);
  await expect.poll(async () => ((await (await request.get(`/api/c/${room}`)).json()) as { waits?: unknown[] }).waits?.length ?? 0, { timeout: 8_000 }).toBe(1);
  await open(page, `#/c/${room}`);
  await expect(line(page)).toHaveText(`${agent.name} waits for a model account`);
  await expect(minutes(page)).toHaveText("· 3 min");

  // A wait under a minute old: the channel shows no line, and the DM keeps its plain waiting line, until the minute fills.
  const fresh = await agentOf(request, `fresh ${tag()}`);
  await page.clock.install();
  await open(page, `#/c/${fresh.room}`);
  await say(page, `account wait long ${tag()}`);
  await expect(conversation(page).locator(".typing")).toContainText(`${fresh.name} waits for a model slot`, { timeout: 8_000 });
  await expect.poll(async () => ((await (await request.get(`/api/c/${fresh.room}`)).json()) as { waits?: unknown[] }).waits?.length ?? 0, { timeout: 8_000 }).toBe(1);
  await expect(line(page)).toHaveCount(0);
  await page.clock.fastForward(61_000);
  await expect(line(page)).toHaveText(`${fresh.name} waits for a model account`);
  await expect(minutes(page)).toHaveText("· 1 min");
  await page.getByTestId("stop").click();
});

test("two members that wait share the one line, and a place in the turn queue keeps its own words", async ({ page, request }) => {
  const first = await agentOf(request, `ann ${tag()}`);
  const second = await agentOf(request, `bob ${tag()}`);
  const room = await channelOf(request, [first.id, second.id]);
  await open(page, `#/c/${room}`);
  await say(page, `account wait long 5 min ${tag()}`);
  await expect(line(page)).toHaveText(new RegExp(`^(${first.name} and ${second.name}|${second.name} and ${first.name}) wait for a model account$`), { timeout: 8_000 });
  await expect(minutes(page)).toHaveText("· 5 min");
  await expect(conversation(page).locator(".typing").getByTestId("account-wait-line")).toHaveCount(1);
  // At 480 px wide the names give way and the minutes stay whole.
  await page.setViewportSize({ width: 480, height: 800 });
  const time = await minutes(page).boundingBox();
  const typing = await conversation(page).locator(".typing").boundingBox();
  expect(time!.x + time!.width).toBeLessThanOrEqual(typing!.x + typing!.width);
  await page.setViewportSize({ width: 1440, height: 900 });

  const queued = await agentOf(request, `queue ${tag()}`);
  await open(page, `#/c/${queued.room}`);
  await say(page, `queue long ${tag()}`);
  await expect(conversation(page).locator(".typing")).toContainText(`${queued.name} waits in line for a model turn, 3 of 7`, { timeout: 8_000 });
  await expect(line(page)).toHaveCount(0);
  await page.getByTestId("stop").click();
});
