import { devices, expect, test, webkit, type Locator, type Page } from "@playwright/test";
import { conversation, composerInput, FRONTEND, open } from "./helpers";

/** The composer on a phone (p493): a photo button for the photo library and camera, thumb-size targets, and the box above the keyboard. */

const png = (name: string) => ({ name, mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64") });
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
/** An iPhone keyboard with its suggestion bar is about 336 px tall at 390 px wide. */
const KEYS = 336;

/**
 * Opens a stand-in keyboard: no browser under test draws one, so the visual viewport's getters report what a phone's report as its keyboard
 * rises, and its resize event fires. `pan` is how far the browser scrolled the visual viewport to show the focused field, as iOS Safari does.
 */
async function openKeyboard(page: Page, pan = 0): Promise<void> {
  await page.evaluate(({ keys, pan }) => {
    const view = window.visualViewport!;
    Object.defineProperty(view, "height", { configurable: true, get: () => window.innerHeight - keys });
    Object.defineProperty(view, "offsetTop", { configurable: true, get: () => pan });
    view.dispatchEvent(new Event("resize"));
  }, { keys: KEYS, pan });
}

/** Waits until the element sits wholly inside the visual viewport. */
async function expectInView(page: Page, target: Locator): Promise<void> {
  await expect.poll(async () => {
    const box = await target.boundingBox();
    const view = await page.evaluate(() => ({ top: window.visualViewport!.offsetTop, bottom: window.visualViewport!.offsetTop + window.visualViewport!.height }));
    return !!box && box.y >= view.top && box.y + box.height <= view.bottom;
  }).toBe(true);
}

async function photoButtonFeedsComposer(page: Page): Promise<void> {
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const photos = page.waitForEvent("filechooser");
  await box.getByTestId("composer-photo").click();
  const chooser = await photos;
  expect(await chooser.element().getAttribute("accept")).toBe("image/*");
  expect(await chooser.element().getAttribute("capture")).toBeNull();
  expect(chooser.isMultiple()).toBe(true);
  await chooser.setFiles([png("one.png"), png("two.png")]);
  await expect(box.locator(".attachments img")).toHaveCount(2);
  const files = page.waitForEvent("filechooser");
  await box.getByRole("button", { name: "Attach files" }).click();
  expect(await (await files).element().getAttribute("accept")).toBe("");
}

async function staysAboveKeyboard(page: Page, pan: number): Promise<void> {
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  await box.locator('input[type="file"]').setInputFiles([png("one.png"), png("two.png")]);
  await expect(box.locator(".attachments img")).toHaveCount(2);
  await composerInput(box).click();
  await openKeyboard(page, pan);
  await expectInView(page, box.locator(".attachments"));
  await expectInView(page, box.getByTestId("send"));
  await expectInView(page, composerInput(box));
}

test.describe("on a phone", () => {
  test.use(PHONE);

  test("the photo button opens an image picker that keeps the gallery, and its photos land in the composer", async ({ page }) => {
    await photoButtonFeedsComposer(page);
  });

  test("every composer control is at least 44 x 44 px", async ({ page }) => {
    await open(page, `#/c/${FRONTEND}`);
    const controls = conversation(page).getByTestId("composer").locator('[data-testid="format-bar"] button, .tools button');
    expect(await controls.count()).toBeGreaterThanOrEqual(13);
    for (const control of await controls.all()) {
      const size = await control.boundingBox();
      expect(Math.min(size!.width, size!.height), (await control.getAttribute("aria-label")) ?? "").toBeGreaterThanOrEqual(44);
    }
  });

  test("the attachments and Send stay above the keyboard", async ({ page }) => {
    await staysAboveKeyboard(page, 0);
  });

  test("the attachments and Send stay above the keyboard after the browser pans to the field", async ({ page }) => {
    await staysAboveKeyboard(page, 120);
  });
});

test("with a mouse the composer shows no photo button and keeps its 28 px tools", async ({ page }) => {
  await open(page, `#/c/${FRONTEND}`);
  const composer = conversation(page).getByTestId("composer");
  await expect(composer.getByTestId("composer-photo")).toBeHidden();
  expect(await composer.getByRole("button", { name: "Attach files" }).boundingBox()).toMatchObject({ width: 28, height: 28 });
  expect(await composer.getByTestId("send").boundingBox()).toMatchObject({ width: 32, height: 32 });
});

/**
 * The box lacks WebKit's system libraries, so this test needs a Playwright server from the image of the same version, on the host network:
 * docker run --rm --network host mcr.microsoft.com/playwright:v1.64.1-noble npx -y playwright@1.64.1 run-server --port 39493 --host 127.0.0.1
 * with PW_WEBKIT_WS=ws://127.0.0.1:39493/ set for the run.
 */
test("in WebKit on an iPhone the photo button and the keyboard inset work too", async ({}, info) => {
  test.skip(!process.env.PW_WEBKIT_WS, "set PW_WEBKIT_WS to a WebKit Playwright server");
  const browser = await webkit.connect(process.env.PW_WEBKIT_WS!);
  try {
    const context = await browser.newContext({ ...devices["iPhone 13"], ...PHONE, baseURL: info.project.use.baseURL });
    await photoButtonFeedsComposer(await context.newPage());
    await staysAboveKeyboard(await context.newPage(), 0);
  } finally {
    await browser.close();
  }
});
