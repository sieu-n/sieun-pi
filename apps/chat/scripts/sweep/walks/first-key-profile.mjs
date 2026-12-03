// A walk for the sweep's rig container: a CPU profile of the first key of a Cmd K opening in Chromium, to see which code holds the page's
// own rows past the search's round trip (p488). It writes nothing: every call but a GET is answered here with {"ok":true}.
//   SWEEP_REPS=1 sh ~/work/p155-sweep/run.sh <label> ../walks/first-key-profile
// It writes runs/<label>/first-key-profile-<pass>.json: per key, the profile's top functions by self time, each with its source excerpt.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"] });
  const result = {};
  try {
    const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
    context.setDefaultTimeout(60_000);
    await context.route("**/api/**", route => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
    const page = await context.newPage();
    const sources = new Map();
    page.on("response", async response => {
      if (/\/assets\/.*\.js$/.test(response.url())) sources.set(response.url(), await response.text().catch(() => ""));
    });
    await page.goto(`${ctx.base}/`);
    await page.locator("button.search-pill").waitFor();
    await page.waitForTimeout(8000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
    result.keys = [];
    for (const [label, typed] of [["first", "p"], ["second", "r"], ["reopen-first", "d"]]) {
      if (label !== "second") {
        if (label === "reopen-first") {
          await page.keyboard.press("Escape");
          await page.waitForTimeout(800);
        }
        await page.locator("button.search-pill").click();
        const field = page.locator("[data-search-palette]").getByRole("combobox");
        await field.waitFor();
        await field.fill("");
        await page.waitForTimeout(1000);
      }
      await cdp.send("Profiler.start");
      await page.locator("[data-search-palette]").getByRole("combobox").press(typed);
      await page.waitForTimeout(150);
      const { profile } = await cdp.send("Profiler.stop");
      result.keys.push({ label, typed, ...summarize(profile, sources) });
      await page.waitForTimeout(1500);
    }
  } catch (error) {
    result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
  } finally {
    await browser.close();
  }
  writeFileSync(join(out, `first-key-profile-${pass}.json`), JSON.stringify(result, null, 1));
  ctx.mark(`first-key-profile:${pass}`);
}

/** Self time by function and total time under each function, the top 30 of each, with 160 characters of source at each function's start. */
function summarize(profile, sources) {
  const byId = new Map(profile.nodes.map(node => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
  const self = new Map();
  const total = new Map();
  const deltas = profile.timeDeltas;
  const keyOf = frame => `${frame.functionName || "(anon)"} ${frame.url.split("/").pop()}:${frame.lineNumber}:${frame.columnNumber}`;
  const frames = new Map();
  let busy = 0;
  profile.samples.forEach((id, i) => {
    const ms = (deltas[i + 1] ?? 0) / 1000;
    const node = byId.get(id);
    if (!node || ["(idle)", "(program)"].includes(node.callFrame.functionName)) return;
    busy += ms;
    const k = keyOf(node.callFrame);
    frames.set(k, node.callFrame);
    self.set(k, (self.get(k) ?? 0) + ms);
    const seen = new Set();
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const f = byId.get(at).callFrame;
      const kk = keyOf(f);
      if (seen.has(kk)) continue;
      seen.add(kk);
      frames.set(kk, f);
      total.set(kk, (total.get(kk) ?? 0) + ms);
    }
  });
  const excerpt = k => {
    const f = frames.get(k);
    const text = sources.get(f.url);
    if (!text || f.lineNumber < 0) return "";
    const line = text.split("\n")[f.lineNumber] ?? "";
    return line.slice(f.columnNumber, f.columnNumber + 160);
  };
  const top = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, ms]) => ({ k, ms: Math.round(ms * 10) / 10, src: excerpt(k) }));
  return { busyMs: Math.round(busy), self: top(self), total: top(total) };
}
