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
type TextKind = { keys: number; ms: Pair; gap: Pair; late: number; first: number; k229?: number; later?: number };
type FrameSplit = { keys: number; toStart: Pair; render: Pair; present: Pair; loaf?: { keys: number; duration: number; render: number; style: number } };
type Minute = {
  id: string; keyMs: number[]; frames: number; slowFrames: number; slowMs: number; frameMax: number; gaps: number; gapMax: number; ageH: number; room: string; page: string; engine: string;
  tauri: boolean; form: string; keySplit?: Split; cmdkSplit?: Split; ctlSplit?: Split; frameMs?: number; textKeys?: { plain?: TextKind; ime?: TextKind };
  frameSplit?: FrameSplit;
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

/** The ms a requestAnimationFrame callback the page sets on each composer input runs, over the 50 ms of a long animation frame. */
const RENDER_MS = 60;
const RENDER_KEYS = 15;

test("in Chrome a composer key's time after its handlers splits into the page's render and the browser's present, and names the long frame", async ({ browser, baseURL, request }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(({ minute, slow }) => {
    Object.assign(window, { __inputDelayMinuteMs: minute });
    // Set on each input, after the keydown that set the page's own frame stamp, so it runs inside the frame the stamp measures.
    document.addEventListener("input", () => requestAnimationFrame(() => {
      const until = performance.now() + slow;
      while (performance.now() < until);
    }));
  }, { minute: MINUTE_MS, slow: RENDER_MS });
  const page = await context.newPage();
  const posts = watchPosts(page);
  await page.goto(`${baseURL}/#/c/${room}`);
  const box = page.getByTestId("composer-input").first();
  await box.click();
  await page.keyboard.type("r".repeat(RENDER_KEYS), { delay: 200 });
  await expect.poll(() => posts.length, { timeout: MINUTE_MS + 15_000 }).toBeGreaterThan(0);
  const line = posts[0]!.input[0]!;
  console.log(`chromium frame split: ${JSON.stringify({ keySplit: line.keySplit, frameSplit: line.frameSplit, frameMs: line.frameMs })}`);
  const split = line.frameSplit;
  expect(split, "the minute splits the composer keys' time after their handlers").toBeDefined();
  expect(split!.keys).toBeGreaterThanOrEqual(RENDER_KEYS - 2);
  for (const part of [split!.toStart, split!.render, split!.present]) expect(part[0] <= part[1] && part.every(Number.isInteger)).toBe(true);
  expect(split!.render[0], "the slow rAF callback counts in the page's render").toBeGreaterThanOrEqual(RENDER_MS);
  expect(split!.present[0], "and not in the browser's present").toBeLessThan(RENDER_MS);
  expect(split!.toStart[0], "nor in the wait for the frame's start").toBeLessThan(RENDER_MS);
  expect(split!.loaf, "a frame over 50 ms is a long animation frame").toBeDefined();
  expect(split!.loaf!.keys).toBeGreaterThanOrEqual(RENDER_KEYS - 2);
  expect(split!.loaf!.render).toBeGreaterThanOrEqual(RENDER_MS);
  expect(await (await request.post("/api/timings", { data: { input: [line] } })).json(), "the server takes the line with the split").toEqual({ taken: 0, again: 1 });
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

/** The ms the test holds each key's text after its keydown, longer than SLOW_MS (50) in input-delay.ts. */
const LATE_MS = 120;
const LATE_KEYS = 8;

/**
 * Types LATE_KEYS keys whose text comes LATE_MS after the keydown: the page's own capture listener cancels each key and inserts its letter
 * later with execCommand, which fires a real beforeinput and input. The keydown's own Event Timing entry ends well before the text shows.
 */
async function lateKeys(browser: Browser, baseURL: string, engine: string): Promise<TextKind[]> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(({ minute, late }) => {
    Object.assign(window, { __inputDelayMinuteMs: minute });
    addEventListener("keydown", (event) => {
      if (event.key.length !== 1 || !(event.target instanceof HTMLElement) || !event.target.isContentEditable) return;
      event.preventDefault();
      setTimeout(() => document.execCommand("insertText", false, event.key), late);
    }, { capture: true });
  }, { minute: MINUTE_MS, late: LATE_MS });
  const page = await context.newPage();
  const posts = watchPosts(page);
  await page.goto(`${baseURL}/#/c/${room}`);
  const box = page.getByTestId("composer-input").first();
  await box.click();
  await page.keyboard.type("l".repeat(LATE_KEYS), { delay: 300 });
  await expect(box).toHaveText("l".repeat(LATE_KEYS));
  const kinds = await textKinds(posts, "plain", LATE_KEYS);
  await context.close();
  console.log(`${engine} late text: ${JSON.stringify(posts.flatMap(post => post.input.map(line => ({ keyMs: line.keyMs, textKeys: line.textKeys }))))}`);
  expect(posts.flatMap(post => post.input).some(line => line.textKeys?.ime), "no key's text counts as an input method's").toBe(false);
  return kinds;
}

/**
 * The minutes' text keys of one kind once they hold `keys` keys. A loaded box can split the keys over two minutes: on 12-02 at a load of
 * about 600 on 80 cores the first minute held 3 of the 8.
 */
async function textKinds(posts: Post[], kind: "plain" | "ime", keys: number): Promise<TextKind[]> {
  const kinds = () => posts.flatMap(post => post.input.flatMap(line => line.textKeys?.[kind] ?? []));
  await expect.poll(() => kinds().reduce((sum, one) => sum + one.keys, 0), { timeout: 2 * MINUTE_MS + 15_000 }).toBe(keys);
  return kinds();
}

const checkLate = (kinds: TextKind[]) => {
  for (const kind of kinds) {
    expect(kind, "every key's input came over 50 ms after its keydown, after it").toMatchObject({ late: kind.keys, first: 0 });
    expect(kind.gap[0], "keydown to input").toBeGreaterThanOrEqual(LATE_MS);
    expect(kind.ms[0], "keydown to the frame after the text").toBeGreaterThanOrEqual(LATE_MS);
  }
};

test("in Chrome a key whose text comes late counts from its keydown to the frame after its text", async ({ browser, baseURL }) => {
  checkLate(await lateKeys(browser, baseURL!, "chromium"));
});

/**
 * Keys an input method took, as WebKit on the Mac hands them to the page: a committed syllable's input when the key starts a new one, the
 * composition's beforeinput and input, then the keydown. IME_WAIT_MS stands for the input method's time with the key.
 */
const IME_KEYS = 9;
const IME_WAIT_MS = 80;

test("in WebKit a key whose text comes late counts from its keydown, and an input method's text that comes before its keydown joins that keydown", async ({ baseURL }) => {
  const ws = process.env.INPUT_DELAY_WEBKIT_WS;
  test.skip(!ws, "INPUT_DELAY_WEBKIT_WS names no WebKit run-server");
  test.setTimeout(240_000);
  const browser = await webkit.connect(ws!);
  try {
    checkLate(await lateKeys(browser, baseURL!, "webkit"));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(({ minute }) => Object.assign(window, { __inputDelayMinuteMs: minute, __TAURI_INTERNALS__: {} }), { minute: MINUTE_MS });
    const page = await context.newPage();
    const posts = watchPosts(page);
    await page.goto(`${baseURL}/#/c/${room}`);
    const box = page.getByTestId("composer-input").first();
    await box.click();
    // Three kinds of keydown, in turn, each sent right behind its text: one stamped at the press with keyCode 229, one stamped when it
    // reached the page with keyCode 229, and one stamped then with the letter's own keyCode. Every third key starts a new syllable and
    // first commits the one before, as insertText. His Mac app on 12-02 joined 98 of 98 Korean keys to the key before; this page cannot
    // know which kind his WebKit sends, so the join must hold for all three.
    await page.evaluate(async ({ keys, wait }) => {
      const el = document.activeElement as HTMLElement;
      const syllables = ["안", "녕", "하", "세", "요", "오"];
      const keydown = (kind: number) => {
        const down = new KeyboardEvent("keydown", { key: kind === 2 ? "ㅇ" : "Process", code: "KeyD", bubbles: true, cancelable: true, isComposing: true });
        Object.defineProperty(down, "keyCode", { get: () => (kind === 2 ? 68 : 229) });
        return down;
      };
      for (let n = 0; n < keys; n++) {
        const kind = n % 3;
        const pressed = kind === 0 ? keydown(kind) : undefined;
        await new Promise(done => setTimeout(done, wait));
        const data = syllables[Math.floor(n / 3) % syllables.length];
        if (kind === 0 && n > 0) el.dispatchEvent(new InputEvent("input", { bubbles: true, data: syllables[Math.floor(n / 3 - 1) % syllables.length], inputType: "insertText" }));
        el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, data, inputType: "insertCompositionText", isComposing: true }));
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data, inputType: "insertCompositionText", isComposing: true }));
        // WebKit's timeStamps are whole ms, so a keydown stamped on arrival waits 5 ms to read later than its text.
        if (!pressed) await new Promise(done => setTimeout(done, 5));
        el.dispatchEvent(pressed ?? keydown(kind));
        await new Promise(done => setTimeout(done, 150));
      }
    }, { keys: IME_KEYS, wait: IME_WAIT_MS });
    await page.keyboard.type("abc", { delay: 150 });
    const kinds = await textKinds(posts, "ime", IME_KEYS);
    const plain = await textKinds(posts, "plain", 3);
    console.log(`webkit input method: ${JSON.stringify(posts.flatMap(post => post.input.map(line => ({ engine: line.engine, keyMs: line.keyMs, textKeys: line.textKeys }))))}`);
    expect(posts.flatMap(post => post.input).every(line => line.engine === "webkit")).toBe(true);
    const total = (all: TextKind[], part: "first" | "late" | "k229" | "later") => all.reduce((sum, kind) => sum + (kind[part] ?? 0), 0);
    expect(total(kinds, "first"), "each composition joins the keydown right after it, never the key before").toBe(IME_KEYS);
    expect(total(kinds, "k229"), "two keys in three had keyCode 229").toBe((IME_KEYS / 3) * 2);
    expect(total(kinds, "later"), "two keys in three were stamped after their text").toBe((IME_KEYS / 3) * 2);
    expect(total(kinds, "late"), "only the keys stamped at the press read the input method's wait").toBe(IME_KEYS / 3);
    expect(total(plain, "first"), "a key WebKit types itself keeps its own text").toBe(0);
    for (const kind of plain) expect(kind.gap[1]).toBeLessThan(50);
    await context.close();
  } finally {
    await browser.close();
  }
});
