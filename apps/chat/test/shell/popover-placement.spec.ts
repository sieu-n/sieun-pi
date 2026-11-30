import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * Every floating surface stays inside the window and next to what opened it, at the owner's window (a MacBook Pro 14 browser window),
 * a smaller one, and the interface sizes Cmd + and Cmd - set (CSS zoom on the root, lib/shell/zoom.ts).
 */
const WINDOWS = [
  { width: 1512, height: 900 },
  { width: 1180, height: 720 },
];
const SCALES = [1, 1.2, 0.8];

type Box = { x: number; y: number; width: number; height: number };

async function box(locator: Locator): Promise<Box> {
  const found = await locator.boundingBox();
  expect(found).not.toBeNull();
  return found!;
}

async function inside(page: Page, locator: Locator) {
  await locator.evaluate((el) => Promise.all(el.closest(".popover")?.getAnimations().map((a) => a.finished) ?? []));
  const b = await box(locator);
  const size = page.viewportSize()!;
  expect(b.x).toBeGreaterThanOrEqual(0);
  expect(b.y).toBeGreaterThanOrEqual(0);
  expect(b.x + b.width).toBeLessThanOrEqual(size.width + 0.5);
  expect(b.y + b.height).toBeLessThanOrEqual(size.height + 0.5);
  return b;
}

/**
 * A channel of the test's own with a few owner posts, so no other spec's send and no fixture agent's reply lands in it and moves the post out
 * from under the pointer between the hover and the click on its hover bar.
 */
async function channel(page: Page): Promise<{ room: string; post: string }> {
  const name = `popover-${Math.random().toString(36).slice(2, 8)}`;
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string }).id;
  const ids: string[] = [];
  for (let n = 1; n <= 5; n++) {
    const sent = await page.request.post(`/api/c/${room}/send`, { data: { text: `post ${n} of ${name}: the census for lane ${n} finished`, requestId: crypto.randomUUID() } });
    ids.push(((await sent.json()) as { item: { id: string } }).item.id);
  }
  return { room, post: ids[2]! };
}

async function open(page: Page, scale: number, hash: string) {
  await page.addInitScript((value) => {
    if (value === 1) localStorage.removeItem("chat.interfaceScale");
    else localStorage.setItem("chat.interfaceScale", String(value));
  }, scale);
  await page.goto(hash);
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible({ timeout: 15_000 });
}

for (const size of WINDOWS) {
  for (const scale of SCALES) {
    test.describe(`${size.width}x${size.height} at ${Math.round(scale * 100)}%`, () => {
      test.use({ viewport: size });

      test("a sidebar row's menu opens under its button and Move to opens beside its row", async ({ page }) => {
        await open(page, scale, "/#/c/ch_general");
        const sidebar = page.getByRole("navigation", { name: "Conversations" });
        await sidebar.locator('a[href="#/c/ch_general"]').hover();
        const button = sidebar.getByRole("button", { name: "general options" });
        await button.click();
        const menu = page.getByRole("menu").first();
        const b = await box(button);
        const m = await inside(page, menu);
        const gap = Math.min(Math.abs(m.y - (b.y + b.height)), Math.abs(b.y - (m.y + m.height)));
        expect(gap).toBeLessThan(12 * scale);
        expect(Math.abs(m.x - b.x)).toBeLessThan(2);

        const row = page.getByRole("menuitem", { name: "Move to" });
        await row.hover();
        const sub = page.getByRole("menu").nth(1);
        await expect(sub).toBeVisible();
        const r = await box(row);
        const s = await inside(page, sub);
        const beside = Math.min(Math.abs(s.x - (m.x + m.width)), Math.abs(m.x - (s.x + s.width)));
        expect(beside).toBeLessThan(12 * scale);
        expect(s.y).toBeLessThanOrEqual(r.y + r.height);
        expect(s.y + s.height).toBeGreaterThanOrEqual(r.y);
      });

      test("a right-click menu opens at the pointer", async ({ page }) => {
        await open(page, scale, "/#/c/ch_general");
        const link = page.getByRole("navigation", { name: "Conversations" }).locator('a[href="#/c/ch_general"]');
        // The owner right-clicks a row he can see. Channels other specs make sort above general and push it under the sidebar's fold at
        // 1180x720 and 120%, where a click at its box landed at y 734 in a 720 px window and opened nothing.
        await link.scrollIntoViewIfNeeded();
        const l = await box(link);
        const pointer = { x: l.x + 40, y: l.y + l.height / 2 };
        await page.mouse.click(pointer.x, pointer.y, { button: "right" });
        const m = await inside(page, page.getByRole("menu").first());
        expect(Math.abs(m.x - pointer.x)).toBeLessThan(2);
        // The menu hangs from the pointer when it fits below, and near the bottom edge it flips up so its bottom sits at the pointer, as
        // Slack's does: at 1180x720 and 100% the channel row's menu is 315 px tall under a pointer 302 px from the bottom.
        const fitsBelow = pointer.y + m.height <= page.viewportSize()!.height - 8 * scale;
        expect(Math.abs((fitsBelow ? m.y : m.y + m.height) - pointer.y)).toBeLessThan(2);
      });

      test("the emoji picker and the profile menu stay in the window", async ({ page }) => {
        const { room, post: id } = await channel(page);
        await open(page, scale, `/#/c/${room}`);
        const post = page.locator(`section.conversation [data-message-id="${id}"]`);
        await post.hover();
        await post.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "Add reaction" }).click();
        const picker = page.locator("[data-emoji-picker]");
        await expect(picker).toBeVisible();
        const p = await inside(page, picker);
        expect(p.height).toBeGreaterThan(200);
        await page.keyboard.press("Escape");
        await expect(picker).toHaveCount(0);

        await page.getByRole("button", { name: /^Profile/ }).click();
        await inside(page, page.getByRole("menu", { name: "Profile" }));
      });
    });
  }
}

/**
 * A popover scales up from 0.97 where it sits. Until 11-30 its position was a `transform: translate()`, which the `scale` property shrinks
 * too, so each one also slid in from the window's top left by 3% of its offset, 30 px at x 900 (Popover.svelte). The test holds the enter animation
 * at its first frame, reads the box there, ends the animation itself and reads the box again, so no read depends on the clock: with the
 * animation slowed to 3 s, the first read came 2.9 s into it at box load 212 on 11-30 (~/work/p445-agents-reds/shell/popover-placement-2.log).
 */
test("a menu and a picker near the window's right edge scale up in place", async ({ page }) => {
  const { room, post: id } = await channel(page);
  await open(page, 1, `/#/c/${room}`);
  await page.addStyleTag({ content: ".popover.measured { animation-play-state: paused !important; }" });
  const entered = async (inPopover: Locator) => {
    const popover = page.locator(".popover.measured").filter({ has: inPopover }).or(page.locator(".popover.measured").and(inPopover)).first();
    await expect(popover).toBeVisible();
    const { during, after } = await popover.evaluate(async (el) => {
      const read = () => {
        const box = el.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width };
      };
      const during = read();
      for (const animation of el.getAnimations()) animation.finish();
      return { during, after: read() };
    });
    expect(during.width, "the first box is the animation's first frame").toBeLessThan(after.width - 1);
    expect(Math.abs(during.x - after.x)).toBeLessThan(2);
    expect(Math.abs(during.y - after.y)).toBeLessThan(2);
    return after;
  };

  await page.getByRole("button", { name: /^Profile/ }).click();
  const menu = await entered(page.getByRole("menu", { name: "Profile" }));
  expect(menu.x).toBeGreaterThan(page.viewportSize()!.width / 2);
  await page.keyboard.press("Escape");

  const post = page.locator(`section.conversation [data-message-id="${id}"]`);
  await post.hover();
  await post.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "Add reaction" }).click();
  const picker = await entered(page.locator("[data-emoji-picker]"));
  expect(picker.x).toBeGreaterThan(page.viewportSize()!.width / 2);
});
