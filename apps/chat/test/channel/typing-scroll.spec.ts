/**
 * Typing and scroll delay on the fixture, on a room seeded as #sw-factory-build was on 12-01: its 42 posts with their text, 24 images and
 * reactions, and its 251 thread replies with theirs, all sent as the owner. The measuring is scripts/sweep/walks/typing-scroll.mjs, the
 * same page script and rounds the live walk uses, in WebKit and Chromium, on a fresh page and on a page after `OLD_OPENS` opens of every
 * view the fixture links, under the quiet, busy and worst loads. It is a measurement, not a check: it fails only when a cell could not run.
 *
 * WebKit needs libraries the box lacks, so it runs in Playwright's image, which serves it on 127.0.0.1:39495:
 *   docker run -d --rm --name p495-pw --network host --init --ipc=host mcr.microsoft.com/playwright:v1.64.1-noble \
 *     sh -c 'cd /tmp && npx -y playwright@1.64.1 run-server --port 39495 --host 127.0.0.1'
 * P495_WEBKIT_WS=ws://127.0.0.1:39495/ names it. Without it the test is skipped, unless P495_ENGINES leaves WebKit out, and it is
 * skipped too when P495_DIR holds no seed. Run from the repo root (the seed and the recordings live in ~/work/p495-typing-scroll-lag):
 *   TMPDIR=/tmp/p495 P495_DIR=~/work/p495-typing-scroll-lag P495_WEBKIT_WS=ws://127.0.0.1:39495/ node apps/chat/scripts/spec-clean.mjs \
 *     --files test/channel/typing-scroll.spec.ts,scripts/sweep/walks/typing-scroll.mjs -- npx playwright test test/channel/typing-scroll.spec.ts
 * P495_WEB=<a built web/dist> serves the page from that build (see below). P495_ENGINES=webkit|chromium, P495_PAGES=fresh|old and P495_LOADS=quiet,busy limit the cells; P495_OUT names the output folder.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, test, webkit, type Browser, type Page, type Route } from "@playwright/test";
// @ts-expect-error the walk is plain JavaScript
import * as walk from "../../scripts/sweep/walks/typing-scroll.mjs";

const DIR = (process.env.P495_DIR ?? join(homedir(), "work/p495-typing-scroll-lag")).replace(/^~/, homedir());
const OUT = process.env.P495_OUT ?? join(DIR, "fixture-runs", new Date().toISOString().slice(0, 16).replace(/[:T]/g, ""));
const OLD_OPENS = Number(process.env.P495_OLD_OPENS ?? 248);
const ENGINES = (process.env.P495_ENGINES ?? "webkit,chromium").split(",");
const PAGES = (process.env.P495_PAGES ?? "fresh,old").split(",");
const LOADS = (process.env.P495_LOADS ?? "quiet,busy,worst7,worst2").split(",");
const BUSY_MIN = Number(process.env.P495_BUSY_MIN ?? 5);
const WEB = process.env.P495_WEB;
const WEBKIT_WS = process.env.P495_WEBKIT_WS;

type Seed = { posts: { text: string; images: { file: string; mimeType: string }[]; reactions: string[]; replies: { text: string; images: { file: string; mimeType: string }[]; reactions: string[] }[] }[] };

test.setTimeout(4 * 60 * 60_000);
// The project runs the box's Chrome; this spec launches Playwright's own WebKit and Chromium, as the rig does. The runner's trace is
// off: it snapshots the DOM at each wheel step, which took 4 s of the 9 s of slow frames in a Chromium scroll (smoke5).
test.use({ channel: "", trace: "off", screenshot: "off", video: "off" });

test("typing and scroll on a room as big as #sw-factory-build", async ({ request, baseURL }) => {
  test.skip(!existsSync(join(DIR, "fixture-room/room.json")), `P495_DIR (${DIR}) holds no fixture-room/room.json seed`);
  test.skip(ENGINES.includes("webkit") && !WEBKIT_WS, "P495_WEBKIT_WS names no WebKit run-server; start one as the header says, or set P495_ENGINES=chromium");
  mkdirSync(OUT, { recursive: true });
  const seed = JSON.parse(readFileSync(join(DIR, "fixture-room/room.json"), "utf8")) as Seed;
  const image = (one: { file: string; mimeType: string }) => ({ data: readFileSync(join(DIR, "fixture-room/images", one.file)).toString("base64"), mimeType: one.mimeType });
  const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: "sw-factory-build-copy", members: [] } })).json()) as { id: string }).id;
  const counts = { posts: 0, replies: 0, images: 0, reactions: 0 };
  const send = async (text: string, images: { file: string; mimeType: string }[], threadRoot?: string): Promise<string> => {
    const answer = await request.post(`/api/c/${room}/send`, { data: { text, images: images.map(image), requestId: crypto.randomUUID(), ...(threadRoot ? { threadRoot } : {}) } });
    if (!answer.ok()) throw new Error(`send: ${answer.status()} ${await answer.text()}`);
    counts.images += images.length;
    return ((await answer.json()) as { item: { id: string } }).item.id;
  };
  const react = async (post: string, emojis: string[]) => {
    for (const emoji of emojis) if ((await request.post(`/api/c/${room}/posts/${post}/reactions`, { data: { emoji } })).ok()) counts.reactions++;
  };
  for (const post of seed.posts) {
    const id = await send(post.text || " ", post.images);
    counts.posts++;
    await react(id, post.reactions);
    for (const reply of post.replies) {
      const replyId = await send(reply.text || " ", reply.images, id);
      counts.replies++;
      await react(replyId, reply.reactions);
    }
  }
  const busy = walk.busyFrames(join(DIR, "recordings/busy.jsonl"), { fromRoom: "ch_14ad7a70", toRoom: room, minutes: BUSY_MIN });
  const jobs = JSON.parse(readFileSync(join(DIR, "jobs-archived.json"), "utf8"));
  const results: Record<string, unknown>[] = [];
  const save = () => writeFileSync(join(OUT, "typing-scroll.json"), JSON.stringify({ room, seeded: counts, busyFrames: busy.length, jobs: jobs.length, results }, null, 1));
  save();

  for (const name of ENGINES) {
    // The box lacks WebKit's libraries (libgtk-4 and 12 more), so WebKit runs in Playwright's image as a run-server: P495_WEBKIT_WS.
    const browser: Browser = name === "webkit" ? await webkit.connect(WEBKIT_WS!) : await chromium.launch({ headless: true, channel: undefined });
    try {
      for (const pageAge of PAGES) {
        const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2 });
        const passGets = (route: Route) => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
        await context.route("**/*", passGets);
        // P495_WEB serves the page from a build of the live release with hidden source maps (build-map.mjs in P495_DIR), so a trace's
        // functions map to the source; the fixture server would serve the release's web with the checkout's newer web/ files built in.
        if (WEB) await context.route(url => url.pathname === "/" || url.pathname.startsWith("/assets/"), route => {
          const { pathname } = new URL(route.request().url());
          const file = join(WEB, pathname === "/" ? "index.html" : pathname);
          return existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: `no ${pathname} in ${WEB}` });
        });
        await context.addInitScript(walk.meter, { tauri: true, own: !!WEB });
        const rigCss: string | undefined = await walk.macScrollerLayer(context, name === "webkit");
        const page: Page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.length < 30 && errors.push(String(error).slice(0, 200)));
        await page.goto(`${baseURL}/#/c/${room}`);
        await page.getByTestId("composer-input").first().waitFor();
        await walk.settle(page, 5000, 180_000);
        // From here the page script refuses every call but a GET itself, so the route goes and stops adding its round trip to each read.
        await context.unroute("**/*", passGets);
        if (pageAge === "old") {
          const routes = await page.evaluate(() => [...new Set([...document.querySelectorAll('a[href^="#/"]')].map(a => a.getAttribute("href")!.slice(2)))]);
          for (let n = 0; n < OLD_OPENS; n++) await walk.go(page, routes[n % routes.length]).catch((error: unknown) => errors.push(String(error).slice(0, 100)));
          await walk.go(page, `c/${room}`);
          await page.getByTestId("composer-input").first().waitFor();
          await walk.settle(page, 3000, 30_000);
        }
        const cdp = name === "chromium" ? await context.newCDPSession(page) : undefined;
        for (const load of LOADS) {
          const cell = `fixture-${name}-${pageAge}-${load}`;
          const result: Record<string, unknown> = { engine: `${name} ${browser.version()}`, page: pageAge, load, web: WEB ?? "the fixture's build", rigCss, loadBefore: Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]) };
          results.push(result);
          try {
            const rounds = load === "busy" ? Math.max(1, Math.floor((BUSY_MIN * 60) / 38)) : load === "quiet" ? 2 : 1;
            const traceFile = cdp && (pageAge === "old" || (pageAge === "fresh" && load === "quiet")) ? join(OUT, `typing-scroll-${cell}.trace.json`) : undefined;
            result.rounds = await walk.measureLoad(page, load, {
              busy, jobs, rounds, cdp, traceFile,
              onRound: (raw: unknown) => writeFileSync(join(OUT, `typing-scroll-${cell}.jsonl`), JSON.stringify(raw) + "\n", { flag: "a" }),
            });
          } catch (error) {
            result.error = String((error as Error)?.stack ?? error).split("\n").slice(0, 4).join(" | ");
          }
          result.errors = errors.slice(0, 10);
          result.loadAfter = Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
          save();
          console.log(`${cell}: ${JSON.stringify((result.rounds as { typing: unknown }[] | undefined)?.map(r => r.typing) ?? result.error)}`);
        }
        await context.close();
      }
    } finally {
      await browser.close();
    }
  }
  save();
  const failed = results.filter(result => result.error);
  if (failed.length) throw new Error(`${failed.length} cells failed: ${failed.map(result => `${result.engine} ${result.page} ${result.load}: ${result.error}`).join("; ")}`);
});
