// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does a popover scale up where it sits?
// Until 11-30 a popover's position was `transform: translate()`, which its enter animation's `scale: 0.97` shrinks too, so each one also
// slid in from the window's top left by 3% of its offset, 30 px at x 900 (web/src/lib/ui/Popover.svelte, ~/work/send-scroll-red).
//
// In Chromium and in WebKit it opens the sweep's own channel on the chat the rig's proxy fronts, live :5184, and opens the profile menu and
// the channel's Members popover, both at the window's right edge, 5 times each. A page script reads the popover's box at every frame from
// the click to the end of its animation. `slide` is the most its centre sat away from where it ended, in px: under 1 when it scales in
// place. `inAnimation` counts the frames read while it was still smaller than at its end, so 0 there means the walk saw no animation.
// It writes nothing: the walk only clicks two buttons, and the rig's proxy refuses every write but the sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/popover-enter
// It writes runs/<label>/popover-enter-<pass>.json.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const TRIES = 5;

export default async function run(ctx) {
  const outFile = process.argv[4];
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(dirname(outFile), `popover-enter-${pass}.json`), JSON.stringify({ pass, version: about.version, web: about.web, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`popover-enter:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 2000));
  }
}

/** The box of the newest placed popover at each frame, from now until its animation ended. */
const frames = page => page.evaluate(() => new Promise(resolve => {
  const read = [];
  const started = performance.now();
  const tick = () => {
    const popover = [...document.querySelectorAll(".popover.measured")].at(-1);
    if (popover) {
      const box = popover.getBoundingClientRect();
      read.push({ t: Math.round(performance.now() - started), x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width, right: box.right });
      if (read.length > 1 && popover.getAnimations().every(animation => animation.playState === "finished")) return resolve(read);
    }
    // A popover that never came ends the read; its animation takes 180 ms.
    if (performance.now() - started > 10_000) return resolve(read);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}));

async function one(browser, ctx) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(30_000);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  try {
    await page.goto(`${ctx.base}/#/c/${ctx.fixture.room}`);
    await page.getByTestId("timeline").first().waitFor();
    const targets = [
      { name: "profile menu", button: page.getByRole("button", { name: /^Profile/ }) },
      { name: "members popover", button: page.getByTestId("channel-members") },
    ];
    const opened = [];
    for (const target of targets) {
      for (let n = 1; n <= TRIES; n++) {
        const reading = frames(page);
        await target.button.click();
        const read = await reading;
        await page.keyboard.press("Escape");
        await page.locator(".popover.measured").waitFor({ state: "detached" });
        const end = read.at(-1);
        if (!end) {
          opened.push({ target: target.name, try: n, frames: 0 });
          continue;
        }
        opened.push({
          target: target.name,
          try: n,
          frames: read.length,
          inAnimation: read.filter(frame => frame.width < end.width - 0.5).length,
          slide: Math.round(Math.max(...read.map(frame => Math.hypot(frame.x - end.x, frame.y - end.y))) * 100) / 100,
          ms: end.t - read[0].t,
          fromRightEdge: Math.round(1440 - end.right),
          x: Math.round(end.x),
          y: Math.round(end.y),
        });
      }
    }
    return { opened, errors };
  } finally {
    await context.close();
  }
}
