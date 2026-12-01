// A walk for the sweep's rig container: can a phone add sw factory to its home screen (#sw-factory-build p290)? In Chromium as a Pixel 7 and
// in WebKit as an iPhone 15 it opens the sweep's test room on live :5184, reads the head tags a home screen install uses, loads the manifest
// and every icon it names, and shoots the phone-size page. It writes nothing: each page call outside a GET is answered here with {"ok":true}.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/installable
// It writes runs/<label>/installable.json and installable-<engine>.png. The second pass of the rig ("kept") does nothing.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit, devices } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const room = ctx.fixture.room;
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  for (const [engine, device] of [[chromium, devices["Pixel 7"]], [webkit, devices["iPhone 15"]]]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      const context = await browser.newContext({ ...device, ignoreHTTPSErrors: true });
      context.setDefaultTimeout(60_000);
      await context.route("**/api/**", route => route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
      const page = await context.newPage();
      await page.goto(`${ctx.base}/#/c/${room}`);
      await page.locator("section.conversation").first().waitFor();
      await page.waitForTimeout(2500);
      Object.assign(result, await page.evaluate(async () => {
        const attr = (selector, name) => document.querySelector(selector)?.getAttribute(name) ?? null;
        const head = {
          manifest: attr('link[rel="manifest"]', "href"), touchIcon: attr('link[rel="apple-touch-icon"]', "href"), icon: attr('link[rel="icon"]', "href"),
          appleTitle: attr('meta[name="apple-mobile-web-app-title"]', "content"), themeColor: attr('meta[name="theme-color"]', "content"),
        };
        const got = await fetch(head.manifest);
        const manifest = await got.json();
        const load = async src => {
          const r = await fetch(src);
          const img = await createImageBitmap(await r.blob());
          return { src, status: r.status, type: r.headers.get("content-type"), size: `${img.width}x${img.height}` };
        };
        const icons = [];
        for (const icon of manifest.icons) icons.push({ ...(await load(icon.src)), states: icon.sizes, purpose: icon.purpose });
        icons.push({ ...(await load(head.touchIcon)), states: "180x180" });
        return { head, manifestType: got.headers.get("content-type"), manifest: { name: manifest.name, display: manifest.display, start_url: manifest.start_url }, icons };
      }));
      result.ok = result.manifestType === "application/manifest+json" && result.icons.every(icon => icon.status === 200 && icon.size === icon.states);
      await page.screenshot({ path: join(out, `installable-${engine.name()}.png`) });
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    writeFileSync(join(out, "installable.json"), JSON.stringify({ version: about.version, web: about.web, room, results }, null, 1));
    ctx.mark(`installable:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}
