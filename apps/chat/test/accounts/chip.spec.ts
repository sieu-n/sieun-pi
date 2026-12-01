import { expect, test } from "@playwright/test";
import { accountState, reasonText, resetText, resolvedAccount, shownWindows, staleText, STATE_LABEL, windowLabel } from "../../web/src/pages/accounts/model.ts";
import { AGENT, DM, accountChip, escape, firstJob, hintOf, makeRow, openConversation, postedAction, providerOf, readView, serveView, withProvider, type AccountsView, type PoolAccount } from "./helpers.ts";

// A box with 80 busy cores slows a cold dev-server page, so each walk gets 60 s.
test.describe.configure({ timeout: 60_000 });

/**
 * The account chip in a DM's and a job's header and its picker (FEATURES.md 35 to 37 and 39), against one served reading. The fixture's
 * threads run claude-opus-5-5 (server/fixture/seed.ts), so their provider is Claude.
 */
const MODEL = "claude-opus-5-5";

test("35 the chip in a DM's header shows Auto, the account, its meters and a hint with the reason and each reset", async ({ page }) => {
  const view = await readView(page.request, DM);
  await serveView(page, view);
  const claude = providerOf(view, "anthropic");
  const account = resolvedAccount(claude);
  test.skip(!account, "the fake resolves no Claude account for Vent's thread");
  await openConversation(page, DM);
  const chip = accountChip(page);
  await expect(chip).toBeVisible();
  await expect(chip).toContainText(claude.resolution?.selection.mode === "manual" ? "Manual" : "Auto");
  await expect(chip).toContainText(account!.email);
  const windows = shownWindows(account!.windows, MODEL);
  await expect(chip.getByRole("meter")).toHaveCount(windows.length);
  for (const window of windows) await expect(chip.getByRole("meter", { name: windowLabel(window), exact: true })).toHaveAttribute("aria-valuenow", String(window.pct));
  const hint = await hintOf(page, chip);
  const why = reasonText(claude.resolution?.reason);
  if (why && claude.resolution?.selection.mode !== "manual") expect(hint).toContain(why);
  for (const window of windows) {
    expect(hint).toContain(`${windowLabel(window)} ${Math.round(window.pct)}%`);
    if (resetText(window)) expect(hint).toContain("resets in ");
  }
});

test("35 the chip shows Manual for a kept account and warns when the thread has no account or an error", async ({ page }) => {
  const view = await readView(page.request, DM);
  const row = providerOf(view, "anthropic").rows[0]!;
  let served = withProvider(view, "anthropic", { resolution: { account: row.id, email: row.email, reason: "session_pin", pinned: true, selection: { mode: "manual", account_id: row.id }, error: null }, wait: null, poolPin: null });
  await serveView(page, () => served);
  await openConversation(page, DM);
  const chip = accountChip(page);
  await expect(chip).toContainText("Manual");
  await expect(chip).toContainText(row.email);
  expect(await hintOf(page, chip)).toContain(`Manual keeps ${row.label} selected for this thread.`);

  served = withProvider(view, "anthropic", { resolution: { account: null, email: null, reason: null, pinned: false, selection: { mode: "auto" }, error: "Every Claude account is at its 5h limit." }, wait: null, poolPin: null });
  await page.reload();
  await expect(chip).toBeVisible({ timeout: 15_000 });
  await expect(chip).toHaveClass(/warning/);
  expect(await hintOf(page, chip)).toContain("Every Claude account is at its 5h limit.");
});

test("35 a DM's chip reads the pool while the room's header is still on its way, and keeps that answer once the header names the model (p491)", async ({ page }) => {
  // On 12-01 a WebKit walk of a Mac agent's DM read the header at 3.2 s and the pool only at 6.7 s, and the chip said "Account" until then.
  const view = await readView(page.request, DM);
  const account = resolvedAccount(providerOf(view, "anthropic"));
  test.skip(!account, "the fake resolves no Claude account for Vent's thread");
  const reads: string[] = [];
  await serveView(page, url => (reads.push(url.search), view));
  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  await page.route(url => url.pathname === `/api/c/${DM}`, async route => {
    await held;
    await route.fallback();
  });
  await page.goto(`/#/c/${encodeURIComponent(DM)}`);
  const chip = accountChip(page);
  await expect(chip).toContainText(account!.email, { timeout: 15_000 });
  const headerRead = page.waitForResponse(response => new URL(response.url()).pathname === `/api/c/${DM}`);
  release();
  await headerRead;
  await page.waitForTimeout(500);
  await expect(chip).toContainText(account!.email);
  expect(reads, "one read: the header's model is the one the pool answered").toHaveLength(1);
});

test("35 a job's header has the chip too", async ({ page }) => {
  const job = await firstJob(page.request);
  test.skip(!job, "the fixture has no live job");
  const view = await readView(page.request, job!);
  await serveView(page, view);
  await openConversation(page, job!);
  const chip = accountChip(page);
  await expect(chip).toBeVisible();
  const account = resolvedAccount(providerOf(view, "anthropic"));
  if (account) await expect(chip).toContainText(account.email);
});

test("36 37 the chip opens the picker with Auto and its next pick, then every account with plan, meters, stale note and state", async ({ page }) => {
  const view = await readView(page.request, DM);
  await serveView(page, view);
  const claude = providerOf(view, "anthropic");
  await openConversation(page, DM);
  await accountChip(page).click();
  const picker = page.getByRole("dialog").or(page.getByRole("menu")).or(page.getByRole("listbox")).first();
  await expect(picker).toBeVisible();
  const choice = (name: string | RegExp) => picker.getByRole("option", { name }).or(picker.getByRole("menuitemradio", { name }));
  const next = claude.rows.find(row => row.id === claude.resolution?.account);
  const auto = choice(/^Auto/);
  await expect(auto).toBeVisible();
  // A manual thread has no next pick of its own, so Auto says the pool picks again; an Auto thread names the pool's next pick.
  if (claude.resolution?.selection.mode === "manual") await expect(auto).toContainText("The pool picks again on the next request");
  else if (next) await expect(auto).toContainText(`Next pick: ${next.label}`);
  for (const row of claude.rows) {
    const item = choice(new RegExp(`^${escape(row.label)}`));
    await expect(item).toHaveCount(1);
    if (row.plan) await expect(item).toContainText(row.plan);
    const stale = staleText(row);
    if (stale) await expect(item).toContainText(stale.split(/\d/)[0]!);
    const state = accountState(row);
    if (state) await expect(item).toContainText(STATE_LABEL[state].label);
    for (const window of shownWindows(row.windows, MODEL)) await expect(item.getByRole("meter", { name: windowLabel(window), exact: true })).toBeVisible();
  }
  // The picker takes focus a tick after it opens, and Esc closes it from there.
  await expect(picker.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
});

test("37 an Auto thread's picker names the pool's next pick on Auto and on its row", async ({ page }) => {
  const view = await readView(page.request, DM);
  const claude = providerOf(view, "anthropic");
  const next = claude.rows.find(row => accountState(row) === null)!;
  await serveView(page, withProvider(view, "anthropic", {
    resolution: { account: next.id, email: next.email, reason: "new", pinned: false, selection: { mode: "auto" }, error: null }, wait: null, poolPin: null,
  }));
  await openConversation(page, DM);
  await expect(accountChip(page)).toContainText("Auto");
  await accountChip(page).click();
  await expect(page.getByRole("option", { name: /^Auto/ })).toContainText(`Next pick: ${next.label}`);
  const row = page.getByRole("option", { name: new RegExp(`^${escape(next.label)}`) });
  await expect(row).toContainText("Next pick");
  await expect(row).toContainText("Next");
});

test("39 the chip's meters show a per-model window only for the model the thread runs", async ({ page }) => {
  const view = await readView(page.request, DM);
  const now = Date.now();
  const windows: PoolAccount["windows"] = [
    { kind: "session", label: "5h", pct: 30, resetsAt: now + 3600_000 },
    { kind: "weekly", label: "week", pct: 50, resetsAt: now + 3 * 86_400_000 },
    { kind: "model", label: "Fable", pct: 75, resetsAt: now + 3 * 86_400_000 },
    { kind: "model", label: "Opus", pct: 91, resetsAt: now + 3 * 86_400_000 },
  ];
  const row = makeRow("meters", { windows });
  await serveView(page, withProvider(view, "anthropic", {
    rows: [row], resolution: { account: row.id, email: row.email, reason: null, pinned: false, selection: { mode: "auto" }, error: null }, wait: null, poolPin: null,
  }));
  await openConversation(page, DM);
  const chip = accountChip(page);
  await expect(chip.getByRole("meter", { name: "5h", exact: true })).toBeVisible();
  await expect(chip.getByRole("meter", { name: "Week", exact: true })).toBeVisible();
  await expect(chip.getByRole("meter", { name: "Opus", exact: true })).toBeVisible();
  await expect(chip.getByRole("meter", { name: "Fable", exact: true })).toHaveCount(0);
});

test("40 the picker lists accounts in the Accounts table's order, with off and signed-out accounts last in their own group", async ({ page }) => {
  const view = await readView(page.request, DM);
  const off = makeRow("a-off", { disabled: true, usable: false });
  const login = makeRow("b-login", { reason: "needs-reauth", usable: false });
  const spent = makeRow("c-spent", { reason: "limited 5h", usable: false });
  const ready = makeRow("d-ready");
  await serveView(page, withProvider(view, "anthropic", {
    rows: [off, login, spent, ready], resolution: { account: ready.id, email: ready.email, reason: "new", pinned: false, selection: { mode: "auto" }, error: null }, wait: null, poolPin: null,
  }));
  await openConversation(page, DM);
  await accountChip(page).click();
  const picker = page.getByRole("dialog", { name: /account for this thread/ });
  await expect(picker).toBeVisible();
  const labels = await picker.getByRole("option").locator(".text > .label").allTextContents();
  expect(labels).toEqual(["Auto", ready.label, spent.label, login.label, off.label]);
  await expect(picker.getByText("Off or signed out", { exact: true })).toBeVisible();
});

test("40 pickers and menus are opaque cards, so the page behind never shows through", async ({ page }) => {
  await serveView(page, await readView(page.request, DM));
  await openConversation(page, DM);
  await accountChip(page).click();
  const picker = page.getByRole("dialog", { name: /account for this thread/ });
  await expect(picker).toBeVisible();
  const fill = await picker.evaluate((el) => ({ background: getComputedStyle(el).backgroundColor, blur: getComputedStyle(el).backdropFilter }));
  expect(fill.blur).toBe("none");
  expect(fill.background).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
});

test("41 a channel header has one account chip per agent, named by its avatar, and its picker sets that agent's account", async ({ page }) => {
  const view = await readView(page.request, AGENT);
  await serveView(page, view);
  await openConversation(page, "ch_general");
  const chips = accountChip(page);
  await expect(chips).toHaveCount(2);
  const vent = chips.and(page.locator('[data-agent="ag_vent"]'));
  await expect(vent).toBeVisible();
  expect(await hintOf(page, vent)).toMatch(/The account vent uses\./i);
  await vent.click();
  const picker = page.getByRole("dialog", { name: /^Claude account for vent$/i });
  await expect(picker).toBeVisible();
  const row = providerOf(view, "anthropic").rows.find(entry => accountState(entry) === null)!;
  const kept = await postedAction(page, "/api/accounts", () => picker.getByRole("option", { name: new RegExp(`^${escape(row.label)}`) }).click());
  expect(kept.body).toMatchObject({ action: "use", account: row.id, id: AGENT });
  await vent.click();
  const back = await postedAction(page, "/api/accounts", () => picker.getByRole("option", { name: /^Auto/ }).click());
  expect(back.body).toMatchObject({ action: "follow", id: AGENT });
});

// On 12-01 a live test channel's chip of a member on gpt-6.1-sol read "No Claude account" while that agent's DM read "No Codex account"
// (~/work/p480-account-wait/page-line/shots/walk3-account-wait-chromium-channel.png). The page holds no card of a test agent, so the
// channel's chip had no model to name the provider by. Each read here is the server's own answer with every account taken out of it.
test("41 a channel's chip of a member on Codex with no account says No Codex account, as that agent's DM does, beside a Claude member's chip", async ({ page }) => {
  const made = await page.request.post("/api/agents", { data: { name: `codex member ${Date.now().toString(36)}`, test: true, model: "openai-codex/gpt-6.1-sol" } });
  expect(made.ok(), await made.text()).toBe(true);
  const agent = (await made.json()) as { id: string; name: string; room: string; thread: string };
  const room = (await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `codex-chip-${Date.now().toString(36)}`, members: [agent.id, AGENT], test: true } })).json()) as { id: string };
  try {
    const none = (view: AccountsView): AccountsView => ({
      ...view,
      providers: view.providers.map(entry => ({ ...entry, wait: null, error: undefined, resolution: { account: null, email: null, reason: null, pinned: false, selection: { mode: "auto" as const }, error: null } })),
    });
    await page.route(url => url.pathname === "/api/accounts" || url.pathname === "/api/accounts/views", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const answer = await (await route.fetch()).json() as AccountsView | { views: AccountsView[] };
      return route.fulfill({ contentType: "application/json", body: JSON.stringify("views" in answer ? { views: answer.views.map(none) } : none(answer)) });
    });
    await openConversation(page, room.id);
    const chips = accountChip(page);
    await expect(chips).toHaveCount(2);
    const codex = chips.and(page.locator(`[data-agent="${agent.id}"]`));
    await expect(codex).toContainText("No Codex account");
    await expect(chips.and(page.locator(`[data-agent="${AGENT}"]`))).toContainText("No Claude account");
    expect(await hintOf(page, codex)).toContain("No Codex account can serve this thread right now.");
    await codex.click();
    await expect(page.getByRole("dialog", { name: `Codex account for ${agent.name}` })).toBeVisible();
    await page.keyboard.press("Escape");
    await openConversation(page, agent.room);
    await expect(accountChip(page)).toHaveCount(1);
    await expect(accountChip(page)).toContainText("No Codex account");
  } finally {
    await page.request.patch(`/api/c/${room.id}`, { data: { archived: true } });
    await page.request.patch(`/api/c/${agent.thread}`, { data: { archived: true } });
  }
});

// On 11-28 an open of a channel with three agents read GET /api/accounts three times at once, and a walk of live :5184 read it 12 times in
// 3 min as it went from room to room (work/p324-dup-reads/live/r3).
test("a channel's agent chips read the pool in one call, and a room opened again within 100 s reads none", async ({ page }) => {
  const reads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && (url.pathname === "/api/accounts" || url.pathname === "/api/accounts/views")) reads.push(url.pathname + url.search);
  });
  await openConversation(page, "ch_cutover");
  await expect(page.getByTestId("account-chip")).toHaveCount(3);
  await page.waitForLoadState("networkidle");
  expect(reads).toHaveLength(1);
  await page.evaluate(() => { location.hash = "#/c/ch_general"; });
  await expect(page.getByTestId("account-chip")).toHaveCount(2);
  await page.evaluate(() => { location.hash = "#/c/ch_cutover"; });
  await expect(page.getByTestId("account-chip")).toHaveCount(3);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(500);
  // ch_general's agents are Vent, read once, and the frontend agent, read with the cutover channel.
  expect(reads).toHaveLength(2);
});
