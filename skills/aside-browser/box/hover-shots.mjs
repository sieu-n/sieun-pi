// Element and clip screenshots in the box Chrome keep a hover. Chrome takes such a shot by moving the page's view onto the clip
// for one frame, and it hit-tests the pointer again in that moved view and once more after it. Playwright moves the pointer
// through CDP only, so Chrome takes the X pointer, which sits mid-screen, or the hovered point in the moved view. Either one
// misses the hovered element, and its pointerleave resets what the hover started: on 12-06 a pointerleave fired on 6 of 6
// clipped shots of a hovered test element, and on 12-05 three element shots of demo.virev.ai's SendDemo after a hover all
// showed its rest frame. A shot of the whole view moves nothing, so a clip that lies inside the view is cut from one.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const { PNG, jpegjs } = createRequire(import.meta.url)("playwright-core/lib/utilsBundle");
// pngjs tries all five row filters at deflate level 9 by default: 331 ms for a 1440x900 view, against 78 ms with the Paeth
// filter at level 3 for a file 4% larger.
const PNG_FAST = { filterType: 4, deflateLevel: 3 };

/** The `clip` part of a whole-view shot of `page`, as `page.screenshot` would return it, or null when the clip reaches 1 px
 *  or more past the view and only Chrome's clipped shot can take it. A clip past the view by less, as demo.virev.ai's `.fd`
 *  at 1440x900 ends at y 900.094, is cut to the view. */
async function cut(page, clip, options, shootView) {
  const view = page.viewportSize() ?? (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
  const past = Math.max(-clip.x, -clip.y, clip.x + clip.width - view.width, clip.y + clip.height - view.height);
  if (past >= 1) return null;
  const x0 = Math.max(0, Math.floor(clip.x));
  const y0 = Math.max(0, Math.floor(clip.y));
  const x1 = Math.min(view.width, Math.ceil(clip.x + clip.width));
  const y1 = Math.min(view.height, Math.ceil(clip.y + clip.height));
  if (x1 <= x0 || y1 <= y0) return null;
  const { path: file, clip: _clip, type, quality, fullPage: _full, ...rest } = options;
  const whole = PNG.sync.read(await shootView.call(page, { ...rest, type: "png" }));
  const k = whole.width / view.width;
  const left = Math.round(x0 * k);
  const top = Math.round(y0 * k);
  const width = Math.min(whole.width, Math.round(x1 * k)) - left;
  const height = Math.min(whole.height, Math.round(y1 * k)) - top;
  const part = new PNG({ width, height });
  PNG.bitblt(whole, part, left, top, width, height, 0, 0);
  const jpeg = (type ?? (file && /\.jpe?g$/i.test(file) ? "jpeg" : "png")) === "jpeg";
  const bytes = jpeg ? jpegjs.encode({ data: part.data, width, height }, quality ?? 80).data : PNG.sync.write(part, PNG_FAST);
  if (file) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  return bytes;
}

let patched = false;

/** Makes page.screenshot({ clip }) and every locator or element screenshot cut its part from a whole-view shot when the part
 *  lies inside the view. Patches the Page and ElementHandle classes once, from `page`, so pages of every context get it. */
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
    return (await cut(this, options.clip, options, shootView)) ?? shootView.call(this, options);
  };
  Handle.screenshot = async function (options = {}) {
    const owner = (await this.ownerFrame())?.page();
    if (!owner) return shootElement.call(this, options);
    await this.scrollIntoViewIfNeeded({ timeout: options.timeout });
    const box = await this.boundingBox();
    return (box && (await cut(owner, box, options, shootView))) ?? shootElement.call(this, options);
  };
}
