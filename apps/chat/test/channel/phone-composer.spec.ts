import { devices, expect, test, webkit, type Locator, type Page } from "@playwright/test";
import { conversation, composerInput, FRONTEND, open } from "./helpers";

/**
 * The composer on a phone (p493): a photo button for the photo library and camera, thumb-size targets, the box above the keyboard, a
 * formatting bar hidden behind an Aa button, previews in one sideways row, and 16 px text so iOS Safari does not zoom in on focus.
 */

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

/** The Aa button shows and hides the formatting bar, and a tap on it leaves the caret, and so the phone's keyboard, in the box. */
async function formatBarBehindToggle(page: Page): Promise<void> {
  await open(page, `#/c/${FRONTEND}`);
  const composer = conversation(page).getByTestId("composer");
  const bar = composer.getByTestId("format-bar");
  const input = composerInput(composer);
  await input.tap();
  await expect(bar).toBeHidden();
  await composer.getByTestId("composer-format-toggle").tap();
  await expect(bar).toBeVisible();
  await expect(input).toBeFocused();
  await bar.getByRole("button", { name: "Bold" }).tap();
  await input.pressSequentially("loud");
  await expect(input.locator("b, strong")).toHaveText("loud");
  await composer.getByTestId("composer-format-toggle").tap();
  await expect(bar).toBeHidden();
  await expect(input).toBeFocused();
}

/** Six photos add one row of thumbs that scrolls sideways, and the last one's x still takes a tap. */
async function sixPhotosInOneRow(page: Page): Promise<void> {
  await open(page, `#/c/${FRONTEND}`);
  const box = conversation(page);
  const composer = box.getByTestId("composer");
  const before = (await composer.boundingBox())!.height;
  await box.locator('input[type="file"]').setInputFiles(["one", "two", "three", "four", "five", "six"].map((n) => png(`${n}.png`)));
  const thumbs = box.locator(".attachments [data-attachment]");
  await expect(thumbs).toHaveCount(6);
  const tops = new Set(await thumbs.evaluateAll((all) => all.map((el) => Math.round(el.getBoundingClientRect().top))));
  expect(tops.size).toBe(1);
  const row = box.locator(".attachments");
  expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const thumb = (await thumbs.first().boundingBox())!.height;
  expect((await composer.boundingBox())!.height - before).toBeLessThanOrEqual(thumb + 8);
  await box.getByRole("button", { name: "Remove six.png" }).tap();
  await expect(thumbs).toHaveCount(5);
}

/**
 * How far the Send circle keeps from the inside of the composer's border: the gap to the right and bottom edges, and the smallest gap to
 * the rounded corner it sits in, sampled along the curve.
 */
async function sendClearance(page: Page): Promise<{ right: number; bottom: number; corner: number }> {
  await open(page, `#/c/${FRONTEND}`);
  const composer = conversation(page).getByTestId("composer");
  const send = composer.getByTestId("send");
  await expect(send).toBeVisible();
  return composer.evaluate((box, button) => {
    const outer = box.getBoundingClientRect();
    const style = getComputedStyle(box);
    const border = parseFloat(style.borderRightWidth);
    const curve = parseFloat(style.borderBottomRightRadius) - border;
    const circle = button.getBoundingClientRect();
    const r = circle.width / 2;
    const right = outer.right - border - circle.right;
    const bottom = outer.bottom - parseFloat(style.borderBottomWidth) - circle.bottom;
    const arc = { x: outer.right - border - curve, y: outer.bottom - border - curve };
    const centre = { x: circle.right - r, y: circle.bottom - r };
    let corner = Infinity;
    for (let step = 0; step <= 90; step++) {
      const angle = (step * Math.PI) / 180;
      const x = arc.x + curve * Math.cos(angle);
      const y = arc.y + curve * Math.sin(angle);
      corner = Math.min(corner, Math.hypot(x - centre.x, y - centre.y) - r);
    }
    return { right, bottom, corner };
  }, await send.elementHandle());
}

async function sendClearsCorner(page: Page): Promise<void> {
  const gap = await sendClearance(page);
  expect(gap.right, "Send to the right edge").toBeGreaterThanOrEqual(5);
  expect(gap.bottom, "Send to the bottom edge").toBeGreaterThanOrEqual(5);
  expect(gap.corner, "Send to the rounded corner").toBeGreaterThanOrEqual(5);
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
    await conversation(page).getByTestId("composer-format-toggle").tap();
    const controls = conversation(page).getByTestId("composer").locator('[data-testid="format-bar"] button, .tools button');
    expect(await controls.count()).toBeGreaterThanOrEqual(14);
    for (const control of await controls.all()) {
      const size = await control.boundingBox();
      expect(Math.min(size!.width, size!.height), (await control.getAttribute("aria-label")) ?? "").toBeGreaterThanOrEqual(44);
    }
  });

  test("the formatting bar stays hidden until the Aa button shows it, and the box keeps the caret", async ({ page }) => {
    await formatBarBehindToggle(page);
  });

  test("six photos stay in one row that scrolls sideways", async ({ page }) => {
    await sixPhotosInOneRow(page);
  });

  test("the text box is 16 px, so iOS Safari does not zoom in when it takes focus", async ({ page }) => {
    await open(page, `#/c/${FRONTEND}`);
    expect(await composerInput(conversation(page)).evaluate((el) => getComputedStyle(el).fontSize)).toBe("16px");
  });

  test("the 44 px Send circle sits inside the rounded border with a gap on every side", async ({ page }) => {
    await sendClearsCorner(page);
  });

  test("the attachments and Send stay above the keyboard", async ({ page }) => {
    await staysAboveKeyboard(page, 0);
  });

  test("the attachments and Send stay above the keyboard after the browser pans to the field", async ({ page }) => {
    await staysAboveKeyboard(page, 120);
  });
});

test("with a mouse the composer shows no photo or Aa button, keeps its formatting bar, 14 px text and 28 px tools", async ({ page }) => {
  await open(page, `#/c/${FRONTEND}`);
  const composer = conversation(page).getByTestId("composer");
  await expect(composer.getByTestId("composer-photo")).toBeHidden();
  await expect(composer.getByTestId("composer-format-toggle")).toBeHidden();
  await expect(composer.getByTestId("format-bar")).toBeVisible();
  expect(await composerInput(composer).evaluate((el) => getComputedStyle(el).fontSize)).toBe("14px");
  expect(await composer.getByRole("button", { name: "Attach files" }).boundingBox()).toMatchObject({ width: 28, height: 28 });
  expect(await composer.getByTestId("send").boundingBox()).toMatchObject({ width: 32, height: 32 });
});

/**
 * The box lacks WebKit's system libraries, so this test needs a Playwright server from the image of the same version, on the host network:
 * docker run --rm --network host mcr.microsoft.com/playwright:v1.64.1-noble npx -y playwright@1.64.1 run-server --port 39493 --host 127.0.0.1
 * with PW_WEBKIT_WS=ws://127.0.0.1:39493/ set for the run.
 */
test("in WebKit on an iPhone the photo button, the keyboard inset, the Aa button, the photo row and the 16 px text work too", async ({}, info) => {
  test.skip(!process.env.PW_WEBKIT_WS, "set PW_WEBKIT_WS to a WebKit Playwright server");
  test.setTimeout(90_000);
  const browser = await webkit.connect(process.env.PW_WEBKIT_WS!);
  try {
    const context = await browser.newContext({ ...devices["iPhone 13"], ...PHONE, baseURL: info.project.use.baseURL });
    await photoButtonFeedsComposer(await context.newPage());
    await staysAboveKeyboard(await context.newPage(), 0);
    await formatBarBehindToggle(await context.newPage());
    await sixPhotosInOneRow(await context.newPage());
    await sendClearsCorner(await context.newPage());
    const page = await context.newPage();
    await open(page, `#/c/${FRONTEND}`);
    expect(await composerInput(conversation(page)).evaluate((el) => getComputedStyle(el).fontSize)).toBe("16px");
  } finally {
    await browser.close();
  }
});
