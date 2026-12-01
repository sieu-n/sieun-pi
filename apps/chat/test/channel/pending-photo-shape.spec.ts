import { expect, test, type Locator, type Page } from "@playwright/test";
import { composerInput, conversation, FRONTEND, open, tag } from "./helpers";

/**
 * p493 walk item 11: a sent photo keeps its own shape while it uploads. On 12-01 a portrait phone photo (4032 x 3024 stored, EXIF
 * orientation 6) sat in a 4:3 box, 270 x 203 px on a 390 px phone, for its 17 s upload, and grew to 270 x 360 when the post landed,
 * which moved the timeline 157 px.
 */
test.use({ viewport: { width: 390, height: 844 } });

/**
 * Pastes a 1600 x 1200 JPEG of noise whose EXIF orientation 6 turns it upright to 1200 x 1600, as an iPhone writes a portrait photo,
 * about 1.5 MB. The canvas writes no EXIF, so an APP1 segment with one IFD0 entry, Orientation (0x0112) = 6, goes in after the SOI marker.
 */
const pastePortrait = (input: Locator) => input.evaluate(async (el) => {
  const canvas = new OffscreenCanvas(1600, 1200);
  const ctx = canvas.getContext("2d")!;
  const pixels = ctx.createImageData(1600, 1200);
  for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = i % 4 === 3 ? 255 : (Math.random() * 256) | 0;
  ctx.putImageData(pixels, 0, 0);
  const jpeg = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 })).arrayBuffer());
  const tiff = [0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0];
  const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  const app1 = [0xff, 0xe1, 0, exif.length + 2, ...exif];
  const file = new File([jpeg.slice(0, 2), new Uint8Array(app1), jpeg.slice(2)], "portrait.jpg", { type: "image/jpeg" });
  const data = new DataTransfer();
  data.items.add(file);
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  return file.size;
});

/** Sends every upload of the page at `bytesPerSecond`, as a phone's link does, through Chrome's own network emulation. */
async function slowUploads(page: Page, bytesPerSecond: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 20, downloadThroughput: -1, uploadThroughput: bytesPerSecond });
}

type Sample = { pending: boolean; width: number; height: number; uploading: boolean };

/**
 * The image box of the message with `text` at every frame, from its first frame as a pending send until the landed post has drawn its
 * image for 10 more frames.
 */
const watchBox = (page: Page, text: string) => page.evaluate((text) => new Promise<Sample[]>((resolve) => {
  const samples: Sample[] = [];
  let after = -1;
  const frame = () => {
    const row = [...document.querySelectorAll<HTMLElement>("[data-message-id]")].find((el) => el.textContent?.includes(text));
    const img = row?.querySelector<HTMLImageElement>(".images img");
    if (row && img) {
      const rect = img.getBoundingClientRect();
      const pending = row.dataset["messageId"]!.startsWith("r:");
      samples.push({ pending, width: Math.round(rect.width), height: Math.round(rect.height), uploading: !!row.querySelector(".images .image.uploading") });
      if (!pending && img.complete && img.naturalWidth > 1 && after < 0) after = 10;
    }
    if (after === 0 || samples.length > 6000) return resolve(samples);
    if (after > 0) after--;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}), text);

test("a portrait photo with EXIF orientation 6 keeps one box size from its pending send to the landed post", async ({ page }, info) => {
  test.setTimeout(60_000);
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  await slowUploads(page, 250_000);
  expect(await pastePortrait(input)).toBeGreaterThan(1_000_000);
  const text = `portrait ${tag()}`;
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  const samples = watchBox(page, text);

  const pending = box.locator("[data-message-id^='r:']").filter({ hasText: text }).locator(".images .image.uploading");
  await expect(pending).toBeVisible();
  await page.screenshot({ path: info.outputPath("pending.png") });
  const landed = box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: text }).locator(".images img");
  await expect.poll(() => landed.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 1), { timeout: 40_000 }).toBe(true);
  await page.screenshot({ path: info.outputPath("landed.png") });

  const seen = await samples;
  const uploading = seen.filter((s) => s.pending && s.uploading);
  const after = seen.filter((s) => !s.pending);
  expect(uploading.length, "frames of the pending send while its photo uploads").toBeGreaterThan(10);
  expect(after.length).toBeGreaterThan(0);
  const last = after.at(-1)!;
  expect(last.height, "the landed photo is portrait").toBeGreaterThan(last.width);
  const sizes = [...new Set(seen.map((s) => `${s.width} x ${s.height}`))];
  expect(sizes, "the box size at every frame from the send to the landed post").toEqual([`${last.width} x ${last.height}`]);
});
