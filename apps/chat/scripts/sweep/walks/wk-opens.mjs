// A walk for the sweep's rig container: what does WebKit's own allocator hold after his kind of use, and how much of that is the
// inspector's? The page-memory walk found that WebKit's web process grows with every open and that the mapping [anon:WKFastMalloc]
// carries the growth, but it drives the page through Playwright, whose inspector the owner's Mac app does not have.
//
// Here the page drives itself. A front in this process serves a built web client with one script added to its document, and that
// script sets location.hash on a timer and tells the front when it reached a point of its plan (GET /__mark). At each mark the front
// reads the browser's processes from /proc and nothing else, so a browser needs no inspector at all: an arm can start MiniBrowser
// with no inspector pipe ("bare"), or through Playwright with no call after the load ("pw"), or through Playwright with the
// page-memory walk's reads at every mark ("pw-reads": evaluate, a forced collection, DOM.getDocument and a heap snapshot).
//
// An arm can also start its browser with Malloc=1, which makes WebKit's fastMalloc hand every allocation to the C library, and with
// the shim ~/work/p466-mac-memory/webkit/shim/wkmalloc.c preloaded, which counts live allocations by size class and samples them
// with call stacks ("shim": another build of it under <sweep data>/p466/wk, "watch": its WKM_WATCH size ranges). That gives the bytes in live allocations, which WebKit's own allocator can not be asked for.
//
// The plan is <sweep data>/p466/wk/<label>.json:
//   { "arms": [ { "name", "mode": "bare" | "pw" | "pw-reads", "client": "<folder under <sweep data>/clients>", "malloc": true,
//       "window": { "width", "height", "scale" }, "start": "<route>", "phases": [ <phase> ... ] } ] }
// A phase is { "name", "routes": [...], "laps": n, "rest": ms, "markEvery": laps, "markRest": ms } (the routes in order, n times, a
// mark after a lap's rest and, before a mark, the mark's rest), { "name", "idle": ms, "every": ms } (marks while nothing is opened)
// or { "name", "reload": true, "routes": [...], "gap": ms } (a reload; with routes it opens each, waits the gap and reloads while the
// page is still busy with them) or { "name", "stale": true, "routes": [...], "gap": ms } (the page's own reload for a new build: the
// page is told it runs an older build and its socket is closed, so the next hello makes it reload by lib/api/reload.ts). With "snap" a phase's last mark also asks the shim for its sample of live allocations, as the
// marks fresh, reloaded and done always do, and with "snap": "all" each of its marks does.
// "hooks": { "<name>": "<function source>" } of an arm runs each function in the page before the page's own code, for counters and
// switches; hooks.mjs beside this file holds the ones the p466 runs used.
// The arms run side by side, each with its own browser and its own front. The front passes every call but / and /assets/* to the
// rig's proxy, which refuses writes (allow.json), and the added script answers every call but a GET inside the page, as the
// page-memory walk does. A label that ends in -probe only reports what the image holds.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/wk-opens
// It writes runs/<label>/wk-<arm>.jsonl (one line a reading), wk-<arm>-shim/ (the shim's files) and wk-opens.json.
import { createRequire } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { basename, dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { webkit } = require("@playwright/test");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MB = kb => Math.round(kb / 102.4) / 10;

/** The ids of every process under `root`, read from /proc. */
function tree(root) {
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
  const all = [];
  for (const queue = [root]; queue.length;) {
    const pid = queue.shift();
    all.push(pid);
    queue.push(...(kids.get(pid) ?? []));
  }
  return all;
}

const kindOf = cmdline => (/WebProcess/.test(cmdline) ? "web" : /NetworkProcess/.test(cmdline) ? "network" : /GPUProcess/.test(cmdline) ? "gpu" : /MiniBrowser/.test(cmdline) ? "ui" : "other");

/** Every process under `root` with its kind and its MB of Pss, swap and anonymous memory. */
function processes(root) {
  const list = [];
  for (const pid of tree(root)) {
    try {
      const kind = kindOf(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      const kb = field => Number(rollup.match(new RegExp(`^${field}:\\s+(\\d+) kB`, "m"))?.[1] ?? 0);
      list.push({ pid, kind, pss: MB(kb("Pss")), swap: MB(kb("Swap")), anon: MB(kb("Anonymous")), rss: MB(kb("Rss")) });
    } catch { /* the process ended, or is not ours to read */ }
  }
  return list;
}

/** The mappings of one process by what they are, in MB: resident Pss and swapped out pages, each group's two numbers. */
function mappings(pid) {
  const groups = {};
  let name;
  try {
    for (const line of readFileSync(`/proc/${pid}/smaps`, "utf8").split("\n")) {
      const head = line.match(/^[0-9a-f]+-[0-9a-f]+ (\S+) \S+ \S+ \S+\s*(.*)$/);
      if (head) {
        const path = head[2].trim();
        name = !path ? `anon ${head[1]}` : path.startsWith("[") ? path : /memfd|\/dev\/shm|SYSV/.test(path) ? "shared memory" : "files";
        groups[name] ??= [0, 0];
        continue;
      }
      const field = line.match(/^(Pss|Swap):\s+(\d+) kB/);
      if (field && name) groups[name][field[1] === "Pss" ? 0 : 1] += Number(field[2]);
    }
  } catch { return undefined; }
  return Object.fromEntries(Object.entries(groups).filter(([, [pss, swap]]) => pss + swap > 512).sort((a, b) => b[1][0] + b[1][1] - a[1][0] - a[1][1]).map(([key, [pss, swap]]) => [key, [MB(pss), MB(swap)]]));
}

/** Runs in the page before its own code: the Mac app's layout, no write leaves the page, and the plan's opens on a timer. */
function driver(plan) {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  // A build of the front's own runs another entry script than the server names, so the page would call itself stale and reload once
  // out of focus. lib/api/stale.ts finds its entry script with this selector, and with none found it says nothing.
  // A "stale" phase turns that around for one reload: the page then finds an entry script the server does not name, calls itself
  // stale at the next hello and reloads by its own path (App.svelte's stale effect, lib/api/reload.ts tryReload).
  const find = Document.prototype.querySelector;
  let stale = false;
  Document.prototype.querySelector = function (selector) {
    if (selector !== 'script[type="module"][src]') return find.call(this, selector);
    return stale ? { getAttribute: () => "/assets/index-an-older-build.js" } : null;
  };
  const sockets = new Set();
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      sockets.add(this);
    }
  };
  const send = window.fetch;
  window.fetch = (input, init) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "GET" || method === "HEAD") return send(input, init);
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  };
  navigator.sendBeacon = () => true;
  const openRequest = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, ...rest) { return openRequest.call(this, /^(get|head)$/i.test(method) ? method : "GET", ...rest); };
  for (const [name, hook] of Object.entries(plan.hooks ?? {})) (0, eval)(`(${hook})`)(name);

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let calls = 0;
  new PerformanceObserver(list => (calls += list.getEntries().length)).observe({ type: "resource" });
  const settle = async (quietMs = 1000, maxMs = 12_000) => {
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < maxMs;) {
      if (calls !== last) { last = calls; still = Date.now(); } else if (Date.now() - still > quietMs) break;
      await sleep(150);
    }
  };
  const state = JSON.parse(sessionStorage.getItem("wk-drive") ?? '{"phase":0,"lap":0,"navs":0,"loads":0}');
  const save = () => sessionStorage.setItem("wk-drive", JSON.stringify(state));
  // A hook of the plan can add its own counts to every mark (window.__wkCounts), read what it needs a wait for before one
  // (window.__wkBeforeMark) and act after one (window.__wkAfterMark).
  const mark = async (tag, extra = {}) => {
    await window.__wkBeforeMark?.(tag);
    await send(`/__mark?${new URLSearchParams({ tag, navs: state.navs, loads: state.loads, hash: location.hash, elements: document.querySelectorAll("*").length, images: document.images.length, w: innerWidth, h: innerHeight, dpr: devicePixelRatio, ...(window.__wkCounts?.() ?? {}), ...extra })}`).then(answer => answer.text(), () => "");
    await window.__wkAfterMark?.(tag, extra);
  };
  const kept = () => new Promise((resolve) => {
    const open = indexedDB.open("chat.pages");
    open.onerror = () => resolve(-1);
    open.onsuccess = () => {
      try {
        const count = open.result.transaction("pages", "readonly").objectStore("pages").count();
        count.onsuccess = () => { open.result.close(); resolve(count.result); };
        count.onerror = () => resolve(-1);
      } catch { resolve(-1); }
    };
  });
  addEventListener("load", async () => {
    state.loads++;
    save();
    for (let from = Date.now(); !document.querySelector("nav, [role=navigation]") && Date.now() - from < 120_000;) await sleep(200);
    await settle(5000, 120_000);
    // The sidebar's rooms are read ahead after the first hello: the load is over when the count of kept pages stood still for 10 s.
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < 240_000;) {
      const n = await kept();
      if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > 10_000) break;
      await sleep(1000);
    }
    await settle(3000, 120_000);
    await sleep(plan.restAfterLoad ?? 15_000);
    await mark(state.loads === 1 ? "fresh" : "reloaded");
    for (; state.phase < plan.phases.length; state.phase++, state.lap = 0, save()) {
      const phase = plan.phases[state.phase];
      if (phase.stale) {
        // The page's own reload for a new build. It reloads when it is hidden or out of focus and nothing holds it (reload.ts), so
        // the page reads as out of focus here, and a closed socket brings the hello whose `me` the stale check reads.
        for (const route of phase.routes ?? []) {
          location.hash = `/${route}`;
          state.navs++;
          await sleep(phase.gap ?? 300);
        }
        state.phase++;
        save();
        stale = true;
        Document.prototype.hasFocus = () => false;
        for (const socket of sockets) socket.close();
        await sleep(phase.wait ?? 60_000);
        // Still here: the page did not reload itself. The mark says so and a plain reload goes on with the plan.
        await mark("not-reloaded");
        location.reload();
        return;
      }
      if (phase.reload) {
        // With routes, the reload comes `gap` ms after each open, while the page still reads and writes what the open asked for.
        for (const route of phase.routes ?? []) {
          location.hash = `/${route}`;
          state.navs++;
          await sleep(phase.gap ?? 300);
        }
        state.phase++;
        save();
        location.reload();
        return;
      }
      if (phase.idle) {
        for (let from = Date.now(), at = phase.every ?? phase.idle; at <= phase.idle; at += phase.every ?? phase.idle) {
          await sleep(Math.max(0, from + at - Date.now()));
          await mark(phase.name, { minute: Math.round(at / 6000) / 10, ...(phase.snap === "all" || (phase.snap && at + (phase.every ?? phase.idle) > phase.idle) ? { snap: 1 } : {}) });
        }
        continue;
      }
      for (; state.lap < phase.laps; state.lap++, save()) {
        for (const route of phase.routes) {
          location.hash = `/${route}`;
          state.navs++;
          await settle();
          await sleep(250);
        }
        if (phase.rest) await sleep(phase.rest);
        const last = state.lap + 1 === phase.laps;
        if (!phase.markEvery || (state.lap + 1) % phase.markEvery === 0 || last) {
          if (phase.markRest) await sleep(phase.markRest);
          await mark(phase.name, { lap: state.lap + 1, ...(phase.snap === "all" || (phase.snap && last) ? { snap: 1 } : {}) });
        }
      }
    }
    await mark("done");
  });
}

/** One arm: its front, its browser and the readings it appends to its file. */
class Arm {
  constructor(spec, index, out, data, upstream) {
    Object.assign(this, { spec, name: spec.name, port: 5701 + index, out, data, upstream, file: join(out, `wk-${spec.name}.jsonl`), marks: 0, done: false, errors: [] });
    this.shimDir = join(out, `wk-${spec.name}-shim`);
    this.finished = new Promise((resolve) => { this.finish = resolve; });
  }

  /** The web process: the biggest of the browser's processes of that kind. */
  web() { return processes(this.root).filter(one => one.kind === "web").sort((a, b) => b.pss + b.swap - a.pss - a.swap)[0]; }

  /** The shim's newest line for `pid`: bytes and count of live allocations, and with `full` its size classes. */
  shim(pid, full) {
    try {
      const text = readFileSync(join(this.shimDir, `wkm-${pid}.jsonl`), "utf8").trimEnd();
      const line = JSON.parse(text.slice(text.lastIndexOf("\n") + 1));
      return { liveMB: Math.round(line.live / 104857.6) / 10, n: line.n, cumMB: Math.round(line.cum / 1048576), ...(full ? { by: line.by } : {}) };
    } catch { return undefined; }
  }

  read(tag, extra = {}, full = true) {
    const line = { tag, at: Date.now(), ...extra };
    try {
      const list = processes(this.root);
      line.proc = list.filter(one => one.pss + one.swap > 5).map(({ pid, kind, pss, swap, anon }) => ({ pid, kind, pss, swap, anon }));
      const web = list.filter(one => one.kind === "web").sort((a, b) => b.pss + b.swap - a.pss - a.swap)[0];
      if (web) {
        line.web = { pid: web.pid, total: Math.round((web.pss + web.swap) * 10) / 10, priv: Math.round((web.anon + web.swap) * 10) / 10 };
        if (full) line.maps = mappings(web.pid);
        if (this.spec.malloc) line.shim = this.shim(web.pid, full);
      }
    } catch (error) {
      line.error = String(error).slice(0, 200);
    }
    appendFileSync(this.file, JSON.stringify(line) + "\n");
    return line;
  }

  async onMark(query) {
    this.marks++;
    const extra = Object.fromEntries(Object.entries(query).map(([key, value]) => [key, /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value]));
    if (this.spec.malloc && (query.snap || /^(fresh|done|reloaded)$/.test(query.tag))) {
      // The shim looks for a new snap file once a second and writes its sample of live allocations. The page waits for this answer.
      const snap = `snap-${String(this.marks).padStart(3, "0")}-${query.tag}${query.lap ? `-${query.lap}` : ""}`;
      const pid = this.web()?.pid;
      writeFileSync(join(this.shimDir, snap), "");
      for (let from = Date.now(), size = -1; Date.now() - from < 20_000;) {
        await sleep(500);
        const now = existsSync(join(this.shimDir, `wkm-${pid}-${snap}.txt`)) ? readFileSync(join(this.shimDir, `wkm-${pid}-${snap}.txt`)).length : -1;
        if (now > 0 && now === size) break;
        size = now;
      }
    }
    if (this.spec.mode === "pw-reads" && this.page) extra.reads = await this.inspectorReads().catch(error => ({ error: String(error).slice(0, 160) }));
    const line = this.read(query.tag, extra);
    this.ctx?.mark(`wk-opens:${this.name}:${query.tag}${query.lap ? ` lap ${query.lap}` : ""} navs ${query.navs} web ${line.web?.total} fast ${JSON.stringify(line.maps?.["[anon:WKFastMalloc]"] ?? null)} live ${line.shim?.liveMB ?? "-"}`);
    if (query.tag === "done") { this.done = true; this.finish(); }
  }

  /** What the page-memory walk asks of the inspector at a full reading. */
  async inspectorReads() {
    const out = {};
    await this.page.requestGC();
    await sleep(400);
    out.probe = await this.page.evaluate(() => ({ elements: document.querySelectorAll("*").length, images: document.images.length, resources: performance.getEntriesByType("resource").length }));
    if (this.wk) {
      const { root } = await this.wk.send("DOM.getDocument", {});
      const { layers } = await this.wk.send("LayerTree.layersForNode", { nodeId: root.nodeId });
      out.layers = layers.length;
      out.heapBytes = (await this.wk.send("Heap.snapshot", {})).snapshotData.length;
      out.memory = this.wkMemory;
    }
    return out;
  }

  startFront() {
    const root = join(this.data, "clients", this.spec.client);
    const index = readFileSync(join(root, "index.html"), "utf8");
    const plan = { phases: this.spec.phases, hooks: this.spec.hooks, restAfterLoad: this.spec.restAfterLoad };
    const page = index.replace("<head>", `<head><script>(${driver.toString()})(${JSON.stringify(plan).replace(/</g, "\\u003c")})</script>`);
    if (page === index) throw new Error(`${root}/index.html has no <head>`);
    const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".woff": "font/woff", ".woff2": "font/woff2" };
    const agent = new https.Agent({ keepAlive: true, maxSockets: Infinity, rejectUnauthorized: false });
    const target = new URL(this.upstream);
    const skip = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te"]);
    this.server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://front");
      if (url.pathname === "/__mark") {
        this.onMark(Object.fromEntries(url.searchParams)).catch(error => this.errors.push(`mark: ${String(error).slice(0, 160)}`)).then(() => { res.writeHead(200, { "cache-control": "no-store", "content-type": "text/plain" }); res.end("ok"); });
        return;
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname.startsWith("/assets/"))) {
        const file = normalize(join(root, url.pathname === "/" ? "index.html" : url.pathname));
        let body;
        try { if (url.pathname === "/") body = Buffer.from(page); else if (file.startsWith(root + sep)) body = readFileSync(file); } catch { /* the folder has no such file */ }
        res.writeHead(body ? 200 : 404, { "content-type": body ? TYPES[extname(file)] ?? "application/octet-stream" : "text/plain", "cache-control": url.pathname === "/" ? "no-cache" : "private, max-age=31536000, immutable" });
        res.end(body ?? "no such file");
        return;
      }
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => !skip.has(key)));
      headers.host = target.host;
      if (headers.origin) headers.origin = target.origin;
      if (headers.referer) headers.referer = `${target.origin}/`;
      const up = https.request({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers, agent }, (answer) => {
        res.writeHead(answer.statusCode, Object.fromEntries(Object.entries(answer.headers).filter(([key]) => !skip.has(key))));
        answer.pipe(res);
      });
      up.on("error", (error) => { if (!res.headersSent) res.writeHead(502); res.end(String(error)); });
      req.pipe(up);
    });
    this.sockets = new Set();
    this.server.on("upgrade", (req, socket, head) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      const up = tls.connect({ host: target.hostname, port: Number(target.port), rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }, () => {
        const headers = { ...req.headers, host: target.host, ...(req.headers.origin ? { origin: target.origin } : {}) };
        up.write([`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`), "", ""].join("\r\n"));
        if (head?.length) up.write(head);
        up.pipe(socket); socket.pipe(up);
      });
      up.on("error", () => socket.destroy());
      up.on("close", () => socket.destroy());
      socket.on("error", () => up.destroy());
      socket.on("close", () => up.destroy());
    });
    return new Promise(resolve => this.server.listen(this.port, "127.0.0.1", resolve));
  }

  async startBrowser(ctx) {
    this.ctx = ctx;
    const url = `http://127.0.0.1:${this.port}/#/${this.spec.start}`;
    const env = { ...process.env };
    if (this.spec.malloc) {
      mkdirSync(this.shimDir, { recursive: true });
      Object.assign(env, { Malloc: "1", LD_PRELOAD: join(this.data, "p466", "wk", this.spec.shim ?? "wkmalloc.so"), WKM_DIR: this.shimDir, ...(this.spec.sample !== undefined ? { WKM_SAMPLE: String(this.spec.sample) } : {}), ...(this.spec.watch ? { WKM_WATCH: this.spec.watch } : {}) });
    }
    Object.assign(env, this.spec.env ?? {});
    const before = new Set(tree(process.pid));
    if (this.spec.mode === "bare") {
      const profile = `/tmp/wk-${basename(this.out)}-${this.name}`;
      // The browser is a start script and four processes, so it gets a process group of its own, which stop() ends as a whole.
      this.child = spawn(webkit.executablePath(), ["--headless", `--user-data-dir=${profile}`, ...(this.spec.args ?? []), url], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      this.log = "";
      for (const stream of [this.child.stdout, this.child.stderr]) stream.on("data", (chunk) => { if (this.log.length < 20_000) this.log += chunk; });
      this.child.on("exit", (code, signal) => { this.exited = `${code} ${signal}`; this.finish(); });
      this.root = this.child.pid;
    } else {
      const window = { width: 1512, height: 945, scale: 2, ...this.spec.window };
      this.browser = await webkit.launch({ headless: true, env });
      // Each browser starts alone, so its first process is the one new process under this one, and tree() lists a parent first.
      this.root = tree(process.pid).find(pid => !before.has(pid));
      this.context = await this.browser.newContext(this.spec.window === null ? { viewport: null } : { viewport: { width: window.width, height: window.height }, deviceScaleFactor: window.scale });
      this.page = await this.context.newPage();
      this.page.on("pageerror", error => this.errors.length < 20 && this.errors.push(String(error).slice(0, 200)));
      this.page.on("crash", () => { this.exited = "crash"; this.finish(); });
      const impl = this.page._connection.toImpl(this.page);
      this.wk = (impl.delegate ?? impl._delegate)._session;
      if (this.spec.mode === "pw-reads") {
        this.wk.on("Memory.trackingUpdate", ({ event }) => { this.wkMemory = Object.fromEntries(event.categories.map(one => [one.type, Math.round(one.size / 104857.6) / 10])); });
        for (const method of ["Memory.enable", "Memory.startTracking", "LayerTree.enable", "Heap.enable"]) await this.wk.send(method);
      }
      await this.page.goto(url);
      // The page-memory walk asks the page for a number every 150 ms while it settles, and for the document and its layers at a read.
      if (this.spec.mode === "pw-reads") {
        this.polls = [
          setInterval(() => { this.page.evaluate(() => document.readyState).catch(() => {}); }, 150),
          setInterval(() => { this.wk.send("DOM.getDocument", {}).then(({ root }) => this.wk.send("LayerTree.layersForNode", { nodeId: root.nodeId })).catch(() => {}); }, 5000),
        ];
      }
      // Playwright switches the inspector's Network domain on in every page, and WebKit then keeps a copy of every answer's body.
      if (!this.spec.network) await this.wk.send("Network.disable").catch(error => this.errors.push(`Network.disable: ${String(error).slice(0, 120)}`));
    }
    // A light reading every 10 s, for the peaks between two marks.
    this.timer = setInterval(() => { if (!this.done) this.read("tick", {}, false); }, 10_000);
  }

  async stop() {
    clearInterval(this.timer);
    for (const poll of this.polls ?? []) clearInterval(poll);
    this.read("end");
    await this.browser?.close().catch(() => {});
    if (this.child) {
      const group = signal => { try { process.kill(-this.child.pid, signal); } catch { /* the group ended */ } };
      group("SIGTERM");
      await sleep(1500);
      group("SIGKILL");
    }
    // A socket the page left open would keep this process from its end.
    for (const socket of this.sockets) socket.destroy();
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}

/** What the image holds: the browser's start script and options, the C library, and whether WebKit's library has symbols. */
function probe(out) {
  const lines = [];
  const run = (file, args) => { try { return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 }); } catch (error) { return `failed: ${String(error.stderr ?? error).slice(0, 400)} ${String(error.stdout ?? "").slice(0, 1500)}`; } };
  const exe = webkit.executablePath();
  lines.push(`executable ${exe}`, readFileSync(exe, "utf8"));
  const folder = dirname(exe);
  lines.push(run("ls", ["-la", folder, join(folder, "minibrowser-wpe")]));
  lines.push(run("sh", ["-c", `ls -la ${folder}/minibrowser-wpe/ | head -80; ls ${folder}/minibrowser-wpe/sys 2>/dev/null | head`]));
  lines.push("help:", run(exe, ["--headless", "--help"]));
  lines.push("libc:", run("sh", ["-c", "ldd --version | head -1; which gcc cc readelf nm objdump gdb bwrap strace perf 2>&1; id; cat /proc/sys/kernel/perf_event_paranoid; cat /proc/sys/kernel/yama/ptrace_scope"]));
  lines.push("libs:", run("sh", ["-c", `for f in $(find ${folder} -name 'lib*WebKit*.so*' -o -name 'libJavaScriptCore*.so*' -o -name 'WebKitWebProcess' -o -name 'libWPE*' | head -20); do ls -laL $f; file -L $f 2>/dev/null | cut -c1-300; done`]));
  lines.push("symbols:", run("sh", ["-c", `for f in $(find ${folder} -name 'lib*WebKit*.so*' | head -4); do echo $f; grep -c -a '_ZN7WebCore8Document' $f; grep -c -a 'pas_debug_heap' $f; grep -c -a 'isDebugHeapEnabled' $f; strings -a $f | grep -m5 -i 'Malloc='; done`]));
  writeFileSync(join(out, "wk-probe.txt"), lines.join("\n"));
}

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  if (outFile.endsWith("kept-walk.json")) return ctx.mark("wk-opens: nothing in the kept pass");
  const label = basename(out);
  const data = dirname(dirname(out));
  if (label.endsWith("-probe")) probe(out);
  const planFile = join(data, "p466", "wk", `${label}.json`);
  if (!existsSync(planFile)) return ctx.mark(`wk-opens: no plan ${planFile}`);
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const arms = plan.arms.map((spec, index) => new Arm(spec, index, out, data, ctx.base));
  const results = [];
  const save = () => writeFileSync(join(out, "wk-opens.json"), JSON.stringify({ label, plan, results }, null, 1));
  for (const arm of arms) {
    try {
      await arm.startFront();
      await arm.startBrowser(ctx);
    } catch (error) {
      arm.errors.push(String(error?.stack ?? error).split("\n").slice(0, 4).join(" | "));
      arm.finish();
    }
  }
  // A plan that never reaches its last mark ends here, and the timer is cleared at the end so it does not hold this process open.
  let limitTimer;
  const limit = new Promise((resolve) => { limitTimer = setTimeout(() => resolve("limit"), (plan.maxMinutes ?? 120) * 60_000); });
  await Promise.all(arms.map(arm => Promise.race([arm.finished, limit]).then(async (how) => {
    await arm.stop().catch(error => arm.errors.push(`stop: ${String(error).slice(0, 160)}`));
    results.push({ name: arm.name, done: arm.done, marks: arm.marks, exited: arm.exited, limit: how === "limit", errors: arm.errors, log: arm.log?.slice(0, 4000) });
    save();
    ctx.mark(`wk-opens:${arm.name}:${arm.done ? "done" : `ended early ${arm.exited ?? how ?? ""}`}`);
  })));
  clearTimeout(limitTimer);
  save();
}
