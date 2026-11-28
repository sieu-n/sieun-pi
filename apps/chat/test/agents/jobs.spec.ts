import { expect, test, type Page } from "@playwright/test";
import { agentPage, jobsOf, uniqueName, type JobRow } from "./helpers.ts";

/**
 * An agent's Jobs tab: Active, Finished and Archived filters, a name search kept in the URL, and Archive on a finished job's row with an
 * Undo in its toast. It runs on the fixture's AI harness VP, whose thread holds jobs inside it, and puts each job it archives back.
 * The list opens on the first screen its agent's config carries and reads every row once, which a test agent with 25 jobs shows.
 */
test.describe.configure({ retries: 1 });

type Job = { id: string; name: string; status: string; archived: boolean };
const AGENT = "ag_ai-harness-developer-environment-vp";
const jobsTab = (page: Page) => agentPage(page).getByTestId("agent-jobs");
const row = (page: Page, job: Pick<Job, "id">) => jobsTab(page).locator(`li[data-job-id="${job.id}"]`);

test("the Jobs tab filters by state, searches by name, and archives a finished job with Undo", async ({ page, request }) => {
  const live = (await jobsOf(request, AGENT)).filter((job) => !job.archived);
  const active = live.filter((job) => job.status === "working" || job.status === "sleeping");
  const finished = live.filter((job) => job.status === "idle" || job.status === "failed");
  test.skip(!active.length || !finished.length, "the fixture agent needs a running and a finished job");

  await page.goto(`/#/agents/${AGENT}?section=threads`);
  await expect(jobsTab(page)).toHaveAttribute("data-filter", "active");
  await expect(jobsTab(page).locator("li[data-job-id]")).toHaveCount(active.length);
  await expect(jobsTab(page).getByRole("tab", { name: /Finished/ })).toContainText(String(finished.length));

  await jobsTab(page).getByRole("tab", { name: /Finished/ }).click();
  await expect(page).toHaveURL(/jobs=finished/);
  await expect(jobsTab(page).locator("li[data-job-id]")).toHaveCount(finished.length);

  const job = finished[0]!;
  const word = job.name.split(/\s+/).find((w) => w.length > 3) ?? job.name;
  await jobsTab(page).getByRole("searchbox", { name: "Search jobs" }).fill(word);
  await expect(page).toHaveURL(/jobq=/);
  await expect(row(page, job)).toBeVisible();
  const hits = finished.filter((j) => j.name.toLowerCase().includes(word.toLowerCase()));
  await expect(jobsTab(page).locator("li[data-job-id]")).toHaveCount(hits.length);

  await row(page, job).hover();
  await row(page, job).getByRole("button", { name: `Archive ${job.name}` }).click();
  await expect(row(page, job)).toHaveCount(0);
  await expect(page.getByText(`Archived ${job.name}`)).toBeVisible();
  await jobsTab(page).getByRole("tab", { name: /Archived/ }).click();
  await expect(row(page, job)).toBeVisible();
  await expect(row(page, job)).toHaveAttribute("data-archived", "true");

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, job)).toHaveCount(0);
  await jobsTab(page).getByRole("tab", { name: /Finished/ }).click();
  await expect(row(page, job)).toBeVisible();

  await row(page, job).hover();
  await row(page, job).getByRole("button", { name: `Actions for ${job.name}` }).click();
  await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(["Open job", "Open conversation", "Archive"]);
  await page.keyboard.press("Escape");

  await jobsTab(page).getByRole("searchbox", { name: "Search jobs" }).fill("zz no job has this name");
  await expect(jobsTab(page).getByText(/No finished job matches/)).toBeVisible();
  await jobsTab(page).getByRole("button", { name: "Clear search" }).click();
  await expect(jobsTab(page).locator("li[data-job-id]")).toHaveCount(finished.length);

  expect((await jobsOf(request, AGENT)).find((j) => j.id === job.id)?.archived).toBe(false);
});

test("a long Jobs list opens on the config's first screen, then counts, searches and lists every job from rows it reads once", async ({ page, request }) => {
  const made = (await (await request.post("/api/agents", { data: { name: uniqueName("jobs agent"), test: true } })).json()) as { id: string };
  try {
    for (let i = 0; i < 25; i++) expect((await request.post("/api/agents", { data: { kind: "job", parent: made.id, name: `sweep ${i}` } })).ok()).toBe(true);
    const all = await jobsOf(request, made.id);
    expect(all).toHaveLength(25);
    const config = (await (await request.get(`/api/agents/${made.id}/config`)).json()) as { swarm: { jobs: { counts: Record<string, number>; shown: JobRow[] } } };
    expect(config.swarm.jobs.counts).toEqual({ active: 0, finished: 25, archived: 0 });
    expect(config.swarm.jobs.shown.map((job) => job.id)).toEqual(all.slice(0, 10).map((job) => job.id));

    // The rows wait here, so the list shows what the config alone gives it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    await page.route(`**/api/agents/${made.id}/jobs`, async (route) => {
      reads += 1;
      if (reads === 1) await held;
      await route.continue();
    });
    await page.goto(`/#/agents/${made.id}?section=threads`);
    const jobs = jobsTab(page);
    const rows = jobs.locator("li[data-job-id]");
    const ids = () => rows.evaluateAll((items) => items.map((item) => item.getAttribute("data-job-id")));
    await expect(jobs).toHaveAttribute("data-filter", "finished");
    await expect(rows).toHaveCount(10);
    expect(await ids()).toEqual(all.slice(0, 10).map((job) => job.id));
    await expect(jobs.getByRole("tab", { name: /Finished/ })).toContainText("25");
    await expect(jobs.getByTestId("jobs-show-all")).toHaveText("Show all 25 jobs");
    await jobs.getByRole("searchbox", { name: "Search jobs" }).fill("sweep 1");
    await expect(jobs.getByText("Reading its jobs…")).toBeVisible();

    // With the rows, the search counts and lists its hits among every job: sweep 1 and sweep 10 to 19.
    release();
    const hits = all.filter((job) => job.name.includes("sweep 1"));
    expect(hits).toHaveLength(11);
    await expect(jobs.getByRole("tab", { name: /Finished/ })).toContainText("11");
    await expect(rows).toHaveCount(10);
    await jobs.getByTestId("jobs-show-all").click();
    await expect(rows).toHaveCount(11);
    expect(await ids()).toEqual(hits.map((job) => job.id));
    await jobs.getByRole("searchbox", { name: "Search jobs" }).fill("");
    await expect(rows).toHaveCount(10);
    await jobs.getByTestId("jobs-show-all").click();
    await expect(rows).toHaveCount(25);
    expect(await ids()).toEqual(all.map((job) => job.id));
    await expect(jobs.getByTestId("jobs-show-all")).toHaveText("Show fewer");

    // Another tab and back draws the kept rows and reads none, since the config names the tag they carry.
    await agentPage(page).getByRole("tab", { name: /^Brief/ }).click();
    await agentPage(page).getByRole("tab", { name: /^Threads/ }).click();
    await expect(rows).toHaveCount(10);
    await expect(jobs.getByRole("tab", { name: /Finished/ })).toContainText("25");
    expect(reads).toBe(1);

    // An archive changes the list, so the config names a new tag and the rows are read again.
    const job = all[0]!;
    await row(page, job).hover();
    await row(page, job).getByRole("button", { name: `Archive ${job.name}` }).click();
    await expect(jobs.getByRole("tab", { name: /Archived/ })).toContainText("1");
    await expect(jobs.getByRole("tab", { name: /Finished/ })).toContainText("24");
    await expect.poll(() => reads).toBe(2);
    await expect(row(page, job)).toHaveCount(0);
  } finally {
    await request.patch(`/api/c/${encodeURIComponent(made.id)}`, { data: { archived: true } });
  }
});
