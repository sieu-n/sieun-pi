import { expect, test, type Page } from "@playwright/test";

/**
 * Where a search looks (owner, #sw-factory-build p283 to p285, msg mx28sns5: "exposing Channels DMs Solo Threads Jobs Tool calls is a bad
 * choice. i usually only want to search from either DM or Channel (also dont separate Channel and thread why the fuck would you)"): the row
 * under the Cmd K field has two place pills, Channels and DMs, a search with neither lit asks for both, a channel's replies come with its
 * posts, and Solo, Jobs and Tool calls sit unchecked in the menu of the chip at the row's end.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";

const palette = (page: Page) => page.locator("[data-search-palette]");
const field = (page: Page) => palette(page).getByRole("combobox");
const bar = (page: Page) => palette(page).locator("[data-search-filters]");
const pills = (page: Page) => bar(page).locator("[data-search-places]").getByRole("button");
const more = (page: Page) => bar(page).locator("[data-chip=more]");
const rowPlaces = (page: Page) => palette(page).locator("[role=group][aria-label='Messages'] [data-search-result] [data-hit-place]");

type Answer = { total: number; hits: { where: string; kind: string; messageId: string; conversation: { id: string; kind: string } }[] };

/** The next search the page sends whose params pass `check`, with the server's answer to it. */
const asked = (page: Page, check: (params: URLSearchParams) => boolean) =>
  page
    .waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/search" && !url.searchParams.has("cursor") && check(url.searchParams);
    })
    .then(async response => {
      expect(response.ok()).toBe(true);
      return { params: new URL(response.url()).searchParams, answer: (await response.json()) as Answer };
    });

test.beforeEach(async ({ page }) => {
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  await page.keyboard.press(`${mod}+k`);
  await expect(field(page)).toBeFocused();
});

test("the row has two place pills, Channels and DMs, and a typed word asks for both with no pill lit", async ({ page }) => {
  await expect(pills(page)).toHaveText(["Channels", "DMs"]);
  for (const pill of await pills(page).all()) await expect(pill).toHaveAttribute("aria-pressed", "false");
  await expect(bar(page).locator("[data-chip]")).toHaveText(["From", "In", "Date", "Has", "More"]);

  const sent = asked(page, params => params.get("q") === "relay");
  await field(page).fill("relay");
  const { params, answer } = await sent;
  expect(params.get("place")).toBe("channels,dms");
  expect(answer.total).toBeGreaterThan(0);
  for (const hit of answer.hits) expect(["channel", "dm"]).toContain(hit.conversation.kind);
  // No row is a tool call or an agent's work: every one is a post or a reply in a thread.
  await expect(rowPlaces(page).first()).toBeVisible();
  for (const where of await rowPlaces(page).evaluateAll(list => list.map(place => place.getAttribute("data-where")))) expect(["root", "thread"]).toContain(where);
  for (const pill of await pills(page).all()) await expect(pill).toHaveAttribute("aria-pressed", "false");

  // The full results page's address names no place for a plain search, and its request asks for the same two.
  const paged = asked(page, params => params.get("q") === "relay" && !params.has("brief"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#\/search\?q=relay$/);
  expect((await paged).params.get("place")).toBe("channels,dms");
});

test("Channels lit asks for channels alone, and its hits include a reply in a channel's thread", async ({ page }) => {
  const first = asked(page, params => params.get("q") === "relay");
  await field(page).fill("relay");
  await first;
  const sent = asked(page, params => params.get("q") === "relay" && params.get("place") === "channels");
  await pills(page).filter({ hasText: "Channels" }).click();
  const { answer } = await sent;
  await expect(pills(page).filter({ hasText: "Channels" })).toHaveAttribute("aria-pressed", "true");
  for (const hit of answer.hits) expect(hit.conversation.kind).toBe("channel");
  // The fixture's #pi-cutover has "The crawler still uses the old relay port." as a reply under its first post.
  const reply = answer.hits.find(hit => hit.conversation.id === "ch_cutover" && hit.messageId === "p3");
  expect(reply?.where).toBe("thread");
  expect(answer.hits.some(hit => hit.where === "root")).toBe(true);
  await expect(rowPlaces(page).and(page.locator("[data-where=thread]")).first()).toBeVisible();
});

test("the chip at the row's end holds Solo, Jobs and Tool calls, none checked, and Tool calls asks for tool calls alone", async ({ page }) => {
  const first = asked(page, params => params.get("q") === "relay");
  await field(page).fill("relay");
  await first;

  // The chip is the row's last stop: Tab enters the row at the first pill and End goes to it.
  await page.keyboard.press("Tab");
  await expect(pills(page).first()).toBeFocused();
  await page.keyboard.press("End");
  const chip = bar(page).getByRole("button", { name: "More", exact: true });
  await expect(chip).toBeFocused();
  await expect(chip).toHaveAttribute("aria-haspopup", "menu");
  await page.keyboard.press("ArrowLeft");
  await expect(bar(page).getByRole("button", { name: "Has", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "More places" });
  await expect(menu).toBeVisible();
  const boxes = menu.getByRole("menuitemcheckbox");
  await expect(boxes).toHaveText([/^\s*Solo\b/, /^\s*Jobs\b/, /^\s*Tool calls\b/]);
  for (const box of await boxes.all()) await expect(box).toHaveAttribute("aria-checked", "false");

  let sent = asked(page, params => params.get("q") === "relay" && params.get("place") === "tools");
  await menu.getByRole("menuitemcheckbox", { name: /^Tool calls/ }).click();
  const tools = (await sent).answer;
  expect(tools.total).toBeGreaterThan(0);
  for (const hit of tools.hits) expect(hit.kind).toBe("tool");
  await expect(more(page)).toHaveText("Tool calls");
  // A checkbox keeps the menu open, so a second place is one more click.
  sent = asked(page, params => params.get("place") === "jobs,tools");
  await menu.getByRole("menuitemcheckbox", { name: /^Jobs/ }).click();
  await sent;
  await expect(more(page)).toHaveText("Jobs +1");
  // The lit chip is wider than "More", and whatever wraps, From stays on the pills' line.
  const tops = await Promise.all([pills(page).first(), bar(page).getByRole("button", { name: "From", exact: true })].map(async one => (await one.boundingBox())!.y));
  expect(Math.abs(tops[0]! - tops[1]!)).toBeLessThan(8);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(palette(page)).toBeVisible();

  // A pill and a menu place lit together ask for both, and the chip's x takes only the menu's places off.
  sent = asked(page, params => params.get("place") === "dms,jobs,tools");
  await pills(page).filter({ hasText: "DMs" }).click();
  await sent;
  sent = asked(page, params => params.get("place") === "dms");
  await bar(page).getByRole("button", { name: "Remove the More filter" }).click();
  await sent;
  await expect(more(page)).toHaveText("More");
  await expect(pills(page).filter({ hasText: "DMs" })).toHaveAttribute("aria-pressed", "true");
});

test("a word found only in tool calls offers the other places, and an address that names threads drops it", async ({ page }) => {
  // No post or reply holds this word, so channels and DMs have no hit for it.
  const none = asked(page, params => params.get("q") === "zzqqxxnothing");
  await field(page).fill("zzqqxxnothing");
  expect((await none).answer.total).toBe(0);
  const widen = palette(page).getByRole("option").first();
  await expect(widen).toContainText("Search in Solo, Jobs and Tool calls too");
  const wide = asked(page, params => params.get("q") === "zzqqxxnothing" && params.get("place") === "channels,dms,solo,jobs,tools");
  await page.keyboard.press("Enter");
  await wide;
  for (const pill of await pills(page).all()) await expect(pill).toHaveAttribute("aria-pressed", "true");
  await expect(more(page)).toHaveText("Solo +2");
  await page.keyboard.press("Escape");

  const paged = asked(page, params => params.get("q") === "relay" && !params.has("brief"));
  await page.goto("/#/search?q=relay&place=threads,dms");
  expect((await paged).params.get("place")).toBe("dms");
  const places = page.locator("[data-search-filters] [data-search-places]").getByRole("button");
  await expect(places).toHaveText(["Channels", "DMs"]);
  await expect(places.filter({ hasText: "DMs" })).toHaveAttribute("aria-pressed", "true");
});

test("the pills, the chips and the sort sit on one line in the dialog, and a narrow window wraps them with nothing cut off", async ({ page }) => {
  // How far apart the row's controls sit top to bottom, by their middles: under a chip's height on one line, a line or more once wrapped.
  const spread = () =>
    bar(page).getByRole("button").evaluateAll(list => {
      const middles = list.map(button => button.getBoundingClientRect().top + button.getBoundingClientRect().height / 2);
      return Math.max(...middles) - Math.min(...middles);
    });
  await expect(bar(page).getByRole("button")).toHaveCount(8);
  expect(await spread()).toBeLessThan(8);
  await page.setViewportSize({ width: 420, height: 779 });
  await expect.poll(spread).toBeGreaterThan(16);
  const cut = await bar(page).getByRole("button").evaluateAll((list, edge) => list.filter(button => button.getBoundingClientRect().right > edge + 0.5 || button.getBoundingClientRect().left < 0).length, 420);
  expect(cut).toBe(0);
});
