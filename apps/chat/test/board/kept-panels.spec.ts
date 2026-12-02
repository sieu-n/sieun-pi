import { timingLines } from "../channel/helpers";
import { HARNESS_AGENT, expect, resetFixture, test } from "./helpers";

/**
 * The owner reads :5184 from Korea. In the 24 h to 11-20 09:03 KST his board and duties calls took 203 and 213 ms at p50 and up to 1,040
 * and 947 ms, and each panel stayed empty for that long on every open. The page now reads an agent's board, duties, check-in and jobs
 * ahead, and its configuration while the Agents grid shows. These specs hold every later read of them, so only the page's kept answers
 * can fill the screen.
 */
const AGENT = `/api/agents/${HARNESS_AGENT}`;
const panelReads = ["board", "duties", "check-in", "agents", "config"].map((name) => `${AGENT}/${name}`);
const held = /\/api\/(agents|threads)\/[^/]+\/(board|duties|check-in|agents|config|for-me)(\?.*)?$/;
/** The reads the socket keeps current with its board and duties events, whose open reads nothing while it stays open. */
const live = ["board", "duties"].map((name) => `${AGENT}/${name}`);
const settle = (page: import("@playwright/test").Page) => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
/**
 * The answers the page's reads over the live socket got, by path, as JSON text: a board or duties read ahead goes there while a socket is
 * open (kept.svelte.ts), so his calls on WebKit's one HTTP connection wait behind no big answer.
 */
function socketAnswers(page: import("@playwright/test").Page): Map<string, string[]> {
  const paths = new Map<number, string>(), answers = new Map<string, string[]>();
  page.on("websocket", (ws) => {
    ws.on("framesent", ({ payload }) => {
      const command = JSON.parse(String(payload)) as { type: string; id: number; path: string };
      if (command.type === "read") paths.set(command.id, command.path);
    });
    ws.on("framereceived", ({ payload }) => {
      const text = String(payload);
      if (!text.startsWith('{"type":"answer"')) return;
      const answer = JSON.parse(text) as { id: number; value?: unknown; same?: true };
      const path = paths.get(answer.id);
      if (path) answers.set(path, [...(answers.get(path) ?? []), answer.same ? "same" : JSON.stringify(answer.value)]);
    });
  });
  return answers;
}
/** The answer of `path`'s first read, over HTTP or over the socket, whichever came. */
const firstAnswer = (page: import("@playwright/test").Page, socket: Map<string, string[]>, path: string): Promise<string> => Promise.race([
  page.waitForResponse((r) => new URL(r.url()).pathname === path, { timeout: 20_000 }).then((r) => r.text()).then((text) => JSON.stringify(JSON.parse(text))),
  expect.poll(() => socket.get(path)?.length ?? 0, { timeout: 20_000 }).toBeGreaterThan(0).then(() => socket.get(path)![0]!),
]);

// Other board specs on this worker's server answer t1 and pause duties, so each test starts from the seed.
test.beforeEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });

test("an agent's page and its board with duties and check-in show with no call in front of them", async ({ page }) => {
  const socket = socketAnswers(page);
  // The board and duties go ahead over the socket, or come kept current by its events with no read at all.
  const ahead = Promise.all(panelReads.filter((path) => !live.includes(path)).map((path) => firstAnswer(page, socket, path)));
  await page.goto("/#/agents");
  await ahead;
  await page.waitForLoadState("networkidle");
  // The answers are in; one more turn of the page's loop keeps them.
  await page.waitForTimeout(1_000);

  const asked: string[] = [];
  await page.route(held, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).pathname);
  });

  await page.locator(`[role="gridcell"][data-agent-id="${HARNESS_AGENT}"]`).click();
  await expect(page.getByTestId("agent-config").locator('[data-fact="host"]')).toBeVisible();

  await page.evaluate((hash) => { location.hash = hash; }, `#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "For you" })).toContainText("Pick the day for the production cutover.");
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime");
  await expect(page.getByRole("region", { name: "Check-in" })).toContainText("Check-in every");
  // Each open asked for a refresh, and the screen filled while those calls hung. The socket kept the board and duties current since their
  // reads ahead, so their opens asked for nothing.
  for (const path of panelReads) {
    if (live.includes(path)) expect(asked).not.toContain(path);
    else expect(asked).toContain(path);
  }
});

test("a panel read ahead and its unchanged refresh are logged as background", async ({ page }) => {
  // A beacon's body cannot be read here, so the last batch goes out as the fetch the page falls back to.
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  // The page posts a batch 10 s after its first line, so a slow load sends the reads ahead in an earlier batch than the refreshes.
  const samples: { p: string; bg?: string }[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/timings") samples.push(...timingLines<(typeof samples)[number]>(r.postDataJSON()));
  });
  const reads = panelReads.filter((path) => !path.endsWith("/config") && !live.includes(path));
  const socket = socketAnswers(page);
  const answer = (path: string) => page.waitForResponse((r) => new URL(r.url()).pathname === path, { timeout: 20_000 }).then((r) => r.text()).then((text) => JSON.stringify(JSON.parse(text)));
  const ahead = Promise.all(reads.map((path) => firstAnswer(page, socket, path)));
  await page.goto("/#/agents");
  const before = await ahead;
  await page.waitForLoadState("networkidle");
  await settle(page);
  const refreshed = Promise.all(reads.map(answer));
  await page.evaluate((hash) => { location.hash = hash; }, `#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "Check-in" })).toContainText("Check-in every");
  const after = await refreshed;
  await settle(page);

  // The page posts its last batch of waits as it goes away.
  const batch = page.waitForRequest((r) => r.url().endsWith("/api/timings"));
  await page.evaluate(() => dispatchEvent(new Event("pagehide")));
  await batch;
  // A turn an earlier spec on this server started, such as duties.spec's Add duty DM, may add a job between the two reads; such a refresh
  // is one he waited for. A job's time and activity line, which move while it runs (threads.ts jobTime), are no part of what the page keeps.
  const shown = (path: string, text: string) => path.endsWith("/agents")
    ? JSON.stringify((JSON.parse(text) as { agents: { sessionId?: string; name: string; job: string; steps: string[] }[] }).agents.map(({ sessionId, name, job, steps }) => JSON.stringify({ sessionId, name, job, steps })).sort())
    : text;
  reads.forEach((path, i) => {
    expect(samples.filter((s) => s.p === path).map((s) => s.bg ?? "waited"), path).toEqual(["ahead", shown(path, before[i]!) === shown(path, after[i]!) ? "shown" : "waited"]);
  });
  // The board and duties read ahead over the socket or over HTTP, and the socket kept them current, so his open waited on neither.
  for (const path of live) expect(samples.filter((s) => s.p === path).map((s) => s.bg ?? "waited"), path).not.toContain("waited");
});

test("a reload shows the board, its duties and check-in from the answers the last load kept, while their reads hang", async ({ page }) => {
  const board = `#/board/${HARNESS_AGENT}`;
  const socket = socketAnswers(page);
  const read = Promise.all(panelReads.filter((path) => !path.endsWith("/config")).map((path) => firstAnswer(page, socket, path)));
  await page.goto(`/${board}`);
  await read;
  await expect(page.getByRole("region", { name: "Check-in" })).toContainText("Check-in every");
  // The answers are in; one more turn of the page's loop writes them to IndexedDB.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

  const asked: string[] = [];
  await page.route(held, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    asked.push(new URL(route.request().url()).pathname);
  });
  const checked = socket.get(`${AGENT}/board?notes=open`)?.length ?? 0;
  await page.reload();
  await expect(page.getByRole("region", { name: "For you" })).toContainText("Pick the day for the production cutover.");
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime");
  await expect(page.getByRole("region", { name: "Check-in" })).toContainText("Check-in every");
  // The reload checks the kept board, over HTTP or over the socket with its tag.
  await expect.poll(() => asked.includes(`${AGENT}/board`) || (socket.get(`${AGENT}/board?notes=open`)?.length ?? 0) > checked).toBe(true);
});

test("a board the socket kept current opens again with no read of it or its duties, and shows a step added while it was closed", async ({ page, request, chatServer }) => {
  // On 11-28 each open of #sw-factory-build read agent factory's board (122 KB with br) and duties again, all unchanged, and his read mark
  // waited 1.5 to 1.9 s behind their bytes (~/work/p155-own-waits/summary.md).
  const read = Promise.all(live.map((path) => page.waitForResponse((r) => new URL(r.url()).pathname === path, { timeout: 20_000 })));
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await read;
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime");
  await page.evaluate(() => { location.hash = "#/agents"; });
  await expect(page.getByRole("region", { name: "Duties" })).toBeHidden();

  const asked: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "GET") asked.push(new URL(r.url()).pathname);
  });
  const step = "Move the night alerts to the pager channel.";
  expect((await request.post(`${chatServer}${AGENT}/board`, { data: { actor: "agent", ops: [{ op: "plan_add", text: step }] } })).ok()).toBe(true);
  await page.evaluate((hash) => { location.hash = hash; }, `#/board/${HARNESS_AGENT}`);
  await expect(page.getByText(step).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Duties" })).toContainText("Relay uptime");
  await page.waitForTimeout(500);
  expect(asked.filter((path) => live.includes(path))).toEqual([]);
});

test("with 18 agents, as on 11-29, every agent's board opens from the page's kept answers, also after a reload", async ({ page, request, chatServer }) => {
  // The page kept 100 answers and read 108 ahead, so it dropped the board panels it had read first, and in a walk of live :5184 on 11-29
  // 18 of 20 board opens waited on the network, 621 ms at p50 (~/work/d2-panels/summary.md).
  test.setTimeout(120_000);
  const made: { id: string; room: string }[] = [];
  for (let i = 0; i < 15; i++) {
    const response = await request.post(`${chatServer}/api/agents`, { data: { kind: "chat", name: `kept panels ${i} ${Date.now().toString(36)}` } });
    expect(response.ok()).toBe(true);
    made.push((await response.json()) as { id: string; room: string });
  }
  try {
    const panel = /\/api\/agents\/([^/]+)\/(board|duties|check-in|agents|config|for-me)$/;
    const answered = new Set<string>();
    page.on("response", (r) => {
      if (r.request().method() === "GET" && panel.test(new URL(r.url()).pathname)) answered.add(new URL(r.url()).pathname);
    });
    // Each board and its duties go ahead over the socket beside the panel's check-in and jobs, which go over HTTP.
    const ahead = made.flatMap(({ id }) => ["check-in", "agents", "config", "for-me"].map((name) => `/api/agents/${id}/${name}`));
    await page.goto("/#/agents");
    await expect.poll(() => ahead.filter((path) => !answered.has(path)), { timeout: 60_000 }).toEqual([]);
    // The answers are in; one more turn of the page's loop keeps them and writes them to IndexedDB.
    await page.waitForTimeout(1_000);

    const asked: string[] = [];
    await page.route(held, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      asked.push(new URL(route.request().url()).pathname);
    });
    const opens = async () => {
      for (const { id } of made) {
        await page.evaluate((hash) => { location.hash = hash; }, `#/board/${id}`);
        // A new agent's board is empty, and its check-in is daily until its plan has a step; with no answer the line reads every 2 hours.
        await expect(page.locator(`.board[data-chat="${id}"]`)).toContainText("No plan yet");
        await expect(page.getByRole("region", { name: "Check-in" })).toContainText("Check-in daily");
      }
    };
    await opens();
    // The socket kept each board and its duties current since their reads ahead, so no open asked for one.
    expect(asked.filter((path) => /\/(board|duties)$/.test(path))).toEqual([]);

    await page.reload();
    await opens();
  } finally {
    for (const { room } of made) await request.patch(`${chatServer}/api/c/${room}`, { data: { archived: true } });
  }
});

test("a jobs refresh that moved only a job's time, activity line or place in the list is logged as background", async ({ page }) => {
  // A job thread's time moves while it waits, and the board shows no job's time: in a walk of live :5184 on 11-29 such a refresh counted
  // as his wait on 7 of 10 opens of a kept board, 224 to 743 ms (~/work/d2-panels/summary.md).
  await page.addInitScript(() => {
    navigator.sendBeacon = () => false;
  });
  const samples: { p: string; bg?: string }[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/api/timings") samples.push(...timingLines<(typeof samples)[number]>(r.postDataJSON()));
  });
  const jobs = `${AGENT}/agents`;
  let reads = 0;
  await page.route((url) => url.pathname === jobs, async (route) => {
    const response = await route.fetch();
    const answer = (await response.json()) as { agents: Record<string, unknown>[] };
    reads += 1;
    const job = { key: "thread:waiting-job", sessionId: "waiting-job", name: "waiting job", job: "waiting job", sender: "waiting job", link: "root", state: "idle", steps: [] };
    // The server lists the jobs that worked last first, so the second read also brings them in another order.
    const agents = [...answer.agents, { ...job, activity: `turn ${reads}`, lastActivityAt: new Date(Date.now() + reads * 30_000).toISOString() }];
    await route.fulfill({ response, json: { agents: reads === 1 ? agents : agents.reverse() } });
  });
  await page.goto("/#/agents");
  await expect.poll(() => reads, { timeout: 20_000 }).toBe(1);
  await page.waitForLoadState("networkidle");
  await settle(page);
  await page.evaluate((hash) => { location.hash = hash; }, `#/board/${HARNESS_AGENT}`);
  await expect(page.getByRole("region", { name: "Check-in" })).toContainText("Check-in every");
  await expect.poll(() => reads).toBe(2);
  await settle(page);

  const batch = page.waitForRequest((r) => r.url().endsWith("/api/timings"));
  await page.evaluate(() => dispatchEvent(new Event("pagehide")));
  await batch;
  expect(samples.filter((s) => s.p === jobs).map((s) => s.bg ?? "waited")).toEqual(["ahead", "shown"]);
});
