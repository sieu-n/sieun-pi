// Group 30: Settings, Skills, Usage and the Wiki list, as the owner clicks them.
// Routes it fires: GET /api/owner-settings (each page load), GET /api/usage, GET /api/usage/live, GET /api/pool (Usage), GET /api/hosts
// (Hosts), GET /api/consoles (Consoles), GET /api/skills, GET /api/skills/doc, POST /api/skills/scan (Skills), GET /api/pages (Wiki).
// It writes nothing of the owner's: the only write is the Skills scan button, which the front lets through.

/** The Settings sections a reload lands on; Usage and Hosts poll, so a reload there never goes quiet. */
const RELOAD_ON = ["preferences", "notifications", "keyboard", "accounts", "consoles", "skills"];
/** The words typed in the Wiki view's search field, one search each. */
const WORDS = ["chat", "usage", "skills", "proxy", "deploy", "crawler", "agent", "board", "release", "wiki", "search", "memory"];
/**
 * The Scan again button stays disabled while a scan runs, so presses wait for each scan to end. In the 11-23 dev run at load 138 a scan
 * took about 45 s (scans:wiki marks, runs/dev-30-settings), so the presses stop once 90 s went by, which keeps the group near 5 min a pass.
 */
const SCAN_BUDGET_MS = 90_000;
/** A cold scan of both boxes took 72 s on 11-21 (server/skills.ts). */
const SCAN_END_MS = 90_000;

export default async function run(ctx) {
  const { page, settle, mark, reps } = ctx;
  const section = id => page.locator(`[data-testid="settings-section"][data-section="${id}"]`);
  const answer = path => page.waitForResponse(r => new URL(r.url()).pathname === path, { timeout: 30000 }).catch(() => null);
  /** Does `act` and waits for the answer of `path` when given, then for the page to go quiet. */
  const step = async (act, path) => {
    const got = path ? answer(path) : null;
    await act();
    await got;
    await settle(800, 10000);
  };
  const open = (id, path) => step(() => page.locator(`a[data-sidebar-row][href="#/settings/${id}"]`).click(), path);
  const tab = (list, name) => page.getByRole("tablist", { name: list, exact: true }).getByRole("tab", { name, exact: true });
  /** The ms from `from` to the Skills page's default tree layout drawing its folder pane. */
  const treeMs = async from => {
    await page.locator('[data-testid="tree-folder"]').waitFor({ timeout: 30000 });
    return Date.now() - from;
  };

  mark("settings:open");
  await step(() => page.locator("header.topbar").getByRole("button", { name: "Settings", exact: true }).click(), "/api/usage");
  await section("usage").waitFor();

  // GET /api/owner-settings goes once per page load (lib/owner-settings.svelte.ts), so the owner's reload of a section fires it.
  mark("settings:reloads");
  for (let i = 0; i < reps; i++) {
    const id = RELOAD_ON[i % RELOAD_ON.length];
    if (id === "skills") {
      const from = Date.now();
      await page.locator('a[data-sidebar-row][href="#/settings/skills"]').click();
      mark("skills:open", { ms: await treeMs(from), rep: `reloads-${i}` });
      await settle(800, 10000);
    } else await open(id);
    const reloaded = Date.now();
    await step(() => page.reload(), "/api/owner-settings");
    await section(id).waitFor();
    if (id === "skills") mark("skills:reload", { ms: await treeMs(reloaded), rep: `reloads-${i}` });
  }

  // Usage: each open reads the pool and the report, and Refresh usage reads both again while he waits.
  mark("settings:usage");
  await open("usage", "/api/usage");
  for (let i = 0; i < reps; i++) await step(() => page.getByRole("button", { name: "Refresh usage", exact: true }).click(), "/api/usage");
  for (const range of ["1h", "7d", "30d", "90d", "24h"]) await step(() => tab("Range", range).click());
  for (const bucket of ["Minute", "Day", "Hour"]) if (await tab("Group by", bucket).isEnabled()) await step(() => tab("Group by", bucket).click());
  await tab("Unit", "Tokens").click();
  await step(() => tab("Token kind", "Output").click());
  // A chat or host filter is a report no read ahead holds, and its tokens per second card waits for its own first live read.
  for (const label of ["Chat", "Host"]) {
    const select = page.getByRole("combobox", { name: label, exact: true });
    if (!(await select.count())) continue;
    const values = (await select.locator("option").evaluateAll(os => os.map(o => o.value))).filter(v => v !== "all");
    for (const value of values.slice(0, 3)) await step(() => select.selectOption(value), "/api/usage");
    await step(() => select.selectOption("all"));
  }
  await tab("Unit", "$").click();
  await step(() => tab("Token kind", "Total").click());

  // Hosts reads every 2 s while open, and Refresh hosts reads at once.
  mark("settings:hosts");
  await open("hosts", "/api/hosts");
  for (let i = 0; i < reps; i++) await step(() => page.getByRole("button", { name: "Refresh hosts", exact: true }).click(), "/api/hosts");
  const hostRows = page.locator('[data-testid^="host-row-"]');
  for (let i = 0, n = await hostRows.count(); i < n; i++) await hostRows.nth(i).click();

  mark("settings:accounts");
  await open("accounts");

  mark("settings:consoles");
  await open("consoles", "/api/consoles");
  for (let i = 1; i < reps; i++) await step(() => page.getByRole("button", { name: "Read again", exact: true }).click(), "/api/consoles");

  // Skills: each open draws the default tree layout (a kept page may make no call), and `skills:open` notes the ms from the click to its
  // folder pane. The Inventory layout's rows open a SKILL.md in the viewer (GET /api/skills/doc, once per skill).
  mark("settings:skills");
  for (let i = 0; i < reps; i++) {
    await open("keyboard");
    const from = Date.now();
    await page.locator('a[data-sidebar-row][href="#/settings/skills"]').click();
    mark("skills:open", { ms: await treeMs(from), rep: i });
    await settle(800, 10000);
  }
  await step(() => tab("Layout", "Inventory").click(), "/api/skills/inventory");
  const rows = page.locator('[data-testid="skill-row"]');
  await rows.first().waitFor({ timeout: 30000 });
  const viewer = page.locator('[data-testid="artifact-viewer"]');
  const count = await rows.count();
  for (let i = 0; i < Math.min(reps, count); i++) {
    await step(() => rows.nth((i * 7) % count).click(), "/api/skills/doc");
    for (let k = 0; k < 3 && (await viewer.isVisible()); k++) await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  }
  for (const layout of ["Kinds", "Problem", "Inventory", "Tree"]) if (await tab("Layout", layout).count()) await step(() => tab("Layout", layout).click());

  mark("settings:scans");
  const scan = page.locator('button[aria-label="Scan again"]:not([disabled])');
  for (let i = 0, from = Date.now(); i < reps && Date.now() - from < SCAN_BUDGET_MS; i++) {
    await scan.waitFor({ timeout: SCAN_END_MS });
    await step(() => scan.click(), "/api/skills/scan");
    await scan.waitFor({ timeout: SCAN_END_MS }).catch(() => {});
  }

  // Wiki: Messages > Wiki lists the pages, and each search in its field is one read.
  mark("settings:wiki");
  await step(() => page.locator("header.topbar").getByRole("tab", { name: "Messages", exact: true }).click());
  await step(() => page.locator('a[data-sidebar-row][href="#/c/wiki"]').click(), "/api/pages");
  const field = page.locator('[data-testid="wiki-page"] input[aria-label="Search pages"]');
  for (let i = 0; i < reps; i++) await step(() => field.fill(WORDS[i % WORDS.length]), "/api/pages");
  await step(() => field.fill(""), "/api/pages");
  mark("settings:done");
}
