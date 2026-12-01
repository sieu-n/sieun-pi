import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { conversation, open, tag } from "./helpers";

/**
 * p493: a HEIC photo's composer thumb shows busy from the pick. The page makes its JPEG first (shrink.ts with heic.worker.ts), which took
 * 7.9 to 11.8 s in the phone walk of 12-01 (~/work/p493-phone-upload/walk/after.md, item 6), and until then Chrome drew the HEIC as a
 * broken image with its name and no ring that moved. Here the worker's script arrives 4 s late, so the wait is long on any box.
 */
const WORKER_DELAY_MS = 4_000;

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

type Frame = { at: number; ring: string | null; imgShown: boolean; drawn: boolean; tileColor: string };

test("a HEIC photo's thumb shows a plain tile with a turning ring within 300 ms of the pick, and its JPEG once the page made it", async ({ page, request }) => {
  test.setTimeout(60_000);
  await page.route("**/heic.worker*", async (route) => {
    await new Promise((done) => setTimeout(done, WORKER_DELAY_MS));
    await route.continue();
  });
  const { id } = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `heic-${tag()}`, members: [], test: true } })).json()) as { id: string };
  await open(page, `#/c/${id}`);
  const box = conversation(page);
  const input = box.locator('input[type="file"]');

  // Each frame from the pick: the ring's kind, and whether the img shows and has drawn a picture.
  await input.evaluate((el) => {
    const frames: Frame[] = [];
    (window as unknown as { heicFrames: Frame[] }).heicFrames = frames;
    el.addEventListener("change", () => {
      const start = performance.now();
      const look = () => {
        const tile = document.querySelector("section.conversation .attachments [data-attachment]");
        const img = tile?.querySelector<HTMLImageElement>(".thumb img") ?? null;
        frames.push({
          at: performance.now() - start,
          ring: tile?.querySelector("[data-upload-ring]")?.getAttribute("data-upload-ring") ?? null,
          imgShown: !!img && getComputedStyle(img).visibility !== "hidden" && img.getBoundingClientRect().width > 0,
          drawn: !!img && img.complete && img.naturalWidth > 0,
          tileColor: tile ? getComputedStyle(tile.querySelector(".thumb") ?? tile).backgroundColor : "",
        });
        if (frames.length < 2_000 && !frames.at(-1)!.drawn) requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    }, { once: true });
  });

  await input.setInputFiles({ name: "IMG_0001.HEIC", mimeType: "image/heic", buffer: readFileSync(join(import.meta.dirname, "fixtures/photo.heic")) });
  const tile = box.locator(".attachments [data-attachment]");
  await expect(tile.locator("[data-upload-ring]")).toBeVisible();
  if (process.env.HEIC_BUSY_SHOT) await page.screenshot({ path: process.env.HEIC_BUSY_SHOT });

  const img = tile.locator(".thumb img");
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth), { timeout: 40_000 }).toBeGreaterThan(0);
  await expect(img).toBeVisible();

  const frames = await page.evaluate(() => (window as unknown as { heicFrames: Frame[] }).heicFrames);
  const firstRing = frames.find((f) => f.ring !== null);
  const jpeg = frames.find((f) => f.drawn);
  console.log(`heic busy: first ring at ${firstRing?.at.toFixed(0)} ms (${firstRing?.ring}), JPEG drawn at ${jpeg?.at.toFixed(0)} ms, ${frames.length} frames`);
  expect.soft(firstRing?.at, "a ring shows within 300 ms of the pick").toBeLessThan(300);
  expect.soft(jpeg?.at, "the JPEG comes after the slowed worker").toBeGreaterThan(WORKER_DELAY_MS);
  // While the worker's script is held back, nothing but the turning ring over a filled tile shows.
  const waiting = frames.filter((f) => f.at >= firstRing!.at && f.at < WORKER_DELAY_MS);
  expect.soft(waiting.filter((f) => f.ring !== "preparing").length, `the ring turns with no share shown (${waiting.length} frames)`).toBe(0);
  expect.soft(waiting.filter((f) => f.imgShown).length, "no broken image shows before the JPEG").toBe(0);
  expect.soft(waiting.filter((f) => f.tileColor === "rgba(0, 0, 0, 0)").length, "the tile under the ring is filled").toBe(0);
  await request.patch(`/api/rooms/${id}`, { data: { archived: true } });
});
