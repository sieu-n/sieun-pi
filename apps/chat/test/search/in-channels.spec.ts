import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The In filter lists channels only (owner, #sw-factory-build p285, mx28swn8: "and In should be channels only how the fuck am i supposed
 * to know this", with a shot of the dropdown opening on a "Jobs" group of job names, duty runs and check-ins). The dropdown holds
 * "Anywhere" and 10 channels, then "Show all N channels", which opens a popup with every channel (c123, c192), and the typed `in:` lists
 * and resolves the same channels.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";

type Row = { id: string; kind: string; name: string };

const palette = (page: Page) => page.locator("[data-search-palette]");
const field = (page: Page) => palette(page).getByRole("combobox");
const dropdown = (page: Page) => page.getByRole("dialog", { name: "In", exact: true });
const popup = (page: Page) => page.getByRole("dialog", { name: "All channels", exact: true });
const showAll = (page: Page) => dropdown(page).getByRole("button", { name: /^Show all [\d,]+ channels$/ });
const headings = (list: Locator) => list.locator("[role=listbox] > [role=presentation]");
const labels = (list: Locator) => list.getByRole("option").evaluateAll(rows => rows.map(row => row.textContent?.trim() ?? ""));

const conversations = async (page: Page) => (await (await page.request.get("/api/conversations?archived=1")).json()) as Row[];
const names = (rows: Row[], kind: (row: Row) => boolean) => rows.filter(kind).map(row => row.name.replace(/^#/, ""));

/** 12 channels only this file wrote, so a search for their word lists 12 whatever the other specs add to the fixture. */
const word = `inch${Array.from({ length: 8 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;
const mine = Array.from({ length: 12 }, (_, n) => `${word}-${String(n + 1).padStart(2, "0")}`);
const made = new Map<string, string>();

test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ request }) => {
  for (const name of mine) {
    const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string };
    made.set(name, room.id);
  }
});

// Archived, the 12 leave the sidebar that other specs drag rows in.
test.afterAll(async ({ request }) => {
  for (const id of made.values()) await request.patch(`/api/rooms/${id}`, { data: { archived: true } });
});

test.beforeEach(async ({ page }) => {
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
});

test("the In dropdown holds Anywhere and 10 channels, and no job, DM or Solo room", async ({ page }) => {
  await page.keyboard.press(`${mod}+k`);
  await palette(page).locator("[data-search-filters]").getByRole("button", { name: "In", exact: true }).click();
  const list = dropdown(page);
  await expect(list.getByRole("searchbox", { name: "Find a channel" })).toBeFocused();
  await expect(list.getByRole("option")).toHaveCount(11);
  const shown = await labels(list);
  expect(shown[0]).toBe("Anywhere");
  expect(await headings(list).allTextContents()).toEqual(["Channels"]);

  const all = await conversations(page);
  const channels = new Set(names(all, row => row.kind === "channel"));
  const others = names(all, row => row.kind !== "channel");
  expect(others.length, "the fixture has DMs, Solo rooms and jobs to leave out").toBeGreaterThan(3);
  // One hash per row, drawn as the row's icon as the sidebar draws it, so the text is the name alone.
  for (const label of shown.slice(1)) expect(channels.has(label), `${label} is a channel's name`).toBe(true);

  // The control counts every channel, archived ones too, which list last. Other specs add channels while this one runs, so both sides are read again.
  await expect
    .poll(async () => {
      const every = (await conversations(page)).filter(row => row.kind === "channel").length;
      const text = (await showAll(page).textContent())?.trim();
      return text === `Show all ${every} channels` ? "counts every channel" : `${text} for ${every} channels`;
    })
    .toBe("counts every channel");
  await list.getByRole("searchbox").fill(word);
  await expect(list.getByRole("option")).toHaveCount(10);
  for (const label of await labels(list)) expect(mine).toContain(label);
  await expect(showAll(page)).toHaveText("Show all 12 channels");
  // A job's, a DM's or a Solo room's name finds nothing, unless a channel carries the same word.
  for (const other of others.filter(name => ![...channels].some(channel => channel.toLowerCase().includes(name.toLowerCase()))).slice(0, 6)) {
    await list.getByRole("searchbox").fill(other);
    await expect(list.getByRole("option"), `${other} is no channel`).toHaveCount(0);
  }
});

test("Show all opens a popup with every channel: Esc closes only the popup, and a pick sets the chip and closes both", async ({ page }) => {
  await page.keyboard.press(`${mod}+k`);
  await palette(page).locator("[data-search-filters]").getByRole("button", { name: "In", exact: true }).click();
  await dropdown(page).getByRole("searchbox").fill(word);
  // The arrows walk the 10 rows and then the control, and Enter on it opens the popup.
  for (let step = 0; step < 10; step += 1) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const full = popup(page);
  await expect(full).toBeVisible();
  await expect(full.getByRole("searchbox", { name: "Find a channel" })).toBeFocused();
  await expect(full.getByRole("searchbox")).toHaveValue(word);
  await expect(full.getByRole("option")).toHaveCount(12);
  expect(await labels(full)).toEqual([...mine].reverse());

  await page.keyboard.press("Escape");
  await expect(full).toBeHidden();
  await expect(dropdown(page)).toBeVisible();
  await expect(dropdown(page).getByRole("searchbox")).toBeFocused();
  await expect(palette(page)).toBeVisible();

  await showAll(page).click();
  await expect(full.getByRole("option")).toHaveCount(12);
  // The popup holds every channel once the word is gone, and it scrolls to the last one.
  await full.getByRole("searchbox").fill("");
  const every = (await conversations(page)).filter(row => row.kind === "channel").length;
  await expect.poll(() => full.getByRole("option").count()).toBeGreaterThanOrEqual(every);
  await expect(full.getByRole("option", { name: "Anywhere" })).toHaveCount(0);
  await full.getByRole("option").last().scrollIntoViewIfNeeded();
  await expect(full.getByRole("option").last()).toBeInViewport();

  // The oldest of the 12, so at least 11 channels with newer activity sit before it.
  await full.getByRole("searchbox").fill(mine[0]!);
  await full.getByRole("option", { name: mine[0]!, exact: true }).click();
  await expect(full).toBeHidden();
  await expect(dropdown(page)).toBeHidden();
  await expect(palette(page).locator("[data-chip=in]")).toHaveText(`In: #${mine[0]}`);
  await expect(palette(page)).toBeVisible();
  await expect(palette(page).locator("[data-search-filters]").getByRole("button", { name: `In: #${mine[0]}` })).toBeFocused();
  // Open again: the picked channel is past the 10 rows and still shows, with its check.
  await page.keyboard.press("Enter");
  await expect(dropdown(page).getByRole("option")).toHaveCount(12);
  await expect(dropdown(page).getByRole("option", { name: mine[0]!, selected: true })).toBeVisible();
});

test("the results page's In filter has the same list, and a pick in its popup lands in the address", async ({ page }) => {
  await page.goto("/#/search?q=relay");
  const bar = page.locator("[data-search-page] [data-search-filters]");
  await bar.getByRole("button", { name: "In", exact: true }).click();
  const list = dropdown(page);
  await expect(list.getByRole("option")).toHaveCount(11);
  expect(await headings(list).allTextContents()).toEqual(["Channels"]);
  await list.getByRole("searchbox").fill(word);
  await showAll(page).click();
  const full = popup(page);
  await expect(full.getByRole("searchbox")).toBeFocused();
  await expect(full.getByRole("option")).toHaveCount(12);
  // The dropdown is wider than the popup's edge here, and none of it shows beside the popup.
  await expect(list).toHaveCSS("opacity", "0");
  await page.keyboard.press("Escape");
  await expect(full).toBeHidden();
  await expect(list).toBeVisible();
  await expect(list).toHaveCSS("opacity", "1");
  await showAll(page).click();
  await full.getByRole("option", { name: mine[6]!, exact: true }).click();
  await expect(full).toBeHidden();
  await expect(list).toBeHidden();
  await expect(bar.locator("[data-chip=in]")).toHaveText(`In: #${mine[6]}`);
  await expect(page).toHaveURL(new RegExp(`[?&]in=${made.get(mine[6]!)}(&|$)`));
});

test("typing in: lists channels only, and a DM's name makes no In chip", async ({ page }) => {
  await page.keyboard.press(`${mod}+k`);
  await field(page).pressSequentially("in:");
  const groups = palette(page).locator("[role=group]:not([data-search-places])");
  await expect(groups.first()).toHaveAttribute("aria-label", "Channels");
  const rows = groups.locator("[data-search-result]");
  await expect(rows).toHaveCount(10);
  const all = await conversations(page);
  const channelIds = new Set(all.filter(row => row.kind === "channel").map(row => row.id));
  for (const key of await rows.evaluateAll(list => list.map(row => row.getAttribute("data-key") ?? ""))) expect(channelIds.has(key.replace(/^conversation:/, "")), `${key} is a channel`).toBe(true);
  for (const label of await groups.evaluateAll(list => list.map(group => group.getAttribute("aria-label")))) expect(["Channels", "Archived channels"]).toContain(label);

  // `in:` with a DM's id stays as words: a DM is reached with the DMs pill and From.
  const dm = all.find(row => row.kind === "dm")!;
  await field(page).fill("");
  await field(page).pressSequentially(`in:${dm.id} `);
  await expect(field(page)).toHaveValue(`in:${dm.id} `);
  await expect(palette(page).locator("[data-chip=in]")).toHaveText("In");
  await field(page).fill("");
  await field(page).pressSequentially(`in:${mine[4]} `);
  await expect(palette(page).locator("[data-chip=in]")).toHaveText(`In: #${mine[4]}`);
});
