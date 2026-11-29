// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does a click on "Open sign-in page" in the
// Add account card of Settings > Accounts open the provider's page, and does every other button of the card answer its click? The owner
// wrote "button to Open sign in in Add account isnt clickable btw" (#sw-factory-build p273, 11-30). He uses the Mac app, whose opener
// plugin cancelled the click and called a command the app does not allow (test/shell/installed-mac-app.mjs).
//
// In Chromium and in WebKit, as a browser and as that installed Mac app, on the chat the rig's proxy fronts, live :5184:
//   1. when a sign-in runs on the box (start one first, see below), the page shows its card, and a mouse click on the card's
//      "Open sign-in page" must open the provider's real page in a new window. The walk shoots that window and touches nothing in it.
//   2. with every login call answered here, so the box's pool hears nothing: Add account for Claude and for Codex, Open sign-in page,
//      Submit, Done, Copy code, Cancel and Close.
// It writes nothing: the page's every call but a GET is answered here, and the rig's proxy refuses every write but the sweep's own.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/sign-in-link
// For part 1, start one sign-in on the box just before, name it in the rig's data folder, and cancel it once the walk has written
// runs/<label>/sign-in-link-real-done, since a sign-in holds the box's one login slot:
//   curl -s -X POST -H 'content-type: application/json' -d '{"provider":"anthropic","account":null}' http://127.0.0.1:5184/api/accounts/login
//   echo '{"real":"<its id>"}' > ~/work/p155-sweep/rig/sign-in-link.json
//   curl -s -X POST -H 'content-type: application/json' -d '{"id":"<its id>"}' http://127.0.0.1:5184/api/accounts/login/cancel
// Without that file, or when the box's running sign-in is another one, the walk does part 2 only.
// It writes runs/<label>/sign-in-link.json and sign-in-link-<engine>-<shell>-<what>.png. The second pass of the rig ("kept") does nothing.
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INSTALLED_MAC_APP } from "../../../test/shell/installed-mac-app.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

const LOGIN = "/api/accounts/login";
const CLAUDE = { id: "walk-claude", provider: "anthropic", account: null, status: "waiting", url: "https://claude.ai/oauth/authorize?walk=1", manualUrl: null, code: null, paste: true, message: null };
const CODEX = { id: "walk-codex", provider: "openai-codex", account: null, status: "waiting", url: "https://auth.openai.com/codex/device", manualUrl: null, code: "ABCD-1234", paste: false, message: null };
const RUNNING = ["starting", "waiting", "finishing"];
const place = url => { const u = new URL(url); return u.origin + u.pathname; };

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const askFile = join(dirname(dirname(out)), "rig", "sign-in-link.json");
  const ask = existsSync(askFile) ? JSON.parse(readFileSync(askFile, "utf8")) : {};
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const live = await (await fetch(`${ctx.base}${LOGIN}`)).json().catch(() => null);
  // Part 1 runs only on the sign-in the caller started for it, so the walk never opens the link of a sign-in the owner runs himself.
  const real = live && live.id === ask.real && RUNNING.includes(live.status) && live.url ? { provider: live.provider, status: live.status, url: place(live.url) } : null;
  const results = [];
  const save = () => writeFileSync(join(out, "sign-in-link.json"), JSON.stringify({ version: me.version, web: me.web, realSignIn: real, results }, null, 1));
  const each = async (part, act) => {
    for (const engine of [chromium, webkit]) {
      let browser;
      try {
        browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
        for (const shell of ["browser", "mac-app"]) {
          const name = `${engine.name()} ${browser.version()}`;
          const result = results.find(entry => entry.engine === name && entry.shell === shell) ?? results[results.push({ engine: name, shell }) - 1];
          try {
            result[part] = await act(browser, ctx, shell, join(out, `sign-in-link-${engine.name()}-${shell}`));
          } catch (error) {
            result[`${part}Error`] = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
          }
          save();
          ctx.mark(`sign-in-link:${part}:${engine.name()}:${shell}`);
          console.error(JSON.stringify({ part, ...result }).slice(0, 3000));
        }
      } finally {
        await browser?.close();
      }
    }
  };
  // Part 1 comes first in both engines, and the file below tells the caller it may cancel its sign-in.
  if (real) await each("real", realClick);
  writeFileSync(join(out, "sign-in-link-real-done"), "");
  await each("card", cardButtons);
}

async function open(browser, ctx, shell, loginRoute) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  if (shell === "mac-app") await context.addInitScript(INSTALLED_MAC_APP);
  // Chromium under automation refuses a clipboard write without the grant; WebKit takes the click as leave to write.
  if (browser.browserType().name() === "chromium") await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await context.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (loginRoute && path.startsWith(LOGIN)) return loginRoute(route, request.method(), path.slice(LOGIN.length));
    if (request.method() === "GET") return route.continue();
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  return { context, page, errors };
}

/** A mouse click on the middle of the card's link, as a hand does it, and the window it opens within 20 s, or null. */
async function clickOpen(page, context) {
  const link = page.getByTestId("account-login").getByRole("link", { name: "Open sign-in page" });
  await link.waitFor();
  // The page reads the login once a second, so the click comes after a few reads have redrawn the card.
  await page.waitForTimeout(3000);
  const box = await link.boundingBox();
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const seen = await link.evaluate((a, point) => {
    const top = document.elementFromPoint(point.x, point.y);
    const style = getComputedStyle(a);
    return { href: a.origin + a.pathname, target: a.target, onTop: a.contains(top), pointerEvents: style.pointerEvents, ariaDisabled: a.getAttribute("aria-disabled") };
  }, at);
  const opened = context.waitForEvent("page", { timeout: 20_000 }).catch(() => null);
  await page.mouse.click(at.x, at.y);
  const popup = await opened;
  const openerCalls = await page.evaluate(() => window.openerCalls ?? null);
  return { seen, popup, openerCalls };
}

/** Part 1: the box's running sign-in, its real link and the provider's real page. */
async function realClick(browser, ctx, shell, shot) {
  const { context, page, errors } = await open(browser, ctx, shell, null);
  try {
    await page.goto(`${ctx.base}/#/settings/accounts`);
    const { seen, popup, openerCalls } = await clickOpen(page, context);
    await page.screenshot({ path: `${shot}-real-card.png` });
    const result = { link: seen, opened: popup !== null, openerCalls, errors };
    if (popup) {
      await popup.waitForLoadState("domcontentloaded", { timeout: 30_000 }).catch(() => {});
      await popup.waitForTimeout(4000);
      result.window = { at: place(popup.url()), title: await popup.title().catch(() => null) };
      await popup.screenshot({ path: `${shot}-real-provider.png` }).catch(() => {});
    }
    return result;
  } finally {
    await context.close();
  }
}

/** Part 2: every button of the card, on a sign-in that only this page knows. */
async function cardButtons(browser, ctx, shell, shot) {
  let started = CLAUDE;
  let login = null;
  const posts = [];
  const { context, page, errors } = await open(browser, ctx, shell, (route, method, step) => {
    if (method === "POST") {
      posts.push(step || "/start");
      login = step === "" ? started : step === "/cancel" ? { ...started, status: "cancelled" } : { ...started, status: "done", paste: false, message: "Added walk@example.test." };
    }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(login) });
  });
  await context.route(url => url.hostname === "claude.ai" || url.hostname === "auth.openai.com", route => route.fulfill({ contentType: "text/html", body: "<title>provider sign-in, answered by the walk</title>" }));
  const steps = {};
  const step = async (name, act) => {
    try {
      steps[name] = await act();
    } catch (error) {
      steps[name] = `failed: ${String(error?.message ?? error).split("\n")[0].slice(0, 200)}`;
    }
  };
  const card = page.getByTestId("account-login");
  const tab = name => page.getByRole("tablist", { name: "Account providers" }).getByRole("tab", { name: new RegExp(`^${name}\\b`) });
  const openStep = async () => {
    const { seen, popup, openerCalls } = await clickOpen(page, context);
    const at = popup ? place(popup.url()) : null;
    await popup?.close();
    return { opened: at, onTop: seen.onTop, openerCalls };
  };
  try {
    await page.goto(`${ctx.base}/#/settings/accounts`);
    await tab("Claude").click();
    await step("Add Claude account", async () => { await page.getByRole("button", { name: "Add Claude account" }).click({ timeout: 15_000 }); await card.waitFor({ timeout: 15_000 }); return "card shown"; });
    await step("Claude: Open sign-in page", openStep);
    await page.screenshot({ path: `${shot}-claude-card.png` });
    await step("Claude: Submit", async () => {
      await card.getByRole("textbox", { name: "Callback URL or sign-in code" }).fill("walk-code#walk-state");
      await card.getByRole("button", { name: "Submit" }).click({ timeout: 15_000 });
      await card.getByText(/Signed in\./).waitFor({ timeout: 15_000 });
      return "signed in";
    });
    await step("Claude: Done", async () => { await card.getByRole("button", { name: "Done" }).click({ timeout: 15_000 }); await card.waitFor({ state: "detached", timeout: 15_000 }); return "card closed"; });
    started = CODEX;
    await tab("Codex").click();
    await step("Add Codex account", async () => { await page.getByRole("button", { name: "Add Codex account" }).click({ timeout: 15_000 }); await card.waitFor({ timeout: 15_000 }); return "card shown"; });
    await step("Codex: Open sign-in page", openStep);
    await step("Codex: Copy code", async () => {
      await card.getByRole("button", { name: "Copy code" }).click({ timeout: 15_000 });
      await card.getByRole("button", { name: "Copied" }).waitFor({ timeout: 5_000 });
      return "copied";
    });
    await page.screenshot({ path: `${shot}-codex-card.png` });
    await step("Codex: Cancel", async () => { await card.getByRole("button", { name: "Cancel" }).click({ timeout: 15_000 }); await card.getByText("Sign-in cancelled.").waitFor({ timeout: 15_000 }); return "cancelled"; });
    await step("Codex: Close", async () => { await card.getByRole("button", { name: "Close" }).click({ timeout: 15_000 }); await card.waitFor({ state: "detached", timeout: 15_000 }); return "card closed"; });
    return { steps, posts, errors };
  } finally {
    await context.close();
  }
}
