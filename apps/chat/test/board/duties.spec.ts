import { HARNESS, HARNESS_AGENT, expect, resetFixture, test } from "./helpers";

/**
 * A duty is edited, renamed, removed with Undo and added from the board's Duties card, and the agent page runs the same list. The card's
 * own states are in duty-card.spec.ts.
 * Run: cd apps/chat && CHAT_SERVER_URL=http://127.0.0.1:5944 CHAT_WEB_PORT=5945 npx playwright test test/board/duties.spec.ts
 */
test.describe.configure({ mode: "serial" });
/** The fixture's duty job of Relay uptime (server/fixture/seed.ts ids.uptimeDuty). */
const UPTIME_DUTY = "0f1e0000-0000-4000-8000-000000000007";
test.beforeEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });

const dutiesOf = async (request: import("@playwright/test").APIRequestContext, chatServer: string) =>
  (await (await request.get(`${chatServer}/api/agents/${HARNESS_AGENT}/duties`)).json()).duties as { duty: { id: string; name: string; text: string; schedule: unknown; helper?: string } }[];
const set = (request: import("@playwright/test").APIRequestContext, chatServer: string, duty: unknown) =>
  request.post(`${chatServer}/api/agents/${HARNESS_AGENT}/duties`, { data: { action: "set", duty } });

test("a duty's name, text and schedule change from Edit, and the server keeps them", async ({ page, request, chatServer }) => {
  const before = (await dutiesOf(request, chatServer)).find(row => row.duty.id === "d1")!.duty;
  await page.goto(`/#/board/${HARNESS}`);
  const duties = page.getByRole("region", { name: "Duties" });
  await expect(duties).toContainText("Daily at 07:40", { timeout: 30_000 });
  await duties.getByRole("button", { name: "More actions for Relay uptime" }).click();
  await page.getByRole("menuitem", { name: "Edit…" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Relay uptime" });
  await dialog.getByLabel("Name").fill("Relay stays up");
  await dialog.getByLabel("Text").fill("The canary relay answers every 30 s.");
  await dialog.getByLabel("Repeat").selectOption("every");
  await dialog.getByLabel("Minutes between runs").fill("30");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(duties).toContainText("Relay stays up");
  await expect(duties).toContainText("Every 30 min");
  const d1 = (await dutiesOf(request, chatServer)).find(row => row.duty.id === "d1")!.duty;
  expect(d1).toMatchObject({ name: "Relay stays up", text: "The canary relay answers every 30 s.", schedule: { kind: "every", minutes: 30 }, helper: before.helper });
  await set(request, chatServer, { id: "d1", name: before.name, text: before.text, schedule: before.schedule, helper: before.helper });
});

test("the open card's schedule editor saves a new schedule", async ({ page, request, chatServer }) => {
  await page.goto(`/#/board/${HARNESS}`);
  const duties = page.getByRole("region", { name: "Duties" });
  await duties.getByRole("button", { name: /Relay uptime/ }).first().click();
  const card = duties.locator('li.duty[data-board-id="d1"]');
  await expect(card.getByRole("button", { name: "Save schedule" })).toHaveCount(0);
  await card.getByLabel("Time of day").fill("08:05");
  await card.getByRole("button", { name: "Save schedule" }).click();
  await expect(card).toContainText("Daily at 08:05");
  await expect(card.getByRole("button", { name: "Save schedule" })).toHaveCount(0);
  expect((await dutiesOf(request, chatServer)).find(row => row.duty.id === "d1")!.duty.schedule).toEqual({ kind: "daily", at: "08:05" });
  await request.post(`${chatServer}/api/agents/${HARNESS_AGENT}/duties`, { data: { action: "schedule", duty: "d1", schedule: { kind: "daily", at: "07:40" } } });
});

test("Remove hides a duty with Undo, Undo brings it back, and a remove left alone deletes it on the server", async ({ page, request, chatServer }) => {
  const probe = { name: "Probe check", text: "The probe answers." };
  // A removed duty's id is never given again (boards.ts `dutyIdFloor`), so a second run of this test on the worker's server adds d4, not d3.
  const added = await (await set(request, chatServer, probe)).json() as { result: string };
  expect(added.result).toMatch(/^added d\d+$/);
  const id = added.result.replace(/^added /, "");
  // The page's clock runs the Undo wait, so the 6 s window costs no real time and a slow box cannot run the test past its budget.
  await page.clock.install();
  await page.goto(`/#/board/${HARNESS}`);
  const duties = page.getByRole("region", { name: "Duties" });
  await duties.getByRole("button", { name: "More actions for Probe check" }).click();
  await page.getByRole("menuitem", { name: "Remove duty" }).click();
  await expect(duties).not.toContainText("Probe check");
  await page.getByRole("region", { name: "Notifications" }).getByRole("button", { name: "Undo" }).click();
  await expect(duties).toContainText("Probe check");
  await page.clock.runFor(6500);
  expect((await dutiesOf(request, chatServer)).map(row => row.duty.id)).toEqual(["d1", "d2", id]);

  await duties.getByRole("button", { name: "More actions for Probe check" }).click();
  await page.getByRole("menuitem", { name: "Remove duty" }).click();
  await expect(duties).not.toContainText("Probe check");
  await page.clock.runFor(6500);
  await expect.poll(async () => (await dutiesOf(request, chatServer)).map(row => row.duty.id), { timeout: 10_000 }).toEqual(["d1", "d2"]);
  await expect(duties).not.toContainText("Probe check");
});

test("an open duty shows the lights of its newest run with a bar for each of its runs", async ({ page, request, chatServer }) => {
  const d1 = ((await (await request.get(`${chatServer}/api/agents/${HARNESS_AGENT}/duties`)).json()).duties as { duty: { id: string }; runs: { lights: { label: string }[] }[] }[]).find(row => row.duty.id === "d1")!;
  await page.goto(`/#/board/${HARNESS}`);
  const duties = page.getByRole("region", { name: "Duties" });
  await duties.getByRole("button", { name: /Relay uptime/ }).first().click();
  const table = duties.getByRole("table");
  await expect(table.getByRole("rowheader")).toHaveText(d1.runs[0]!.lights.map(light => light.label));
  await expect(table.getByRole("row").nth(1).locator(".bar")).toHaveCount(d1.runs.length);
  await expect(duties.locator("[data-last-run]")).toContainText("Ran at");
});

test("Add duty saves a new duty with its name, text and schedule", async ({ page, request, chatServer }) => {
  await page.goto(`/#/board/${HARNESS}`);
  const duties = page.getByRole("region", { name: "Duties" });
  await duties.getByRole("button", { name: "Add duty" }).click();
  const dialog = page.getByRole("dialog", { name: "New duty" });
  await expect(dialog.getByRole("button", { name: "Add duty" })).toBeDisabled();
  await dialog.getByLabel("Name").fill("Channels answer");
  await dialog.getByLabel("Text").fill("every channel answers within 5 minutes");
  await dialog.getByLabel("Repeat").selectOption("daily");
  await dialog.getByLabel("Time of day").fill("08:15");
  await dialog.getByRole("button", { name: "Add duty" }).click();
  await expect(dialog).toBeHidden();
  const card = duties.locator("li.duty", { hasText: "Channels answer" });
  await expect(card).toContainText("no run yet");
  await expect(card).toContainText("Daily at 08:15");
  const added = (await dutiesOf(request, chatServer)).find(row => row.duty.name === "Channels answer")!.duty;
  expect(added).toMatchObject({ text: "every channel answers within 5 minutes", schedule: { kind: "daily", at: "08:15" } });
  expect(added.helper).toBeUndefined();
  await request.post(`${chatServer}/api/agents/${HARNESS_AGENT}/duties`, { data: { action: "remove", duty: added.id } });
});

test("the agent page's Duties section runs, pauses and edits the same list", async ({ page }) => {
  await page.goto(`/#/agents/${HARNESS_AGENT}?section=duties`);
  const duties = page.getByRole("region", { name: "Duties" });
  await expect(duties.getByRole("button", { name: "Run Relay uptime now" })).toBeVisible();
  await duties.getByRole("switch", { name: "Relay uptime on" }).click();
  await expect(duties.getByRole("switch", { name: "Relay uptime on" })).not.toBeChecked();
  await expect(duties.getByRole("button", { name: "Add duty" })).toBeVisible();
});

test("the agent page's Duties tab sets the check-in with the board's control and says when it last ran", async ({ page, request, chatServer }) => {
  await page.goto(`/#/agents/${HARNESS_AGENT}?section=duties`);
  const checkIn = page.getByRole("region", { name: "Check-in" });
  await expect(checkIn.locator("[data-checkin-last]")).toContainText("Last ran at");
  await checkIn.getByRole("button", { name: "Check-in settings" }).click();
  await page.getByRole("menuitemradio", { name: "30m" }).click();
  const setting = async () => { const view = await (await request.get(`${chatServer}/api/agents/${HARNESS_AGENT}/check-in`)).json(); return view.planEveryMs ?? view.everyMs; };
  await expect.poll(setting).toBe(30 * 60_000);
});

test("a job's Duties tab links the agent its duties belong to", async ({ page }) => {
  await page.goto(`/#/agents/${UPTIME_DUTY}?section=duties`);
  const owner = page.getByTestId("duties-owner");
  await expect(owner).toContainText("This job has no duties of its own.");
  await expect(owner).toContainText("It is a run of the duty Relay uptime (d1).");
  await owner.getByRole("link", { name: "AI harness developer environment VP" }).click();
  await expect(page).toHaveURL(new RegExp(`#/agents/${HARNESS_AGENT}\\?section=duties$`));
  await expect(page.getByRole("region", { name: "Duties" }).getByRole("button", { name: "Run Relay uptime now" })).toBeVisible();
});
