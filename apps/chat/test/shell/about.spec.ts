import { expect, test, type Page } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";

/** Settings > About: every part each box runs, one row each under a few headings, from GET /api/about. */

const PI_HOST_SHA = "05d8665a1b2c3d4e5f60718293a4b5c6d7e8f901";
const READ_AT = new Date(2026, 10, 20, 4, 7).getTime();
const UP_AT = new Date(2026, 10, 28, 10, 48).getTime();

const part = (name: string, group: string, more: Record<string, unknown> = {}) =>
  ({ id: name, name, purpose: `What ${name} is for`, group, state: "up", since: UP_AT, lastRun: null, version: null, wrong: null, ...more });

const report = {
  checkedAt: Date.now(), reading: false,
  hosts: [
    {
      box: "us-metal02", state: "up", readAt: Date.now(), error: null,
      parts: [
        part("pi-host", "Agents runtime", { id: "pi-host", version: { label: "05d8665", sha: PI_HOST_SHA, behind: 3, installedAt: UP_AT, newer: null } }),
        part("Pi", "Agents runtime", { state: null, since: null, version: { label: "1.4.0", sha: null, behind: null, installedAt: null, newer: "1.6.1" } }),
        part("sw factory", "Chat and wiki", { version: { label: "8ceff51", sha: PI_HOST_SHA, behind: 8, installedAt: Date.now() - 60_000, newer: null } }),
        part("Watchdog", "Sync and upkeep", { state: "waiting", since: null, lastRun: { at: UP_AT, ok: true } }),
        part("prime-sync", "Sync and upkeep", { state: "waiting", since: null, lastRun: null }),
      ],
    },
    { box: "sieun-mac", state: "away", readAt: READ_AT, error: null, parts: [part("pi-host", "Agents runtime", { id: "com.sieun.pi-host" })] },
  ],
  folders: [],
};

/** Keeps the live socket shut, so the page reads /api/about over HTTP, where the route below answers it. */
async function withAbout(page: Page, body: unknown, waited: unknown = body): Promise<string[]> {
  const asked: string[] = [];
  await fakeLive(page, { shut: true });
  await page.route(url => url.pathname === "/api/about", route => {
    const url = new URL(route.request().url());
    asked.push(url.search);
    return route.fulfill({ json: url.searchParams.get("wait") === "1" ? waited : body });
  });
  return asked;
}

test("the fixture's boxes list their parts under headings, with only the faults in red", async ({ page }, info) => {
  await page.setViewportSize({ width: 1512, height: 945 });
  await page.goto("/#/settings/about");
  const metal = page.getByTestId("about-host-us-metal02");
  // The fixture's first listing lands behind the first answer; at a load average of 366 on 11-29 the page took over 5 s to draw it.
  await expect(metal.getByTestId("part-count")).toHaveText("16 parts", { timeout: 30_000 });
  await expect(metal.getByText("Up", { exact: true })).toBeVisible();
  await expect(metal.getByTestId("part-faults")).toHaveText("2 need a look");
  await expect(metal.getByRole("heading", { level: 3 })).toHaveText(["Agents runtime", "Chat and wiki", "Accounts and usage", "Sync and upkeep", "Observability", "Box base", "Not named yet", "Switched off"]);

  const row = (name: string) => metal.locator(`[data-part="${name}"]`);
  await expect(row("pi-host")).toContainText("Runs every sw factory agent");
  await expect(row("pi-host").getByRole("link", { name: "8ceff51" })).toHaveAttribute("href", "https://github.com/sieu-n/sieun-pi/commit/8ceff51020b9667bdf0361adeb19a80083ed0f33");
  await expect(row("pi-host")).toContainText(/Up since /);
  await expect(row("Pi")).toContainText("1.6.1 out");
  await expect(row("sieun-pi-apps-chat").getByRole("link", { name: "37a7d69" })).toBeVisible();
  await expect(row("prime-agent-watchdog")).toContainText(/Ran .*, passed/);
  await expect(row("box-chat-heal")).toContainText(/Ran .*, failed/);
  await expect(row("box-sieun-pi/usage-feed")).toContainText(/Down since /);
  await expect(row("job/session-archive")).toContainText("No run recorded");
  await expect(row("nightly-scan")).toContainText("Scans the box each night");
  await expect(row("metal-watch")).toContainText("Switched off");
  await expect(metal.locator("[data-wrong]")).toHaveCount(2);

  const mac = page.getByTestId("about-host-mac");
  await expect(mac.getByText(/Away, last read (\d\d-\d\d )?\d\d:\d\d/)).toBeVisible();
  await expect(mac.locator('[data-part="com.sieun.pi-host"]').getByRole("link", { name: "05d8665" })).toBeVisible();
  await expect(mac.locator('[data-part="com.sieun.usage-collector"]')).toContainText("Stopped, exit 78");

  const folders = page.getByTestId("about-folders");
  await expect(folders.locator("[data-part]")).toHaveCount(0);
  await folders.getByRole("button", { name: /In the repo, no process of its own/ }).click();
  await expect(folders.locator("[data-part]")).toHaveCount(2);
  await expect(folders.locator('[data-part="components/new-thing"]')).toContainText("Runs nowhere");
  await expect(folders.locator('[data-part="packages/pi-family"]')).toContainText("Loaded by pi-host");

  // Every row is one line and nothing runs past the page's right edge.
  expect(await page.locator("[data-part]").evaluateAll(rows => Math.max(...rows.map(row => row.getBoundingClientRect().height)))).toBeLessThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (process.env.ABOUT_SHOT) await page.screenshot({ path: `${process.env.ABOUT_SHOT}-${info.project.name}.png`, fullPage: false });
});

test("About opens from the Settings sidebar and shows each part with its version and state", async ({ page }) => {
  await withAbout(page, report);
  await page.goto("/#/settings/usage");
  await page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "About" }).click();
  await expect(page).toHaveURL(/#\/settings\/about$/);
  await expect(page.getByRole("heading", { name: "About", level: 1 })).toBeVisible();

  const metal = page.getByTestId("about-host-us-metal02");
  await expect(metal).toHaveAttribute("data-state", "up");
  await expect(metal.getByRole("heading", { name: "us-metal02", level: 2 })).toBeVisible();
  await expect(metal.getByTestId("part-count")).toHaveText("5 parts");
  await expect(metal.getByTestId("part-faults")).toHaveCount(0);
  const host = metal.locator('[data-part="pi-host"]');
  await expect(host.getByRole("link", { name: "05d8665" })).toHaveAttribute("href", `https://github.com/sieu-n/sieun-pi/commit/${PI_HOST_SHA}`);
  await expect(host.locator(".badge")).toHaveText("3 behind");
  await expect(host).toContainText("Up since Nov 28");
  const fresh = metal.locator('[data-part="sw factory"]');
  await expect(fresh).toContainText("8 behind");
  await expect(fresh.locator(".badge")).toHaveCount(0);
  await expect(metal.locator('[data-part="Pi"]')).toContainText("1.6.1 out");
  await expect(metal.locator('[data-part="Pi"]')).toContainText("1.4.0");
  await expect(metal.locator('[data-part="Watchdog"]')).toContainText("Ran Nov 28, passed");
  await expect(metal.locator('[data-part="prime-sync"]')).toContainText("No run recorded");
  await expect(page.getByTestId("about-folders")).toHaveCount(0);
});

test("a group of more than 10 parts shows 10 and opens the rest in a dialog", async ({ page }) => {
  const many = Array.from({ length: 13 }, (_, i) => part(`helper-${i + 1}`, "Dev box helpers"));
  await withAbout(page, { ...report, hosts: [{ ...report.hosts[0], parts: many }] });
  await page.goto("/#/settings/about");
  const metal = page.getByTestId("about-host-us-metal02");
  await expect(metal.locator("[data-part]")).toHaveCount(10);
  await metal.getByRole("button", { name: "Show all 13 parts" }).click();
  const dialog = page.getByRole("dialog", { name: "Dev box helpers on us-metal02" });
  await expect(dialog.locator("[data-part]")).toHaveCount(13);
  await expect(metal.locator("[data-part]")).toHaveCount(10);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("a report read behind is followed by one waited read, whose parts replace the page's", async ({ page }) => {
  const [metal] = report.hosts;
  const stale = { ...report, reading: true, hosts: [{ ...metal, parts: [part("old-part", "Agents runtime")] }] };
  const asked = await withAbout(page, stale, { ...report, hosts: [metal] });
  await page.goto("/#/settings/about");
  await expect(page.locator('[data-part="Watchdog"]')).toBeVisible();
  await expect(page.locator('[data-part="old-part"]')).toHaveCount(0);
  expect(asked.filter(search => search === "?wait=1")).toHaveLength(1);
});

test("a second ask while the waited read is out starts no second one", async ({ page }) => {
  const [metal] = report.hosts;
  const stale = { ...report, reading: true, hosts: [{ ...metal, parts: [part("old-part", "Agents runtime")] }] };
  let waits = 0;
  let land: () => void = () => {};
  const landed = new Promise<void>(resolve => { land = resolve; });
  await fakeLive(page, { shut: true });
  await page.route(url => url.pathname === "/api/about", async route => {
    if (new URL(route.request().url()).searchParams.get("wait") !== "1") return route.fulfill({ json: stale });
    waits += 1;
    await landed;
    return route.fulfill({ json: { ...report, hosts: [metal] } });
  });
  await page.goto("/#/settings/about");
  await expect(page.locator('[data-part="old-part"]')).toBeVisible();
  await expect.poll(() => waits).toBe(1);
  await page.getByRole("button", { name: "Read again" }).dispatchEvent("click");
  await page.getByRole("button", { name: "Read again" }).dispatchEvent("click");
  await page.waitForTimeout(300);
  expect(waits).toBe(1);
  land();
  await expect(page.locator('[data-part="Watchdog"]')).toBeVisible();
});

test("the page reads About only when it is opened", async ({ page }) => {
  let reads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/about") reads += 1; });
  await page.goto("/");
  await expect(page.getByRole("navigation").first()).toBeVisible();
  await page.goto("/#/settings/usage");
  await expect(page.getByRole("navigation", { name: "Settings" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(reads).toBe(0);
});

test("an up box whose last read failed says so", async ({ page }) => {
  const [metal] = report.hosts;
  await withAbout(page, { ...report, hosts: [{ ...metal, error: "check timed out" }] });
  await page.goto("/#/settings/about");
  await expect(page.getByTestId("about-host-us-metal02").getByText("Up, read failed")).toBeVisible();
});

test("an away box says when it was last read and keeps its last parts", async ({ page }) => {
  await withAbout(page, report);
  await page.goto("/#/settings/about");
  const mac = page.getByTestId("about-host-sieun-mac");
  await expect(mac).toHaveAttribute("data-state", "away");
  await expect(mac.getByText("Away, last read 11-20 04:07")).toBeVisible();
  await expect(mac.getByTestId("part-count")).toHaveText("1 part");
  await expect(mac.locator('[data-part="com.sieun.pi-host"]')).toContainText("Up since Nov 28");
});

test("an away box read today shows only the time", async ({ page }) => {
  const today = new Date();
  today.setHours(0, 3, 0, 0);
  const [metal, mac] = report.hosts;
  await withAbout(page, { ...report, hosts: [metal, { ...mac, readAt: today.getTime() }] });
  await page.goto("/#/settings/about");
  await expect(page.getByTestId("about-host-sieun-mac").getByText("Away, last read 00:03", { exact: true })).toBeVisible();
});

test("a box never read shows that with the error of its read", async ({ page }) => {
  await withAbout(page, { ...report, hosts: [{ box: "us-metal01", state: "away", readAt: null, error: "no agent relay", parts: null }] });
  await page.goto("/#/settings/about");
  const box = page.getByTestId("about-host-us-metal01");
  await expect(box.getByText("Away, never read")).toBeVisible();
  await expect(box.getByText("no agent relay")).toBeVisible();
});
