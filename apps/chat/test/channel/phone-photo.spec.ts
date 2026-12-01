import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import sharp from "sharp";
import { composerInput, conversation, open, tag } from "./helpers";

/**
 * A phone photo uploads as a JPEG of at most 2048 px on its long side (web/src/lib/api/shrink.ts), and a HEIC ends as such a JPEG in an
 * engine that cannot draw HEIC. Until p493 a phone photo uploaded whole: at the owner's link (0.35 MB/s up, 230 ms round trip, measured
 * 12-01) a 6 MB photo took about 17 s, and a HEIC stayed image/heic, which Chrome and Firefox draw as a broken image.
 */
const LONG_SIDE = 2048;
const OWNER_LINK = { offline: false, latency: 230, downloadThroughput: -1, uploadThroughput: 350_000 };

type Ref = { url: string; mimeType: string };

async function room(request: APIRequestContext): Promise<string> {
  return ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `photo-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
}

/** Attaches the file from the paperclip, sends it with a fresh word, and answers the upload's stored bytes and the ms it took. */
async function sendPhoto(page: Page, request: APIRequestContext, file: { name: string; mimeType: string; buffer: Buffer }) {
  const box = conversation(page);
  const uploaded = page.waitForResponse((res) => res.url().includes("/api/uploads") && res.request().method() === "POST", { timeout: 90_000 });
  const started = Date.now();
  await box.locator('input[type="file"]').setInputFiles(file);
  const ref = (await (await uploaded).json()) as Ref;
  const ms = Date.now() - started;
  const word = `photo ${tag()}`;
  await composerInput(box).click();
  await page.keyboard.type(word);
  await page.keyboard.press("Enter");
  await expect(box.locator(".row").filter({ hasText: word })).toBeVisible();
  const stored = await request.get(ref.url);
  return { ref, ms, word, bytes: await stored.body(), type: stored.headers()["content-type"] };
}

async function drawsAfterReload(page: Page, word: string) {
  await page.reload();
  const image = conversation(page).locator(".row").filter({ hasText: word }).locator(".image img");
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
}

test("a 6.6 MB phone JPEG uploads upright at most 2048 px long, in a fraction of its bytes and time at the owner's link", async ({ page, request }) => {
  test.setTimeout(150_000);
  // A 12 MP photo stored sideways with EXIF orientation 6, as an iPhone writes a portrait shot.
  const photo = await sharp({ create: { width: 4032, height: 3024, channels: 3, background: "#7a8b6c", noise: { type: "gaussian", mean: 120, sigma: 40 } } })
    .blur(0.6).jpeg({ quality: 92 }).withMetadata({ orientation: 6 }).toBuffer();
  const id = await room(request);
  await open(page, `#/c/${id}`);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.emulateNetworkConditions", OWNER_LINK);
  const sent = await sendPhoto(page, request, { name: "PXL_20261201_120000000.jpg", mimeType: "image/jpeg", buffer: photo });
  await cdp.send("Network.emulateNetworkConditions", { ...OWNER_LINK, latency: 0, uploadThroughput: -1 });
  console.log(`phone JPEG: ${photo.length} bytes sent as ${sent.bytes.length} in ${sent.ms} ms at 0.35 MB/s up`);
  expect(sent.type).toBe("image/jpeg");
  const meta = await sharp(sent.bytes).metadata();
  expect([meta.width, meta.height], "portrait, turned by its EXIF orientation").toEqual([1536, LONG_SIDE]);
  expect(meta.orientation, "the EXIF is gone with the re-encode").toBeUndefined();
  expect(sent.bytes.length).toBeLessThan(photo.length / 4);
  expect(sent.ms).toBeLessThan(10_000);
  await drawsAfterReload(page, sent.word);
  await request.patch(`/api/rooms/${id}`, { data: { archived: true } });
});

test("a HEIC photo uploads as a JPEG every browser draws", async ({ page, request }) => {
  test.setTimeout(60_000);
  const heic = readFileSync(join(import.meta.dirname, "fixtures/photo.heic"));
  const id = await room(request);
  await open(page, `#/c/${id}`);
  const sent = await sendPhoto(page, request, { name: "IMG_0001.HEIC", mimeType: "image/heic", buffer: heic });
  expect(sent.type).toBe("image/jpeg");
  expect(sent.ref.mimeType).toBe("image/jpeg");
  const meta = await sharp(sent.bytes).metadata();
  expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", LONG_SIDE, 1536]);
  await drawsAfterReload(page, sent.word);
  await request.patch(`/api/rooms/${id}`, { data: { archived: true } });
});
