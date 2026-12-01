import { expect, test } from "@playwright/test";

/**
 * Chrome installs sw factory as its own app window: the page links a manifest the server sends as application/manifest+json, every icon it
 * names loads at the size it states, and Chrome's own installability check finds nothing missing.
 */

type Icon = { src: string; sizes: string; type: string; purpose?: string };

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(bytes: Buffer): string {
  expect(bytes.subarray(1, 4).toString("latin1")).toBe("PNG");
  return `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`;
}

test("the manifest and every icon it names load with their type and size", async ({ request }) => {
  const res = await request.get("/manifest.webmanifest");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("application/manifest+json");
  const manifest = (await res.json()) as { id: string; name: string; start_url: string; scope: string; display: string; icons: Icon[] };
  expect(manifest).toMatchObject({ id: "/", name: "sw factory", start_url: "/", scope: "/", display: "standalone" });
  expect(manifest.icons.map(icon => `${icon.sizes} ${icon.purpose ?? "any"}`).sort()).toEqual(["192x192 any", "512x512 any", "512x512 maskable"]);
  for (const icon of [...manifest.icons, { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }]) {
    const got = await request.get(icon.src);
    expect(got.status(), icon.src).toBe(200);
    expect(got.headers()["content-type"], icon.src).toBe(icon.type);
    expect(pngSize(await got.body()), icon.src).toBe(icon.sizes);
  }
});

test("Chrome finds the page installable", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
  const cdp = await page.context().newCDPSession(page);
  const { errors: manifestErrors } = (await cdp.send("Page.getAppManifest")) as { errors: { message: string }[] };
  expect(manifestErrors).toEqual([]);
  const { installabilityErrors } = (await cdp.send("Page.getInstallabilityErrors")) as { installabilityErrors: { errorId: string }[] };
  // A Playwright context is an incognito profile, where Chrome installs nothing; every other reason would block the install.
  expect(installabilityErrors.filter(error => error.errorId !== "in-incognito")).toEqual([]);
});

test("the installed window's title bar takes the top bar's color in dark mode", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("chat.colorMode", "dark"));
  await page.goto("/");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#101010");
});
