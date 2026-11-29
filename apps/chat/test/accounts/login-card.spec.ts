import { expect, test, type Page } from "@playwright/test";
import { INSTALLED_MAC_APP } from "../shell/installed-mac-app.mjs";
import { openAccounts, showProvider, type AccountLogin } from "./helpers.ts";

/**
 * Every button of the Add account card, in a browser and in the Mac app. The owner clicked "Open sign-in page" in the Mac app and nothing
 * happened (#sw-factory-build p273, 11-30): the app's opener plugin cancelled the click and called a command the app does not allow.
 */
// A box with 80 busy cores slows a cold page and a new window, so each walk gets 90 s.
test.describe.configure({ timeout: 90_000 });

const LOGIN = "/api/accounts/login";
const CLAUDE: AccountLogin = { id: "card-claude", provider: "anthropic", account: null, status: "waiting", url: "https://claude.ai/oauth/authorize?fixture=1", manualUrl: null, code: null, paste: true, message: null };
const CODEX: AccountLogin = { id: "card-codex", provider: "openai-codex", account: null, status: "waiting", url: "https://auth.openai.com/codex/device", manualUrl: null, code: "ABCD-1234", paste: false, message: null };

/**
 * One sign-in of this page alone. The server runs one sign-in for the whole box and the actions spec starts its own, so every login call
 * of this page is answered here: a start answers `started`, a paste signs in, a cancel cancels. The provider's pages are answered here too.
 */
async function serveLogin(page: Page, started: AccountLogin): Promise<{ posts: string[]; set: (login: AccountLogin) => void }> {
  const posts: string[] = [];
  let login: AccountLogin | null = null;
  await page.route(url => url.pathname.startsWith(LOGIN), async route => {
    const path = new URL(route.request().url()).pathname.slice(LOGIN.length);
    if (route.request().method() === "POST") {
      posts.push(path || "/start");
      if (path === "") login = started;
      else if (path === "/cancel") login = { ...started, status: "cancelled" };
      else login = { ...started, status: "done", paste: false, message: "Added fixture@example.test." };
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify(login) });
  });
  await page.context().route(url => url.hostname === "claude.ai" || url.hostname === "auth.openai.com", route => route.fulfill({ contentType: "text/html", body: "<title>provider sign-in</title>" }));
  return { posts, set: next => (login = next) };
}

/** Clicks the card's "Open sign-in page" a few seconds in, after the page's once-a-second read has redrawn the card, and returns the window it opens. */
async function openSignIn(page: Page, title: string): Promise<Page> {
  const open = page.getByRole("region", { name: title }).getByRole("link", { name: "Open sign-in page" });
  await expect(open).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2500);
  const [opened] = await Promise.all([page.context().waitForEvent("page", { timeout: 30_000 }), open.click()]);
  return opened;
}

for (const shell of ["a browser", "the Mac app"] as const) {
  test(`Open sign-in page opens the provider's page in ${shell}, for Claude and for Codex`, async ({ page }) => {
    if (shell === "the Mac app") await page.addInitScript(INSTALLED_MAC_APP);
    for (const [started, label] of [[CLAUDE, "Claude"], [CODEX, "Codex"]] as const) {
      await page.unrouteAll({ behavior: "wait" });
      const served = await serveLogin(page, started);
      await openAccounts(page);
      await showProvider(page, started.provider);
      await page.getByRole("button", { name: `Add ${label} account` }).click();
      const opened = await openSignIn(page, `Add a ${label} account`);
      await expect(opened).toHaveURL(started.url!);
      await opened.close();
      // The Mac app's click script never reaches its refused command, and the card is still there to take the code.
      if (shell === "the Mac app") expect(await page.evaluate(() => (window as unknown as { openerCalls: number }).openerCalls)).toBe(0);
      await page.getByRole("region", { name: `Add a ${label} account` }).getByRole("button", { name: "Cancel" }).click();
      await expect(page.getByText("Sign-in cancelled.")).toBeVisible();
      expect(served.posts).toEqual(["/start", "/cancel"]);
    }
  });

  test(`every other button of the Add account card answers a click in ${shell}`, async ({ page, context }) => {
    if (shell === "the Mac app") await page.addInitScript(INSTALLED_MAC_APP);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const served = await serveLogin(page, CODEX);
    await openAccounts(page);

    // Codex: Copy code, then Cancel and the cancelled card's Close.
    await showProvider(page, "openai-codex");
    const add = page.getByRole("button", { name: "Add Codex account" });
    await add.click();
    const codex = page.getByRole("region", { name: "Add a Codex account" });
    await codex.getByRole("button", { name: "Copy code" }).click();
    await expect(codex.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ABCD-1234");
    await expect(add).toBeDisabled();
    await codex.getByRole("button", { name: "Cancel" }).click();
    await expect(codex.getByText("Sign-in cancelled.")).toBeVisible();
    await expect(add).toBeEnabled();
    await codex.getByRole("button", { name: "Close" }).click();
    await expect(codex).toHaveCount(0);

    // A failed sign-in: Try again starts a new one, and Close hides the card.
    await add.click();
    served.set({ ...CODEX, status: "failed", message: "The device code ran out." });
    await expect(codex.getByText(/The sign-in failed\. The device code ran out\./)).toBeVisible();
    await codex.getByRole("button", { name: "Try again" }).click();
    await expect(codex.getByRole("link", { name: "Open sign-in page" })).toBeVisible();
    served.set({ ...CODEX, status: "failed", message: "The device code ran out." });
    await expect(codex.getByText(/The sign-in failed\./)).toBeVisible();
    await codex.getByRole("button", { name: "Close" }).last().click();
    await expect(codex).toHaveCount(0);
    expect(served.posts).toEqual(["/start", "/cancel", "/start", "/start"]);

    // Claude: Submit waits for a pasted line, then signs in, and Done hides the card.
    await page.unrouteAll({ behavior: "wait" });
    const claudeServed = await serveLogin(page, CLAUDE);
    await showProvider(page, "anthropic");
    await page.getByRole("button", { name: "Add Claude account" }).click();
    const claude = page.getByRole("region", { name: "Add a Claude account" });
    const submit = claude.getByRole("button", { name: "Submit" });
    await expect(submit).toBeDisabled();
    await claude.getByRole("textbox", { name: "Callback URL or sign-in code" }).fill("fixture-code#fixture-state");
    await submit.click();
    await expect(claude.getByText(/Signed in\. Added fixture@example\.test\./)).toBeVisible();
    await claude.getByRole("button", { name: "Done" }).click();
    await expect(claude).toHaveCount(0);
    expect(claudeServed.posts).toEqual(["/start", "/paste"]);
  });
}
