import { expect, test, type Locator, type Page } from "@playwright/test";
import { conversation, FRONTEND, open, tag } from "./helpers";

/**
 * A tap leaves :hover on the button it hit, so a hover tint stays on it after the tap (p493). lib/ui IconButton and Button draw their hover
 * look only for a pointer that hovers, so a tapped button keeps its resting look on a phone while a mouse hover on a desktop still tints it.
 */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

type Look = { background: string; color: string };

/** The button's look once its color transitions end. */
async function look(button: Locator): Promise<Look> {
  await expect.poll(() => button.evaluate((el) => el.getAnimations().filter((a) => a instanceof CSSTransition).length)).toBe(0);
  return button.evaluate((el) => {
    const style = getComputedStyle(el);
    return { background: style.backgroundColor, color: style.color };
  });
}

/** Opens a new test channel, whose header holds the Open threads button, a lib/ui Button. */
async function openChannel(page: Page): Promise<Locator> {
  const made = await page.request.post("/api/rooms", { data: { kind: "channel", name: `tap-hover-${tag()}`, members: [], test: true } });
  await open(page, `#/c/${((await made.json()) as { id: string }).id}`);
  return conversation(page).getByTestId("open-threads").getByRole("button");
}

/** A tap on the composer's photo button, with its file chooser caught so no picker opens. */
async function tapPhoto(page: Page, photo: Locator): Promise<void> {
  const chooser = page.waitForEvent("filechooser");
  await photo.tap();
  await chooser;
}

test.describe("on a phone", () => {
  test.use(PHONE);

  test("a tap on the photo button leaves it with its resting look", async ({ page }) => {
    await open(page, `#/c/${FRONTEND}`);
    expect(await page.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(false);
    const photo = conversation(page).getByTestId("composer-photo");
    const resting = await look(photo);
    await tapPhoto(page, photo);
    expect(await photo.evaluate((el) => el.matches(":hover"))).toBe(true);
    expect(await look(photo)).toEqual(resting);
  });

  test("two taps on the Open threads button leave it with its resting look", async ({ page }) => {
    const button = await openChannel(page);
    const resting = await look(button);
    await button.tap();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await button.tap();
    await expect(button).toHaveAttribute("aria-pressed", "false");
    expect(await button.evaluate((el) => el.matches(":hover"))).toBe(true);
    expect(await look(button)).toEqual(resting);
  });
});

test("with a mouse a hover still tints an icon button and a button", async ({ page }) => {
  const threads = await openChannel(page);
  expect(await page.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(true);
  for (const button of [conversation(page).getByRole("button", { name: "Attach files" }), threads]) {
    const resting = await look(button);
    await button.hover();
    expect(await look(button)).not.toEqual(resting);
    await page.mouse.move(0, 0);
    expect(await look(button)).toEqual(resting);
  }
});
