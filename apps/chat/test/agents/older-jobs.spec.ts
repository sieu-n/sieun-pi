import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { agentPage, archiveAgent, card, openAgents, sidebarRow, uniqueName, type Agent } from "./helpers.ts";
import { fakeLive } from "../fake-live.ts";

/**
 * A hello lists every run that is not idle and each idle job changed in the last 72 h (server/hello-lists.ts `helloJobs`): on 12-04 the
 * live list held 10,225 jobs in 6.4 MB of JSON, and 5,158 of them had not changed in 3 days. Nothing the owner sees may change with it.
 * The proxy here leaves jobs out of the page's hello as the window does for one older than 72 h, since a fixture's jobs are all new.
 * An agent's card reads its job total from the agent's `jobCount` and its working jobs from the list, which a job that runs comes back to
 * by its `job` event. A view that names a job the hello left out reads it from the server: the job thread's pane, the agent page a job id
 * opens, a post's job-name link and the job pane that link opens.
 */
// Chrome drops in-flight loads with ERR_NETWORK_CHANGED when the box's interfaces change, so one rerun covers that.
test.describe.configure({ retries: 1 });

/** Which jobs the page's socket leaves out: every job with this status, or the one with this id. */
type Out = { status?: string; id?: string };

/** Leaves the jobs `out` picks out of each hello, `lists` and `buckets` answer and `list_part`, in the page (test/fake-live.ts). */
async function leaveOut(page: Page, out: Out): Promise<void> {
  await fakeLive(page, {
    whole: true,
    arg: out,
    fromServer: (text, _socket, out) => {
      const type = /^\{"type":"([a-z_]+)"/.exec(text)?.[1];
      if (type !== "hello" && type !== "lists" && type !== "list_part" && type !== "buckets") return text;
      const event = JSON.parse(text) as { jobs?: { id: string; status?: string }[] };
      if (!event.jobs) return text;
      const left = (job: { id: string; status?: string }) => (out.status !== undefined && job.status === out.status) || job.id === out.id;
      return JSON.stringify({ ...event, jobs: event.jobs.filter((job) => !left(job)) });
    },
  });
}

async function made(request: APIRequestContext, data: Record<string, unknown>): Promise<Agent & { room: string }> {
  const response = await request.post("/api/agents", { data });
  expect(response.ok(), `POST /api/agents ${JSON.stringify(data)}: ${response.status()}`).toBe(true);
  return (await response.json()) as Agent & { room: string };
}

const send = (request: APIRequestContext, conversation: string, text: string) =>
  request.post(`/api/c/${encodeURIComponent(conversation)}/send`, { data: { text, requestId: crypto.randomUUID() } });

test("an agent's card counts the jobs its hello left out, and a left-out job that runs comes back into the list by its job event", async ({ page, request }) => {
  test.setTimeout(120_000);
  const agent = await made(request, { kind: "chat", name: uniqueName("older jobs card") });
  try {
    const older = await made(request, { kind: "job", parent: agent.id, name: uniqueName("older job") });
    await leaveOut(page, { status: "idle" });
    await openAgents(page);
    const line = card(page, agent).locator("[data-jobs]");
    await expect(line).toHaveText("1 job", { timeout: 20_000 });

    // The job runs: its `job` event puts it in the page's list, whose working jobs the card counts.
    expect((await send(request, older.id, "a slow answer, please")).ok()).toBe(true);
    await expect(line).toHaveText("1 job, 1 working", { timeout: 20_000 });
    await request.post(`/api/c/${encodeURIComponent(older.id)}/abort`);
    await expect(line).toHaveText("1 job", { timeout: 20_000 });

    // A job added and one archived move the count by the agent's own `agent` event.
    const added = await made(request, { kind: "job", parent: agent.id, name: uniqueName("added job") });
    await expect(line).toHaveText("2 jobs", { timeout: 20_000 });
    await request.patch(`/api/c/${encodeURIComponent(added.id)}`, { data: { archived: true } });
    await expect(line).toHaveText("1 job", { timeout: 20_000 });
  } finally {
    await archiveAgent(request, agent.id);
  }
});

test("a job the hello left out draws in its thread pane, on the agent page its id opens, as a post's job-name link and in the pane that link opens", async ({ page, request }) => {
  test.setTimeout(120_000);
  const agent = await made(request, { kind: "chat", name: uniqueName("older jobs views") });
  try {
    const older = await made(request, { kind: "job", parent: agent.id, name: uniqueName("older job") });
    expect((await send(request, agent.room, `the report is in \`${older.name}\``)).ok()).toBe(true);
    await leaveOut(page, { id: older.id });

    await page.goto(`/#/c/${agent.room}?thread=${encodeURIComponent(older.id)}`);
    await expect(page.locator("h2", { hasText: older.name })).toBeVisible({ timeout: 20_000 });

    const link = page.locator(`[data-target="job:${older.name}"]`).first();
    await expect(link).toBeVisible({ timeout: 20_000 });
    await link.click();
    const viewer = page.getByTestId("artifact-viewer");
    await expect(viewer).toHaveAttribute("data-view", "thread");
    await expect(page.getByRole("dialog").getByText(older.name, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("dialog").getByText(`Job thread of ${agent.name}`)).toBeVisible();

    await page.goto(`/#/agents/${encodeURIComponent(older.id)}`);
    await expect(agentPage(page)).toHaveAttribute("data-agent-id", older.id, { timeout: 20_000 });
    await expect(sidebarRow(page, agent)).toHaveAttribute("aria-current", "page");
  } finally {
    await archiveAgent(request, agent.id);
  }
});
