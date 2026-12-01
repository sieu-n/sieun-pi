// Hooks for the wk-opens walk: functions that run in the page before its own code (an arm's "hooks" in the plan, as source text).
// Each sets window.__wkCounts, whose numbers ride on every mark the page sends, and may set window.__wkAfterMark.
//
// Print one for a plan with:   node -e 'import("./wk-hooks.mjs").then(m => console.log(JSON.stringify(String(m.counts))))'

/**
 * Counts what the page makes for a mark's row:
 *   svgClones      SVG roots made by cloneNode (an agent picture is a clone of its parsed markup, lib/ui/agent-picture.ts)
 *   svgFreed       of those, the ones a JS collection has freed since
 *   svgParsed      SVG roots made by setting innerHTML
 *   svgInPage      SVG roots in the document now, and figures the avatars in it
 *   mapBuilds, mapRows     Maps built from 1,000 or more entries, and the entries they took
 *   mapFills       Maps that reached 1,000 entries by `set`, built from a list or filled later (a cleared Map that fills again counts again)
 *   listBuilds, listRows   arrays of 1,000 or more rows made by map, filter, slice, concat, sort or a spread through Array.from
 *   ev_<type>      socket events by type, and evKB their size
 */
export function counts() {
  const n = { svgClones: 0, svgFreed: 0, svgParsed: 0, mapBuilds: 0, mapRows: 0, mapFills: 0, listBuilds: 0, listRows: 0, evKB: 0 };
  const events = {};
  const freed = new FinalizationRegistry(() => { n.svgFreed++; });
  const clone = Node.prototype.cloneNode;
  Node.prototype.cloneNode = function (deep) {
    const copy = clone.call(this, deep);
    if (copy instanceof SVGSVGElement) { n.svgClones++; freed.register(copy, 0); }
    return copy;
  };
  const inner = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
  Object.defineProperty(Element.prototype, "innerHTML", {
    ...inner,
    set(html) {
      if (typeof html === "string" && html.startsWith("<svg")) n.svgParsed++;
      inner.set.call(this, html);
    },
  });
  const BIG = 1000;
  const NativeMap = window.Map;
  // A subclass such as Svelte's map has its own `size`, which reads fields it does not have yet inside this constructor.
  const sizeOf = Object.getOwnPropertyDescriptor(NativeMap.prototype, "size").get;
  // A Map that `set` takes to 1,000 entries, which also counts one that is built from a list or cleared and filled again.
  const put = NativeMap.prototype.set;
  NativeMap.prototype.set = function (key, value) {
    const before = sizeOf.call(this);
    const out = put.call(this, key, value);
    if (before === BIG - 1 && sizeOf.call(this) === BIG) n.mapFills++;
    return out;
  };
  window.Map = class Map extends NativeMap {
    constructor(entries) {
      super(entries);
      const size = sizeOf.call(this);
      if (size >= BIG) { n.mapBuilds++; n.mapRows += size; }
    }
  };
  for (const name of ["map", "filter", "slice", "concat", "toSorted", "toReversed"]) {
    const native = Array.prototype[name];
    Array.prototype[name] = function (...args) {
      const out = native.apply(this, args);
      if (out.length >= BIG) { n.listBuilds++; n.listRows += out.length; }
      return out;
    };
  }
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        const type = /^\{"type":"(\w+)"/.exec(event.data.slice(0, 40))?.[1] ?? "other";
        events[type] = (events[type] ?? 0) + 1;
        n.evKB += event.data.length / 1024;
      });
    }
  };
  window.__wkCounts = () => ({
    ...n,
    evKB: Math.round(n.evKB),
    svgInPage: document.querySelectorAll("svg").length,
    figures: document.querySelectorAll(".avatar .figure").length,
    ...Object.fromEntries(Object.entries(events).map(([type, count]) => [`ev_${type}`, count])),
  });
}

/**
 * For the bytes of one detached agent picture: after the mark "before" it makes 5,000 clones of the first avatar's SVG and holds them,
 * and after the mark "held" it lets them go. The shim's live bytes at "before", "held" and "after" give the bytes a tree.
 */
export function holdPictures() {
  window.__wkAfterMark = (tag) => {
    if (tag === "before") {
      const svg = document.querySelector(".avatar .figure svg");
      window.__held = svg ? Array.from({ length: 5000 }, () => svg.cloneNode(true)) : [];
    }
    if (tag === "held") window.__held = null;
  };
}

/**
 * Says who makes the big arrays: each array of 1,000 or more rows that map, filter, slice, concat, a sort or Array.from returns is
 * counted under the four callers above the method, as the engine's stack names them (function@chunk:line:column of the built
 * client), and so is each Set or Map that grows past 4,096 entries. Every mark carries the twelve busiest as `makers`, a JSON text of [count, rows, "caller < caller < caller"].
 */
export function listMakers() {
  const made = new Map();
  const note = (out, name) => {
    if (!out || !(out.length >= 1000)) return;
    // Only the client's own frames, which come from /assets/: the hooks' frames and the engine's carry no such path.
    const frames = String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
    const key = `${name} < ${frames.slice(0, 4).join(" < ")}`;
    const sum = made.get(key) ?? made.set(key, [0, 0]).get(key);
    sum[0]++;
    sum[1] += out.length;
  };
  for (const name of ["map", "filter", "slice", "concat", "toSorted", "toReversed", "sort"]) {
    const native = Array.prototype[name];
    Array.prototype[name] = function (...args) {
      const out = native.apply(this, args);
      note(out, name);
      return out;
    };
  }
  const from = Array.from;
  Array.from = function (...args) {
    const out = from.apply(this, args);
    note(out, "from");
    return out;
  };
  // An array grown by push past 4,096 entries: the engine gave it a block at each step of its growth, about four times its last size
  // in all, which no hook above sees.
  const push = Array.prototype.push;
  Array.prototype.push = function (...args) {
    const before = this.length;
    const out = push.apply(this, args);
    if (before < 4096 && out >= 4096) note({ length: 4096 }, "push past 4,096");
    return out;
  };
  // A Set or a Map that reaches 4,097 entries, where WebKit gives its table the next size up (a Map's is 655,560 bytes then).
  for (const [Kind, method, name] of [[Set, "add", "Set"], [Map, "set", "Map"]]) {
    // The engine's own prototype: after the counts hook `Map` is a subclass, whose prototype has no `size` of its own.
    let proto = Kind.prototype;
    while (!Object.hasOwn(proto, "size")) proto = Object.getPrototypeOf(proto);
    const sizeOf = Object.getOwnPropertyDescriptor(proto, "size").get;
    const native = proto[method];
    proto[method] = function (...args) {
      const before = sizeOf.call(this);
      const out = native.apply(this, args);
      if (before === 4096 && sizeOf.call(this) === 4097) note({ length: 4097 }, `${name} to 4,097`);
      return out;
    };
  }
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({
    ...(counts?.() ?? {}),
    makers: JSON.stringify([...made].sort((a, b) => b[1][0] - a[1][0]).slice(0, 12).map(([key, [n, rows]]) => [n, Math.round(rows / n), key.slice(0, 300)])),
  });
}

/**
 * Counts what the page holds at a mark, for a run that asks what stays after a thread is opened and closed:
 *   nodes, svgs, imgs, imgMB, prose   nodes in the document, its SVG roots, its images with their decoded pixels as MB, and the nodes
 *                                     inside rendered markdown (.prose)
 *   made, alive                       nodes the page made by cloneNode, importNode and createElement or createTextNode since its start, and
 *                                     how many of them a collection has not freed
 *   offRoots, offNodes, offSvgs, offImgs   of the alive ones, the trees that are in no document: their tops, their nodes, their SVG
 *                                     roots and images. Garbage that waits for a collection counts here too, so read the idle marks.
 *   listened, unlistened, ticking     addEventListener and removeEventListener calls, and intervals set and not cleared
 *   reads, readKB, apiCalls, apiKB    reads of /api/c/<id>/items and all /api calls, with their decoded bytes
 *   kept_<cache>                      records of chat.pages in IndexedDB by cache (stores.svelte.ts PageCache writes each page it keeps
 *                                     there, so `kept_timeline` is the timeline pages the page holds), read before each mark
 *   keptItems, keptKB                 at the marks fresh, idle and done: the items of those timeline pages and the JSON size of all records
 * The driver awaits window.__wkBeforeMark before it sends a mark.
 */
export function holds() {
  let born = [];
  const n = { made: 0, listened: 0, unlistened: 0, ticking: 0, reads: 0, readKB: 0, apiCalls: 0, apiKB: 0 };
  const kept = {};
  const note = (node) => { n.made++; born.push(new WeakRef(node)); };
  const noteAll = (node) => {
    if (!node) return node;
    if (node.nodeType === 11) for (const child of node.childNodes) note(child);
    else note(node);
    return node;
  };
  for (const [proto, names] of [[Node.prototype, ["cloneNode"]], [Document.prototype, ["importNode", "createElement", "createElementNS", "createTextNode", "createComment"]]]) {
    for (const name of names) {
      const native = proto[name];
      proto[name] = function (...args) { return noteAll(native.apply(this, args)); };
    }
  }
  const listen = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (...args) { n.listened++; return listen.apply(this, args); };
  const unlisten = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.removeEventListener = function (...args) { n.unlistened++; return unlisten.apply(this, args); };
  const tick = window.setInterval;
  const ticks = new Set();
  window.setInterval = function (...args) { const id = tick.apply(this, args); ticks.add(id); return id; };
  const untick = window.clearInterval;
  window.clearInterval = function (id) { ticks.delete(id); return untick.call(this, id); };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const path = new URL(entry.name).pathname;
      if (!path.startsWith("/api/")) continue;
      n.apiCalls++;
      n.apiKB += entry.decodedBodySize / 1024;
      if (/^\/api\/c\/[^/]+\/items$/.test(path)) { n.reads++; n.readKB += entry.decodedBodySize / 1024; }
    }
  }).observe({ type: "resource" });

  const size = (top) => {
    let nodes = 0;
    for (const walk = document.createNodeIterator(top); walk.nextNode();) nodes++;
    return nodes;
  };
  const pixels = (imgs) => {
    let bytes = 0;
    for (const img of imgs) if (img.complete) bytes += img.naturalWidth * img.naturalHeight * 4;
    return bytes / 1048576;
  };
  const off = () => {
    const tops = new Set();
    const alive = [];
    for (const ref of born) {
      const node = ref.deref();
      if (!node) continue;
      alive.push(ref);
      if (node.isConnected) continue;
      let top = node;
      while (top.parentNode) top = top.parentNode;
      tops.add(top);
    }
    born = alive;
    const sum = { alive: alive.length, offRoots: tops.size, offNodes: 0, offSvgs: 0, offImgs: 0 };
    for (const top of tops) {
      sum.offNodes += size(top);
      if (top.localName === "svg") sum.offSvgs++;
      if (top.localName === "img") sum.offImgs++;
      if (top.querySelectorAll) {
        sum.offSvgs += top.querySelectorAll("svg").length;
        sum.offImgs += top.querySelectorAll("img").length;
      }
    }
    return sum;
  };
  const ask = (request) => new Promise((resolve) => { request.onsuccess = () => resolve(request.result); request.onerror = () => resolve(undefined); });
  window.__wkBeforeMark = async (tag) => {
    for (const key of Object.keys(kept)) delete kept[key];
    const db = await ask(indexedDB.open("chat.pages"));
    if (!db) return;
    try {
      const store = db.transaction("pages", "readonly").objectStore("pages");
      for (const [cache] of (await ask(store.getAllKeys())) ?? []) kept[`kept_${cache.replace(/\W/g, "_")}`] = (kept[`kept_${cache.replace(/\W/g, "_")}`] ?? 0) + 1;
      if (/^(fresh|idle|done)$/.test(tag)) {
        const all = (await ask(store.getAll())) ?? [];
        kept.keptItems = all.reduce((sum, page) => sum + (page.cache === "timeline" ? page.value?.items?.length ?? 0 : 0), 0);
        kept.keptKB = Math.round(JSON.stringify(all).length / 1024);
      }
    } catch { /* the store is not there yet */ }
    db.close();
  };
  window.__wkCounts = () => ({
    ...n,
    readKB: Math.round(n.readKB),
    apiKB: Math.round(n.apiKB),
    ticking: ticks.size,
    nodes: size(document),
    svgs: document.querySelectorAll("svg").length,
    imgs: document.images.length,
    imgMB: Math.round(pixels(document.images) * 10) / 10,
    prose: document.querySelectorAll(".prose *").length,
    ...off(),
    ...kept,
  });
}

/**
 * For a reload run that asks what a page must end before it reloads: keeps the page's IndexedDB connections and its transactions that
 * have not ended, and gives the driver window.__wkBeforeReload(how), which a reload phase with "before": how awaits:
 *   "close"   closes every connection, which lets the transactions in flight end first
 *   "abort"   aborts every transaction that has not ended, then closes every connection
 *   "wait"    waits until no transaction is open, up to 10 s
 * Every mark carries idbOpen, the connections not closed, and idbLive, the transactions not ended.
 */
export function idbTrack() {
  const dbs = new Set();
  const live = new Set();
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (...args) {
    const request = open.apply(this, args);
    request.addEventListener("success", () => {
      const db = request.result;
      dbs.add(db);
      db.addEventListener("close", () => dbs.delete(db));
    });
    return request;
  };
  const close = IDBDatabase.prototype.close;
  IDBDatabase.prototype.close = function () { dbs.delete(this); return close.call(this); };
  const begin = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args) {
    const tx = begin.apply(this, args);
    live.add(tx);
    for (const type of ["complete", "abort", "error"]) tx.addEventListener(type, () => live.delete(tx));
    return tx;
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({ ...(counts?.() ?? {}), idbOpen: dbs.size, idbLive: live.size });
  window.__wkBeforeReload = async (how) => {
    if (how === "wait") for (let from = Date.now(); live.size && Date.now() - from < 10_000;) await new Promise(resolve => setTimeout(resolve, 10));
    if (how === "abort") for (const tx of [...live]) { try { tx.abort(); } catch { /* it ended in this task */ } }
    if (how === "abort" || how === "close") for (const db of [...dbs]) db.close();
    return { idbOpen: dbs.size, idbLive: live.size };
  };
}

/**
 * Counts the big texts the page makes or reads, by the client's own call stack: JSON.stringify results and JSON.parse inputs of
 * 50,000 characters or more, values put into IndexedDB (their JSON length when they are no string) and localStorage.setItem values
 * of that size. For a run that asks what a page left alone allocates: `bigText` on each mark is the top 14 as
 * [calls, mean thousand characters, "what < frame < frame"].
 */
export function bigText() {
  const made = new Map();
  const LIMIT = 50_000;
  const stringify = JSON.stringify;
  const note = (name, length) => {
    if (!(length >= LIMIT)) return;
    const frames = String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
    const key = `${name} < ${frames.slice(0, 5).join(" < ")}`;
    const sum = made.get(key) ?? made.set(key, [0, 0]).get(key);
    sum[0]++;
    sum[1] += length;
  };
  JSON.stringify = function (...args) {
    const out = stringify.apply(this, args);
    note("stringify", out?.length);
    return out;
  };
  const parse = JSON.parse;
  JSON.parse = function (text, ...rest) {
    if (typeof text === "string") note("parse", text.length);
    return parse.call(this, text, ...rest);
  };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, ...rest) {
    const inner = value?.value;
    let length = 0;
    if (typeof inner === "string") length = inner.length;
    else { try { length = stringify(value)?.length ?? 0; } catch { /* a value JSON can not write */ } }
    note(`idb put ${String(value?.cache ?? "")}${typeof inner === "string" ? " (a string)" : " (an object)"}`, length);
    return put.call(this, value, ...rest);
  };
  // What the page reads back from IndexedDB, by the stack that asked.
  for (const [proto, names] of [[IDBObjectStore.prototype, ["get", "getAll"]], [IDBIndex.prototype, ["get", "getAll"]]]) {
    for (const name of names) {
      const native = proto[name];
      proto[name] = function (...args) {
        const request = native.apply(this, args);
        const frames = String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
        request.addEventListener("success", () => {
          let length = 0;
          try { length = stringify(request.result)?.length ?? 0; } catch { /* a value JSON can not write */ }
          if (length < LIMIT) return;
          const key = `idb ${name} ${this.name} < ${frames.slice(0, 5).join(" < ")}`;
          const sum = made.get(key) ?? made.set(key, [0, 0]).get(key);
          sum[0]++;
          sum[1] += length;
        });
        return request;
      };
    }
  }
  // Socket frames of that size, by their type.
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", (event) => {
        if (typeof event.data !== "string" || event.data.length < LIMIT) return;
        const key = `socket frame ${/^\{"type":"(\w+)"/.exec(event.data.slice(0, 40))?.[1] ?? "other"}`;
        const sum = made.get(key) ?? made.set(key, [0, 0]).get(key);
        sum[0]++;
        sum[1] += event.data.length;
      });
    }
  };
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    note(`localStorage ${String(key).slice(0, 40)}`, String(value).length);
    return setItem.call(this, key, value);
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({
    ...(counts?.() ?? {}),
    bigText: stringify([...made].sort((a, b) => b[1][1] - a[1][1]).slice(0, 14).map(([key, [n, chars]]) => [n, Math.round(chars / n / 1000), key.slice(0, 420)])),
  });
}

/**
 * Says what keeps a page drawing: on each mark `anims` is the running CSS animations and transitions by target, as
 * [count, "name or property", "selector of the first target", iterations, duration ms], and `rafs` the requestAnimationFrame
 * callbacks since the mark before by the client's own call stack, as [calls, "frame < frame"], with `rafCalls` their sum.
 */
export function animations() {
  const callers = new Map();
  let calls = 0;
  const raf = window.requestAnimationFrame;
  window.requestAnimationFrame = function (callback) {
    calls++;
    const frames = String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
    const key = frames.slice(0, 4).join(" < ") || "no client frame";
    callers.set(key, (callers.get(key) ?? 0) + 1);
    return raf.call(this, callback);
  };
  const path = (node) => {
    const parts = [];
    for (let at = node; at && at.nodeType === 1 && parts.length < 5; at = at.parentElement) {
      const marks = [...at.attributes].filter(one => one.name.startsWith("data-") || one.name === "role" || one.name === "aria-label").slice(0, 2).map(one => `[${one.name}${one.value && one.value.length < 24 ? `="${one.value}"` : ""}]`).join("");
      parts.unshift(`${at.localName}${at.id ? `#${at.id}` : ""}${typeof at.className === "string" && at.className ? `.${at.className.trim().split(/\s+/).slice(0, 3).join(".")}` : ""}${marks}`);
    }
    return parts.join(" > ");
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => {
    const by = new Map();
    for (const one of document.getAnimations()) {
      if (one.playState !== "running") continue;
      const target = one.effect?.target;
      const timing = one.effect?.getTiming?.() ?? {};
      const name = `${one.constructor.name} ${one.animationName ?? one.transitionProperty ?? ""}${one.effect?.pseudoElement ?? ""}`;
      const key = `${name} | ${target?.localName ?? ""}.${typeof target?.className === "string" ? target.className.trim().split(/\s+/).slice(0, 3).join(".") : ""}`;
      const sum = by.get(key) ?? by.set(key, [0, name, path(target), String(timing.iterations), timing.duration, target?.checkVisibility?.() ?? null]).get(key);
      sum[0]++;
    }
    const out = { ...(counts?.() ?? {}), anims: JSON.stringify([...by.values()].sort((a, b) => b[0] - a[0]).slice(0, 12)), rafCalls: calls, rafs: JSON.stringify([...callers].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([key, n]) => [n, key.slice(0, 300)])) };
    callers.clear();
    calls = 0;
    return out;
  };
}

/**
 * A timeline of the big things a page takes in, for laying beside the shim's live bytes a second: each socket frame of 20,000
 * characters or more by its type, each IndexedDB read of that weight by its store and cache, and each answer of a request of that
 * size by its path. `causes` on a mark is what came since the mark before it, as [epoch ms, what, thousand characters].
 * An IndexedDB value is weighed by walking it (string lengths, 8 a number), which allocates nothing, so the reading adds no bytes.
 */
export function causes() {
  const LIMIT = 20_000;
  let seen = [];
  const note = (what, size, at = Date.now()) => { if (size >= LIMIT && seen.length < 400) seen.push([Math.round(at), what, Math.round(size / 1000)]); };
  const weigh = (value, depth = 0) => {
    if (typeof value === "string") return value.length;
    if (value === null || typeof value !== "object") return 8;
    if (depth > 12) return 0;
    let sum = 2;
    if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) sum += weigh(value[i], depth + 1) + 1; return sum; }
    for (const key in value) sum += key.length + 3 + weigh(value[key], depth + 1);
    return sum;
  };
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", (event) => {
        if (typeof event.data === "string") note(`socket ${/^\{"type":"(\w+)"/.exec(event.data.slice(0, 40))?.[1] ?? "other"}`, event.data.length);
      });
    }
  };
  for (const [proto, names] of [[IDBObjectStore.prototype, ["get", "getAll"]], [IDBIndex.prototype, ["get", "getAll"]]]) {
    for (const name of names) {
      const native = proto[name];
      proto[name] = function (...args) {
        const request = native.apply(this, args);
        request.addEventListener("success", () => {
          const result = request.result;
          const cache = Array.isArray(result) ? result[0]?.cache : result?.cache;
          note(`idb ${name} ${this.name}${cache ? ` ${cache}` : ""}${Array.isArray(result) ? ` x${result.length}` : ""}`, weigh(result));
        });
        return request;
      };
    }
  }
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.initiatorType !== "fetch" && entry.initiatorType !== "xmlhttprequest") continue;
      const url = new URL(entry.name);
      note(`GET ${url.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}(:\d+)?/g, "<thread>").replace(/(ch|dm|solo)_[\w-]+/g, "<room>")}`, entry.decodedBodySize, performance.timeOrigin + entry.responseEnd);
    }
  }).observe({ type: "resource", buffered: true });
  const counts = window.__wkCounts;
  window.__wkCounts = () => {
    const out = { ...(counts?.() ?? {}), causes: seen };
    seen = [];
    return out;
  };
}

/**
 * Builds a list in four forms and says what a pass over each costs in this engine, at sizes on both sides of 10,000 and of 100,000
 * rows (JavaScriptCore makes `new Array(n)` in its slow ArrayStorage shape from some length on). Before each mark it takes one size:
 * for each form, 5 times in turn, it builds the list and times passes of map, for-of and an index loop over it, each in a function
 * made for that one measurement so no form inherits another's compiled code, and it keeps 40 lists of the form for the shim's bytes.
 * On the mark: `rows`, and per form the median nanoseconds an element of each pass as `<form>` = "map/of/index".
 * Forms: push (pushed onto an empty array, then spread, the build until 899d06f0b), newArray (new Array(n) filled by index),
 * slice (list.slice() written in place), concat (list.concat([]) written in place).
 */
export function arrayForms() {
  const held = [];
  const build = {
    push: "const kept = []; for (const row of list) kept.push(row); return [...[], ...kept];",
    newArray: "const out = new Array(list.length); let at = 0; for (const row of list) out[at++] = row; out.length = at; return out;",
    slice: "const out = list.slice(); let at = 0; for (const row of list) out[at++] = row; out.length = at; return out;",
    concat: "const out = list.concat([]); let at = 0; for (const row of list) out[at++] = row; out.length = at; return out;",
  };
  const pass = {
    map: "let sum = 0; for (let i = 0; i < passes; i++) sum += one.map(row => row.v).length; return sum;",
    of: "let sum = 0; for (let i = 0; i < passes; i++) for (const row of one) sum += row.v; return sum;",
    index: "let sum = 0; for (let i = 0; i < passes; i++) for (let k = 0; k < one.length; k++) sum += one[k].v; return sum;",
  };
  const sizes = [9000, 12000, 90000, 110000];
  const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
  let last = {};
  let at = 0;
  window.__wkBeforeMark = async () => {
    const rows = sizes[at++];
    if (!rows) { last = { rows: 0 }; return; }
    const list = Array.from({ length: rows }, (_, i) => ({ id: `row${i}`, v: i }));
    const passes = Math.round(6_000_000 / rows);
    const times = {};
    for (let round = 0; round < 5; round++) {
      for (const form of Object.keys(build)) {
        const one = new Function("list", build[form])(list);
        for (const name of Object.keys(pass)) {
          const run = new Function("one", "passes", pass[name]);
          run(one, Math.max(20, passes >> 3));
          const from = performance.now();
          run(one, passes);
          ((times[form] ??= {})[name] ??= []).push((performance.now() - from) * 1e6 / (passes * rows));
        }
        if (round === 0) held.push(Array.from({ length: 40 }, () => new Function("list", build[form])(list)));
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    last = { rows };
    for (const form of Object.keys(build)) last[form] = Object.keys(pass).map(name => median(times[form][name]).toFixed(2)).join("/");
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({ ...(counts?.() ?? {}), ...last });
}
