/**
 * Reloads a page that runs an older web build than the server at a moment when nothing is lost: the tab is hidden or out of focus, no
 * send is on its way, and nothing waits that only this page holds, such as an attached image not sent yet or a Not delivered send whose
 * image never uploaded. Typed drafts stay in localStorage (Composer) and kept sends in held-sends.ts, so the next page shows both. On 11-04
 * a tab loaded before b2058046 sent images in a shape the new server refused, and the owner's post came back Not delivered.
 *
 * The page loads the new build's files before it reloads (`warmBuild`), so the reload takes them from the browser's cache. On 12-02 his
 * Mac app's 6 release reloads fetched 245 to 336 KB of new files and took 1.0 to 3.6 s to their first frame. On a 230 ms round trip a
 * release reload took 2.8 s p50 in Chromium and 3.8 s in WebKit with 327 KB of new files, and 2.0 s in both with the files loaded ahead
 * (~/work/d2-page-load/summary.md).
 */

const holds = new Set<string>();
let wanted = false;
let reloading = false;
let warmed: Promise<void> | undefined;

/** The page called location.reload() for a newer build, so a call that fails from here on is its own reload's abort. */
export const pageReloading = (): boolean => reloading;

/** Something only this page holds; the page does not reload until it is released. */
export function holdReload(key: string): void {
  holds.add(key);
}

export function releaseReload(key: string): void {
  if (holds.delete(key)) tryReload();
}

/** The page is stale: load the new build's files, then reload at the first safe moment, now or when the tab is next hidden or loses focus. */
export function reloadWhenSafe(): void {
  if (wanted || typeof window === "undefined") return;
  wanted = true;
  warmed = warmBuild();
  document.addEventListener("visibilitychange", tryReload);
  window.addEventListener("blur", tryReload);
  tryReload();
}

const safe = (): boolean => wanted && !reloading && !holds.size && (document.hidden || !document.hasFocus());

function tryReload(): void {
  if (!safe()) return;
  void warmed?.then(() => {
    if (!safe()) return;
    reloading = true;
    location.reload();
  });
}

/** One file the served index.html names, as the link that preloads it into this document's caches. */
export type BuildFile = { href: string; rel: "modulepreload" | "preload"; as?: string; type?: string };

/**
 * The files the served index.html names: its entry script, module preloads, style sheets and preloaded fonts, each as a link of the kind
 * that loads it the way the reload will. Each has a hashed name the server caches a year (server/http.ts `serveFile`). A plain fetch() did
 * not do: on 12-02 a WebKit reload after a fetch() of each file fetched every file of the build again, 514 KB, where only the 245 KB index
 * script was new; with these links it fetched none (~/work/d2-page-load/summary.md).
 */
export function buildFiles(html: string, base: string): BuildFile[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const origin = new URL(base).origin;
  const files = new Map<string, BuildFile>();
  for (const tag of Array.from(doc.querySelectorAll('script[type="module"][src], link[rel="modulepreload"][href], link[rel="stylesheet"][href], link[rel="preload"][href][as]'))) {
    const script = tag.tagName === "SCRIPT";
    const url = new URL(tag.getAttribute(script ? "src" : "href")!, base);
    if (url.origin !== origin || !url.pathname.startsWith("/assets/") || files.has(url.href)) continue;
    const kind = tag.getAttribute("rel");
    const rel = script || kind === "modulepreload" ? "modulepreload" : "preload";
    const as = rel === "modulepreload" ? undefined : kind === "stylesheet" ? "style" : tag.getAttribute("as")!;
    const type = tag.getAttribute("type") ?? undefined;
    files.set(url.href, { href: url.href, rel, ...(as ? { as } : {}), ...(rel === "preload" && type ? { type } : {}) });
  }
  return [...files.values()];
}

/** Loads one file of the new build into the browser's caches through a link, and settles once it loaded or failed. */
const preload = (file: BuildFile): Promise<void> => new Promise(resolve => {
  const link = document.createElement("link");
  link.rel = file.rel;
  if (file.as) link.as = file.as;
  if (file.type) link.type = file.type;
  link.crossOrigin = "anonymous";
  link.onload = link.onerror = () => resolve();
  link.href = file.href;
  document.head.append(link);
});

/** Loads the new build's files into the browser's caches; a failure only leaves the reload to fetch them itself. */
async function warmBuild(): Promise<void> {
  try {
    const page = await fetch("/", { cache: "no-store" });
    if (!page.ok) return;
    await Promise.all(buildFiles(await page.text(), location.href).map(preload));
  } catch {
    // The reload fetches what is missing.
  }
}
