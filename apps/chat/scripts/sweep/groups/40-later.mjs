// Group 40 of the p155 sweep: Later, Cmd K search and the composer, driven the way the owner clicks them.
//   composer: in the fixture room, the @ button opens the mention picker and the paperclip attaches a small PNG (POST /api/uploads),
//     which is then removed again, so nothing is sent.
//   search: the top bar's Search pill opens Cmd K; each query is typed in whole, which asks GET /api/search and, 150 ms later,
//     GET /api/pages; every third query also flips the sort. The walk never presses Enter or opens a hit, because a run search is saved
//     to the owner's recent searches (PATCH /api/owner-settings).
//   later: in the fixture room, each picked post is saved from its hover bar (POST /api/later), given a reminder from its menu (POST),
//     and the reminder is removed (PATCH). The Saved page (sidebar row, then `#/c/saved?test=1`, which shows test-room posts) walks its tabs,
//     snoozes and checks off each saved row (PATCH, whose `later` event brings the row with no read of the list) and removes it from Completed (DELETE).
//     Only posts this walk saved are touched; the front refuses a change to any other Later item.
const QUERIES = ["duty", "release", "sweep post", "later", "snappy", "pi-host", "wiki", "reminder", "thread", "search", "board", "usage"];
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");

export default async function run(ctx) {
  await composer(ctx);
  await search(ctx);
  await later(ctx);
}

/** Closes every toast, which can sit over the composer and the rows near the bottom. */
async function dismissToasts(page) {
  for (const button of await page.locator('[aria-label="Notifications"] button[aria-label="Dismiss"]').all()) await button.click({ timeout: 2000 }).catch(() => {});
}

const answered = (page, method, re) => page.waitForResponse(r => r.request().method() === method && re.test(new URL(r.url()).pathname), { timeout: 20000 });

async function composer({ page, fixture, go, settle, mark, reps }) {
  mark("40:composer");
  await go(`#/c/${fixture.room}`);
  const box = page.locator('[data-testid="composer"]').first();
  const input = box.locator('[data-testid="composer-input"]');
  await input.waitFor();
  for (let i = 0; i < reps; i++) {
    await dismissToasts(page);
    await box.getByRole("button", { name: "Mention an agent" }).click();
    await page.waitForTimeout(400);
    await page.keyboard.press("Escape");
    await input.focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    const chooser = page.waitForEvent("filechooser");
    const upload = answered(page, "POST", /^\/api\/uploads$/);
    await box.getByRole("button", { name: "Attach files" }).click();
    await (await chooser).setFiles({ name: `sweep-${i}.png`, mimeType: "image/png", buffer: PNG });
    await upload.catch(() => {});
    await box.getByRole("button", { name: `Remove sweep-${i}.png` }).click({ timeout: 5000 }).catch(() => {});
  }
  await settle(800);
}

async function search({ page, settle, mark, reps }) {
  mark("40:search");
  const queries = Array.from({ length: Math.max(reps, 3) }, (_, i) => QUERIES[i % QUERIES.length] + (i >= QUERIES.length ? ` ${i}` : ""));
  const perOpening = 4;
  for (let at = 0; at < queries.length; at += perOpening) {
    await dismissToasts(page);
    await page.locator("button.search-pill").click();
    const field = page.locator("[data-search-palette] input");
    await field.waitFor();
    for (const [n, q] of queries.slice(at, at + perOpening).entries()) {
      const hits = answered(page, "GET", /^\/api\/search$/);
      const pages = answered(page, "GET", /^\/api\/pages$/);
      await field.fill(q);
      await Promise.all([hits, pages]).catch(() => {});
      if (n % 3 === 2) {
        const sorted = answered(page, "GET", /^\/api\/search$/);
        await page.locator("[data-search-sort]").click();
        await page.getByRole("menuitemradio", { name: "Most recent" }).or(page.getByRole("menuitem", { name: "Most recent" })).click();
        await sorted.catch(() => {});
      }
      await page.waitForTimeout(300);
    }
    await page.keyboard.press("Escape");
    await page.locator("[data-search-palette]").waitFor({ state: "hidden", timeout: 5000 }).catch(() => page.keyboard.press("Escape"));
  }
  await settle(800);
}

/**
 * Brings a row to the middle of its list with the wheel, as a person does. A row at the list's top edge keeps its hover bar half outside
 * the list, and a scroll made from script is undone when the room settles on its newest post: on 11-29 at 10 reps the Save click on the
 * first of ten posts was caught by the row above it for 30 s, and the group failed there.
 */
async function bring(page, row) {
  for (let tries = 0; tries < 10; tries++) {
    const box = await row.boundingBox();
    const port = await row.evaluate(el => {
      let at = el.parentElement;
      while (at && !(at.scrollHeight > at.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(at).overflowY))) at = at.parentElement;
      const r = (at ?? document.documentElement).getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    });
    const middle = (port.top + port.bottom) / 2;
    const center = box ? box.y + box.height / 2 : null;
    if (center !== null && center > port.top + 90 && center < port.bottom - 60) return;
    await page.mouse.move((port.left + port.right) / 2, middle);
    await page.mouse.wheel(0, center === null ? -400 : center - middle);
    await page.waitForTimeout(250);
  }
}

/**
 * Opens the post's More actions menu and picks the item under its Remind me submenu. The menu closes when the room scrolls under it, as it
 * does while a just opened room settles on its newest post, so a menu that is gone is opened again, as a person would (11-29: both passes
 * waited on a closed menu for good and the walk died there).
 */
async function remindFromMenu(page, row, pick) {
  const remind = page.getByRole("menuitem", { name: /Remind me about this|Change when it comes back/ });
  for (let tries = 0; tries < 5; tries++) {
    await bring(page, row);
    await row.hover();
    await row.locator("[data-message-menu]").click();
    if (await remind.waitFor({ timeout: 3000 }).then(() => true, () => false)) break;
    await page.keyboard.press("Escape");
  }
  await remind.click();
  await page.getByRole("menuitem", { name: pick }).click();
}

async function later({ page, fixture, go, settle, mark, reps }) {
  mark("40:later-save");
  const room = fixture.room;
  await go(`#/c/${room}`);
  await page.locator('li[data-message-id][data-kind="message"]').first().waitFor();
  const all = await page.$$eval('li[data-message-id][data-kind="message"]', els => els.map(e => e.dataset.messageId));
  const picked = all.slice(-reps);
  for (const id of picked) {
    const row = page.locator(`li[data-message-id="${id}"]`);
    await dismissToasts(page);
    await bring(page, row);
    await row.hover();
    const bookmark = row.locator("[data-save-later]");
    await bookmark.waitFor();
    // "Save" since 11-27 (Later became Saved, bda7d1693) and "Save for later" before it; a saved post reads "Remove from Saved".
    if (/^Save( for later)?$/.test((await bookmark.getAttribute("aria-label")) ?? "")) {
      const saved = answered(page, "POST", /^\/api\/later$/);
      await bookmark.click();
      await saved.catch(() => {});
    }
    const reminded = answered(page, "POST", /^\/api\/later$/);
    await remindFromMenu(page, row, "In 20 minutes");
    await reminded.catch(() => {});
    await dismissToasts(page);
    const cleared = answered(page, "PATCH", /^\/api\/later\//);
    await remindFromMenu(page, row, "Remove reminder");
    await cleared.catch(() => {});
  }
  await settle(800);

  mark("40:later-page");
  await page.locator('a[href="#/c/saved"], a[href="#/c/later"]').first().click();
  await page.locator('[data-testid="later-page"]').waitFor();
  await settle(1000);
  const tabs = page.locator('[data-testid="later-page"] [role="tablist"]');
  for (const name of ["Archived", "Completed", "In progress"]) {
    await tabs.getByRole("tab", { name: new RegExp(`^${name}`) }).click();
    await page.waitForTimeout(300);
  }
  await go("#/c/saved?test=1");
  const mine = picked.map(id => `${room}:${id}`);
  for (const id of mine) {
    const row = page.locator(`li[data-later-id="${id}"]`);
    if (!(await row.count())) continue;
    await dismissToasts(page);
    await bring(page, row);
    await row.hover();
    const snoozed = answered(page, "PATCH", /^\/api\/later\//);
    await row.locator("[data-later-remind]").click();
    await page.getByRole("menuitem", { name: "In 1 hour" }).click();
    await snoozed.catch(() => {});
    await row.hover();
    const done = answered(page, "PATCH", /^\/api\/later\//);
    await row.locator("[data-later-done]").click();
    await done.catch(() => {});
  }
  await settle(800);
  await tabs.getByRole("tab", { name: /^Completed/ }).click();
  await settle(800);
  for (const id of mine) {
    const row = page.locator(`li[data-later-id="${id}"]`);
    if (!(await row.count())) continue;
    await dismissToasts(page);
    await bring(page, row);
    await row.hover();
    const removed = answered(page, "DELETE", /^\/api\/later\//);
    await row.locator("[data-later-remove]").click();
    await removed.catch(() => {});
  }
  await tabs.getByRole("tab", { name: /^In progress/ }).click();
  await settle(1000);
}
