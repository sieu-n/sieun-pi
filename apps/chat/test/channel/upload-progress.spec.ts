import { expect, test, type Locator, type Page } from "@playwright/test";
import { composerInput, conversation, FRONTEND, open, tag } from "./helpers";

/**
 * p493: each attached image draws its upload, in the composer and in the sent message, and a failed upload shows and goes again on a tap.
 * The owner's phone sent about 0.35 MB/s at a 230 ms round trip on 12-01, so a 6 MB photo uploaded for about 17 s with nothing drawn.
 */

/** Pastes a JPEG of noise, which shrink.ts leaves as it is, about 1.4 MB at 1400 x 1000. */
const pastePhoto = (input: Locator) => input.evaluate(async (el) => {
  const canvas = new OffscreenCanvas(1400, 1000);
  const ctx = canvas.getContext("2d")!;
  const pixels = ctx.createImageData(1400, 1000);
  for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = i % 4 === 3 ? 255 : (Math.random() * 256) | 0;
  ctx.putImageData(pixels, 0, 0);
  const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.95 });
  const data = new DataTransfer();
  data.items.add(new File([jpeg], "photo.jpg", { type: "image/jpeg" }));
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  return jpeg.size;
});

/** Sends every upload of the page at `bytesPerSecond`, as a phone's link does, through Chrome's own network emulation. */
async function slowUploads(page: Page, bytesPerSecond: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 20, downloadThroughput: -1, uploadThroughput: bytesPerSecond });
}

const percent = async (ring: Locator): Promise<number> => Number(await ring.getAttribute("value"));

test("an attached photo draws its upload moving in the composer and in the sent message, and the ring goes once it lands", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  await slowUploads(page, 250_000);
  const size = await pastePhoto(input);
  expect(size).toBeGreaterThan(1_000_000);
  const ring = box.locator(".attachments [data-attachment] progress");
  await expect.poll(() => percent(ring), { timeout: 10_000 }).toBeGreaterThan(0);
  const before = await percent(ring);
  await expect.poll(() => percent(ring), { timeout: 10_000 }).toBeGreaterThan(before);
  expect(await percent(ring)).toBeLessThan(100);

  const text = `slow photo ${tag()}`;
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  const bubble = box.locator("[data-message-id^='r:']").filter({ hasText: text });
  const sentRing = bubble.locator(".images progress");
  await expect(sentRing).toBeVisible();
  const sentBefore = await percent(sentRing);
  await expect.poll(() => percent(sentRing), { timeout: 10_000 }).toBeGreaterThan(sentBefore);

  const landed = box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: text });
  await expect(landed.locator(".images img")).toBeVisible({ timeout: 30_000 });
  await expect(landed.locator(".images progress")).toHaveCount(0);
});

test("an upload the server refuses shows failed on the composer thumb, and a tap uploads it again", async ({ page }) => {
  let refused = 0;
  await page.route("**/api/uploads", async (route) => {
    if (route.request().method() === "POST" && refused === 0) {
      refused += 1;
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk full" }) });
      return;
    }
    await route.continue();
  });
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  await pastePhoto(input);
  const thumb = box.locator(".attachments [data-attachment]");
  await expect(thumb).toHaveAttribute("data-upload", "failed");
  await expect(thumb.locator("[data-upload-ring=failed]")).toBeVisible();
  await thumb.getByRole("button", { name: "Upload photo.jpg again" }).click();
  await expect(thumb).toHaveAttribute("data-upload", "done", { timeout: 15_000 });
  await expect(thumb.locator("[data-upload-ring]")).toHaveCount(0);

  const text = `retried photo ${tag()}`;
  await input.click();
  await page.keyboard.type(text);
  const sent = page.waitForRequest((r) => r.url().includes(`/api/c/${FRONTEND}/send`) && r.method() === "POST");
  await page.keyboard.press("Enter");
  const body = (await sent).postDataJSON() as { images: { url: string }[] };
  expect(body.images[0]!.url).toMatch(/^\/api\/uploads\//);
  expect(refused).toBe(1);
});

test("a sent message whose upload fails shows it on the image, and a tap there uploads it and the message lands", async ({ page }) => {
  test.setTimeout(45_000);
  let failing = true;
  await page.route("**/api/uploads", async (route) => {
    if (route.request().method() === "POST" && failing) {
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk full" }) });
      return;
    }
    await route.continue();
  });
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  await pastePhoto(input);
  const text = `failed photo ${tag()}`;
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  const image = box.locator("[data-message-id^='r:']").filter({ hasText: text }).locator(".images .image");
  await expect(image).toHaveAttribute("data-upload", "failed");
  await expect(image.locator("[data-upload-ring=failed]")).toBeVisible();
  failing = false;
  await box.getByRole("button", { name: "Upload image 1 again" }).click();
  const landed = box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: text });
  await expect(landed.locator(".images img")).toBeVisible({ timeout: 15_000 });
  await expect(landed.locator("[data-upload-ring]")).toHaveCount(0);
  await expect(box.getByText("Not delivered")).toHaveCount(0);
});

test("a HEIC photo a picker gives with no type attaches as an image, not as a file card", async ({ page }) => {
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  await composerInput(box).evaluate((el) => {
    const data = new DataTransfer();
    data.items.add(new File(["not a real heic"], "IMG_2929.HEIC", { type: "" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(box.locator(".attachments .thumb")).toHaveCount(1);
  await expect(box.locator(".attachments [data-testid=file-card]")).toHaveCount(0);
});
