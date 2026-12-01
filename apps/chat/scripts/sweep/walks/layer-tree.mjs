// A walk for the sweep's rig container: which parts of the web client have a compositing layer of their own, how many bytes of pixels
// each one holds, and which animations run with no end? Under a shot of his Mac's memory panel the owner asked "why so fucking fat"
// (#sw-factory-build p267, 11-30), and the page's pixels were one cause: the window is 1512 x 945 at 2 device pixels a px, so a layer
// of the whole window is 22.9 MB.
//
// It opens the chat the rig's proxy fronts, live :5184, in Chromium and in WebKit in that window with the Mac app's layout
// (window.__TAURI_INTERNALS__), and reads his busiest room, a thread of it, Agents and Board. Chromium gives the layer tree over CDP
// (LayerTree.layerTreeDidChange, LayerTree.compositingReasons). WebKit gives it over its own inspector (LayerTree.layersForNode,
// LayerTree.reasonsForCompositingLayer). The WebKit of the rig is the Linux port, which gives a scroller no layer; the Mac app's WebKit
// does, as Chromium does, so Chromium's tree is the nearer one to his window. Each reading also has the memory of the page's process
// (Pss from smaps_rollup), the animations that run and whether they end, and a screenshot.
// With <sweep data>/p466/layer-variants.json ({ "<name>": "<css>" }) it reads each view again with that CSS added, to try a fix on his
// real rooms before a release. The session "webkit-1x" is the same window at 1 device pixel a px: what it holds less is pixels.
// <sweep data>/p466/layer-plan.json ({ "sessions": ["webkit", "webkit-<name>"], "views": ["agents"], "idle": true }) narrows a run to
// those, "idle" keeps the 30 s reading of the CPU the browser uses on the room with nothing clicked, and "stay": <minutes> leaves the
// page on the room after the views and reads its layers every 30 s.
// It writes nothing on the server: every call but a GET is answered with {"ok":true} by the walk's route and by the page's own fetch.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/layer-tree
// It writes runs/<label>/layer-tree-<session>.json and -<session>-<view>.png, and layer-tree.md with a table a view.
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

const WIDTH = 1512, HEIGHT = 945;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mb = bytes => Math.round(bytes / 104857.6) / 10;

/** Runs in the page before its own code: the Mac app's layout, no write leaves the page, and the variant's CSS after the app's own. */
function prepare(css) {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  const send = window.fetch;
  window.fetch = (input, init) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "GET" || method === "HEAD") return send(input, init);
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  };
  navigator.sendBeacon = () => true;
  window.__calls = 0;
  new PerformanceObserver(list => (window.__calls += list.getEntries().length)).observe({ type: "resource" });
  if (css) addEventListener("DOMContentLoaded", () => { const style = document.createElement("style"); style.textContent = css; document.head.append(style); });
}

/** Runs in the page with `this` the layer's element: what it is and the styles that can give it a layer. */
function describe() {
  const el = this.nodeType === 1 ? this : this.parentElement ?? document.documentElement;
  const style = getComputedStyle(el);
  const names = (typeof el.className === "string" ? el.className : el.className?.baseVal ?? "").split(/\s+/).filter(name => name && !/^(svelte|s)-/.test(name)).slice(0, 4);
  const why = [];
  if (style.position === "sticky" || style.position === "fixed") why.push(style.position);
  if (/auto|scroll/.test(style.overflowY + style.overflowX)) why.push(`scrolls ${el.scrollWidth}x${el.scrollHeight}`);
  if (style.willChange !== "auto") why.push(`will-change ${style.willChange}`);
  if (style.backdropFilter && style.backdropFilter !== "none") why.push("backdrop-filter");
  if (style.filter !== "none") why.push(`filter ${style.filter}`);
  if (style.transform !== "none") why.push("transform");
  if (style.animationName !== "none") why.push(`animation ${style.animationName.replace(/svelte-\w+-/g, "")}`);
  if (style.opacity !== "1") why.push(`opacity ${style.opacity}`);
  if (style.visibility !== "visible") why.push(style.visibility);
  const box = el.getBoundingClientRect();
  return {
    node: `${el.tagName.toLowerCase()}${names.length ? `.${names.join(".")}` : ""}`,
    under: el.closest("[data-testid]")?.getAttribute("data-testid") ?? "",
    style: why.join(", "),
    at: `${Math.round(box.x)},${Math.round(box.y)}`,
  };
}

/** Runs in the page: the animations that run now. One with no end keeps its layer and makes the app commit frames for as long as it shows. */
function animations() {
  return document.getAnimations().filter(animation => animation.playState === "running").map((animation) => {
    const timing = animation.effect?.getComputedTiming?.() ?? {};
    const target = animation.effect?.target;
    const names = (typeof target?.className === "string" ? target.className : target?.className?.baseVal ?? "").split(/\s+/).filter(name => name && !/^(svelte|s)-/.test(name)).slice(0, 3);
    const box = target?.getBoundingClientRect?.();
    return {
      name: String(animation.animationName ?? animation.transitionProperty ?? "script").replace(/svelte-\w+-/g, ""),
      endless: timing.iterations === Infinity,
      on: target ? `${target.tagName.toLowerCase()}${names.length ? `.${names.join(".")}` : ""}${animation.effect?.pseudoElement ?? ""}` : "",
      // The nearest part that says what works: a sidebar row of a working agent, a working pill, an agent's status.
      of: target?.closest?.("[data-working], [data-status], [data-testid]")?.outerHTML.match(/^<[^>]*>/)?.[0].replace(/ class="[^"]*"| style="[^"]*"| href="[^"]*"/g, "").slice(0, 120) ?? "",
      shown: !!box && box.width > 0 && box.height > 0 && target.checkVisibility?.({ visibilityProperty: true, contentVisibilityAuto: true }) !== false,
    };
  });
}

/** The Pss in MB of the process of `root`'s tree that holds the page: Chromium's biggest renderer, WebKit's web process. */
function pagePss(root) {
  const kids = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      kids.set(parent, [...(kids.get(parent) ?? []), Number(name)]);
    } catch { /* the process ended */ }
  }
  let best = 0;
  for (const queue = [root]; queue.length;) {
    const pid = queue.shift();
    queue.push(...(kids.get(pid) ?? []));
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!/WebProcess|--type=renderer/.test(cmdline)) continue;
      best = Math.max(best, Number(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").match(/^Pss:\s+(\d+) kB/m)?.[1] ?? 0));
    } catch { /* the process ended */ }
  }
  return Math.round(best / 102.4) / 10;
}
/** The CPU seconds each kind of process under `root` has used so far (utime and stime of /proc/<pid>/stat, at 100 ticks a second). */
function cpuSeconds(root) {
  const kids = new Map();
  const used = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      kids.set(Number(fields[1]), [...(kids.get(Number(fields[1])) ?? []), Number(name)]);
      used.set(Number(name), (Number(fields[11]) + Number(fields[12])) / 100);
    } catch { /* the process ended */ }
  }
  const byKind = {};
  for (const queue = [root]; queue.length;) {
    const pid = queue.shift();
    queue.push(...(kids.get(pid) ?? []));
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const kind = /WebProcess|--type=renderer/.test(cmdline) ? "page" : /GPUProcess|--type=gpu-process/.test(cmdline) ? "gpu" : /NetworkProcess|network/.test(cmdline) ? "network" : /--type=/.test(cmdline) ? "other" : "ui";
      byKind[kind] = (byKind[kind] ?? 0) + (used.get(pid) ?? 0);
    } catch { /* the process ended */ }
  }
  return byKind;
}
const childPids = () => readdirSync("/proc").filter(name => /^\d+$/.test(name)).filter((name) => {
  try { const stat = readFileSync(`/proc/${name}/stat`, "utf8"); return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) === process.pid; } catch { return false; }
}).map(Number);

class Session {
  views = [];
  constructor(engine, name, base, out, { scale = 2, css = "" } = {}) {
    Object.assign(this, { engine, name, base, out, scale, css });
  }

  async open() {
    const before = new Set(childPids());
    this.browser = await this.engine.launch(this.engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
    this.root = childPids().find(pid => !before.has(pid));
    this.version = `${this.engine.name()} ${this.browser.version()}`;
    this.context = await this.browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: this.scale, ignoreHTTPSErrors: true });
    this.context.setDefaultTimeout(60_000);
    await this.context.route("**/*", route => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
    await this.context.addInitScript(prepare, this.css);
    this.page = await this.context.newPage();
    if (this.engine === chromium) {
      this.cdp = await this.context.newCDPSession(this.page);
      await this.cdp.send("DOM.enable");
      this.cdp.on("LayerTree.layerTreeDidChange", (event) => { if (event.layers) this.tree = event.layers; });
    } else {
      // Playwright has no public door to WebKit's own inspector. In one process its client hands out the server's page, whose session speaks it.
      const impl = this.page._connection.toImpl(this.page);
      this.wk = (impl.delegate ?? impl._delegate)._session;
      await this.wk.send("LayerTree.enable");
    }
  }

  async settle(quietMs = 1500, maxMs = 30_000) {
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < maxMs;) {
      const n = await this.page.evaluate(() => window.__calls);
      if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > quietMs) break;
      await sleep(150);
    }
  }

  async go(route) {
    if (!this.loaded) {
      await this.page.goto(`${this.base}/#/${route}`);
      await this.page.getByRole("navigation").first().waitFor();
      this.loaded = true;
      await this.settle(4000, 120_000);
    } else {
      await this.page.evaluate((hash) => { location.hash = hash; }, `/${route}`);
      await this.settle();
    }
  }

  /** Chromium's layers: the tree comes on a change after the domain is switched on, so each reading switches it off and on. */
  async chromiumLayers() {
    this.tree = [];
    await this.cdp.send("LayerTree.disable");
    await this.cdp.send("LayerTree.enable");
    for (let i = 0; i < 60 && !this.tree.length; i++) {
      await sleep(250);
      // A page that draws no new frame sends no tree: a change of one attribute of the root makes one.
      if (i % 8 === 7) await this.page.evaluate(n => document.documentElement.setAttribute("data-layer-read", String(n)), i);
    }
    await sleep(500);
    const rows = [];
    for (const layer of this.tree) {
      const row = { w: Math.round(layer.width), h: Math.round(layer.height), draws: !!layer.drawsContent, paints: layer.paintCount, reasons: "" };
      try { row.reasons = ((await this.cdp.send("LayerTree.compositingReasons", { layerId: layer.layerId })).compositingReasonIds ?? []).join(" "); } catch { /* the layer left */ }
      if (layer.backendNodeId) {
        try {
          const { object } = await this.cdp.send("DOM.resolveNode", { backendNodeId: layer.backendNodeId });
          const { result } = await this.cdp.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: describe.toString(), returnByValue: true });
          Object.assign(row, result.value);
        } catch { /* the node left */ }
      }
      rows.push(row);
    }
    return rows;
  }

  async webkitLayers() {
    const { root } = await this.wk.send("DOM.getDocument", {});
    const { layers } = await this.wk.send("LayerTree.layersForNode", { nodeId: root.nodeId });
    const rows = [];
    for (const layer of layers) {
      const row = { w: layer.compositedBounds.width, h: layer.compositedBounds.height, draws: (layer.memory ?? 0) > 0, paints: layer.paintCount, reasons: "", engineBytes: layer.memory };
      try {
        const { compositingReasons } = await this.wk.send("LayerTree.reasonsForCompositingLayer", { layerId: layer.layerId });
        row.reasons = Object.entries(compositingReasons).filter(([, on]) => on).map(([reason]) => reason).join(" ");
      } catch { /* the layer left */ }
      try {
        const { object } = await this.wk.send("DOM.resolveNode", { nodeId: layer.nodeId });
        const { result } = await this.wk.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: describe.toString(), returnByValue: true });
        Object.assign(row, result.value);
        if (layer.isGeneratedContent) row.node += `::${layer.pseudoElement ?? "pseudo"}`;
      } catch { /* the node left */ }
      rows.push(row);
    }
    return rows;
  }

  /** The share of one core each kind of the browser's processes uses while the page shows `route` with nothing clicked, over `seconds`. */
  async idleCpu(route, seconds = 30) {
    await this.go(route);
    await sleep(3000);
    const before = cpuSeconds(this.root);
    const endless = (await this.page.evaluate(animations)).filter(one => one.endless).length;
    await sleep(seconds * 1000);
    const after = cpuSeconds(this.root);
    this.idle = { route, seconds, endless, percentOfOneCore: Object.fromEntries(Object.keys(after).map(kind => [kind, Math.round(((after[kind] - (before[kind] ?? 0)) / seconds) * 1000) / 10])) };
  }

  async read(view, route) {
    await this.go(route);
    await sleep(3000);
    // A tree read while the view still draws names layers that left a moment later, so the reading is the second of two that agree.
    let raw = [];
    for (let tries = 0, last = -1; tries < 5; tries++) {
      raw = this.cdp ? await this.chromiumLayers() : await this.webkitLayers();
      const drawing = raw.filter(row => row.draws && row.w * row.h > 400).length;
      if (drawing === last) break;
      last = drawing;
      await sleep(2000);
    }
    const rows = raw.map((row) => {
      // A layer longer than the window is drawn in tiles around the view, so "seen" counts at most one window of it.
      const bytes = row.draws ? row.w * row.h * 4 * this.scale ** 2 : 0;
      const seen = row.draws ? Math.min(row.w, WIDTH) * Math.min(row.h, HEIGHT) * 4 * this.scale ** 2 : 0;
      return { ...row, mb: mb(bytes), seenMb: mb(seen) };
    });
    const drawn = rows.filter(row => row.draws);
    const sum = key => Math.round(drawn.reduce((total, row) => total + row[key], 0) * 10) / 10;
    const moving = await this.page.evaluate(animations);
    if (this.cdp) { await this.cdp.send("HeapProfiler.collectGarbage"); } else await this.page.requestGC();
    await sleep(500);
    await this.page.screenshot({ path: join(this.out, `layer-tree-${this.name}-${view}.png`) }).catch(() => {});
    const result = { view, route, elements: await this.page.evaluate(() => document.querySelectorAll("*").length), layers: rows.length, drawing: drawn.length, wholeMb: sum("mb"), seenMb: sum("seenMb"), pssMb: pagePss(this.root), animations: moving, rows };
    this.views.push(result);
    return result;
  }
}

function table(session) {
  const lines = [`\n## ${session.name} (${session.version}, ${session.scale} device pixels a px${session.css ? `, with: ${session.css}` : ""})`];
  if (session.idle) lines.push(`\nLeft on #/${session.idle.route} for ${session.idle.seconds} s with ${session.idle.endless} animations with no end: ${Object.entries(session.idle.percentOfOneCore).map(([kind, percent]) => `${kind} ${percent}%`).join(", ")} of one core.`);
  for (const view of session.views) {
    lines.push(`\n### ${view.view} #/${view.route}: ${view.layers} layers, ${view.drawing} draw, ${view.wholeMb} MB at their whole size, ${view.seenMb} MB at one window each at most; page process ${view.pssMb} MB; ${view.elements} elements`);
    const groups = new Map();
    for (const row of view.rows.filter(one => one.draws)) {
      const key = `${row.node ?? "(no element)"} | ${row.under ?? ""} | ${row.reasons} | ${row.style ?? ""}`;
      const group = groups.get(key) ?? groups.set(key, { n: 0, mb: 0, seenMb: 0, sizes: [] }).get(key);
      group.n++; group.mb += row.mb; group.seenMb += row.seenMb;
      if (group.sizes.length < 3) group.sizes.push(`${row.w}x${row.h}`);
    }
    lines.push("| element | under | layers | size | MB whole | MB in window | engine's reason | its styles |", "|---|---|---|---|---|---|---|---|");
    for (const [key, group] of [...groups].sort((a, b) => b[1].seenMb - a[1].seenMb)) {
      const [node, under, reasons, style] = key.split(" | ");
      lines.push(`| ${node} | ${under} | ${group.n} | ${group.sizes.join(", ")}${group.n > 3 ? ", ..." : ""} | ${Math.round(group.mb * 10) / 10} | ${Math.round(group.seenMb * 10) / 10} | ${reasons} | ${style} |`);
    }
    const endless = view.animations.filter(one => one.endless);
    const byName = new Map();
    for (const one of endless) byName.set(`${one.name} on ${one.on}${one.shown ? "" : " (not shown)"} in ${one.of}`, (byName.get(`${one.name} on ${one.on}${one.shown ? "" : " (not shown)"} in ${one.of}`) ?? 0) + 1);
    lines.push(`\nAnimations running: ${view.animations.length}, with no end: ${endless.length}.`);
    for (const [name, n] of byName) lines.push(`- ${n} x ${name}`);
  }
  return lines.join("\n");
}

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  if (outFile.endsWith("kept-walk.json")) return ctx.mark("layer-tree: nothing in the kept pass");
  const data = join(dirname(dirname(out)), "p466");
  const nav = JSON.parse(readFileSync(join(data, "nav.json"), "utf8"));
  const variantsFile = join(data, "layer-variants.json");
  const variants = existsSync(variantsFile) ? JSON.parse(readFileSync(variantsFile, "utf8")) : {};
  const thread = nav.compressed.find(route => route.startsWith(`${nav.busyRoom}?thread=`)) ?? nav.busyRoom;
  const views = [["room", nav.busyRoom], ["thread", thread], ["agents", "agents"], ["board", "board"]];
  const plan = [
    [chromium, "chromium", {}],
    ...Object.entries(variants).map(([name, css]) => [chromium, `chromium-${name}`, { css }]),
    [webkit, "webkit", {}],
    [webkit, "webkit-1x", { scale: 1 }],
    ...Object.entries(variants).map(([name, css]) => [webkit, `webkit-${name}`, { css }]),
  ];
  // <sweep data>/p466/layer-plan.json ({ "sessions": [...], "views": [...] }) narrows a run to the sessions and views one trial needs.
  const planFile = join(data, "layer-plan.json");
  const only = existsSync(planFile) ? JSON.parse(readFileSync(planFile, "utf8")) : {};
  const sessions = plan.filter(([, name]) => !only.sessions || only.sessions.includes(name));
  const shown = views.filter(([view]) => !only.views || only.views.includes(view));
  const text = [`# Compositing layers of the chat's views, run ${basename(out)}`, `One layer of the whole ${WIDTH} x ${HEIGHT} window at 2 device pixels a px is ${mb(WIDTH * HEIGHT * 16)} MB.`];
  // One browser at a time: the readings of two that share the box's cores differ by what the other does.
  for (const [engine, name, window] of sessions) {
    const session = new Session(engine, name, ctx.base, out, window);
    try {
      await session.open();
      for (const [view, route] of shown) await session.read(view, route);
      // Left on the room with nothing clicked, read every 30 s: a layer that comes minutes into a room, such as a toast's or a notice's.
      for (let n = 1; n <= (only.stay ?? 0) * 2; n++) { await sleep(26_000); await session.read(`stay-${n * 30}s`, nav.busyRoom); }
      if (!only.views || only.idle) await session.idleCpu(nav.busyRoom);
      if (!only.views && !window.css && window.scale !== 1) {
        // What forty opens of his day add: layers of views that left, or tiles of scrollers.
        for (const route of nav.compressed.slice(0, 40)) await session.go(route);
        await session.read("room-after-40-opens", nav.busyRoom);
      }
    } catch (error) {
      session.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    }
    await session.browser?.close().catch(() => {});
    writeFileSync(join(out, `layer-tree-${name}.json`), JSON.stringify({ name, engine: session.version, scale: session.scale, css: session.css, error: session.error, idle: session.idle, views: session.views }, null, 1));
    text.push(table(session) + (session.error ? `\n\nStopped: ${session.error}` : ""));
    writeFileSync(join(out, "layer-tree.md"), text.join("\n") + "\n");
    ctx.mark(`layer-tree:${name}:done${session.error ? ` ${session.error}` : ""}`);
  }
}
