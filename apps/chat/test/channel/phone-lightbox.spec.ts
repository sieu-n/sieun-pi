import { devices, expect, test, webkit, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";
import { conversation, open, tag } from "./helpers";

/**
 * A sent photo opened on a phone (p493 walk items 15 and 16): the Lightbox fills the screen width with 44 px controls, and the post's
 * hover bar does not stay up from the tap that opened it. Before, the photo drew at 294 x 392 px on a 390 x 844 screen behind 48 px of
 * padding, Close and Open original were 32 x 32 px, and the tap left the bar shown behind the Lightbox and after it closed.
 */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
/** Each size and bar check reports on its own, so one run names every part that fails. */
const check = expect.configure({ soft: true });

/** A room with one post that carries a 900 x 1200 photo, the shape of a phone's portrait shot. */
async function photoRoom(request: APIRequestContext): Promise<{ room: string; word: string }> {
  const bytes = await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#7a6a50" } }).jpeg().toBuffer();
  const ref = await (await request.post("/api/uploads?name=photo.jpg", { data: bytes, headers: { "content-type": "image/jpeg" } })).json();
  const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `phone-lightbox-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
  const word = `photo ${tag()}`;
  await request.post(`/api/c/${room}/send`, { data: { text: word, images: [ref], requestId: `phone-lightbox-${tag()}` } });
  return { room, word };
}

/** The post's action bar reads hidden: never mounted, or drawn at opacity 0 once its fade ends. */
async function expectBarHidden(post: Locator, why: string): Promise<void> {
  await check.poll(async () => {
    const bar = post.locator("[data-action-bar]");
    return (await bar.count()) === 0 ? "0" : bar.evaluate((el) => getComputedStyle(el).opacity);
  }, { message: why }).toBe("0");
}

async function opensFullWidth(page: Page, room: string, word: string): Promise<void> {
  await open(page, `#/c/${room}`);
  const post = conversation(page).locator(".row").filter({ hasText: word });
  const photo = post.getByRole("button", { name: "View image 1" });
  await expect.poll(() => photo.locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
  await photo.tap();

  const box = page.locator("dialog.lightbox");
  await expect(box).toBeVisible();
  const image = box.locator("img");
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
  const drawn = (await image.boundingBox())!;
  check(drawn.width, `the photo draws ${drawn.width} x ${drawn.height} px on a 390 px screen`).toBeGreaterThanOrEqual(388);
  check(drawn.height / drawn.width).toBeCloseTo(1200 / 900, 2);
  for (const name of ["Open original", "Close"]) {
    const size = (await box.getByRole("button", { name }).boundingBox())!;
    check(Math.min(size.width, size.height), name).toBeGreaterThanOrEqual(44);
  }
  await expectBarHidden(post, "the tap on the photo leaves the post's action bar hidden");

  await box.getByRole("button", { name: "Close" }).tap();
  await expect(box).toBeHidden();
  await expectBarHidden(post, "the post's action bar stays hidden after the Lightbox closes");
}

test.describe("on a phone", () => {
  test.use(PHONE);

  test("a tapped photo fills the screen width with 44 px controls, and the post's action bar stays hidden", async ({ page, request }) => {
    const { room, word } = await photoRoom(request);
    await opensFullWidth(page, room, word);
    await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
  });

  test("a swipe down closes the Lightbox", async ({ page, request }) => {
    const { room, word } = await photoRoom(request);
    await open(page, `#/c/${room}`);
    await conversation(page).locator(".row").filter({ hasText: word }).getByRole("button", { name: "View image 1" }).tap();
    const box = page.locator("dialog.lightbox");
    await expect(box).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const at = (y: number) => [{ x: 195, y, id: 1 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(300) });
    for (const y of [340, 400, 460, 520]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(y) });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(box).toBeHidden();
    await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
  });
});

test("with a mouse a portrait photo fits inside the window, the Lightbox keeps its 48 px margin and 32 px controls, and hover shows the post's action bar", async ({ page, request }) => {
  const { room, word } = await photoRoom(request);
  await open(page, `#/c/${room}`);
  const post = conversation(page).locator(".row").filter({ hasText: word });
  await post.hover();
  await expect(post.locator("[data-action-bar]")).toHaveCSS("opacity", "1");
  await post.getByRole("button", { name: "View image 1" }).click();
  const box = page.locator("dialog.lightbox");
  await expect(box).toBeVisible();
  await expect(box).toHaveCSS("padding", "48px");
  const image = box.locator("img");
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
  const drawn = (await image.boundingBox())!;
  check(drawn.y, "the portrait photo starts inside the window's 48 px margin").toBeGreaterThanOrEqual(48);
  check(drawn.y + drawn.height, `the portrait photo draws ${drawn.width} x ${drawn.height} px and ends inside the 900 px window`).toBeLessThanOrEqual(900 - 48);
  check(drawn.height / drawn.width).toBeCloseTo(1200 / 900, 2);
  for (const name of ["Open original", "Close"]) expect(await box.getByRole("button", { name }).boundingBox()).toMatchObject({ width: 32, height: 32 });
  await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});

/** Needs a WebKit Playwright server, as test/channel/phone-composer.spec.ts says, with PW_WEBKIT_WS set for the run. */
test("in WebKit on an iPhone a tapped photo fills the width and the post's action bar stays hidden", async ({ request }, info) => {
  test.skip(!process.env.PW_WEBKIT_WS, "set PW_WEBKIT_WS to a WebKit Playwright server");
  const { room, word } = await photoRoom(request);
  const browser = await webkit.connect(process.env.PW_WEBKIT_WS!);
  try {
    const context = await browser.newContext({ ...devices["iPhone 13"], ...PHONE, baseURL: info.project.use.baseURL });
    await opensFullWidth(await context.newPage(), room, word);
  } finally {
    await browser.close();
    await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
  }
});
