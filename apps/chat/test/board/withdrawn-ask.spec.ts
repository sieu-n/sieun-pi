import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { VENT, expect, resetFixture, test } from "./helpers";

/**
 * An ask the agent withdrew before the owner answered it stays on For you with the agent's why under it (AskCard.svelte, chat-board.ts
 * `withdraws`), and his Dismiss settles it and clears the why. WebKit has no libraries on the box, so the rig walk
 * scripts/sweep/walks/withdrawn-ask.mjs shows the same card in WebKit. WALK_SHOTS names a folder that gets a copy of each shot.
 */
test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });

const WHY = "Rule c31 already says every agent's jobs run on Opus 5.5.";

test("a withdrawn ask stays on For you with the agent's why under it, and his Dismiss clears it", async ({ page, request, chatServer }, info) => {
  const shot = async (name: string) => {
    await page.screenshot({ path: info.outputPath(name) });
    if (process.env.WALK_SHOTS) { mkdirSync(process.env.WALK_SHOTS, { recursive: true }); copyFileSync(info.outputPath(name), join(process.env.WALK_SHOTS, name)); }
  };
  const todo = async () => (await (await request.get(`${chatServer}/api/threads/${VENT}/board`)).json()).board.todos.find((entry: { id: string }) => entry.id === "t1");
  const withdrew = await request.post(`${chatServer}/api/threads/${VENT}/board`, { data: { actor: "agent", ops: [{ op: "todo_remove", id: "t1", why: WHY }] } });
  expect(withdrew.ok(), await withdrew.text()).toBe(true);
  await page.goto("/#/c/for-you/ag_vent/t1");
  const detail = page.getByRole("region", { name: "Ask" });
  await expect(detail.locator("[data-withdrawn]")).toHaveText(`The chat withdrew this ask. ${WHY}`);
  await expect(page.getByRole("list", { name: "For you asks" }).locator("li").filter({ hasText: "Vent" })).toHaveCount(1);
  await shot("withdrawn-ask-chrome.png");
  await detail.getByRole("button", { name: "Dismiss" }).click();
  await expect.poll(async () => (await todo()).done).toBe(true);
  expect((await todo()).withdrawn).toBeUndefined();
  await expect(page.getByRole("list", { name: "For you asks" }).locator("li").filter({ hasText: "Vent" })).toHaveCount(0);
  await shot("withdrawn-ask-dismissed-chrome.png");
});
