import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { DutyRow, DutyRun, Light } from "../../web/src/lib/api/shared/duty.ts";
import { cardRow } from "../../web/src/lib/api/shared/duty-card.ts";
import { fakeLive } from "../fake-live.ts";
import { HARNESS, expect, test } from "./helpers";

/**
 * The duty card draws a duty's lights: a dot in the worst light's colour, the headline light, and, opened, one table row per light with its
 * target, its last value and a bar per run. The rows here are the test's own, so the card is checked on every state whatever the fixture seeds.
 * Run: node apps/chat/scripts/spec-clean.mjs --files test/board/duty-card.spec.ts -- playwright test test/board/duty-card.spec.ts
 * With DUTY_SHOTS=<folder> each test also saves a screenshot of the Duties section there, and DUTY_LOOK=dark-narrow takes them in the dark
 * colour mode at a 460 px window.
 */
const HOUR = 3_600_000;
const now = Date.now();
const light = (label: string, value: Light["value"], color: Light["color"], target: string): Light => ({ label, value, target, color });
const speed = (api: [string, Light["color"]], search: [string, Light["color"]]): Light[] => [
  light("slowest api p90", api[0], api[1], "at most 1,000 ms"),
  light("⌘K search p90", search[0], search[1], "at most 260 ms"),
  light("thread open p90", "142 ms", "green", "at most 200 ms"),
  light("failed sends", 0, "green", "at most 0"),
];
const run = (daysAgo: number, lights: Light[], extra: Partial<DutyRun> = {}): DutyRun => ({ at: now - daysAgo * 24 * HOUR - HOUR, trigger: "schedule", ms: 4200, lights, ...extra });
const duty = (id: string, name: string, text: string, extra: Partial<DutyRow["duty"]> = {}): DutyRow["duty"] => ({
  id, name, text, schedule: { kind: "daily", at: "06:30" }, status: "active", createdAt: now - 30 * 24 * HOUR, updatedAt: now - 24 * HOUR, runCount: 9, ...extra,
});
const JOB = { id: "0f1e0000-0000-4000-8000-000000000007", name: "sw factory stays snappy duty 1130-0630" };

const SNAPPY: DutyRow = {
  duty: duty("d2", "sw factory stays snappy", "\"keep it snappy\" (owner, 11-03)\nEvery :5184 call he makes answers fast enough that he never waits on it.", {
    helper: "cd ~/.local/share/sieun-pi-apps-chat/current/apps/chat && node --import tsx scripts/duties/api-speed.ts",
  }),
  nextAt: now + 20 * HOUR, running: false,
  runs: [
    run(0, speed(["1,305 ms", "red"], ["252 ms", "amber"]), { job: JOB }),
    run(1, speed(["1,180 ms", "red"], ["228 ms", "green"])),
    run(2, [], { error: "exit 1: Error: no request log for 2026-11-28" }),
    run(3, speed(["960 ms", "amber"], ["231 ms", "green"])),
    run(4, speed(["720 ms", "green"], ["301 ms", "red"])),
    run(5, speed(["705 ms", "green"], ["226 ms", "green"])),
    run(6, speed(["698 ms", "green"], ["219 ms", "green"])),
    run(7, speed(["2,400 ms", "red"], ["219 ms", "green"])),
  ],
};
const FAILED: DutyRow = {
  duty: duty("d3", "Relay posts get answers", "Every post he sends an agent gets its answer.", { helper: "node --import tsx scripts/duties/relay-posts.ts" }),
  nextAt: now + 21 * HOUR, running: false,
  runs: [
    run(0, [], { error: "exit 1: Error: Cannot find module scripts/duties/relay-posts.ts", job: { id: JOB.id, name: "Relay posts get answers duty 1130-0710" }, sent: true }),
    run(1, [light("posts with no answer", 0, "green", "at most 0")]),
  ],
};
const NO_HELPER: DutyRow = { duty: duty("d4", "Area review", "Review the area every day and act on what you find."), nextAt: now + 22 * HOUR, running: false, runs: [run(0, [])] };
const NEW: DutyRow = { duty: duty("d5", "Docs match the code", "Each wiki page describes the code as it is.", { status: "paused", runCount: 0 }), nextAt: null, running: false, runs: [] };

async function open(page: Page, rows: DutyRow[]) {
  if (process.env.DUTY_LOOK === "dark-narrow") {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 460, height: 900 });
  }
  // With no live socket the card gets only these rows, as the server answers the page's read (`cardRow`); a duties event would bring the server's own.
  await fakeLive(page, { shut: true });
  await page.route(/\/api\/(agents|threads)\/[^/]+\/duties\?view=card$/, route =>
    route.request().method() === "GET" ? route.fulfill({ contentType: "application/json", body: JSON.stringify({ duties: rows.map(cardRow) }) }) : route.fallback());
  await page.goto(`/#/board/${HARNESS}`);
  const duties = page.getByRole("region", { name: "Duties" });
  await expect(duties.locator("li.duty")).toHaveCount(rows.length, { timeout: 30_000 });
  return duties;
}

async function shot(page: Page, name: string) {
  const dir = process.env.DUTY_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.getByRole("region", { name: "Duties" }).screenshot({ path: join(dir, process.env.DUTY_LOOK ? name.replace(".png", `-${process.env.DUTY_LOOK}.png`) : name) });
}

test("a closed card shows a dot in the worst light's colour, the headline light and the schedule", async ({ page }) => {
  const duties = await open(page, [SNAPPY, FAILED, NO_HELPER, NEW]);
  await expect(duties).toContainText("4 duties, 1 red");
  const snappy = duties.locator('li.duty[data-board-id="d2"]');
  await expect(snappy.locator(".duty-card")).toHaveAttribute("data-tone", "red");
  await expect(snappy.getByRole("img", { name: "red", exact: true })).toBeVisible();
  await expect(snappy.locator("[data-headline]")).toHaveText("slowest api p90 1,305 ms");
  await expect(snappy).toContainText("Daily at 06:30");
  await expect(duties.locator('li.duty[data-board-id="d3"] .duty-card')).toHaveAttribute("data-tone", "none");
  await expect(duties.locator('li.duty[data-board-id="d3"]')).toContainText("helper failed");
  await expect(duties.locator('li.duty[data-board-id="d4"]')).not.toContainText("no run yet");
  await expect(duties.locator('li.duty[data-board-id="d5"]')).toContainText("no run yet");
  await expect(duties.getByRole("switch", { name: "Docs match the code on" })).not.toBeChecked();
  await shot(page, "duty-cards-closed.png");
});

test("an open card lists the newest run's lights with target, last value and a bar per run, then the run's time and its job", async ({ page }) => {
  const duties = await open(page, [SNAPPY, FAILED]);
  const snappy = duties.locator('li.duty[data-board-id="d2"]');
  await snappy.getByRole("button", { name: /sw factory stays snappy/ }).first().click();
  await expect(snappy.locator(".text")).toContainText("Every :5184 call he makes answers fast enough");
  const table = snappy.getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveText(["Light", "Target", "Last", "Runs"]);
  await expect(table.getByRole("rowheader")).toHaveText(["slowest api p90", "⌘K search p90", "thread open p90", "failed sends"]);
  const first = table.getByRole("row", { name: /slowest api p90/ });
  await expect(first).toHaveAttribute("data-light", "red");
  await expect(first.getByRole("cell").nth(0)).toHaveText("at most 1,000 ms");
  await expect(first.getByRole("cell").nth(1)).toContainText("1,305 ms");
  // The last 7 runs, oldest first: the run of 7 days ago is left out, and the failed run of 2 days ago has no colour.
  await expect(first.getByRole("img")).toHaveAccessibleName("Last 7 runs, oldest first: green, green, green, amber, no reading, red, red");
  await expect(first.locator(".bar")).toHaveCount(7);
  await expect(table.getByRole("row", { name: /⌘K search p90/ })).toHaveAttribute("data-light", "amber");
  await expect(table.getByRole("row", { name: /thread open p90/ })).toHaveAttribute("data-light", "green");
  await expect(snappy.locator("[data-last-run]")).toContainText("and started sw factory stays snappy duty 1130-0630.");
  await expect(snappy.locator("[data-last-run]").getByRole("link", { name: JOB.name })).toHaveAttribute("href", `#/agents/${JOB.id}`);
  await expect(snappy).toContainText("Next run at");
  await shot(page, "duty-card-red-amber-green.png");
});

test("a card whose helper failed shows no colour, the error in grey and no lights table", async ({ page }) => {
  const duties = await open(page, [SNAPPY, FAILED]);
  const failed = duties.locator('li.duty[data-board-id="d3"]');
  await failed.getByRole("button", { name: /Relay posts get answers/ }).first().click();
  await expect(failed.locator("[data-helper-failed]")).toHaveText("Helper failed. exit 1: Error: Cannot find module scripts/duties/relay-posts.ts");
  await expect(failed.getByRole("table")).toHaveCount(0);
  await expect(failed.locator("[data-last-run]")).toContainText("and sent its lights to Relay posts get answers duty 1130-0710.");
  await shot(page, "duty-card-helper-failed.png");
});

test("a duty with no helper shows its text and its run's job, and a card stays inside the Duties section with a long unbroken path in its text", async ({ page }) => {
  // The live d2 card widened past the board on 11-23: a long unbroken line set the width of the open card's grid.
  const path = `~/work/${"sw_factory_fixes/".repeat(12)}duty_text_with_a_long_unbroken_path.log`;
  const review: DutyRow = { ...NO_HELPER, duty: { ...NO_HELPER.duty, text: `The log at ${path} stays clean.` }, runs: [run(0, [], { job: JOB })] };
  const duties = await open(page, [review]);
  const card = duties.locator('li.duty[data-board-id="d4"]');
  await card.getByRole("button", { name: /Area review/ }).first().click();
  const text = card.locator(".text");
  await expect(text).toContainText(path);
  await expect(card.getByRole("table")).toHaveCount(0);
  await expect(card.locator("[data-last-run]")).toContainText("and started");
  const [region, box, words] = await Promise.all([duties.boundingBox(), card.boundingBox(), text.boundingBox()]);
  expect(box!.x + box!.width).toBeLessThanOrEqual(region!.x + region!.width + 1);
  expect(words!.x + words!.width).toBeLessThanOrEqual(region!.x + region!.width + 1);
  expect(await text.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("a long text opens folded to 4 lines, and Show more opens it whole", async ({ page }) => {
  const long: DutyRow = { ...SNAPPY, duty: { ...SNAPPY.duty, text: "The relay answers every probe in time. ".repeat(40) } };
  const duties = await open(page, [long]);
  await duties.getByRole("button", { name: /sw factory stays snappy/ }).first().click();
  const text = duties.locator(".text");
  const folded = (await text.boundingBox())!.height;
  await duties.getByRole("button", { name: "Show more" }).click();
  expect((await text.boundingBox())!.height).toBeGreaterThan(folded * 2);
  await expect(duties.getByRole("button", { name: "Show less" })).toBeVisible();
});

test("Edit sends the whole duty with its id, so a rename keeps the duty, and a new duty with no time picked sends no schedule", async ({ page }) => {
  const bridged: DutyRow = { ...SNAPPY, duty: { ...SNAPPY.duty, firingCall: "node scripts/fault.mjs <key>" } };
  const sent: unknown[] = [];
  const duties = await open(page, [bridged]);
  await page.route(/\/api\/(agents|threads)\/[^/]+\/duties\?view=card$/, route => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { duty: { id?: string; name: string; text: string } };
    sent.push(body);
    const row = body.duty.id ? { ...bridged, duty: { ...bridged.duty, ...body.duty } } : { ...NEW, duty: { ...NEW.duty, ...body.duty, id: "d6" } };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ duties: [row], result: body.duty.id ? "updated d2" : "added d6" }) });
  });
  await duties.getByRole("button", { name: "More actions for sw factory stays snappy" }).click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  const edit = page.getByRole("dialog", { name: "Edit sw factory stays snappy" });
  await expect(edit.getByLabel("Helper")).toHaveValue(SNAPPY.duty.helper!);
  await expect(edit.getByRole("button", { name: "Save" })).toBeDisabled();
  await edit.getByLabel("Name").fill("sw factory answers fast");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(edit).toBeHidden();
  await expect(duties).toContainText("sw factory answers fast");
  expect(sent[0]).toEqual({ action: "set", duty: { id: "d2", name: "sw factory answers fast", text: SNAPPY.duty.text, schedule: { kind: "daily", at: "06:30" }, helper: SNAPPY.duty.helper, firingCall: "node scripts/fault.mjs <key>" } });

  await duties.getByRole("button", { name: "Add duty" }).click();
  const fresh = page.getByRole("dialog", { name: "New duty" });
  await fresh.getByLabel("Name").fill("Channels answer");
  await fresh.getByLabel("Text").fill("every channel answers within 5 minutes");
  await fresh.getByRole("button", { name: "Add duty" }).click();
  await expect(fresh).toBeHidden();
  await expect(duties).toContainText("Channels answer");
  expect(sent[1]).toEqual({ action: "set", duty: { name: "Channels answer", text: "every channel answers within 5 minutes" } });
});
