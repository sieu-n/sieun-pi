// A walk of the composer's image upload on a phone-size screen (p493): the owner wrote on 12-01 "uploading images is kinda awkward in
// mobile" (#sw-factory-build p290). For Chromium and WebKit, each as an iPhone 15 and a Pixel 8 (390 x 844 at 3 device pixels a px, touch,
// isMobile), it walks with taps: the attach control and the file chooser it opens, one photo, five photos, a HEIC, a pasted image, a
// remove, the text box with the on-screen keyboard, a send of a 6 MB phone photo timed to its server image, the Lightbox, and a link cut in
// the middle of an upload. It writes results.json and a shot per step, so the fix jobs can run it again and compare.
//
// Locally it runs against a chat server of your own, through a link it makes in this process: 115 ms each way, 0.35 MB/s up and 1.5 MB/s
// down, the owner's link as measured on 12-01. With --desktop it also takes the desktop baseline shots (1440 x 900, no throttle) and a few
// phone shots of the empty composer.
//   PHONE_UPLOAD_BASE=http://127.0.0.1:5871 node apps/chat/scripts/sweep/walks/phone-upload.mjs [--out <dir>] [--photos <dir>]
//     [--engines chromium,webkit] [--phones iphone,pixel] [--link slow|none] [--throttle link|cdp] [--desktop] [--label before]
//   On a box with no WebKit libraries, add PHONE_UPLOAD_WS=ws://127.0.0.1:5797/ for a Playwright run-server (see `launch`).
// It makes a test channel with a test agent in it (POST /api/rooms with test: true) and archives both at the end.
//
// Through the sweep rig it walks live :5184 at the rig's link (netem 100 ms each way, no rate limit) in the fresh pass only:
//   sh ~/work/p155-sweep/run.sh <label> ../walks/phone-upload
// There it posts only in the sweep's own test channel (fixture.json `room`, no agent in it), the one room the rig's proxy lets a send
// into, reads its photos from ~/work/p155-sweep/photos/p493/, cuts the link with context.setOffline, and writes
// runs/<label>/phone-upload/. The uploaded files stay in the live images folder, since /api/uploads has no delete route.
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

const PHONES = {
  iphone: {
    name: "iPhone 15",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
    // The iOS keyboard with its suggestion bar, in CSS px on a 390 px wide iPhone in portrait.
    keyboard: 336,
  },
  pixel: {
    name: "Pixel 8",
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    // Gboard with its suggestion strip on a 412 dp wide Pixel, scaled to 390 px.
    keyboard: 300,
  },
};
const VIEW = { width: 390, height: 844 };
/** Apple's and Google's smallest comfortable touch target, in CSS px (Apple HIG 44 pt, Material 48 dp). */
const TOUCH = 44;
const PHOTO = {
  one: "iphone15pro-cart9.jpg",
  five: ["iphone15pro-cart8.jpg", "iphone15pro-trough.jpg", "pixel-8a.jpg", "iphone-6-plus.jpg", "iphone15pro-cart9.jpg"],
  heic: "iphone-img2929.heic",
  big: "iphone15pro-argus.jpg",
  cut: "pixel-8a.jpg",
};

/** The owner's phone link as measured on 12-01. */
const LINK = { delayMs: 115, upBps: 0.35e6, downBps: 1.5e6 };

/** A TCP link in front of `target` that delays each byte `delayMs` each way and sends at most `upBps` up and `downBps` down. */
export function slowLink(target, { delayMs = LINK.delayMs, upBps = LINK.upBps, downBps = LINK.downBps } = {}) {
  const pairs = new Set();
  // up and down count the bytes the link took from each side; upOut and downOut the ones it passed on after the delay.
  const bytes = { up: 0, down: 0, upOut: 0, downOut: 0 };
  let stalled = false;
  const held = [];
  const pipe = (src, dst, bps, way) => {
    const queue = [];
    let nextFree = 0, timer = null, resumeTimer = null, ended = false;
    const pump = () => {
      timer = null;
      const now = performance.now();
      while (queue.length && queue[0].at <= now) {
        const { piece } = queue.shift();
        if (stalled) held.push(() => dst.destroyed || (bytes[`${way}Out`] += piece.length, dst.write(piece)));
        else if (!dst.destroyed) { bytes[`${way}Out`] += piece.length; dst.write(piece); }
      }
      if (queue.length) timer = setTimeout(pump, Math.max(0, queue[0].at - performance.now()));
      else if (ended && !dst.destroyed) {
        if (stalled) held.push(() => dst.destroyed || dst.end());
        else dst.end();
      }
    };
    src.on("data", (buf) => {
      bytes[way] += buf.length;
      for (let i = 0; i < buf.length; i += 16384) {
        const piece = buf.subarray(i, i + 16384);
        const start = Math.max(performance.now(), nextFree);
        nextFree = start + (piece.length / bps) * 1000;
        queue.push({ piece, at: nextFree + delayMs });
      }
      // The sender sees the link's own backlog, the bytes not yet on the wire, as a phone's socket buffer fills: it pauses above 64 KB and
      // goes on once 32 KB are left. Bytes on their way through the delay do not count, or the delay would cap the rate.
      const backlog = ((nextFree - performance.now()) * bps) / 1000;
      if (stalled) src.pause();
      else if (backlog > 65536) {
        src.pause();
        clearTimeout(resumeTimer);
        resumeTimer = setTimeout(() => { if (!stalled) src.resume(); }, Math.max(0, nextFree - performance.now() - (32768 / bps) * 1000));
      }
      if (!timer) timer = setTimeout(pump, Math.max(0, queue[0].at - performance.now()));
    });
    src.on("end", () => { ended = true; if (!timer) pump(); });
  };
  const server = net.createServer((client) => {
    const up = net.connect(target.port, target.host);
    const pair = { client, up };
    pairs.add(pair);
    const drop = () => { client.destroy(); up.destroy(); pairs.delete(pair); };
    client.on("error", drop); up.on("error", drop); client.on("close", drop); up.on("close", drop);
    client.setNoDelay(true); up.setNoDelay(true);
    pipe(client, up, upBps, "up");
    pipe(up, client, downBps, "down");
  });
  return {
    bytes,
    listen: () => new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server.address().port))),
    /** Holds every byte from now on, with each socket open, as a phone that lost its signal. */
    stall: () => { stalled = true; for (const { client, up } of pairs) { client.pause(); up.pause(); } },
    /** Ends every socket of the link, as a phone whose connection dropped. */
    cut: () => { for (const { client, up } of pairs) { client.destroy(); up.destroy(); } pairs.clear(); held.length = 0; },
    restore: () => { stalled = false; for (const f of held.splice(0)) f(); for (const { client, up } of pairs) { client.resume(); up.resume(); } },
    close: () => new Promise((ok) => { for (const { client, up } of pairs) { client.destroy(); up.destroy(); } server.close(() => ok()); }),
  };
}

/**
 * Starts the engine here, or for WebKit through a Playwright run-server when PHONE_UPLOAD_WS names one, since the host has no WebKit
 * libraries: docker run -d --rm --name <name> --network host --init --ipc=host --user "$(id -u):$(id -g)" -e HOME=/tmp
 * mcr.microsoft.com/playwright:v1.64.1-noble sh -c 'cd /tmp && npx -y playwright@1.64.1 run-server --port 5797 --host 127.0.0.1'
 */
const launch = (engine) => (engine === webkit && process.env.PHONE_UPLOAD_WS
  ? webkit.connect(process.env.PHONE_UPLOAD_WS)
  : engine.launch({ headless: true, ...(engine === chromium ? { args: ["--ignore-certificate-errors"] } : {}) }));

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const round = (b) => (b ? { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) } : null);

/** The size of each visible control in the composer, and the ones under the touch size. */
async function targets(page) {
  const list = await page.locator("section.conversation [data-testid=composer]").evaluate((composer) =>
    [...composer.querySelectorAll("button, [role=button], [contenteditable=true], label, input:not([type=file])")]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; })
      .map((el) => { const r = el.getBoundingClientRect(); return { name: el.getAttribute("aria-label") || el.getAttribute("data-testid") || el.textContent.trim().slice(0, 30) || el.tagName.toLowerCase(), width: Math.round(r.width), height: Math.round(r.height) }; }));
  return { all: list, small: list.filter((t) => t.width < TOUCH || t.height < TOUCH) };
}

async function previews(page) {
  return page.locator("section.conversation [data-testid=composer]").evaluate((composer) => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }; };
    const row = composer.querySelector(".attachments");
    // Since p493 the remove button sits beside the thumb in its [data-attachment] box; before, it sat inside the thumb.
    const items = [...composer.querySelectorAll(".attachments .thumb")].map((t) => t.closest("[data-attachment]") ?? t);
    return {
      composer: box(composer),
      row: box(row),
      rowScroll: row ? { scrollWidth: row.scrollWidth, clientWidth: row.clientWidth } : null,
      thumbs: items.map((t) => {
        const img = t.querySelector("img");
        const ring = t.querySelector("[data-upload-ring]");
        return { box: box(t.querySelector(".thumb") ?? t), alt: img?.alt, drawn: !!img && img.complete && img.naturalWidth > 0, natural: img ? [img.naturalWidth, img.naturalHeight] : null, remove: box(t.querySelector(".remove button, .remove")), removeVisible: (() => { const b = t.querySelector(".remove button"); if (!b) return null; const s = getComputedStyle(b); return s.opacity !== "0" && s.visibility !== "hidden"; })(), ring: ring ? { kind: ring.getAttribute("data-upload-ring"), value: ring.querySelector("progress")?.value ?? null } : null };
      }),
      cards: [...composer.querySelectorAll(".attachments [data-testid=file-card]")].map((c) => ({ box: box(c), text: c.textContent.trim().slice(0, 60) })),
      progress: [...composer.querySelectorAll("progress, [role=progressbar], [aria-busy=true], .spinner")].length,
    };
  });
}

/** Watches the upload and send calls of a context: start, end, status and the bytes each upload carried. */
function watchCalls(context) {
  const calls = [];
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() !== "POST" || !/^\/api\/(uploads|c\/[^/]+\/send)/.test(url.pathname)) return;
    const call = { kind: url.pathname.startsWith("/api/uploads") ? "upload" : "send", at: Date.now(), request };
    calls.push(call);
  });
  const done = async (request, failure) => {
    const call = calls.find((c) => c.request === request);
    if (!call) return;
    call.end = Date.now();
    if (failure) call.failed = failure;
    try { call.status = (await request.response())?.status(); } catch {}
    try { call.bytes = Number((await request.allHeaders())["content-length"]) || (await request.sizes()).requestBodySize; } catch { call.bytes = request.postDataBuffer()?.length; }
  };
  context.on("requestfinished", (r) => done(r));
  context.on("requestfailed", (r) => done(r, r.failure()?.errorText ?? "failed"));
  return {
    calls,
    view: (from = 0) => calls.map(({ request, ...c }) => ({ ...c, at: c.at - from, ...(c.end ? { end: c.end - from, ms: c.end - c.at } : {}) })),
  };
}

/** The state of the newest own post that holds `tag`: its send line, its images and the send button. */
async function sendView(page, tag) {
  return page.evaluate((tag) => {
    const rows = [...document.querySelectorAll("section.conversation .row")].filter((r) => r.textContent.includes(tag));
    const row = rows.at(-1);
    const send = document.querySelector("section.conversation [data-testid=send]");
    const img = row?.querySelector(".images img");
    return {
      row: !!row,
      id: row?.closest("[data-message-id]")?.getAttribute("data-message-id") ?? null,
      state: row?.querySelector("[data-send-state]")?.textContent.trim() ?? null,
      img: img ? { src: (img.currentSrc || img.src).slice(0, 80), drawn: img.complete && img.naturalWidth > 0, box: (({ width, height }) => [Math.round(width), Math.round(height)])(img.getBoundingClientRect()) } : null,
      sendButton: send ? { disabled: send.disabled, label: send.getAttribute("aria-label") } : null,
      progress: row ? row.querySelectorAll("progress, [role=progressbar], .spinner").length : 0,
      ring: (() => { const r = row?.querySelector("[data-upload-ring]"); return r ? { kind: r.getAttribute("data-upload-ring"), value: r.querySelector("progress")?.value ?? null } : null; })(),
      retry: !!row?.querySelector("button.retry, [aria-label^='Upload'][aria-label$='again']"),
      toasts: [...document.querySelectorAll("[data-sonner-toast], .toast, [role=status]")].map((t) => t.textContent.trim()).filter(Boolean).slice(0, 4),
    };
  }, tag);
}

/** The control a phone user taps for photos: Add photos since p493 (accept image/*), else the paperclip the build had before. */
async function photoButton(page) {
  const photo = page.locator("section.conversation [data-testid=composer-photo]");
  return (await photo.count()) && (await photo.last().isVisible()) ? photo.last() : page.locator("section.conversation").getByRole("button", { name: "Attach files" }).last();
}

async function attachThroughChooser(page, files) {
  const button = await photoButton(page);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 10_000 }), button.tap()]);
  await chooser.setFiles(files);
  return chooser;
}

async function openRoom(page, base, room) {
  await page.goto(`${base}/#/c/${room}`);
  await page.locator("section.conversation [data-testid=composer-input]").waitFor({ timeout: 60_000 });
  await sleep(1500);
}

async function phoneWalk({ engine, phoneKey, base, room, photos, out, link, cdp, rig, log }) {
  const phone = PHONES[phoneKey];
  // With --throttle cdp, Chromium paces its own bytes (Network.emulateNetworkConditions) and goes through a link with no delay or rate, kept
  // for the lost-link steps. Through the walk's link the browser's kernel send buffer on loopback, up to 4 MB here, takes most of a photo at
  // once, so the upload's progress events run ahead of the wire (~/work/p493-phone-upload/walk/ring/README.md).
  const throttled = !!cdp && engine === chromium;
  if (throttled) ({ base, link } = cdp);
  const tag = `${engine.name()}-${phoneKey}`;
  const shot = (page, step) => page.screenshot({ path: join(out, `${tag}-${step}.png`) }).then(() => `${tag}-${step}.png`);
  const result = { engine: engine.name(), phone: phone.name, throttle: throttled ? "cdp" : link ? "link" : "rig", steps: {} };
  const browser = await launch(engine);
  result.version = browser.version();
  const newPage = async (context) => {
    const p = await context.newPage();
    if (throttled) {
      const session = await context.newCDPSession(p);
      await session.send("Network.enable");
      await session.send("Network.emulateNetworkConditions", { offline: false, latency: LINK.delayMs * 2, uploadThroughput: LINK.upBps, downloadThroughput: LINK.downBps });
    }
    return p;
  };
  const newContext = () => browser.newContext({ viewport: VIEW, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: phone.userAgent, ignoreHTTPSErrors: true });
  try {
    // a to f on one page; the uploads the picks start run on behind it on the slow link.
    let context = await newContext();
    context.setDefaultTimeout(60_000);
    let watch = watchCalls(context);
    let page = await newPage(context);
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
    await openRoom(page, base, room);
    const formatBar = () => page.locator("section.conversation [data-testid=format-bar]").evaluate((bar) => { const r = bar.getBoundingClientRect(); return { shown: r.height > 0 && getComputedStyle(bar).display !== "none", height: Math.round(r.height), buttons: bar.querySelectorAll("button").length }; }).catch(() => null);
    result.steps.a = { shot: await shot(page, "a-open"), overflowX: await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), composer: (await previews(page)).composer, viewportMeta: await page.evaluate(() => document.querySelector("meta[name=viewport]")?.content ?? null), formatBar: await formatBar() };
    // Since p493 a phone's format bar sits behind the Aa button; open it for one shot and close it again.
    const aa = page.locator("section.conversation [data-testid=composer-format-toggle]");
    if ((await aa.count()) && (await aa.last().isVisible())) {
      await aa.last().tap();
      await sleep(400);
      result.steps.a.formatOpen = { bar: await formatBar(), composer: (await previews(page)).composer, shot: await shot(page, "a-format-open") };
      await aa.last().tap();
      await sleep(400);
    }
    log(`${tag} a`);

    // b: the attach control and what the file chooser is asked for.
    const input = page.locator('section.conversation [data-testid=composer] input[type="file"]');
    result.steps.b = {
      input: await input.evaluate((i) => ({ accept: i.getAttribute("accept"), capture: i.getAttribute("capture"), multiple: i.multiple, hidden: i.hidden })),
      targets: await targets(page),
    };
    const t0 = Date.now();
    const chooser = await attachThroughChooser(page, [join(photos, PHOTO.one)]);
    result.steps.b.chooser = { multiple: chooser.isMultiple(), msFromTap: Date.now() - t0, button: await (await photoButton(page)).getAttribute("aria-label"), acceptAtPick: await input.evaluate((i) => i.getAttribute("accept")) };
    log(`${tag} b`);

    // c: one photo, then five at once, then a HEIC.
    await page.locator("section.conversation .attachments .thumb").first().waitFor();
    await sleep(800);
    result.steps.c = { one: await previews(page), oneShot: await shot(page, "c-one") };
    await attachThroughChooser(page, PHOTO.five.map((f) => join(photos, f)));
    await page.locator("section.conversation .attachments .thumb").nth(5).waitFor();
    await sleep(1500);
    result.steps.c.six = await previews(page);
    result.steps.c.sixShot = await shot(page, "c-six");
    await attachThroughChooser(page, [join(photos, PHOTO.heic)]);
    await sleep(2500);
    result.steps.c.heic = (await previews(page)).thumbs.at(-1) ?? (await previews(page)).cards.at(-1) ?? null;
    result.steps.c.heicShot = await shot(page, "c-heic");
    result.steps.c.uploadsSoFar = watch.view(t0);
    log(`${tag} c`);

    // d: a pasted screenshot.
    const png = (await page.screenshot({ type: "png" })).toString("base64");
    result.steps.d = await page.locator("section.conversation [data-testid=composer-input]").evaluate((box, b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const file = new File([bytes], "pasted.png", { type: "image/png" });
      const before = box.closest("[data-testid=composer]").querySelectorAll(".attachments .thumb").length;
      let dt, how;
      try { dt = new DataTransfer(); dt.items.add(file); } catch (e) { return { error: `DataTransfer: ${e}` }; }
      let event;
      try { event = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }); how = "ClipboardEvent"; } catch {}
      if (!event || !event.clipboardData) { event = new Event("paste", { bubbles: true, cancelable: true }); Object.defineProperty(event, "clipboardData", { value: dt }); how = "Event with clipboardData"; }
      box.focus();
      box.dispatchEvent(event);
      return { how, before, bytes: bytes.length };
    }, png);
    await sleep(1200);
    result.steps.d.after = (await previews(page)).thumbs.length;
    result.steps.d.shot = await shot(page, "d-pasted");
    log(`${tag} d`);

    // e: remove the first preview with a tap; its upload is watched to see whether it stops.
    const firstUpload = watch.calls.find((c) => c.kind === "upload");
    const firstEnded = !!firstUpload?.end;
    const firstItem = page.locator("section.conversation .attachments [data-attachment]").first();
    const removeButton = (await firstItem.count()) ? firstItem.locator(".remove").getByRole("button") : page.locator("section.conversation .attachments .thumb").first().getByRole("button");
    result.steps.e = { before: (await previews(page)).thumbs.length, button: round(await removeButton.boundingBox()) };
    try {
      await removeButton.tap({ timeout: 5000 });
      result.steps.e.tapped = true;
    } catch (error) {
      result.steps.e.tapped = false;
      result.steps.e.tapError = String(error).split("\n")[0];
      await removeButton.tap({ force: true, timeout: 5000 }).catch(() => {});
    }
    await sleep(3000);
    result.steps.e.after = (await previews(page)).thumbs.length;
    result.steps.e.removedUploadEndedBeforeRemove = firstEnded;
    result.steps.e.removedUpload3sLater = firstUpload ? (firstUpload.failed ? `failed: ${firstUpload.failed}` : firstUpload.end ? "ended" : "still running") : null;
    result.steps.e.shot = await shot(page, "e-removed");
    log(`${tag} e`);

    // f: the text box with the previews showing, and the on-screen keyboard.
    const inputBox = page.locator("section.conversation [data-testid=composer-input]");
    await inputBox.tap();
    await sleep(500);
    const layout = () => page.evaluate(() => {
      const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) }; };
      const c = document.querySelector("section.conversation [data-testid=composer]");
      return {
        focused: document.activeElement?.getAttribute("data-testid"),
        fontSize: getComputedStyle(c.querySelector("[data-testid=composer-input]")).fontSize,
        innerHeight, visual: visualViewport ? { height: Math.round(visualViewport.height), offsetTop: Math.round(visualViewport.offsetTop), scale: visualViewport.scale } : null,
        composer: box(c), input: box(c.querySelector("[data-testid=composer-input]")), attachments: box(c.querySelector(".attachments")), tools: box(c.querySelector(".tools")),
        header: box(document.querySelector("section.conversation header, section.conversation .header")),
      };
    });
    const atFocus = await layout();
    // iOS Safari and Chrome on Android (resizes-visual, its default since Chrome 108 when the viewport meta names no interactive-widget)
    // lay the keyboard over the page and keep the layout viewport; the browser pans so the caret shows. What lies under the keyboard then:
    const kbTop = VIEW.height - phone.keyboard;
    const pan = Math.max(0, atFocus.input.bottom + 8 - kbTop);
    const covered = Object.fromEntries(["attachments", "tools"].map((k) => [k, atFocus[k] ? atFocus[k].bottom - pan > kbTop : null]));
    result.steps.f = { atFocus, keyboard: phone.keyboard, pan, coveredByKeyboard: covered };
    await page.evaluate(({ h, label }) => {
      const kb = document.createElement("div");
      kb.id = "p493-keyboard";
      kb.textContent = label;
      kb.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${h}px;background:rgb(60 60 67 / 85%);color:white;font:600 14px system-ui;display:grid;place-items:center;z-index:2147483647;pointer-events:none`;
      document.body.append(kb);
    }, { h: phone.keyboard, label: `on-screen keyboard, ${phone.keyboard} px (drawn by the walk)` });
    result.steps.f.overlayShot = await shot(page, "f-keyboard-overlay");
    await page.evaluate(() => document.getElementById("p493-keyboard")?.remove());
    // Chromium can shrink the layout viewport as Android does under interactive-widget=resizes-content.
    if (engine === chromium) {
      await page.setViewportSize({ width: VIEW.width, height: VIEW.height - phone.keyboard });
      await sleep(800);
      result.steps.f.resized = await layout();
      result.steps.f.resizedShot = await shot(page, "f-keyboard-resized");
      await page.setViewportSize(VIEW);
      await sleep(500);
    }
    log(`${tag} f`);
    result.steps.f.uploadsAtEnd = watch.view(t0);
    result.errors = errors;
    await context.close();
    // The closed page's sockets would still count on the link while step g measures it.
    link?.cut();

    // g: a fresh page sends one 6 MB phone photo right after the pick, as a phone user taps Send.
    context = await newContext();
    context.setDefaultTimeout(120_000);
    watch = watchCalls(context);
    page = await newPage(context);
    await openRoom(page, base, room);
    const textBox = page.locator("section.conversation [data-testid=composer-input]");
    const upAtStart = link?.bytes.up ?? 0;
    const upOutAtStart = link?.bytes.upOut ?? 0;
    const word = `p493 ${tag} ${Date.now().toString(36)}`;
    const g = { photo: PHOTO.big, bytes: readFileSync(join(photos, PHOTO.big)).length, samples: [] };
    result.steps.g = g;
    const [bigChooser] = await Promise.all([page.waitForEvent("filechooser"), (await photoButton(page)).tap()]);
    const gStart = Date.now();
    await bigChooser.setFiles(join(photos, PHOTO.big));
    await textBox.tap();
    await page.keyboard.type(word);
    g.beforeSend = { previews: await previews(page), sendButton: await page.getByTestId("send").last().evaluate((b) => ({ disabled: b.disabled })) };
    await page.getByTestId("send").last().tap();
    g.sendTapMs = Date.now() - gStart;
    const shotsAt = [1000, 5000];
    for (;;) {
      const t = Date.now() - gStart;
      const v = await sendView(page, word);
      g.samples.push({ t, ...v, ...(link ? { linkUpOut: link.bytes.upOut - upOutAtStart } : {}) });
      // The shots count from the Send tap, since WebKit through a run-server takes seconds to copy the file in before the tap.
      if (shotsAt.length && t - g.sendTapMs >= shotsAt[0]) g[`shot${shotsAt.shift() / 1000}s`] = await shot(page, `g-${Math.round((t - g.sendTapMs) / 1000)}s-after-send`);
      if (!g.rowMs && v.row) g.rowMs = t;
      // The server's post replaces the pending one (its id leaves r:<requestId>); the page may keep drawing the preview it holds.
      if (!g.landedMs && v.id && !v.id.startsWith("r:") && v.img?.drawn) { g.landedMs = t; g.postId = v.id; }
      if (!g.serverImgMs && v.img && !v.img.src.startsWith("blob:") && v.img.drawn) g.serverImgMs = t;
      if (g.landedMs && (g.serverImgMs || t - g.landedMs > 3000)) { g.srcAfterLanding = v.img.src.slice(0, 40); break; }
      if (v.state === "Not delivered" || t > 180_000) break;
      await sleep(250);
    }
    g.endShot = await shot(page, "g-end");
    g.calls = watch.view(gStart);
    const sendCall = g.calls.find((c) => c.kind === "send");
    g.sendAnsweredMs = sendCall?.end ?? null;
    g.uploadBytes = g.calls.filter((c) => c.kind === "upload").map((c) => c.bytes);
    if (link) g.linkUpBytes = link.bytes.up - upAtStart;
    // Keep only the moments the page changed, so the file stays short.
    g.samples = g.samples.filter((s, i, a) => i === 0 || i === a.length - 1 || JSON.stringify({ ...s, t: 0 }) !== JSON.stringify({ ...a[i - 1], t: 0 }));
    log(`${tag} g landed ${g.landedMs} ms`);

    // i: the sent image in the Lightbox.
    const imageButton = page.locator("section.conversation .row").filter({ hasText: word }).last().locator("button.image").first();
    const i = (result.steps.i = { thumb: round(await imageButton.boundingBox().catch(() => null)) });
    try {
      await imageButton.tap();
      const dialog = page.locator("dialog.lightbox");
      await dialog.waitFor();
      await sleep(2500);
      i.image = round(await dialog.locator("img").boundingBox());
      i.imageDrawn = await dialog.locator("img").evaluate((img) => img.complete && img.naturalWidth > 0);
      i.close = round(await dialog.getByRole("button", { name: "Close" }).boundingBox());
      i.openOriginal = round(await dialog.getByRole("button", { name: "Open original" }).boundingBox());
      i.shot = await shot(page, "i-lightbox");
      await dialog.getByRole("button", { name: "Close" }).tap();
      await sleep(600);
      i.closedByTap = (await dialog.count()) === 0;
    } catch (error) {
      i.error = String(error).split("\n")[0];
    }
    log(`${tag} i`);

    // h: the link drops in the middle of an upload. Locally the link first holds every byte (lost signal), then ends its sockets, then
    // comes back; through the rig the context goes offline and back.
    const h = (result.steps.h = { photo: PHOTO.cut, timeline: [] });
    const cutWord = `p493 cut ${tag} ${Date.now().toString(36)}`;
    const [cutChooser] = await Promise.all([page.waitForEvent("filechooser"), (await photoButton(page)).tap()]);
    const hStart = Date.now();
    const uploadsBefore = watch.calls.filter((c) => c.kind === "upload").length;
    await cutChooser.setFiles(join(photos, PHOTO.cut));
    const phases = link
      ? [["stall", () => link.stall(), 45_000], ["cut", () => link.cut(), 30_000], ["restore", () => link.restore(), 90_000]]
      : [["offline", () => context.setOffline(true), 45_000], ["restore", () => context.setOffline(false), 90_000]];
    // The link drops 300 ms after the photo's upload starts. Before p493 it dropped 3 s after the Send tap, in the middle of a whole 6.1 MB
    // upload; since p493 the page sends a smaller JPEG, which on the walk's link was done 2.5 s after the pick.
    for (const until = Date.now() + 30_000; watch.calls.filter((c) => c.kind === "upload").length === uploadsBefore && Date.now() < until; ) await sleep(50);
    await sleep(300);
    h.droppedMs = Date.now() - hStart;
    await phases[0][1]();
    await textBox.tap();
    await page.keyboard.type(cutWord);
    await page.getByTestId("send").last().tap();
    for (const [phase, act, ms] of phases) {
      if (phase !== phases[0][0]) await act();
      const from = Date.now();
      let last = "";
      for (let n = 0; Date.now() - from < ms; n++) {
        const v = await sendView(page, cutWord);
        const key = `${v.state}|${v.img?.src.slice(0, 5)}|${v.toasts.join(",")}|${v.ring?.kind}|${v.retry}`;
        if (key !== last) { h.timeline.push({ phase, t: Date.now() - hStart, state: v.state, img: v.img?.src.slice(0, 40), toasts: v.toasts, ring: v.ring, retry: v.retry }); last = key; }
        if (!h.deliveredMs && v.id && !v.id.startsWith("r:")) { h.deliveredMs = Date.now() - hStart; h.deliveredIn = phase; h.postId = v.id; }
        if (phase === "restore" && h.deliveredMs) break;
        if (n === 5) h[`${phase}Shot`] = await shot(page, `h-${phase}-5s`);
        await sleep(1000);
      }
      h[`${phase}EndShot`] = await shot(page, `h-${phase}-end`);
    }
    h.calls = watch.view(hStart);
    log(`${tag} h`);
    await context.close();
  } catch (error) {
    result.error = String(error?.stack ?? error).split("\n").slice(0, 5).join(" | ");
  } finally {
    await browser.close();
  }
  return result;
}

/** The desktop composer before any p493 change, and the phone composer with nothing attached. */
async function baseline({ base, room, photos, out, label }) {
  const shots = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const desk = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const page = await desk.newPage();
    await openRoom(page, base, room);
    const composer = page.locator("section.conversation [data-testid=composer]");
    const area = async () => { const b = await composer.boundingBox(); return { x: 0, y: Math.max(0, b.y - 140), width: 1440, height: Math.min(900, b.height + 180) }; };
    const save = async (name) => { await page.screenshot({ path: join(out, `desktop-${label}-${name}.png`), clip: await area() }); shots.push(`desktop-${label}-${name}.png`); };
    await save("empty");
    await page.getByRole("button", { name: "Attach files" }).last().hover();
    await sleep(900);
    await save("attach-hover");
    await page.mouse.move(10, 10);
    await composer.locator('input[type="file"]').setInputFiles([{ name: PHOTO.one, mimeType: "image/jpeg", buffer: readFileSync(join(photos, PHOTO.one)) }, { name: "report.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") }]);
    await composer.locator(".attachments .thumb").first().waitFor();
    await sleep(1500);
    await save("image-and-pdf");
    await desk.close();
    for (const engine of [chromium, webkit]) {
      const b = engine === chromium ? browser : await launch(webkit);
      const context = await b.newContext({ viewport: VIEW, deviceScaleFactor: 3, hasTouch: true, isMobile: true, userAgent: PHONES.iphone.userAgent });
      const p = await context.newPage();
      await openRoom(p, base, room);
      await p.screenshot({ path: join(out, `phone-${label}-${engine.name()}-empty.png`) });
      shots.push(`phone-${label}-${engine.name()}-empty.png`);
      await p.locator("section.conversation [data-testid=composer]").screenshot({ path: join(out, `phone-${label}-${engine.name()}-composer.png`) });
      shots.push(`phone-${label}-${engine.name()}-composer.png`);
      await context.close();
      if (b !== browser) await b.close();
    }
  } finally {
    await browser.close();
  }
  return shots;
}

async function api(base, method, path, body) {
  const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

async function walkAll({ base, browserBase, room, photos, out, link, cdp = null, rig, engines, phones, log }) {
  const results = [];
  for (const engineName of engines) {
    const engine = engineName === "webkit" ? webkit : chromium;
    for (const phoneKey of phones) {
      const r = await phoneWalk({ engine, phoneKey, base: browserBase, room, photos, out, link, cdp, rig, log });
      results.push(r);
      writeFileSync(join(out, "results.json"), JSON.stringify({ base, room, results }, null, 1));
      log(JSON.stringify({ engine: r.engine, phone: r.phone, g: r.steps.g?.landedMs, error: r.error }).slice(0, 400));
    }
  }
  return results;
}

/** Through the sweep rig, in its fresh pass: the sweep's own test channel at the rig's link. */
export default async function run(ctx) {
  const outFile = process.argv[4];
  if (!outFile.endsWith("fresh-walk.json")) return ctx.mark("phone-upload: kept pass skipped");
  const out = join(dirname(outFile), "phone-upload");
  mkdirSync(out, { recursive: true });
  const photos = join(dirname(dirname(dirname(outFile))), "photos", "p493");
  if (!existsSync(join(photos, PHOTO.big))) throw new Error(`no photos in ${photos}; copy them from ~/work/p493-phone-upload/photos`);
  const results = await walkAll({ base: ctx.base, browserBase: ctx.base, room: ctx.fixture.room, photos, out, link: null, rig: true, engines: ["chromium", "webkit"], phones: ["iphone", "pixel"], log: (l) => ctx.mark(`phone-upload ${l}`.slice(0, 200)) });
  // The test channel stays for the next sweep, so the walk deletes the posts it made there (DELETE /api/c/<room>/posts/<post>, which the
  // rig's allow list lets through for that room). The uploaded files stay in the live images folder, since /api/uploads has no delete.
  const posts = results.flatMap((r) => [r.steps.g?.postId, r.steps.h?.postId]).filter(Boolean);
  const deleted = [];
  for (const post of posts) {
    // Through the sweep's own page, which trusts the rig's certificate and speaks the proxy's HTTP/2.
    const status = await ctx.page.evaluate((url) => fetch(url, { method: "DELETE" }).then((r) => r.status, (e) => String(e)), `${ctx.base}/api/c/${ctx.fixture.room}/posts/${encodeURIComponent(post)}`);
    deleted.push({ post, status });
  }
  writeFileSync(join(out, "deleted.json"), JSON.stringify(deleted, null, 1));
  ctx.mark(`phone-upload deleted ${deleted.filter((d) => d.status === 200).length} of ${posts.length} posts`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
  const base = process.env.PHONE_UPLOAD_BASE;
  if (!base) throw new Error("set PHONE_UPLOAD_BASE to a chat server of your own, such as http://127.0.0.1:5871");
  if (/:(5184|5182)\b/.test(base)) throw new Error("this local mode writes; walk live :5184 only through the sweep rig");
  const label = arg("label", "before");
  const out = resolve(arg("out", join(process.env.HOME, "work/p493-phone-upload/walk", label)));
  const photos = resolve(arg("photos", join(process.env.HOME, "work/p493-phone-upload/photos")));
  mkdirSync(out, { recursive: true });
  const log = (l) => console.error(`${new Date().toISOString()} ${l}`);
  const stamp = Date.now().toString(36);
  const agent = await api(base, "POST", "/api/agents", { name: `p493 phone walk ${stamp}`, test: true, brief: "A throwaway agent for the p493 phone upload walk. It does no work." });
  const created = await api(base, "POST", "/api/rooms", { kind: "channel", name: `p493-phone-${stamp}`, members: [agent.id], test: true });
  const room = (created.room ?? created).id;
  log(`room ${room}, agent ${agent.id}`);
  const u = new URL(base);
  const slow = arg("link", "slow") === "slow";
  const link = slow ? slowLink({ host: u.hostname, port: Number(u.port) }) : null;
  const browserBase = link ? `http://127.0.0.1:${await link.listen()}` : base;
  const bare = slow && arg("throttle", "link") === "cdp" ? slowLink({ host: u.hostname, port: Number(u.port) }, { delayMs: 0, upBps: Infinity, downBps: Infinity }) : null;
  const cdp = bare ? { link: bare, base: `http://127.0.0.1:${await bare.listen()}` } : null;
  try {
    if (process.argv.includes("--desktop")) log(`baseline ${JSON.stringify(await baseline({ base, room, photos, out, label }))}`);
    const engines = arg("engines", "chromium,webkit").split(",");
    const phones = arg("phones", "iphone,pixel").split(",");
    if (arg("engines", "") !== "none") await walkAll({ base, browserBase, room, photos, out, link, cdp, rig: false, engines, phones, log });
  } finally {
    await link?.close();
    await bare?.close();
    await api(base, "PATCH", `/api/rooms/${room}`, { archived: true }).catch((e) => log(String(e)));
    await api(base, "PATCH", `/api/c/${agent.room}`, { archived: true }).catch((e) => log(String(e)));
    log(`archived ${room} and ${agent.id}; out ${out}`);
  }
}
