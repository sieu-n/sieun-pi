import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { composerInput, conversation, FRONTEND, open, tag } from "./helpers";

/**
 * p493 walk items 12 and 13. On a lost link the sent message showed Sending… for 77 s with no failure and no Retry, and a photo removed
 * from the composer kept its upload going, 4,980,477 bytes over 14.5 s of the phone's uplink.
 */

/** Pastes a small PNG, which shrink.ts leaves as it is. */
const pastePhoto = (input: Locator) => input.evaluate(async (el) => {
  const canvas = new OffscreenCanvas(40, 30);
  canvas.getContext("2d")!.fillRect(0, 0, 40, 30);
  const png = await canvas.convertToBlob({ type: "image/png" });
  const data = new DataTransfer();
  data.items.add(new File([png], "photo.png", { type: "image/png" }));
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
});

/** Holds the page's first upload with no answer, as a link whose bytes stopped; later ones go through. */
async function holdFirstUpload(page: Page): Promise<{ held: Promise<Request>; count: () => number }> {
  let count = 0;
  let seen: (request: Request) => void = () => undefined;
  const held = new Promise<Request>((resolve) => (seen = resolve));
  await page.route("**/api/uploads*", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    count += 1;
    if (count > 1) return route.continue();
    seen(route.request());
    await new Promise(() => undefined);
  });
  return { held, count: () => count };
}

const uploadEnded = (page: Page) => page.waitForEvent("requestfailed", (r) => r.url().includes("/api/uploads") && r.method() === "POST");

async function sendWithPhoto(page: Page, text: string): Promise<Locator> {
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  await pastePhoto(input);
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
  return box;
}

test("an upload the browser goes offline for shows failed on the sent image, and goes again on its own once it is back online", async ({ page, context }) => {
  const uploads = await holdFirstUpload(page);
  const text = `offline photo ${tag()}`;
  const box = await sendWithPhoto(page, text);
  await uploads.held;
  const image = box.locator("[data-message-id^='r:']").filter({ hasText: text }).locator(".images .image");
  await expect(image).toHaveAttribute("data-upload", "sending");

  const ended = uploadEnded(page);
  await context.setOffline(true);
  await ended;
  await expect(image).toHaveAttribute("data-upload", "failed");
  await expect(image.locator("[data-upload-ring=failed]")).toBeVisible();
  await expect(box.getByText("Not delivered")).toHaveCount(0);
  const line = box.locator("[data-message-id^='r:']").filter({ hasText: text }).locator("[data-send-state=sending]");
  await expect(line).toHaveText("Waiting for connection…");

  await context.setOffline(false);
  const landed = box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: text });
  await expect(landed.locator(".images img")).toBeVisible({ timeout: 15_000 });
  expect(uploads.count()).toBe(2);
});

test("an upload whose link holds its bytes shows failed once the page is offline, and goes again once the live socket is back", async ({ page }) => {
  test.setTimeout(60_000);
  // The live socket goes down and its new tries reach nothing while the link is cut; the browser itself still says it is online.
  await page.addInitScript(() => {
    const Real = window.WebSocket;
    const sockets: WebSocket[] = [];
    const state = { cut: false };
    Object.assign(window, {
      cutLink: () => {
        state.cut = true;
        for (const socket of sockets.splice(0)) socket.close();
      },
      mendLink: () => (state.cut = false),
    });
    window.WebSocket = class extends Real {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(state.cut ? "ws://127.0.0.1:9/" : url, protocols);
        sockets.push(this);
      }
    };
  });
  const uploads = await holdFirstUpload(page);
  const text = `held photo ${tag()}`;
  const box = await sendWithPhoto(page, text);
  await uploads.held;
  const image = box.locator("[data-message-id^='r:']").filter({ hasText: text }).locator(".images .image");
  await expect(image).toHaveAttribute("data-upload", "sending");

  const ended = uploadEnded(page);
  await page.evaluate(() => (window as unknown as { cutLink: () => void }).cutLink());
  await ended;
  await expect(image).toHaveAttribute("data-upload", "failed", { timeout: 25_000 });
  await expect(box.getByText("Not delivered")).toHaveCount(0);

  // A tap while the link is still cut leaves it failed and sends nothing.
  await box.getByRole("button", { name: "Upload image 1 again" }).click();
  await expect(image).toHaveAttribute("data-upload", "failed");
  expect(uploads.count()).toBe(1);

  await page.evaluate(() => (window as unknown as { mendLink: () => void }).mendLink());
  const landed = box.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: text });
  await expect(landed.locator(".images img")).toBeVisible({ timeout: 20_000 });
  expect(uploads.count()).toBe(2);
});

test("removing an attached photo stops its upload", async ({ page }) => {
  const uploads = await holdFirstUpload(page);
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const input = composerInput(box);
  await input.click();
  await pastePhoto(input);
  await uploads.held;
  const ended = uploadEnded(page);
  await box.getByRole("button", { name: "Remove photo.png" }).click();
  const request = await ended;
  expect(request.failure()?.errorText).toMatch(/ABORTED|cancel/i);
  await expect(box.locator(".attachments [data-attachment]")).toHaveCount(0);
});
