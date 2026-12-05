import { expect, test } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";

/**
 * A page told of a new build loads the files the served index.html names before its release reload (api/reload.ts `warmBuild`), so the
 * reload takes them from the browser's cache. On 12-02 his Mac app's release reloads fetched 245 to 336 KB of new files on a 230 ms round
 * trip and took 1.0 to 3.6 s to their first frame (~/work/d2-page-load/summary.md).
 */
test("a page told of a new build loads each file of the served index.html, and reloads only once they came", async ({ page, request }) => {
  const served = await (await request.get("/")).text();
  const files = [...new Set([...served.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match => match[1]!))];
  const entry = served.match(/<script type="module"[^>]*src="(\/assets\/[^"]+)"/)![1]!;
  expect(files.length).toBeGreaterThan(3);

  // The server names its web build in the live socket's hello; another name than this page's reads as a new release, once. The count sits
  // in the page's sessionStorage, so the hello after the reload passes as it came.
  await fakeLive(page, {
    fromServer: text => {
      const event = text.startsWith('{"type":"hello"') ? (JSON.parse(text) as { me?: { web?: string } }) : null;
      if (!event?.me) return text;
      const hellos = Number(sessionStorage.getItem("warm:hellos") ?? 0) + 1;
      sessionStorage.setItem("warm:hellos", String(hellos));
      return hellos === 1 ? JSON.stringify({ ...event, me: { ...event.me, web: "/assets/index-next.js" } }) : text;
    },
  });
  // The page reads the served index.html with fetch(); its answer here names each file with a query, as a new build names new files, since
  // a page loads no file again that it holds. Each such file passes the second route, and the entry script is held back.
  await page.route(url => url.pathname === "/", async route => {
    if (route.request().resourceType() !== "fetch") return route.continue();
    const answer = await route.fetch();
    await route.fulfill({ response: answer, body: (await answer.text()).replace(/(\/assets\/[^"]+)"/g, '$1?next"') });
  });
  const seen = new Set<string>();
  let held: (() => Promise<void>) | undefined;
  await page.route("**/assets/**", route => {
    const url = new URL(route.request().url());
    if (url.search !== "?next") return route.continue();
    seen.add(url.pathname);
    if (url.pathname === entry && !held) held = () => route.continue();
    else return route.continue();
  });
  await page.goto("/#/settings/usage");
  await expect(page.getByText("A new version of the chat is out")).toBeVisible();
  await expect.poll(() => files.filter(file => !seen.has(file))).toEqual([]);

  // He switches away while the entry script still loads: the page waits for it.
  await page.evaluate(() => {
    (window as unknown as { __stayed: boolean }).__stayed = true;
    document.hasFocus = () => false;
    dispatchEvent(new Event("blur"));
  });
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(true);

  const reloaded = page.waitForEvent("load");
  await held!();
  await reloaded;
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBeUndefined();
});
