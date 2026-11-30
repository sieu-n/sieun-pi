// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does Settings > Skills show a problem on
// either box? The owner posted a shot of the Tree view with "6 duplicated, 4 outdated, 16 bloated" under us-metal02 and asked to fix
// until none is left (#sw-factory-build p288, 11-30).
//
// In Chromium and in WebKit it opens #/settings/skills on the chat the rig's proxy fronts, live :5184, in a 1512 x 945 window at 2 device
// pixels a px. From the Tree view it reads the three headline counts, each folder row's red problem line, each skill row's badges and its
// "lines differ" or "in an old clone" text, and the old clones groups. From the Problem view it reads the three counts and each group's
// title and row count. From Review cleanup it reads how many items wait. It saves a shot of each view as it opens and one of the Tree and
// the Problem view in a window as tall as its content.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, and the rig's proxy refuses every write but the
// sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/skills-problems
// It writes runs/<label>/skills-problems-<pass>.json and skills-problems-<pass>-<engine>-<tree|problem|review>[-all].png.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `skills-problems-${pass}.json`), JSON.stringify({ pass, version: me.version, web: me.web, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx, join(out, `skills-problems-${pass}-${engine.name()}`)));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`skills-problems:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function tall(page, shot, selector) {
  const height = await page.evaluate((sel) => {
    let node = document.querySelector(sel);
    let most = 0;
    for (; node; node = node.parentElement) most = Math.max(most, node.scrollHeight);
    return most;
  }, selector);
  await page.setViewportSize({ width: 1512, height: Math.min(height + 200, 12_000) });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${shot}-all.png` });
  await page.setViewportSize({ width: 1512, height: 945 });
  return height;
}

async function one(browser, ctx, shot) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(90_000);
  const refused = [];
  await context.route("**/api/**", (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    refused.push(`${request.method()} ${new URL(request.url()).pathname}`);
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  try {
    await page.goto(`${ctx.base}/#/settings/skills`);
    await page.getByTestId("skills-layout-tree").waitFor();
    await page.getByTestId("tree-skill-row").first().waitFor();
    await page.waitForTimeout(1500);
    // Open every folder of the tree, so each row's red line is on the page.
    for (let round = 0; round < 8; round++) {
      const closed = page.locator('[data-testid="skills-layout-tree"] [role="treeitem"][aria-expanded="false"]');
      const n = await closed.count();
      if (!n) break;
      // A folder opens by its chevron, since a click on its line picks it; an old clones group opens by its line.
      for (let i = n - 1; i >= 0; i--) {
        const item = closed.nth(i);
        const clutter = (await item.getAttribute("data-testid")) === "tree-clutter";
        await item.locator(clutter ? ":scope > .line" : ":scope > .line > .chevron").click().catch(() => {});
      }
      await page.waitForTimeout(300);
    }
    const tree = await page.evaluate(() => {
      const text = node => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
      const root = document.querySelector('[data-testid="skills-layout-tree"]');
      const counts = Object.fromEntries([...root.querySelectorAll('[data-testid^="tree-count-"]')].map(b => [b.dataset.testid.replace("tree-count-", ""), text(b)]));
      const items = [...root.querySelectorAll('[role="treeitem"]')].map(item => ({
        id: item.dataset.treeId ?? "", clutter: item.dataset.testid === "tree-clutter", stale: item.querySelector(":scope > .line")?.classList.contains("stale") ?? false,
        text: text(item.querySelector(":scope > .line")).slice(0, 260), warn: text(item.querySelector(":scope > .line .sub.warn")),
      }));
      const rows = [...root.querySelectorAll('[data-testid="tree-skill-row"]')].map(row => ({
        skill: row.dataset.skill, name: text(row.querySelector(".label")), badges: [...row.querySelectorAll(".name > :not(.label):not(.source)")].map(text),
        warn: [...row.querySelectorAll(".facts .warn")].map(text),
      }));
      return {
        counts, intro: text(root.querySelector("p")).slice(0, 400), offline: [...root.querySelectorAll('[data-testid="tree-box-offline"]')].map(text),
        folders: items.length, foldersWithProblems: items.filter(i => i.warn), oldCloneGroups: items.filter(i => i.clutter), oldClones: items.filter(i => i.stale && !i.clutter),
        rows: rows.length, rowsWithBadge: rows.filter(r => r.badges.length), rowsWithDrift: rows.filter(r => r.warn.length),
      };
    });
    await page.evaluate(() => document.querySelector('[data-testid="skills-layout-tree"]')?.scrollIntoView());
    await page.screenshot({ path: `${shot}-tree.png` });
    const treeHeight = await tall(page, `${shot}-tree`, '[data-testid="skills-layout-tree"]');

    await page.goto(`${ctx.base}/#/settings/skills?layout=problem`);
    await page.getByTestId("skills-layout-problem").waitFor();
    await page.getByTestId("problem-useful").waitFor();
    await page.waitForTimeout(1500);
    const problem = await page.evaluate(() => {
      const text = node => (node?.textContent ?? "").replace(/\s+/g, " ").trim();
      const root = document.querySelector('[data-testid="skills-layout-problem"]');
      return {
        counts: Object.fromEntries([...root.querySelectorAll('[data-testid^="problem-count-"]')].map(b => [b.dataset.testid.replace("problem-count-", ""), text(b)])),
        totals: [...root.querySelectorAll(".totals")].map(text),
        groups: [...root.querySelectorAll('[data-testid^="problem-group-"]')].map(g => ({
          kind: g.dataset.testid.replace("problem-group-", ""), title: text(g.querySelector("h2, h3")), rows: g.querySelectorAll('[data-testid="problem-skill"]').length,
        })),
      };
    });
    await page.screenshot({ path: `${shot}-problem.png` });
    const problemHeight = await tall(page, `${shot}-problem`, '[data-testid="skills-layout-problem"]');

    await page.goto(`${ctx.base}/#/settings/skills/review`);
    await page.waitForTimeout(5000);
    const review = await page.evaluate(() => ({ text: (document.querySelector("main")?.textContent ?? document.body.textContent).replace(/\s+/g, " ").trim().slice(0, 600) }));
    await page.screenshot({ path: `${shot}-review.png` });
    return { tree, treeHeight, problem, problemHeight, review, refused: [...new Set(refused)], errors };
  } finally {
    await context.close();
  }
}
