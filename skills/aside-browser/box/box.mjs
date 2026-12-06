// Headful Chrome on this host, on its own Xvfb display, with the Aside REPL's globals, so pages that need none of the owner's
// logins render here instead of in his Aside window. aside_browser starts one runner per kernel and talks JSON lines on
// stdin/stdout: {"id", "code"} in, {"id", "out"} or {"id", "error"} out, and a {"ping"} line from the kernel every minute. The
// runner exits when stdin closes or stays silent for SILENT_MS, and its display, browser and profile go with it. A kernel on the
// owner's Mac starts it here over ssh with BOX_LOOPBACK_VIA set (loopback.mjs).
import { createInterface } from "node:readline";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { hasDisplayServer, startDisplay } from "./display.mjs";
import { cacheShared, pruneShared } from "./http-cache.mjs";
import { holdLeaves } from "./leave.mjs";
import { CHROME_ARGS, guardPage, refuseInNode } from "./platforms.mjs";
import { startLoopbackTunnel } from "./loopback.mjs";
import { keepHoverInShots } from "./hover-shots.mjs";

// Chrome's profile lives in a folder named for this runner's pid namespace and pid, because Playwright makes it under os.tmpdir()
// and a SIGKILLed runner cannot remove it. Each start removes the folders of runners that are gone. A kernel in its own pid
// namespace can share /tmp with kernels in others, where its runner's pid means nothing, so a start sweeps only folders of its
// own namespace, and a folder named in the older aside-box-<pid>- form counts as the host's.
const TMP = os.tmpdir();
const PIDNS = (() => { try { return /\d+/.exec(fs.readlinkSync("/proc/self/ns/pid"))?.[0] ?? null; } catch { return null; } })();
for (const name of fs.readdirSync(TMP)) {
  const [, ns = PIDNS, pid] = /^aside-box-(?:(\d+)-)?(\d+)-/.exec(name) ?? [];
  if (!pid || ns !== PIDNS) continue;
  try { process.kill(Number(pid), 0); } catch (e) { if (e.code === "ESRCH") fs.rmSync(path.join(TMP, name), { recursive: true, force: true }); }
}
const profileRoot = fs.mkdtempSync(path.join(TMP, `aside-box-${PIDNS ? `${PIDNS}-` : ""}${process.pid}-`));
// The REPL code's relative paths, as in page.screenshot({ path: "shot.png" }) or fs.writeFileSync("x.cpuprofile"), resolve
// against this folder. The runner used to keep the skill's own folder as its cwd, and by 11-18 jobs had left 27 screenshots,
// CPU profiles and websocket dumps there, untracked in the sieun-pi checkout.
// Where ~/work is read-only or absent, the folder is ~/scratch/aside-box, else aside-box in the temp folder.
const OUT = [path.join(os.homedir(), "work"), path.join(os.homedir(), "scratch"), TMP].map((dir) => path.join(dir, "aside-box")).find((dir) => {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
});
process.chdir(OUT);
process.env.TMPDIR = profileRoot;
const cleanup = () => fs.rmSync(profileRoot, { recursive: true, force: true });
pruneShared();

// The runner exits as soon as stdin closes, even while a command still runs or Chrome still starts. On 2026-11-03 a box started
// from a Mac kernel stayed up 2.9 h with its Chrome, Xvfb and 13 processes after that kernel and its ssh end were gone: no process
// held the write end of its stdin, but the loop sat in an await that never returned and never read the end.
// A closed stdin is not the only end. The kernel pings every 60 s (aside_browser BOX_PING_S), and the runner also exits after
// SILENT_MS with no line. On 12-05 two runners that Mac jobs had started ran 56 and 48 h after both jobs were removed, because
// tailscaled here still held each ssh session open after the Mac's end was gone, so their stdin never closed.
const SILENT_MS = Number(process.env.BOX_SILENT_MS) || 300_000;
let screen = null;
let loopback = null;
let closing = false;
const shutdown = (code) => { closing = true; screen?.close(); loopback?.close(); cleanup(); process.exit(code); };
const rl = createInterface({ input: process.stdin });
const input = rl[Symbol.asyncIterator]();
let heard = Date.now();
rl.on("line", () => { heard = Date.now(); });
rl.on("close", () => shutdown(0));
// The second look runs after the loop has read stdin, so a runner that got no CPU for a while counts the lines that wait in the pipe.
const silent = () => Date.now() - heard > SILENT_MS;
setInterval(() => silent() && setImmediate(() => {
  if (!silent()) return;
  process.stderr.write(`aside-box: no line on stdin for ${Math.round((Date.now() - heard) / 1000)} s, so the kernel is gone; exiting\n`);
  shutdown(0);
}), Math.min(SILENT_MS / 5, 10_000));

// Agents never run a headless browser (owner c177, 10-27: "NEVER put it back in"), so a host with no Xvfb gets an error, not a headless Chrome.
if (!hasDisplayServer()) {
  process.stderr.write("aside-box: no Xvfb on this host, and the box browser never runs headless (c177); install Xvfb as deploy/linux/README.md (Tools, steps 3 and 4) says\n");
  cleanup();
  process.exit(1);
}
screen = await startDisplay();
loopback = process.env.BOX_LOOPBACK_VIA ? await startLoopbackTunnel(process.env.BOX_LOOPBACK_VIA) : null;
refuseInNode();
const proxy = { args: [...CHROME_ARGS, ...(loopback?.args ?? [])], ...(loopback ? { proxy: loopback.proxy } : {}) };
const chrome = process.env.BOX_CHROME || (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : chromium.executablePath());
const env = { ...process.env, DISPLAY: screen.display };
// Chromium fails every in-flight request with ERR_NETWORK_CHANGED when a host interface changes address. On us-metal02
// the CI VMs add and drop cig-N taps all day, and on 2026-10-18 a plain launch hit 158 such failures and 2 of 4 loads of
// a Vite page rendered "500 Internal Error", while the wrapper that hides netlink from Chromium hit 0 and 4 of 4 loaded.
// Chrome exits when the runner's end of its debugging pipe closes, so a SIGKILLed runner leaves no browser either.
const browser = await chromium.launch(process.platform === "linux" && process.arch === "x64"
  ? { headless: false, executablePath: new URL("./no-netlink-chromium.py", import.meta.url).pathname, env: { ...env, BOX_CHROMIUM: chrome }, ...proxy }
  : { headless: false, executablePath: chrome, env, ...proxy });
browser.on("disconnected", () => { screen.close(); loopback?.close(); cleanup(); if (!closing) process.exit(1); });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
// A walk that makes its own context, as a clean second user through page.context().browser().newContext(), gets the disk
// cache on its pages too, before their first request. On 11-14 the home report walks' fresh-user contexts asked staging
// /api/img again 634 times for pictures the cache already held, 476 of them from 23:00Z to 00:00Z.
const newContext = browser.newContext.bind(browser);
browser.newContext = async (options) => {
  const ctx = await newContext(options);
  const ready = new WeakMap();
  const share = (p) => {
    if (!ready.has(p)) ready.set(p, prepare(ctx, p));
    return ready.get(p);
  };
  ctx.on("page", share);
  const newPage = ctx.newPage.bind(ctx);
  ctx.newPage = async () => {
    const p = await newPage();
    await share(p);
    return p;
  };
  return ctx;
};
// The disk cache and the c230 platform refusal go on each page before its first request.
const prepare = (ctx, p) => Promise.all([cacheShared(ctx, p), guardPage(ctx, p)]).catch(() => {});
const ids = new WeakMap();
const cached = new WeakMap();
let next = 1;
const tabs = [];
let page = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targetId = (p) => ids.get(p);
const getTabByTargetId = (id) => tabs.find((p) => targetId(p) === id) || null;

function adopt(p) {
  if (ids.has(p)) return p;
  ids.set(p, `box-${next++}`);
  holdLeaves(p);
  cached.set(p, prepare(context, p));
  Object.defineProperty(p, "targetId", { get: () => ids.get(p) });
  const locator = p.locator.bind(p);
  p.locator = (selector, options) => locator(/^e\d+$/.test(selector) ? `aria-ref=${selector}` : selector, options);
  p.on("close", () => {
    const i = tabs.indexOf(p);
    if (i >= 0) tabs.splice(i, 1);
    if (page === p) page = tabs[tabs.length - 1] || null;
  });
  tabs.push(p);
  return p;
}
context.on("page", adopt);

async function openTab(url) {
  const p = adopt(await context.newPage());
  await cached.get(p);
  await keepHoverInShots(p);
  if (url) await p.goto(url, { waitUntil: "load", timeout: 60000 }).catch((e) => { if (!/timeout/i.test(String(e))) throw e; });
  page = p;
  return p;
}
async function closeTab(p) {
  if (p) await p.close();
}
async function listBrowserTabs() {
  return Promise.all(tabs.map(async (p) => ({ targetId: targetId(p), title: await p.title().catch(() => ""), url: p.url(), active: p === page })));
}
async function attachBrowserTab(id) {
  const p = getTabByTargetId(id);
  if (!p) throw new Error(`No open browser tab found for targetId ${id}`);
  page = p;
  return p;
}
async function attachActiveBrowserTab() {
  if (!page) throw new Error("No open box tab");
  return page;
}
async function snapshot(p, opts = {}) {
  const tree = await p._snapshotForAI();
  return { tree: typeof tree === "string" ? tree : tree.full };
}
async function annotatedScreenshot(p) {
  return { base64Image: (await p.screenshot()).toString("base64") };
}

const AsyncFunction = (async () => {}).constructor;

// `with` gives the code live bindings, so `page` changes after `await openTab(url)` inside the same call, as in the Aside REPL.
async function run(code) {
  const lines = [];
  const log = (...a) => lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  const scope = Object.create(null);
  Object.defineProperty(scope, "page", { get: () => page, set: (p) => { page = p; } });
  Object.defineProperty(scope, "tabs", { get: () => tabs });
  Object.assign(scope, { openTab, closeTab, listBrowserTabs, attachBrowserTab, attachActiveBrowserTab, getTabByTargetId,
    snapshot, annotatedScreenshot, sleep, fs, Buffer, console: { log, info: log, warn: log, error: log } });
  await new AsyncFunction("__scope", `with (__scope) {\n${code}\n}`)(scope);
  return lines.join("\n");
}

// Chrome exits on its own when this process's debugging pipe closes, so the shutdown above leaves no browser.
for await (const line of input) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if (typeof msg?.code !== "string") continue;
  try {
    process.stdout.write(JSON.stringify({ id: msg.id, out: await run(msg.code) }) + "\n");
  } catch (e) {
    process.stdout.write(JSON.stringify({ id: msg.id, error: String((e && e.stack) || e) }) + "\n");
  }
}
