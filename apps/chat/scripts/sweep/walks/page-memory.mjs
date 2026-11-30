// A walk for the sweep's rig container: how much memory does the web client take in WebKit, the engine of the owner's Mac app, fresh
// and after his kind of use, and what grows? Under a shot of his Mac's memory panel, where one "Web Content" process read 2.92 GB, the
// owner asked "why so fucking fat" (#sw-factory-build p267, 11-30).
//
// It opens the chat the rig's proxy fronts, live :5184, in WebKit and in Chromium, each in a 1512 x 945 window at 2 device pixels a px
// with the Mac app's layout (window.__TAURI_INTERNALS__), and replays the opens of the owner's own day, which make-nav.py reads from his
// lines of the request log into <sweep data>/p466/nav.json. The label of the run picks what it does:
//   <label>            fresh page, then every open of his day with a short settle after each, then a tour of every agent, board,
//                      settings page and sidebar room the page links, then the first 60 opens again (a view opened twice that costs
//                      twice is a leak, one that costs once is a cache), then a reload on the same profile, his real fresh page.
//                      About 30 minutes.
//   <label>-pixels     WebKit at 2 device pixels a px, at 1, and at 2 in a quarter of the window, each fresh, after 40 opens and after a
//                      reload: the part of the web process that follows the pixel count is layers and images, not the page's data.
//   <label>-controls   an empty page (the engine's floor), and his page as it is, with every IndexedDB write dropped, and with the
//                      socket's events dropped, each fresh, after 40 opens and after 10 minutes left on his busiest room.
//   <label>-hour       fresh page, then the opens of his busiest hour at their real times for 60 minutes, and beside it a page left
//                      on his busiest room and one left on Agents for 20 minutes each with nothing clicked. About 65 minutes.
//   <label>-ab         two builds of the web client side by side on the same live data, one session a build in each engine: first the
//                      real-time hour with its opens at the same seconds, then the replay read at the same moments, 10 minutes left
//                      alone after it, and the reload. <sweep data>/p466/ab.json names the builds, { "<arm>": "<folder>" }, each a
//                      built web/dist under <sweep data>/clients/, which the rig's proxy serves to the session that carries the
//                      cookie sweep-client (proxy.mjs). About 100 minutes. <label>-ab-smoke tries the same plan in about 10.
//   <label>-toast      the first build of ab.json left to call itself stale, as a page does after a release: read with the "A new
//                      version" toast showing and again after its Dismiss, for the layers and the MB an open toast costs.
// Memory is read from /proc/<pid>/smaps_rollup of each process of the browser (in WebKit the web process is WebKitWebProcess), before
// and after a forced collection (page.requestGC in WebKit, HeapProfiler.collectGarbage in Chromium). Chromium also gives the JS heap,
// DOM node and listener counts (Performance.getMetrics, Memory.getDOMCounters), a heap snapshot fresh and at the end, and the sampled
// allocations that are still alive at the end with their call stacks. The page itself reports its elements, images and their decoded
// size, diagrams, sockets, timers, blob URLs and what it keeps in IndexedDB by cache.
// It writes nothing on the server: every call but a GET is answered with {"ok":true}, by the walk's route until the page loaded and
// by the page's own fetch from then on (see `quiet`), so no post, reaction, read mark, draft or timing line leaves the page, and the
// socket carries only pings, watches and reads.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label>[-hour] ../walks/page-memory
// It writes runs/<label>/page-memory-<session>.jsonl (one line a reading), -<tag>.heapsnapshot, -sampling-<tag>.json and .png, and
// page-memory.json with each session's end. ~/work/p466-mac-memory/score.py makes the tables from them.
import { createRequire } from "node:module";
import { appendFileSync, createWriteStream, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

const MINUTE = 60_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The ids of the processes whose parent is `pid`, read from /proc. */
function childrenOf() {
  const kids = new Map();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (!kids.has(parent)) kids.set(parent, []);
      kids.get(parent).push(Number(name));
    } catch { /* the process ended */ }
  }
  return kids;
}

/** What a process of a browser is, from its command line. */
function kindOf(cmdline) {
  // Chromium rewrites a child's command line as one string with spaces, so both separators split it.
  const [exe = "", ...args] = cmdline.split(/[\0 ]+/);
  const name = basename(exe);
  if (/WebProcess/.test(name)) return "web";
  if (/NetworkProcess/.test(name)) return "network";
  if (/GPUProcess/.test(name)) return "gpu";
  if (/MiniBrowser/.test(name)) return "ui";
  const type = args.find(arg => arg.startsWith("--type="))?.slice(7);
  if (type === "renderer") return "renderer";
  if (type === "gpu-process") return "gpu";
  if (type === "utility") return args.some(arg => /network/i.test(arg) && arg.startsWith("--utility-sub-type=")) ? "network" : "utility";
  if (type) return type;
  return /chrom|headless_shell/i.test(name) ? "browser" : `other:${name}`;
}

/** The memory of every process under `root`, in MB by kind: Pss, anonymous, swap and private dirty from smaps_rollup. */
function processes(root) {
  const kids = childrenOf();
  const all = [];
  for (const queue = [root]; queue.length;) {
    const pid = queue.shift();
    all.push(pid);
    queue.push(...(kids.get(pid) ?? []));
  }
  const byKind = {};
  const list = [];
  for (const pid of all) {
    try {
      const kind = kindOf(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      const kb = field => Number(rollup.match(new RegExp(`^${field}:\\s+(\\d+) kB`, "m"))?.[1] ?? 0);
      const one = { pid, kind, pss: kb("Pss"), pssAnon: kb("Pss_Anon"), pssFile: kb("Pss_File"), pssShmem: kb("Pss_Shmem"), anon: kb("Anonymous"), swap: kb("Swap"), dirty: kb("Private_Dirty"), rss: kb("Rss") };
      list.push(one);
      const sum = (byKind[kind] ??= { n: 0, pss: 0, pssAnon: 0, pssFile: 0, pssShmem: 0, anon: 0, swap: 0, dirty: 0, rss: 0 });
      sum.n++;
      for (const key of Object.keys(sum)) if (key !== "n") sum[key] += one[key];
    } catch { /* the process ended, or is not ours to read */ }
  }
  const mb = sum => Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, key === "n" ? value : Math.round(value / 102.4) / 10]));
  const one = ({ pid, kind, ...sum }) => ({ pid, kind, ...mb(sum) });
  return { byKind: Object.fromEntries(Object.entries(byKind).map(([kind, sum]) => [kind, mb(sum)])), all: list, biggest: list.sort((a, b) => b.pss - a.pss).slice(0, 4).map(one) };
}

/** The mappings of one process by what they are, in MB of Pss: WebKit names its malloc and JIT regions, and its pixels sit in unnamed ones. */
function mappings(pid) {
  const groups = {};
  let name;
  try {
    for (const line of readFileSync(`/proc/${pid}/smaps`, "utf8").split("\n")) {
      const head = line.match(/^[0-9a-f]+-[0-9a-f]+ (\S+) \S+ \S+ \S+\s*(.*)$/);
      if (head) {
        const path = head[2].trim();
        name = !path ? `anon ${head[1]}` : path.startsWith("[") ? path : /memfd|\/dev\/shm|SYSV/.test(path) ? "shared memory" : "files";
        continue;
      }
      const pss = line.match(/^Pss:\s+(\d+) kB/);
      if (pss && name) groups[name] = (groups[name] ?? 0) + Number(pss[1]);
    }
  } catch { return undefined; }
  return Object.fromEntries(Object.entries(groups).filter(([, kb]) => kb > 512).sort((a, b) => b[1] - a[1]).map(([key, kb]) => [key, Math.round(kb / 102.4) / 10]));
}

/** Runs in the page before its own code: counts the sockets, timers, workers and blob URLs the page holds, and the socket's events. */
function counters({ without = "", own = false } = {}) {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  // A session with a build of its own runs another entry script than the server names in `me.web`, so the page would call itself stale,
  // show the "A new version" toast for good and reload once out of focus. lib/api/stale.ts finds its entry script with this selector,
  // and with none found it says nothing. A release in the middle of a run then changes neither build.
  if (own) {
    const find = Document.prototype.querySelector;
    Document.prototype.querySelector = function (selector) { return selector === 'script[type="module"][src]' ? null : find.call(this, selector); };
  }
  // Controls, to see what a part of the page's work costs: "idb" makes every IndexedDB write a count (the page keeps nothing on disk and
  // reads nothing back), and "events" hands the page only the socket's hello, its answers to reads and frames under 200 bytes (pongs),
  // so no room, list or board event reaches its stores.
  if (without === "idb") IDBObjectStore.prototype.put = function () { return this.count(); };
  const pm = (window.__pm = { sockets: new Set(), sources: new Set(), intervals: new Set(), blobs: new Map(), workers: 0, events: 0, eventBytes: 0, socketsOpened: 0 });
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      pm.sockets.add(this);
      pm.socketsOpened++;
      this.addEventListener("close", () => pm.sockets.delete(this));
      this.addEventListener("message", (event) => { pm.events++; pm.eventBytes += typeof event.data === "string" ? event.data.length : (event.data?.size ?? event.data?.byteLength ?? 0); });
    }
    set onmessage(handler) {
      super.onmessage = without !== "events" || !handler ? handler : (event) => {
        const text = String(event.data);
        if (text.length < 200 || /^\{"type":"(hello|answer)"/.test(text)) return handler.call(this, event);
        pm.dropped = (pm.dropped ?? 0) + 1;
      };
    }
    get onmessage() { return super.onmessage; }
  };
  if (window.EventSource) {
    const Source = window.EventSource;
    window.EventSource = class extends Source {
      constructor(...args) { super(...args); pm.sources.add(this); }
      close() { pm.sources.delete(this); super.close(); }
    };
  }
  const { setInterval: every, clearInterval: stop } = window;
  window.setInterval = (...args) => { const id = every(...args); pm.intervals.add(id); return id; };
  window.clearInterval = (id) => { pm.intervals.delete(id); stop(id); };
  const { createObjectURL: make, revokeObjectURL: revoke } = URL;
  URL.createObjectURL = (blob) => { const url = make.call(URL, blob); pm.blobs.set(url, blob?.size ?? 0); return url; };
  URL.revokeObjectURL = (url) => { pm.blobs.delete(url); revoke.call(URL, url); };
  if (window.Worker) {
    const Work = window.Worker;
    window.Worker = class extends Work { constructor(...args) { super(...args); pm.workers++; } };
  }
  // The same refusal as the walk's route, inside the page, for the time after the walk switched the inspector's Network domain off.
  const send = window.fetch;
  window.fetch = (input, init) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "GET" || method === "HEAD") return send(input, init);
    pm.refused = (pm.refused ?? 0) + 1;
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  };
  navigator.sendBeacon = () => { pm.refused = (pm.refused ?? 0) + 1; return true; };
  const openRequest = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, ...rest) { return openRequest.call(this, /^(get|head)$/i.test(method) ? method : "GET", ...rest); };
  pm.calls = 0;
  new PerformanceObserver(list => (pm.calls += list.getEntries().length)).observe({ type: "resource" });
}

/** Runs in the page: what it holds now. `deep` also walks IndexedDB, record by record. */
async function probe(deep) {
  const pm = window.__pm;
  const ratio = window.devicePixelRatio;
  const images = [...document.images].filter(img => img.naturalWidth);
  const decoded = img => img.naturalWidth * img.naturalHeight * 4;
  const needed = img => Math.min(img.naturalWidth, Math.ceil(img.clientWidth * ratio)) * Math.min(img.naturalHeight, Math.ceil(img.clientHeight * ratio)) * 4;
  const mb = bytes => Math.round(bytes / 104857.6) / 10;
  const diagrams = [...document.querySelectorAll(".mermaid-view svg, .diagram-slot svg")];
  const resources = performance.getEntriesByType("resource");
  const out = {
    hash: location.hash,
    entry: [...document.scripts].find(script => script.type === "module" && script.src)?.getAttribute("src"),
    toasts: document.querySelectorAll(".toaster .toast").length,
    elements: document.querySelectorAll("*").length,
    images: { n: images.length, all: document.images.length, blob: images.filter(img => img.src.startsWith("blob:")).length, data: images.filter(img => img.src.startsWith("data:")).length, dataMB: mb(images.filter(img => img.src.startsWith("data:")).reduce((sum, img) => sum + img.src.length, 0)), decodedMB: mb(images.reduce((sum, img) => sum + decoded(img), 0)), neededMB: mb(images.reduce((sum, img) => sum + needed(img), 0)), biggest: images.sort((a, b) => decoded(b) - decoded(a)).slice(0, 5).map(img => ({ src: img.src.slice(0, 120), natural: `${img.naturalWidth}x${img.naturalHeight}`, shown: `${img.clientWidth}x${img.clientHeight}`, decodedMB: mb(decoded(img)) })) },
    diagrams: { blocks: document.querySelectorAll('[data-diagram="mermaid"]').length, svgs: diagrams.length, nodes: diagrams.reduce((sum, svg) => sum + svg.querySelectorAll("*").length, 0) },
    svgs: document.querySelectorAll("svg").length,
    iframes: document.querySelectorAll("iframe").length,
    refusedInPage: pm.refused ?? 0, droppedEvents: pm.dropped ?? 0,
    sockets: pm.sockets.size, socketsOpened: pm.socketsOpened, sources: pm.sources.size, intervals: pm.intervals.size, workers: pm.workers,
    blobUrls: pm.blobs.size, blobUrlMB: mb([...pm.blobs.values()].reduce((sum, size) => sum + size, 0)),
    events: pm.events, eventMB: mb(pm.eventBytes),
    resources: resources.length,
    mermaidChunks: resources.filter(entry => /mermaid|katex|cytoscape|elk|dagre/i.test(entry.name)).map(entry => `${entry.name.split("/").pop()} ${entry.decodedBodySize}`),
    scriptMB: mb(resources.filter(entry => entry.initiatorType === "script" || /\.js(\?|$)/.test(entry.name)).reduce((sum, entry) => sum + entry.decodedBodySize, 0)),
    storage: await navigator.storage?.estimate?.().then(e => ({ usageMB: mb(e.usage ?? 0), detail: e.usageDetails }), () => null),
    localStorageKB: Math.round(Object.entries(localStorage).reduce((sum, [key, value]) => sum + key.length + value.length, 0) / 1024),
  };
  if (!deep) return out;
  const stores = {};
  try {
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((resolve, reject) => { const open = indexedDB.open(name); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
      for (const storeName of db.objectStoreNames) {
        await new Promise((resolve) => {
          const cursor = db.transaction(storeName, "readonly").objectStore(storeName).openCursor();
          cursor.onerror = () => resolve();
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at) return resolve();
            let blobBytes = 0;
            let text = "";
            try { text = JSON.stringify(at.value, (_key, value) => (value instanceof Blob ? ((blobBytes += value.size), undefined) : value instanceof ArrayBuffer ? ((blobBytes += value.byteLength), undefined) : value)) ?? ""; } catch { /* a value JSON can not write */ }
            const group = `${name}/${storeName}${typeof at.value?.cache === "string" ? `/${at.value.cache}` : ""}`;
            const sum = (stores[group] ??= { n: 0, jsonKB: 0, blobKB: 0, biggestKB: 0, biggest: "" });
            sum.n++;
            sum.jsonKB += text.length / 1024;
            sum.blobKB += blobBytes / 1024;
            if ((text.length + blobBytes) / 1024 > sum.biggestKB) { sum.biggestKB = Math.round((text.length + blobBytes) / 1024); sum.biggest = String(at.value?.key ?? at.primaryKey).slice(0, 80); }
            at.continue();
          };
        });
      }
      db.close();
    }
    for (const sum of Object.values(stores)) { sum.jsonKB = Math.round(sum.jsonKB); sum.blobKB = Math.round(sum.blobKB); }
  } catch (error) {
    stores.error = String(error);
  }
  out.indexedDb = stores;
  return out;
}

/** Runs in the page with `this` the node of a compositing layer: its tag, classes and the styles that can give it a layer of its own. */
function layerNode() {
  if (this.nodeType === 9) return "#document";
  const el = this.nodeType === 1 ? this : this.parentElement ?? document.documentElement;
  const style = getComputedStyle(el);
  const names = (typeof el.className === "string" ? el.className : el.className?.baseVal ?? "").split(/\s+/).filter(name => name && !/^(svelte|s)-/.test(name)).slice(0, 4);
  const why = [];
  if (style.position === "sticky" || style.position === "fixed") why.push(style.position);
  try { if (el.matches(":popover-open")) why.push("open popover"); } catch { /* an engine without popovers */ }
  if (style.willChange !== "auto") why.push(`will-change ${style.willChange}`);
  if (style.backdropFilter && style.backdropFilter !== "none") why.push("backdrop-filter");
  if (style.filter !== "none") why.push("filter");
  if (style.transform !== "none") why.push("transform");
  if (style.animationName !== "none") why.push(`animation ${style.animationName.replace(/svelte-\w+-/g, "")}`);
  if (style.opacity !== "1") why.push(`opacity ${style.opacity}`);
  const under = el.closest("[data-testid]")?.getAttribute("data-testid");
  const text = el.querySelectorAll("*").length < 40 ? el.textContent.trim().replace(/\s+/g, " ").slice(0, 40) : "";
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${names.length ? `.${names.join(".")}` : ""}${why.length ? ` (${why.join(", ")})` : ""}${under ? ` in ${under}` : ""}${text ? ` "${text}"` : ""}`;
}

/**
 * The sessions of one engine in an -ab run, one a build. Each waits at a named point until the others reached it, so two builds make
 * their opens and are read at the same moments on the same live data. A session that ended is waited for no more.
 */
class Together {
  members = new Set();
  points = new Map();
  shared = new Map();
  join(name) { this.members.add(name); }
  leave(name) {
    this.members.delete(name);
    for (const key of [...this.points.keys()]) this.check(key);
  }
  at(name, key) {
    return new Promise((resolve) => {
      const point = this.points.get(key) ?? this.points.set(key, new Map()).get(key);
      point.set(name, resolve);
      this.check(key);
    });
  }
  check(key) {
    const point = this.points.get(key);
    if (!point || [...this.members].some(name => !point.has(name))) return;
    this.points.delete(key);
    const now = Date.now();
    for (const resolve of point.values()) resolve(now);
  }
  /** One value for every session, such as the pages a tour opens: the first session to ask makes it. */
  same(key, make) { return this.shared.get(key) ?? this.shared.set(key, make()).get(key); }
}

/** One browser with one page of the chat, and the readings it appends to its file. */
class Session {
  navs = 0;
  constructor(engine, name, ctx, out, window = {}) {
    Object.assign(this, { engine, name, ctx, out, file: join(out, `page-memory-${name}.jsonl`), window: { width: 1512, height: 945, scale: 2, agent: false, ...window } });
  }

  async open() {
    const before = new Set(childrenOf().get(process.pid) ?? []);
    this.browser = await this.engine.launch(this.engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
    this.root = (childrenOf().get(process.pid) ?? []).find(pid => !before.has(pid));
    this.version = `${this.engine.name()} ${this.browser.version()}`;
    this.context = await this.browser.newContext({ viewport: { width: this.window.width, height: this.window.height }, deviceScaleFactor: this.window.scale, ignoreHTTPSErrors: true });
    this.context.setDefaultTimeout(60_000);
    this.refused = new Map();
    await this.context.route("**/*", (route) => {
      const request = route.request();
      if (request.method() === "GET") return route.continue();
      const key = `${request.method()} ${new URL(request.url()).pathname.replace(/(ch|dm|ag)_[^/]+|[0-9a-f-]{36}(:\d+)?/g, ":id")}`;
      this.refused.set(key, (this.refused.get(key) ?? 0) + 1);
      return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
    });
    if (this.window.client) await this.context.addCookies([{ name: "sweep-client", value: this.window.client, url: this.ctx.base }]);
    await this.context.addInitScript(counters, { without: this.window.without ?? "", own: !!this.window.client && !this.window.stale });
    this.page = await this.context.newPage();
    this.errors = [];
    this.page.on("pageerror", error => this.errors.length < 30 && this.errors.push(String(error).slice(0, 200)));
    // What the page wrote to the console as an error, by its text with ids cut, and how often.
    this.console = new Map();
    this.page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = `${this.route ?? ""}: ${message.text().replace(/(ch|dm|ag)_[\w-]+|[0-9a-f-]{36}(:\d+)?/g, ":id").slice(0, 240)}`;
      if (this.console.has(text) || this.console.size < 60) this.console.set(text, (this.console.get(text) ?? 0) + 1);
    });
    if (this.engine === chromium) {
      this.cdp = await this.context.newCDPSession(this.page);
      await this.cdp.send("Performance.enable");
      await this.cdp.send("HeapProfiler.enable");
    } else {
      // Playwright has no public door to WebKit's own inspector. In one process its client hands out the server's page, whose session
      // speaks it: Memory gives the JS heap's size, LayerTree the compositing layers, Heap a snapshot of the JS heap by class.
      try {
        const impl = this.page._connection.toImpl(this.page);
        this.wk = (impl.delegate ?? impl._delegate)._session;
        this.wk.on("Memory.trackingUpdate", ({ event }) => { this.wkMemory = Object.fromEntries(event.categories.map(one => [one.type, Math.round(one.size / 104857.6) / 10])); });
        await this.wk.send("Memory.enable");
        await this.wk.send("Memory.startTracking");
        await this.wk.send("LayerTree.enable");
        await this.wk.send("Heap.enable");
      } catch (error) {
        this.errors.push(`inspector: ${String(error).slice(0, 160)}`);
        this.wk = undefined;
      }
    }
  }

  /** Waits until the other sessions of this one's pair reached the same point, and gives the moment they all had. */
  meet(key) { return this.window.together ? this.window.together.at(this.name, key) : Promise.resolve(Date.now()); }

  /** The value every session of the pair uses for `key`, made by the first to ask. */
  same(key, make) { return this.window.together ? this.window.together.same(key, make) : make(); }

  /**
   * WebKit only: the inspector's memory categories and the compositing layers with WebKit's own estimate of their pixels at 1 px a px.
   * With `detail` the eight biggest layers come with WebKit's bytes, its reasons for the layer and the node it belongs to.
   */
  async webkitCounts(deep, detail = deep) {
    if (!this.wk) return undefined;
    const out = { memory: this.wkMemory };
    try {
      const { root } = await this.wk.send("DOM.getDocument", {});
      const { layers } = await this.wk.send("LayerTree.layersForNode", { nodeId: root.nodeId });
      const area = layer => layer.compositedBounds.width * layer.compositedBounds.height;
      out.layers = { n: layers.length, estimateMB: Math.round(layers.reduce((sum, layer) => sum + (layer.memory ?? 0), 0) / 104857.6) / 10, pixelsMB: Math.round(layers.reduce((sum, layer) => sum + area(layer) * 4 * this.window.scale ** 2, 0) / 104857.6) / 10 };
      if (detail) {
        out.layers.biggest = [];
        for (const layer of layers.sort((a, b) => area(b) - area(a)).slice(0, 8)) {
          const one = { size: `${layer.compositedBounds.width}x${layer.compositedBounds.height}`, mb: Math.round((layer.memory ?? 0) / 104857.6) / 10, paints: layer.paintCount };
          try {
            const { compositingReasons } = await this.wk.send("LayerTree.reasonsForCompositingLayer", { layerId: layer.layerId });
            one.reasons = Object.entries(compositingReasons).filter(([, on]) => on).map(([reason]) => reason).join(" ");
          } catch { /* the layer left */ }
          try {
            const { object } = await this.wk.send("DOM.resolveNode", { nodeId: layer.nodeId });
            one.node = (await this.wk.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: layerNode.toString(), returnByValue: true })).result.value;
            if (layer.isGeneratedContent) one.node += `::${layer.pseudoElement ?? "pseudo"}`;
          } catch { /* the node left */ }
          out.layers.biggest.push(one);
        }
      }
    } catch (error) {
      out.layersError = String(error).slice(0, 120);
    }
    if (!deep) return out;
    try {
      const data = JSON.parse((await this.wk.send("Heap.snapshot", {})).snapshotData);
      const step = 4;
      const byClass = new Map();
      let total = 0;
      for (let at = 0; at < data.nodes.length; at += step) {
        const key = data.nodeClassNames[data.nodes[at + 2]];
        const sum = byClass.get(key) ?? byClass.set(key, { n: 0, bytes: 0 }).get(key);
        sum.n++; sum.bytes += data.nodes[at + 1]; total += data.nodes[at + 1];
      }
      out.heap = { nodes: data.nodes.length / step, totalMB: Math.round(total / 104857.6) / 10, byClass: [...byClass].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 25).map(([key, sum]) => `${key} ${sum.n} ${Math.round(sum.bytes / 1024)}KB`) };
    } catch (error) {
      out.heapError = String(error).slice(0, 120);
    }
    return out;
  }

  /**
   * Switches the inspector's Network domain off, which Playwright switches on in every page. While it is on, the browser keeps a copy
   * of every answer's body for the inspector, up to 200 MB in WebKit's web process (InspectorNetworkAgent) and 100 MB in Chromium's
   * renderer, which his app never does. Off, it drops the copies, and the route above sees no request any more, so the page's own
   * refusal (`counters`) and the rig's proxy (allow.json) keep the walk from writing. `agent: true` leaves it on, to measure the copies.
   */
  async quiet() {
    if (this.window.agent) return;
    try {
      if (this.wk) await this.wk.send("Network.disable");
      else {
        const impl = this.page._connection.toImpl(this.page);
        await (impl.delegate ?? impl._delegate)._mainFrameSession._client.send("Network.disable");
      }
      this.quieted = (this.quieted ?? 0) + 1;
    } catch (error) {
      this.errors.push(`Network.disable: ${String(error).slice(0, 160)}`);
    }
  }

  /** Waits until the page has made no new request for `quietMs`, or `maxMs` passed. */
  async settle(quietMs = 1000, maxMs = 12_000) {
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < maxMs;) {
      const n = await this.page.evaluate(() => window.__pm.calls);
      if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > quietMs) break;
      await sleep(150);
    }
  }

  async load(route) {
    await this.page.goto(`${this.ctx.base}/#/${route}`);
    await this.page.getByRole("navigation").first().waitFor();
    await this.quiet();
    await this.settle(5000, 120_000);
    // The sidebar's rooms are read ahead after the first hello, two calls at a time: the load is over when the count of kept room pages
    // stood still for 10 s (r1's WebKit page was read 15 s after its start with 1 room kept; a minute later it held 80).
    const kept = () => this.page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open("chat.pages");
      open.onerror = () => resolve(-1);
      open.onsuccess = () => {
        try {
          const count = open.result.transaction("pages", "readonly").objectStore("pages").count();
          count.onsuccess = () => { open.result.close(); resolve(count.result); };
          count.onerror = () => resolve(-1);
        } catch { resolve(-1); }
      };
    }));
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < 240_000;) {
      const n = await kept().catch(() => -1);
      if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > 10_000) break;
      await sleep(1000);
    }
    await this.settle(this.window.without === "idb" ? 10_000 : 3000, 120_000);
  }

  /** Sets the hash as a click on a link does. */
  async go(route, settle = true) {
    this.route = route;
    this.navs++;
    await this.page.evaluate((hash) => { location.hash = hash; }, `/${route}`);
    if (settle) { await this.settle(); await sleep(250); }
  }

  /** The links the page shows whose address starts with `prefix`, as routes, in the page's order. */
  links(prefix) {
    return this.page.evaluate(start => [...new Set([...document.querySelectorAll(`a[href^="${start}"]`)].map(a => a.getAttribute("href").slice(2)))], `#/${prefix}`);
  }

  async collect() {
    if (this.cdp) { await this.cdp.send("HeapProfiler.collectGarbage"); await this.cdp.send("HeapProfiler.collectGarbage"); } else await this.page.requestGC();
    await sleep(400);
  }

  async engineCounts() {
    if (!this.cdp) return undefined;
    const { metrics } = await this.cdp.send("Performance.getMetrics");
    const pick = name => metrics.find(metric => metric.name === name)?.value;
    const dom = await this.cdp.send("Memory.getDOMCounters");
    return { heapMB: Math.round(pick("JSHeapUsedSize") / 104857.6) / 10, heapTotalMB: Math.round(pick("JSHeapTotalSize") / 104857.6) / 10, nodes: pick("Nodes"), listeners: pick("JSEventListeners"), documents: pick("Documents"), frames: pick("Frames"), domNodes: dom.nodes, domDocuments: dom.documents, domListeners: dom.jsEventListeners };
  }

  /**
   * One reading. With `gc` it reads before and after a forced collection; `deep` also walks IndexedDB. `full` is what a `gc` reading
   * has beside the collection: the process by mapping, WebKit's layers with their reasons and the server's version.
   */
  async read(tag, { gc = false, deep = false, full = gc } = {}) {
    const line = { tag, at: Date.now(), navs: this.navs, route: this.route };
    try {
      if (gc) {
        line.before = { proc: processes(this.root).byKind, engine: await this.engineCounts() };
        await this.collect();
      }
      const proc = processes(this.root);
      line.gc = gc;
      line.proc = proc.byKind;
      if (deep) line.biggest = proc.biggest;
      line.engine = await this.engineCounts();
      if (full) {
        const main = proc.all.filter(one => one.kind === "web" || one.kind === "renderer").sort((a, b) => b.pss - a.pss)[0];
        if (main) line.mappings = mappings(main.pid);
      }
      if (full || this.navs % 5 === 0) line.webkit = await this.webkitCounts(deep, full);
      line.page = await this.page.evaluate(probe, deep);
      if (deep && this.cdp) {
        line.uaMemory = await this.page.evaluate(() => (performance.measureUserAgentSpecificMemory ? Promise.race([performance.measureUserAgentSpecificMemory(), new Promise(resolve => setTimeout(() => resolve("no answer in 20 s"), 20_000))]) : "not available")).catch(error => String(error).slice(0, 120));
      }
      if (full) line.release = await fetch(`${this.ctx.base}/api/me`).then(answer => answer.json()).then(me => me.version ?? me.web ?? null, () => null);
      if (deep) { line.refused = Object.fromEntries(this.refused); line.errors = this.errors; line.console = Object.fromEntries(this.console); line.networkOff = this.quieted ?? 0; }
    } catch (error) {
      line.error = String(error?.stack ?? error).split("\n").slice(0, 3).join(" | ");
    }
    appendFileSync(this.file, JSON.stringify(line) + "\n");
    this.last = line;
    if (gc) this.ctx.mark(`page-memory:${this.name}:${tag} navs ${this.navs} ${JSON.stringify(Object.fromEntries(Object.entries(line.proc ?? {}).map(([kind, sum]) => [kind, sum.pss])))}${line.engine ? ` heap ${line.engine.heapMB}` : ""}`);
    return line;
  }

  /** Chromium only: a heap snapshot, saved beside the readings. */
  async snapshot(tag) {
    if (!this.cdp) return;
    const stream = createWriteStream(join(this.out, `page-memory-${this.name}-${tag}.heapsnapshot`));
    const chunk = ({ chunk: text }) => stream.write(text);
    this.cdp.on("HeapProfiler.addHeapSnapshotChunk", chunk);
    try {
      await this.cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
    } finally {
      this.cdp.off("HeapProfiler.addHeapSnapshotChunk", chunk);
      await new Promise(resolve => stream.end(resolve));
    }
  }

  /** Chromium only: samples allocations from now on; `sampled` saves those still alive, with their call stacks. */
  async sample() {
    if (this.cdp) await this.cdp.send("HeapProfiler.startSampling", { samplingInterval: 16384 });
  }

  async sampled(tag) {
    if (!this.cdp) return;
    const { profile } = await this.cdp.send("HeapProfiler.getSamplingProfile");
    writeFileSync(join(this.out, `page-memory-${this.name}-sampling-${tag}.json`), JSON.stringify(profile));
  }

  async close() {
    await this.page.screenshot({ path: join(this.out, `page-memory-${this.name}.png`) }).catch(() => {});
    await this.browser?.close().catch(() => {});
  }
}

/**
 * Fresh, every open of his day, a tour of every view the page links, then the first opens again. With `idle` the page is then left
 * on his busiest room for that many minutes, read every 2. `most` cuts each tour and the repeats to that many opens.
 */
async function replay(session, nav, { idle = 0, most = Infinity } = {}) {
  await session.load(nav.busyRoom);
  await session.read("fresh", { gc: true, deep: true });
  await session.snapshot("fresh");
  await session.sample();
  await session.meet("start");
  for (const [index, route] of nav.compressed.entries()) {
    await session.go(route);
    if (index % 20 === 19) await session.meet(`open ${index}`);
    await session.read("open", { gc: index % 20 === 19 });
  }
  await session.settle(3000, 30_000);
  await session.meet("after-replay");
  await session.read("after-replay", { gc: true, deep: true });
  await session.sampled("after-replay");
  await session.snapshot("after-replay");

  // Two builds tour the same pages: the links of the first session of a pair to get here.
  const tour = async (tag, links) => {
    const routes = await session.same(`tour-${tag}`, links);
    for (const route of routes.slice(0, most)) { await session.go(route); await session.read("open"); }
    await session.meet(`tour-${tag}`);
    await session.read(`tour-${tag}`, { gc: true, deep: true });
  };
  await session.go("agents");
  await tour("agents", async () => (await session.links("agents/")).slice(0, 40));
  await session.go("board");
  await tour("boards", async () => (await session.links("board/")).slice(0, 40));
  await tour("settings", () => ["settings/usage", "settings/hosts", "settings/accounts", "settings/skills", "settings/about", "settings/preferences", "settings/notifications", "settings/keyboard"]);
  await session.go(nav.busyRoom);
  await tour("rooms", async () => (await session.links("c/")).filter(route => /^c\/(ch|dm)_/.test(route)).slice(0, 80));
  for (const route of nav.compressed.slice(0, Math.min(60, most))) { await session.go(route); await session.read("open"); }
  await session.go(nav.busyRoom);
  await session.settle(3000, 30_000);
  await session.meet("after-repeat");
  await session.read("after-repeat", { gc: true, deep: true });
  await session.sampled("end");
  await session.snapshot("end");
  if (idle) {
    const from = await session.meet("idle");
    for (let minute = 2; minute <= idle; minute += 2) {
      await sleep(Math.max(0, from + minute * MINUTE - Date.now()));
      await session.read("idle", { gc: true, deep: minute + 2 > idle });
    }
  }
  // His own fresh page: a reload on the profile that holds what the last page kept.
  await session.page.reload();
  await session.load(nav.busyRoom);
  await session.read("reloaded", { gc: true, deep: true });
}

/** The engine's own floor: an empty page in his window, and the same after the chat was loaded and left again. */
async function floor(session, nav) {
  await session.page.goto("about:blank");
  await sleep(5000);
  session.route = "about:blank";
  const line = { tag: "blank", at: Date.now(), navs: 0, route: "about:blank", gc: true };
  if (session.cdp) { await session.cdp.send("HeapProfiler.collectGarbage"); } else await session.page.requestGC();
  await sleep(1000);
  const proc = processes(session.root);
  line.proc = proc.byKind;
  const main = proc.all.filter(one => one.kind === "web" || one.kind === "renderer").sort((a, b) => b.pss - a.pss)[0];
  if (main) line.mappings = mappings(main.pid);
  appendFileSync(session.file, JSON.stringify(line) + "\n");
  session.ctx.mark(`page-memory:${session.name}:blank ${JSON.stringify(line.proc.web?.pss ?? line.proc.renderer?.pss)}`);
}

/** His page with one part of its work switched off (`counters`): fresh, after 40 opens, then left on his busiest room for 10 minutes. */
async function control(session, nav) {
  await session.load(nav.busyRoom);
  await session.read("fresh", { gc: true, deep: true });
  for (const route of nav.compressed.slice(0, 40)) { await session.go(route); await session.read("open"); }
  await session.go(nav.busyRoom);
  await session.read("after-40", { gc: true, deep: true });
  for (let minute = 2; minute <= 10; minute += 2) { await sleep(2 * MINUTE); await session.read("stay", { gc: true, deep: minute === 10 }); }
}

/** Three WebKit windows on the same opens: his, one at 1 device pixel a px and one of a quarter of the area. What differs is pixels. */
async function pixels(session, nav) {
  await session.load(nav.busyRoom);
  await session.read("fresh", { gc: true, deep: true });
  for (const route of nav.compressed.slice(0, 40)) { await session.go(route); await session.read("open"); }
  await session.go(nav.busyRoom);
  await session.read("after-40", { gc: true, deep: true });
  await session.page.reload();
  await session.load(nav.busyRoom);
  await session.read("reloaded", { gc: true, deep: true });
}

/** A page for `minutes`, read every 2 minutes and collected every 6, with `opens` made at their own times. */
async function stay(session, start, minutes, opens = []) {
  await session.load(start);
  await session.read("fresh", { gc: true, deep: true });
  await session.snapshot("fresh");
  await session.sample();
  const from = await session.meet("start");
  const queue = [...opens];
  for (let nextRead = 2 * MINUTE, reads = 0; Date.now() - from < minutes * MINUTE;) {
    const now = Date.now() - from;
    if (queue.length && queue[0].t <= now) {
      await session.go(queue.shift().route, false).catch(error => session.errors.push(`open: ${String(error).slice(0, 120)}`));
    } else if (now >= nextRead) {
      reads++;
      await session.read("stay", { gc: reads % 3 === 0, full: true });
      nextRead += 2 * MINUTE;
    } else {
      await sleep(500);
    }
  }
  await session.read("end", { gc: true, deep: true });
  await session.sampled("end");
  await session.snapshot("end");
}

/** A build that calls itself stale: read with the "A new version" toast showing, after its Dismiss, and with it back after a reload. */
async function toast(session, nav) {
  await session.load(nav.busyRoom);
  for (let round = 0; round < 3; round++) {
    await session.read("toast", { gc: true, deep: true });
    await session.page.locator(".toaster button.close").first().click();
    await sleep(3000);
    await session.read("dismissed", { gc: true, deep: true });
    await session.page.reload();
    await session.load(nav.busyRoom);
  }
}

/**
 * The -ab plan: for each engine one session a build of `clients`, in two phases, the real-time hour and then the replay. `short` makes
 * each phase a few minutes long, to try the plan.
 */
function abPhases(nav, clients, short) {
  const hour = short ? nav.hour.filter(open => open.t < 3 * MINUTE) : nav.hour;
  const day = short ? { ...nav, compressed: nav.compressed.slice(0, 25) } : nav;
  const phase = (kind, script) => [webkit, chromium].flatMap((engine) => {
    const together = new Together();
    return Object.entries(clients).map(([arm, client]) => {
      const name = `${engine.name()}-${kind}-${arm}`;
      together.join(name);
      return [engine, name, script, { client, together }];
    });
  });
  return [
    phase("hour", session => stay(session, nav.busyRoom, short ? 4 : 60, hour)),
    phase("replay", session => replay(session, day, { idle: short ? 2 : 10, most: short ? 2 : Infinity })),
  ];
}

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  if (outFile.endsWith("kept-walk.json")) return ctx.mark("page-memory: nothing in the kept pass");
  const label = basename(out);
  const nav = JSON.parse(readFileSync(join(dirname(dirname(out)), "p466", "nav.json"), "utf8"));
  const clients = /-(ab|ab-smoke|toast)$/.test(label) ? JSON.parse(readFileSync(join(dirname(dirname(out)), "p466", "ab.json"), "utf8")) : {};
  const phases = /-ab(-smoke)?$/.test(label) ? abPhases(nav, clients, label.endsWith("-smoke")) : [/-toast$/.test(label)
    ? [[webkit, "webkit-toast", session => toast(session, nav), { client: Object.values(clients)[0], stale: true }]]
    : /-controls/.test(label)
    ? [
        [webkit, "webkit-blank", session => floor(session, nav)],
        [chromium, "chromium-blank", session => floor(session, nav)],
        [webkit, "webkit-all", session => control(session, nav)],
        [webkit, "webkit-no-idb", session => control(session, nav), { without: "idb" }],
        [webkit, "webkit-no-events", session => control(session, nav), { without: "events" }],
        [chromium, "chromium-all", session => control(session, nav)],
        [chromium, "chromium-no-events", session => control(session, nav), { without: "events" }],
      ]
    : /-pixels/.test(label)
    ? [
        [webkit, "webkit-2x", session => pixels(session, nav)],
        [webkit, "webkit-2x-agent", session => pixels(session, nav), { agent: true }],
        [webkit, "webkit-1x", session => pixels(session, nav), { scale: 1 }],
        [webkit, "webkit-2x-quarter", session => pixels(session, nav), { width: 756, height: 472 }],
        [chromium, "chromium-2x", session => pixels(session, nav)],
        [chromium, "chromium-1x", session => pixels(session, nav), { scale: 1 }],
      ]
    : /-hour/.test(label)
    ? [
        [webkit, "webkit-hour", session => stay(session, nav.busyRoom, 60, nav.hour)],
        [chromium, "chromium-hour", session => stay(session, nav.busyRoom, 60, nav.hour)],
        [webkit, "webkit-idle-room", session => stay(session, nav.busyRoom, 20)],
        [webkit, "webkit-idle-agents", session => stay(session, "agents", 20)],
        [chromium, "chromium-idle-room", session => stay(session, nav.busyRoom, 20)],
        [chromium, "chromium-idle-agents", session => stay(session, "agents", 20)],
      ]
    : [
        [webkit, "webkit-replay", session => replay(session, nav)],
        [chromium, "chromium-replay", session => replay(session, nav)],
      ]];
  const results = [];
  const save = () => writeFileSync(join(out, "page-memory.json"), JSON.stringify({ label, clients, nav: { source: nav.source, opens: nav.compressed.length, hour: nav.hour.length, hourFrom: nav.hourFrom, busyRoom: nav.busyRoom }, results }, null, 1));
  // The sessions of a phase run side by side, and a phase starts when the one before it closed its browsers.
  for (const plan of phases) {
    const running = [];
    // Each browser starts alone, so its first process is the one new child of this process.
    for (const [engine, name, script, window] of plan) {
      const session = new Session(engine, name, ctx, out, window);
      const result = { name, client: window?.client };
      results.push(result);
      try {
        await session.open();
        result.engine = session.version;
      } catch (error) {
        result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
        window?.together?.leave(name);
        continue;
      }
      running.push(script(session).catch((error) => { result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | "); }).then(async () => {
        window?.together?.leave(name);
        Object.assign(result, { navs: session.navs, last: session.last, errors: session.errors, console: Object.fromEntries(session.console), refused: Object.fromEntries(session.refused) });
        await session.close();
        save();
        ctx.mark(`page-memory:${name}:done${result.error ? ` ${result.error}` : ""}`);
      }));
    }
    await Promise.all(running);
  }
  save();
}
