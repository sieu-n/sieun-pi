import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";

test("in a narrow pane a toast spans the pane on one or two lines, centered", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 900 });
  // The server names its web build in the live socket's hello (stores.svelte.ts); another name than this page's reads as a new release.
  await fakeLive(page, {
    fromServer: text => {
      if (!text.startsWith('{"type":"hello"')) return text;
      const event = JSON.parse(text) as { me?: { web?: string } };
      return event.me ? JSON.stringify({ ...event, me: { ...event.me, web: "/assets/index-next.js" } }) : text;
    },
  });
  await page.goto("/#/settings/usage");
  const toast = page.getByRole("region", { name: "Notifications" }).locator(".toast").filter({ hasText: "A new version of the chat is out" });
  await expect(toast).toBeVisible();
  const box = (await toast.boundingBox())!;
  expect(box.width).toBeGreaterThan(420 - 32 - 2);
  expect(box.height).toBeLessThan(80);
  expect(Math.abs(box.x + box.width / 2 - 210)).toBeLessThan(2);
});
