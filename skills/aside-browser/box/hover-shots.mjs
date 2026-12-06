// Element and clip screenshots in the box Chrome keep a hover. Chrome takes such a shot by moving the page's view onto the clip
// for one frame, and it hit-tests the pointer again in that moved view and once more after it. Playwright moves the pointer
// through CDP only, so Chrome takes the X pointer, which sits mid-screen, or the hovered point in the moved view. Either one
// misses the hovered element, and its pointerleave resets what the hover started: on 12-06 a pointerleave fired on 6 of 6
// clipped shots of a hovered test element, and on 12-05 three element shots of demo.virev.ai's SendDemo after a hover all
// showed its rest frame. A shot of the whole view moves nothing, so every clip is cut from one.
// A clip or element that reaches past the view is cut to the view while a hover is held: demo.virev.ai's .fd ends at y
// 900.094 in a 1440x900 view, and its shot through Chrome's clipped capture ended the scene's hover on 12-06. Only an element
// shot taken while no element holds a hover, and the shot of a hovered element wholly outside the view, which fails, go to
// Chrome's capture, because the parts outside the view exist only in a capture that moves the view.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const { PNG, jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
// pngjs tries all five row filters at deflate level 9 by default: 331 ms for a 1440x900 view, against 78 ms with the Paeth
// filter at level 3 for a file 4% larger.
const PNG_FAST = { filterType: 4, deflateLevel: 3 };

const viewOf = async (page) => page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));

/** The whole CSS pixels of `view` that `rect` covers, rounded out as Playwright rounds an element's box and cut to the view
 *  as Playwright cuts a page clip, with `whole` false when part of `rect` lies outside the view, or null when none is inside. */
function inView(rect, view) {
  const x0 = Math.floor(rect.x + 1e-3);
  const y0 = Math.floor(rect.y + 1e-3);
  const x1 = Math.ceil(rect.x + rect.width - 1e-3);
  const y1 = Math.ceil(rect.y + rect.height - 1e-3);
  const part = { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(view.width, x1), y1: Math.min(view.height, y1) };
  if (part.x1 <= part.x0 || part.y1 <= part.y0) return null;
  const past = Math.max(-rect.x, -rect.y, rect.x + rect.width - view.width, rect.y + rect.height - view.height);
  return { ...part, whole: past < 1 };
}

/** Whether the pointer hovers an element below <body>, a hover that Chrome's clipped capture would end. */
const hovering = (page) => page.evaluate(() => {
  const hovered = [...document.querySelectorAll(":hover")].pop();
  return !!hovered && hovered !== document.documentElement && hovered !== document.body;
});

/** The `part` of a whole-view shot of `page`, encoded and written as `page.screenshot(options)` would. */
async function cut(page, part, view, options, shootView) {
  const { x0, y0, x1, y1 } = part;
  const { path: file, clip: _clip, type, quality, fullPage: _full, ...rest } = options;
  const whole = PNG.sync.read(await shootView.call(page, { ...rest, type: "png" }));
  const k = whole.width / view.width;
  const left = Math.round(x0 * k);
  const top = Math.round(y0 * k);
  const width = Math.min(whole.width, Math.round(x1 * k)) - left;
  const height = Math.min(whole.height, Math.round(y1 * k)) - top;
  const shot = new PNG({ width, height });
  PNG.bitblt(whole, shot, left, top, width, height, 0, 0);
  const jpeg = (type ?? (file && /\.jpe?g$/i.test(file) ? "jpeg" : "png")) === "jpeg";
  const bytes = jpeg ? jpegjs.encode({ data: shot.data, width, height }, quality ?? 80).data : PNG.sync.write(shot, PNG_FAST);
  if (file) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  return bytes;
}

let patched = false;

/** Makes page.screenshot({ clip }) and every locator or element screenshot cut its part from a whole-view shot. Patches the
 *  Page and ElementHandle classes once, from `page`, so pages of every context get it. */
export async function keepHoverInShots(page) {
  if (patched) return;
  patched = true;
  const handle = await page.evaluateHandle(() => document.documentElement);
  const Page = Object.getPrototypeOf(page);
  const Handle = Object.getPrototypeOf(handle);
  await handle.dispose();
  const shootView = Page.screenshot;
  const shootElement = Handle.screenshot;
  Page.screenshot = async function (options = {}) {
    if (!options.clip || options.fullPage) return shootView.call(this, options);
    const view = await viewOf(this);
    const part = inView(options.clip, view);
    // With no part inside the view, Playwright's own call throws its "Clipped area" error before it captures anything.
    return part ? cut(this, part, view, options, shootView) : shootView.call(this, options);
  };
  Handle.screenshot = async function (options = {}) {
    const owner = (await this.ownerFrame())?.page();
    if (!owner) return shootElement.call(this, options);
    await this.scrollIntoViewIfNeeded({ timeout: options.timeout });
    const box = await this.boundingBox();
    if (!box) return shootElement.call(this, options);
    const view = await viewOf(owner);
    const part = inView(box, view);
    if (part?.whole) return cut(owner, part, view, options, shootView);
    if (!(await hovering(owner))) return shootElement.call(this, options);
    if (part) return cut(owner, part, view, options, shootView);
    throw new Error(`the element lies outside the ${view.width}x${view.height} view at ${JSON.stringify(box)} while the pointer holds a hover, and Chrome can shoot it only by moving the view, which ends the hover; move the pointer off first or shoot the view`);
  };
}
