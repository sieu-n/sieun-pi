import { expect, test, type CDPSession, type Locator } from "@playwright/test";
import { composerInput, conversation, open, tag } from "./helpers";

/**
 * p466: a screenshot the owner sends draws from the file he attached only until the server's sized copy is decoded (sent-previews.svelte.ts).
 * On 12-02 his page drew the nine screenshots he sent from their full-size previews for the life of the page, 148.8 MB of pixels at 4 bytes
 * each in 360 px boxes, against 2.9 MB for the sized copies a reload drew; the page held their 9 object URLs and the shrink Worker too.
 */

/** Counts the page's live object URLs and Workers before the app starts. */
const hook = () => {
  const live = new Set<string>();
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (o: Blob | MediaSource) => {
    const url = create(o);
    live.add(url);
    return url;
  };
  URL.revokeObjectURL = (url: string) => {
    live.delete(url);
    revoke(url);
  };
  const workers = { made: 0, ended: 0 };
  const Base = Worker;
  window.Worker = class extends Base {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      workers.made++;
    }
    terminate() {
      workers.ended++;
      super.terminate();
    }
  };
  (window as unknown as { __held: unknown }).__held = { live, workers };
};

type Held = { liveUrls: number; workers: { made: number; ended: number } };
const held = (page: import("@playwright/test").Page): Promise<Held> =>
  page.evaluate(() => {
    const h = (window as unknown as { __held: { live: Set<string>; workers: { made: number; ended: number } } }).__held;
    return { liveUrls: h.live.size, workers: { ...h.workers } };
  });

test("a sent 3000 x 2000 screenshot swaps to its sized copy once decoded, with no empty frame, and frees its object URL and the Worker", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.addInitScript(hook);
  const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `sent-image-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
  await open(page, `#/c/${room}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  const before = await held(page);
  await input.evaluate(async (el) => {
    const canvas = new OffscreenCanvas(3000, 2000);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#1e1f22";
    ctx.fillRect(0, 0, 3000, 2000);
    ctx.fillStyle = "#dbdee1";
    ctx.font = "26px sans-serif";
    for (let y = 40; y < 2000; y += 34) ctx.fillText(`${y} a room, a thread pane and a board 0123456789 abcdefghijklmnopqrstuvwxyz `.repeat(3), 20, y);
    const strip = ctx.createImageData(3000, 250);
    for (let k = 0; k < strip.data.length; k++) strip.data[k] = k % 4 === 3 ? 255 : (Math.random() * 256) | 0;
    ctx.putImageData(strip, 0, 1000);
    const png = await canvas.convertToBlob({ type: "image/png" });
    const data = new DataTransfer();
    data.items.add(new File([png], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  // The thumb draws the copy attached-copy.ts decodes into a canvas of its own box at 2x, never the 3000 x 2000 file.
  const thumb = box.locator(".attachments [data-attachment] :is(img, canvas)");
  await expect.poll(() => thumb.evaluate((el: HTMLImageElement | HTMLCanvasElement) => (el instanceof HTMLCanvasElement ? el.width : el.complete ? el.naturalWidth : 0)), { timeout: 20_000 }).toBeGreaterThan(1);
  const drawnThumb = await thumb.evaluate((el: HTMLImageElement | HTMLCanvasElement) => {
    const [w, h] = el instanceof HTMLCanvasElement ? [el.width, el.height] : [el.naturalWidth, el.naturalHeight];
    return { natural: [w, h], box: [el.clientWidth, el.clientHeight] };
  });
  expect(drawnThumb.natural[0]! * drawnThumb.natural[1]!, `the thumb holds ${drawnThumb.natural.join(" x ")} for a ${drawnThumb.box.join(" x ")} box`).toBeLessThanOrEqual(drawnThumb.box[0]! * drawnThumb.box[1]! * 4 * 1.1);
  const word = `sent shot ${tag()}`;
  await page.keyboard.type(word);
  await page.keyboard.press("Enter");
  const landed = box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: word });
  await expect(landed).toHaveCount(1, { timeout: 30_000 });
  const image = landed.locator(".images img");

  // Each frame from the land on: the image drawn, its source and its box. An empty frame is one with no decoded picture.
  await image.evaluate((img: HTMLImageElement) => {
    const frames: { src: string; drawn: boolean; box: string }[] = [];
    (window as unknown as { __frames: unknown }).__frames = frames;
    // The picture an <img> draws is its current request, which stays while a new src loads; a 1 px sample of it tells drawn from empty.
    const probe = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true })!;
    const drawnNow = () => {
      try {
        probe.clearRect(0, 0, 1, 1);
        probe.drawImage(img, 0, 0, Math.max(1, img.naturalWidth), Math.max(1, img.naturalHeight), 0, 0, 1, 1);
        return probe.getImageData(0, 0, 1, 1).data[3]! > 0;
      } catch {
        return false;
      }
    };
    const look = () => {
      frames.push({ src: img.currentSrc.split(":")[0]!, drawn: drawnNow(), box: `${img.clientWidth}x${img.clientHeight}` });
      if (frames.length < 600) requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });

  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => (img.complete && !img.currentSrc.startsWith("data:") ? img.currentSrc : "")), { timeout: 15_000 })
    .toMatch(/\/api\/uploads\/[^?]+\?w=\d+$/);
  const drawn = await image.evaluate((img: HTMLImageElement) => ({ natural: [img.naturalWidth, img.naturalHeight], box: [img.clientWidth, img.clientHeight] }));
  expect(drawn.natural[0], `${drawn.natural.join(" x ")} decoded for a ${drawn.box.join(" x ")} box`).toBeLessThanOrEqual(drawn.box[0]! * 2);

  const frames = (await page.evaluate(() => (window as unknown as { __frames: { src: string; drawn: boolean; box: string }[] }).__frames));
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.filter((f) => !f.drawn), "no frame after the land draws an empty box").toEqual([]);
  expect(new Set(frames.map((f) => f.box)).size, "the swap keeps the image's box").toBe(1);

  const pictures = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLImageElement | HTMLCanvasElement>("section.conversation img, section.conversation canvas")].map((el) => {
      const [w, h] = el instanceof HTMLImageElement ? [el.naturalWidth, el.naturalHeight] : [el.width, el.height];
      return { what: el instanceof HTMLImageElement ? el.currentSrc.slice(0, 40) : "canvas", natural: [w, h], box: [el.clientWidth, el.clientHeight] };
    }).filter((p) => p.box[0]! > 0 && p.natural[0]! > 1));
  for (const p of pictures) expect(p.natural[0]! * p.natural[1]!, `${p.what} decodes ${p.natural.join(" x ")} for a ${p.box.join(" x ")} box`).toBeLessThanOrEqual(p.box[0]! * p.box[1]! * 4 * 1.1);
  await expect.poll(() => held(page), { timeout: 10_000 }).toEqual({ liveUrls: before.liveUrls, workers: { made: before.workers.made + 1, ended: before.workers.ended + 1 } });
  await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});

/** The renderer's decoded images (cc/image_memory) from a Chrome memory-infra dump, in MB: the largest such number of any process. */
async function imageMemoryMb(cdp: CDPSession): Promise<number> {
  const done = new Promise<string>((resolve) => cdp.once("Tracing.tracingComplete", (e: { stream?: string }) => resolve(e.stream!)));
  await cdp.send("Tracing.start", { traceConfig: { includedCategories: ["disabled-by-default-memory-infra"], memoryDumpConfig: { triggers: [] } }, transferMode: "ReturnAsStream" } as never);
  await cdp.send("Tracing.requestMemoryDump", { deterministic: true, levelOfDetail: "detailed" } as never);
  await cdp.send("Tracing.end");
  const handle = await done;
  let text = "";
  for (;;) {
    const chunk = (await cdp.send("IO.read", { handle } as never)) as unknown as { data: string; eof: boolean; base64Encoded?: boolean };
    text += chunk.base64Encoded ? Buffer.from(chunk.data, "base64").toString("utf8") : chunk.data;
    if (chunk.eof) break;
  }
  await cdp.send("IO.close", { handle } as never);
  const parsed = JSON.parse(text) as { traceEvents?: unknown[] } | unknown[];
  const events = (Array.isArray(parsed) ? parsed : parsed.traceEvents ?? []) as { ph: string; args?: { dumps?: { allocators?: Record<string, { attrs?: { size?: { value: string } } }> } } }[];
  let most = 0;
  for (const e of events) {
    const size = e.ph === "v" ? e.args?.dumps?.allocators?.["cc/image_memory"]?.attrs?.size?.value : undefined;
    if (size) most = Math.max(most, parseInt(size, 16) / 1e6);
  }
  return Math.round(most * 10) / 10;
}

/** Pastes a screenshot-like PNG: text lines and a noisy strip, so it does not compress to nothing. */
const pasteShot = (input: Locator, width: number, height: number) => input.evaluate(async (el, [w, h]) => {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#1e1f22";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#dbdee1";
  ctx.font = "26px sans-serif";
  for (let y = 40; y < h; y += 34) ctx.fillText(`${y} a room, a thread pane and a board 0123456789 abcdefghijklmnopqrstuvwxyz `.repeat(3), 20, y);
  const strip = ctx.createImageData(w, Math.round(h / 8));
  for (let k = 0; k < strip.data.length; k++) strip.data[k] = k % 4 === 3 ? 255 : (Math.random() * 256) | 0;
  ctx.putImageData(strip, 0, Math.round(h / 2));
  const png = await canvas.convertToBlob({ type: "image/png" });
  const data = new DataTransfer();
  data.items.add(new File([png], "shot.png", { type: "image/png" }));
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}, [width, height] as const);

/**
 * The nine screenshots he sent on 12-02, at a 2x screen: Chrome's decoded images stay near what a reload of the same posts holds. With the
 * file drawn they read 155 to 187 MB; a reload of the same 9 posts reads 12.5 to 14.5 MB, the ?w=720 copies and the page's own images.
 * Drawn from attached-copy.ts's copies, 5 runs on 12-02 read 25.8 to 29.0 MB, the page's copies and the server's both decoded for a while.
 * The bound, 35 MB, leaves 6 MB over the highest read, and one full-size decode of his smallest screenshot, 6.3 MB, crosses it.
 */
test("nine sent screenshots leave Chrome's decoded images near what a reload of the same posts holds", async ({ browser, request }) => {
  test.setTimeout(240_000);
  const context = await browser.newContext({ viewport: { width: 1512, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const cdp = await browser.newBrowserCDPSession();
  const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `sent-images-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
  await open(page, `#/c/${room}`);
  const box = conversation(page);
  const input = composerInput(box);
  const sizes: [number, number][] = [[3006, 1812], [3074, 1654], [2596, 1246], [1608, 974], [2280, 1840], [1608, 974], [2870, 1252], [2690, 1990], [3092, 2320]];
  for (const [width, height] of sizes) {
    await input.click();
    await pasteShot(input, width, height);
    const word = `shot ${width} ${tag()}`;
    await page.keyboard.type(word);
    await page.keyboard.press("Enter");
    await expect(box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: word })).toHaveCount(1, { timeout: 60_000 });
  }
  await expect.poll(() => box.locator(".images img").evaluateAll((imgs) => imgs.filter((img) => /\?w=\d+$/.test((img as HTMLImageElement).currentSrc)).length), { timeout: 30_000 }).toBe(sizes.length);
  await page.waitForTimeout(2_000);
  const mb = await imageMemoryMb(cdp);
  console.log(`cc/image_memory after 9 sent screenshots: ${mb} MB`);
  expect(mb, "MB of decoded images after 9 sent screenshots").toBeLessThanOrEqual(35);
  await context.close();
  await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});
