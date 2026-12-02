import { expect, test } from "@playwright/test";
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

  await expect.poll(() => held(page), { timeout: 10_000 }).toEqual({ liveUrls: before.liveUrls, workers: { made: before.workers.made + 1, ended: before.workers.ended + 1 } });
  await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});
