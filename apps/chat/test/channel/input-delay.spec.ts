/**
 * The owner's own typing and scrolling delay (web input-delay.ts): after 50 keys in the composer and a scroll of the message list, the page
 * posts one minute to POST /api/timings, which the server takes into the request log, and posts nothing for a minute with no input. The
 * minute is 15 s here (`__inputDelayMinuteMs`). It runs in the box's Chrome and in Playwright's WebKit with `__TAURI_INTERNALS__` set, as the
 * Mac app's page has it. WebKit needs libraries the box lacks, so it runs in Playwright's image as a run-server on 127.0.0.1:
 *   docker run -d --rm --name p495-his-pw --network host --init --ipc=host mcr.microsoft.com/playwright:v1.64.1-noble \
 *     sh -c 'cd /tmp && npx -y playwright@1.64.1 run-server --port 39497 --host 127.0.0.1'
 * and INPUT_DELAY_WEBKIT_WS=ws://127.0.0.1:39497/ names it; without it the WebKit case is skipped.
 */
import { expect, test, webkit, type APIRequestContext, type Browser, type Page } from "@playwright/test";

const MINUTE_MS = 15_000;
const KEYS = 50;

type Pair = [number, number];
type Split = { keys: number; none: number; ms?: Pair; wait?: Pair; handlers?: Pair; toFrame?: Pair; types: Record<string, number> };
type Minute = {
  id: string; keyMs: number[]; frames: number; slowFrames: number; slowMs: number; frameMax: number; gaps: number; gapMax: number; ageH: number; room: string; page: string; engine: string;
  tauri: boolean; form: string; keySplit?: Split; cmdkSplit?: Split; ctlSplit?: Split; frameMs?: number;
};
type Post = { input: Minute[]; at: number };

test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);

let room = "";
test.beforeAll(async ({ request }) => {
  room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `input-delay-${Date.now()}`, members: [] } })).json()) as { id: string }).id;
  for (let n = 0; n < 60; n++) {
    const answer = await request.post(`/api/c/${room}/send`, { data: { text: `post ${n}\n\nline two of post ${n}\n\nline three`, requestId: crypto.randomUUID() } });
    expect(answer.ok()).toBe(true);
  }
});

/** Every POST /api/timings of the page that carried `input`. Playwright gets no body of a keepalive fetch's answer, so the spec asks the server apart. */
function watchPosts(page: Page): Post[] {
  const posts: Post[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/api/timings")) return;
    const body = request.postDataJSON() as { input?: Minute[] } | null;
    if (body?.input) posts.push({ input: body.input, at: Date.now() });
  });
  return posts;
}

async function typeAndScroll(page: Page): Promise<void> {
  const box = page.getByTestId("composer-input").first();
  await box.click();
  await page.keyboard.type("x".repeat(KEYS), { delay: 25 });
  await page.getByTestId("timeline").first().hover();
  for (let n = 0; n < 20; n++) {
    await page.mouse.wheel(0, -150);
    await page.waitForTimeout(30);
  }
}

/** The ms a keydown costs the page with the measuring on: one on a composer-input it watches less one on an element it ignores, the median of 7 rounds. */
async function costPerKey(page: Page): Promise<number> {
  return page.evaluate(() => {
    const run = (testid: string) => {
      const el = document.createElement("div");
      if (testid) el.dataset.testid = testid;
      document.body.append(el);
      const started = performance.now();
      for (let n = 0; n < 5000; n++) el.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true }));
      const ms = performance.now() - started;
      el.remove();
      return ms;
    };
    const diffs = Array.from({ length: 7 }, () => (run("composer-input") - run("")) / 5000).sort((a, b) => a - b);
    return diffs[3]!;
  });
}

async function measure(browser: Browser, baseURL: string, request: APIRequestContext, tauri: boolean, engine: string): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(({ minute, tauri }) => {
    Object.assign(window, { __inputDelayMinuteMs: minute });
    if (tauri) Object.assign(window, { __TAURI_INTERNALS__: {} });
  }, { minute: MINUTE_MS, tauri });
  const page = await context.newPage();
  const posts = watchPosts(page);
  await page.goto(`${baseURL}/#/c/${room}`);
  await page.getByTestId("composer-input").first().waitFor();
  await page.getByTestId("timeline").first().waitFor();
  const eventTiming = await page.evaluate(() => (PerformanceObserver.supportedEntryTypes ?? []).includes("event"));
  await typeAndScroll(page);
  await expect.poll(() => posts.length, { timeout: MINUTE_MS + 15_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(MINUTE_MS + 2000);
  expect(posts.length, "one post for the one minute with input").toBe(1);
  const [post] = posts;
  expect(post!.input.length, "one line a minute, none per key").toBe(1);
  const line = post!.input[0]!;
  expect(await (await request.post("/api/timings", { data: { input: [line] } })).json(), "the server took the minute into the request log").toEqual({ taken: 0, again: 1 });
  console.log(`${engine}: ${JSON.stringify({ ...line, keyMs: undefined, keyP50: [...line.keyMs].sort((a, b) => a - b)[Math.floor(line.keyMs.length / 2)], keyMax: Math.max(...line.keyMs) })} eventTiming=${eventTiming}`);
  expect(line.keyMs.length).toBe(KEYS);
  for (const ms of line.keyMs) expect(ms >= 0 && ms < 2000, `a key of ${ms} ms`).toBe(true);
  expect(line.frames).toBeGreaterThan(5);
  expect(line.slowFrames).toBeLessThanOrEqual(line.frames);
  expect(line.frameMax).toBeGreaterThan(0);
  expect(line.ageH).toBeGreaterThanOrEqual(0);
  expect(line.ageH).toBeLessThan(0.1);
  expect(line).toMatchObject({ room: "channel", page: "visible", engine, tauri, form: eventTiming ? "event" : "raf" });
  const cost = await costPerKey(page);
  console.log(`${engine}: measuring cost ${cost.toFixed(4)} ms a key`);
  expect(cost).toBeLessThan(0.1);
  await context.close();
}

test("one minute of typing and scrolling reaches the request log as one line in Chrome", async ({ browser, baseURL, request }) => {
  await measure(browser, baseURL!, request, false, "chromium");
});

/** A keydown listener of the page that runs this many ms, so every key gets an Event Timing entry and its handlers part is known. */
const SLOW_KEY_MS = 20;

test("in Chrome a minute splits each key's Event Timing entries for the composer and for the ⌘K box, with the entry types and the frame time", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(({ minute, slow }) => {
    Object.assign(window, { __inputDelayMinuteMs: minute });
    addEventListener("keydown", () => {
      const until = performance.now() + slow;
      while (performance.now() < until);
    }, { capture: true });
  }, { minute: MINUTE_MS, slow: SLOW_KEY_MS });
  const page = await context.newPage();
  const posts = watchPosts(page);
  await page.goto(`${baseURL}/#/c/${room}`);
  const box = page.getByTestId("composer-input").first();
  await box.click();
  await page.keyboard.type("y".repeat(20), { delay: 40 });
  await page.keyboard.press("Control+k");
  const field = page.locator("[data-search-palette]").getByRole("combobox");
  await field.waitFor();
  await field.click();
  await page.keyboard.type("posts", { delay: 60 });
  await page.keyboard.type("tw", { delay: 60 });
  await expect.poll(() => posts.length, { timeout: MINUTE_MS + 15_000 }).toBeGreaterThan(0);
  const line = posts[0]!.input[0]!;
  console.log(`chromium split: ${JSON.stringify({ keySplit: line.keySplit, cmdkSplit: line.cmdkSplit, frameMs: line.frameMs, keys: line.keyMs.length })}`);
  // The composer took 20 keys and the Control and k that opened the ⌘K box, and the box the other 7.
  expect(line.keyMs.length, "only the composer's keys count in keyMs").toBe(22);
  const check = (split: Split | undefined, keys: number) => {
    expect(split).toBeDefined();
    expect(split!.keys).toBe(keys);
    expect(split!.none, "a key whose handlers ran 20 ms always has an entry").toBe(0);
    expect(Object.values(split!.types).reduce((a, b) => a + b, 0)).toBe(keys);
    for (const type of Object.keys(split!.types)) expect(["keydown", "keypress", "beforeinput", "input"]).toContain(type);
    expect(split!.handlers![0]).toBeGreaterThanOrEqual(SLOW_KEY_MS);
    for (const part of [split!.ms!, split!.wait!, split!.handlers!, split!.toFrame!]) expect(part[0] <= part[1] && part.every(Number.isInteger)).toBe(true);
    expect(split!.ms![1]).toBeGreaterThanOrEqual(split!.handlers![1]);
  };
  check(line.keySplit, 22);
  check(line.cmdkSplit, 7);
  expect(line.ctlSplit, "no other search field took a key").toBeUndefined();
  expect(line.frameMs, "the display's frame time").toBeGreaterThan(3);
  expect(line.frameMs).toBeLessThan(60);
  await context.close();
});

test("one minute of typing and scrolling reaches the request log as one line in WebKit as the Mac app", async ({ baseURL, request }) => {
  const ws = process.env.INPUT_DELAY_WEBKIT_WS;
  test.skip(!ws, "INPUT_DELAY_WEBKIT_WS names no WebKit run-server");
  const browser = await webkit.connect(ws!);
  try {
    await measure(browser, baseURL!, request, true, "webkit");
  } finally {
    await browser.close();
  }
});
