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
 * Names who makes big arrays and tables in the ways `listMakers` does not see, for a page that still allocates large blocks while it
 * sits: `Array(n)` and `new Array(n)` of 2,000 or more, Object.keys, values, entries and fromEntries of that many, a Set or Map made
 * with or grown to 2,049 entries (where the engine gives its table 4,096 slots), and each spread or for-of over an array, Set or Map
 * of 2,000 or more (the iterator's caller; a spread through a hooked iterator grows its array as a push does, so this hook names
 * callers and its run's bytes are not the page's). `makers2` on a mark is the 14 busiest as [count, mean rows, "what < callers"].
 */
export function moreMakers() {
  const made = new Map();
  const note = (rows, name) => {
    const frames = String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
    const key = `${name} < ${frames.slice(0, 4).join(" < ")}`;
    const sum = made.get(key) ?? made.set(key, [0, 0]).get(key);
    sum[0]++;
    sum[1] += rows;
  };
  const NativeArray = Array;
  const sized = (args) => { if (args.length === 1 && typeof args[0] === "number" && args[0] >= 2000) note(args[0], "Array(n)"); };
  window.Array = new Proxy(NativeArray, {
    construct(target, args, newTarget) { sized(args); return Reflect.construct(target, args, newTarget); },
    apply(target, self, args) { sized(args); return Reflect.apply(target, self, args); },
  });
  for (const name of ["keys", "values", "entries", "fromEntries"]) {
    const native = Object[name];
    Object[name] = function (...args) {
      const out = native.apply(this, args);
      const rows = name === "fromEntries" ? 0 : out.length;
      if (rows >= 2000) note(rows, `Object.${name}`);
      return out;
    };
  }
  for (const [Kind, method, name] of [[Set, "add", "Set"], [Map, "set", "Map"]]) {
    let proto = Kind.prototype;
    while (!Object.hasOwn(proto, "size")) proto = Object.getPrototypeOf(proto);
    const sizeOf = Object.getOwnPropertyDescriptor(proto, "size").get;
    const native = proto[method];
    proto[method] = function (...args) {
      const before = sizeOf.call(this);
      const out = native.apply(this, args);
      if (before === 2048 && sizeOf.call(this) === 2049) note(2049, `${name} to 2,049`);
      return out;
    };
    for (const how of ["values", "keys", "entries", Symbol.iterator]) {
      const iterate = proto[how];
      proto[how] = function (...args) {
        const rows = sizeOf.call(this);
        if (rows >= 2000) note(rows, `iterate a ${name}`);
        return iterate.apply(this, args);
      };
    }
  }
  const iterate = NativeArray.prototype[Symbol.iterator];
  NativeArray.prototype[Symbol.iterator] = function (...args) {
    if (this.length >= 2000) note(this.length, "spread or for-of of an array");
    return iterate.apply(this, args);
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({
    ...(counts?.() ?? {}),
    makers2: JSON.stringify([...made].sort((a, b) => b[1][0] - a[1][0]).slice(0, 14).map(([key, [n, rows]]) => [n, Math.round(rows / n), key.slice(0, 300)])),
  });
}

/**
 * Says how much the page keeps on disk at each mark, for laying beside its live bytes: every IndexedDB database of the origin by
 * store, and chat.pages by cache, as `kept_<name>` (records) and `keptK_<name>` (thousand characters: string lengths and 8 a
 * number, by a walk that allocates nothing beyond the read itself), `keptK` for all of them, and `localK` for localStorage.
 * The page restores the chat.pages caches timeline, replies, their patches, kept and the hello buckets into memory at a load
 * (stores.svelte.ts `restore`), and reads chat.skills when it reads the skills ahead.
 * With `window.__wkDropKeptAt = n` set by another hook, it deletes before its n-th mark, and at each mark after it on that page
 * load, every record but the hello buckets (`hello-bucket` and `hello` of chat.pages, which are the lists every page holds), so the
 * next load restores the lists and nothing else: `dropped` on a mark is the count of records deleted.
 */
export function keptSizes() {
  const weigh = (value, depth = 0) => {
    if (typeof value === "string") return value.length;
    if (value === null || typeof value !== "object") return 8;
    if (value instanceof Blob) return value.size;
    if (depth > 14) return 0;
    let sum = 2;
    if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) sum += weigh(value[i], depth + 1) + 1; return sum; }
    for (const key in value) sum += key.length + 3 + weigh(value[key], depth + 1);
    return sum;
  };
  const clean = (name) => String(name).replace(/[^a-z0-9]/gi, "_");
  let last = {};
  let marks = 0;
  /** One database: its records by store (chat.pages by cache), deleted as they are counted when `drop`. */
  const read = (name, out, drop) => new Promise((resolve) => {
    const open = indexedDB.open(name);
    open.onerror = () => resolve();
    open.onsuccess = () => {
      const db = open.result;
      const stores = [...db.objectStoreNames];
      if (!stores.length) { db.close(); return resolve(); }
      try {
        const tx = db.transaction(stores, drop ? "readwrite" : "readonly");
        for (const storeName of stores) {
          const cursor = tx.objectStore(storeName).openCursor();
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at) return;
            const paged = name === "chat.pages" && at.value && typeof at.value === "object" && "cache" in at.value;
            const label = clean(paged ? at.value.cache : `${name}_${storeName}`);
            const size = weigh(paged ? at.value.value : at.value);
            out[`kept_${label}`] = (out[`kept_${label}`] ?? 0) + 1;
            out[`keptB_${label}`] = (out[`keptB_${label}`] ?? 0) + size;
            out.keptB += size;
            if (drop && !(paged && (at.value.cache === "hello-bucket" || at.value.cache === "hello"))) { at.delete(); out.dropped = (out.dropped ?? 0) + 1; }
            at.continue();
          };
        }
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = tx.onabort = () => { db.close(); resolve(); };
      } catch { db.close(); resolve(); }
    };
  });
  window.__wkBeforeMark = async () => {
    marks++;
    const drop = Boolean(window.__wkDropKeptAt && marks >= window.__wkDropKeptAt && !sessionStorage.getItem("wk-kept-dropped-load"));
    const out = { keptB: 0 };
    const names = (await indexedDB.databases?.().catch(() => []) ?? []).map(one => one.name).filter(Boolean);
    for (const name of names.length ? names : ["chat.pages", "chat.skills", "chat.usage", "chat.heldImages"]) await read(name, out, drop);
    let local = 0;
    for (let i = 0; i < localStorage.length; i++) local += (localStorage.getItem(localStorage.key(i)) ?? "").length;
    const sent = { localK: Math.round(local / 1000) };
    for (const [key, value] of Object.entries(out)) sent[key.startsWith("keptB") ? key.replace("keptB", "keptK") : key] = key.startsWith("keptB") ? Math.round(value / 1000) : value;
    last = sent;
  };
  // The drop holds for one page load: the load after it must be free to keep what it reads.
  addEventListener("pagehide", () => { if (window.__wkDropKeptAt && marks >= window.__wkDropKeptAt) sessionStorage.setItem("wk-kept-dropped-load", "1"); });
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({ ...(counts?.() ?? {}), ...last });
}

/** Tells `keptSizes` to delete what the page keeps, but for the hello buckets, from the page's ninth mark on, so the reload after it restores the lists alone. */
export function dropKept() {
  window.__wkDropKeptAt = 9;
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

/**
 * Counts the runs of three makers of whole-list work, for an A/B of their cuts. Each is found by what it does and not by where it sits
 * in a build, so one hook reads two builds alike:
 *   mk_jobsByAgent, mk_jobsByAgentRows   Maps that took a group `[job]` under that job's own agent id (stores.svelte.ts jobsByAgent
 *                                        makes one Map a run), and the jobs put into such groups
 *   mk_awayThreads, mk_awayRows          for-of passes over a list of 1,000 or more rows by the code that tests hostState against "away"
 *                                        (stores.svelte.ts awayThreads; since 1b7596625 away-threads.ts reset and #lastIn), and the rows passed
 *   mk_jobsByAgentPasses                 for-of passes over such a list by the code that reads `.agent?.id` and pushes, a second count of
 *                                        jobsByAgent that sees a run the Map count would miss
 *   mk_groupedPasses                     for-of passes over such a list by the code that calls `.keyOf(` (row-groups.ts #grouped, two passes
 *                                        a whole grouping, since 6b1eaabb9, where the Map count reads only the one kept Map)
 *   mk_apply, mk_applyRows               arrays of 1,000 or more rows made inside a method named apply (list-burst.ts Burst.apply), by
 *                                        Array(n), map, filter, slice, concat, toSorted, with, toSpliced or Array.from
 *   mk_swap, mk_swapRows                 the same inside a method named swap (indexed-list.svelte.ts IndexedList.swap)
 *   mk_sites                             a JSON text of [count, mean rows, label, "frame < frame"] for the busiest sites counted, to check
 * A pass is told from its caller's own text: before a mark the hook reads the chunk a caller sits in and looks at the 130 characters
 * from the pass. A pass written as an indexed loop is not seen, so read the cut's diff before trusting a zero.
 */
export function threeMakers() {
  const total = { mk_jobsByAgent: 0, mk_jobsByAgentRows: 0, mk_awayThreads: 0, mk_awayRows: 0, mk_jobsByAgentPasses: 0, mk_groupedPasses: 0, mk_apply: 0, mk_applyRows: 0, mk_swap: 0, mk_swapRows: 0 };
  const sites = new Map();
  const frames = () => String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
  const site = (label, rows, stack) => {
    const key = `${label}\t${stack.slice(0, 3).join(" < ")}`;
    const sum = sites.get(key) ?? sites.set(key, [0, 0]).get(key);
    sum[0]++;
    sum[1] += rows;
  };
  // jobsByAgent by its Map: a group of one job set under the job's own agent id.
  const maps = new WeakSet();
  const groups = new WeakSet();
  let mapProto = Map.prototype;
  while (!Object.hasOwn(mapProto, "size")) mapProto = Object.getPrototypeOf(mapProto);
  const mapSet = mapProto.set;
  mapProto.set = function (key, value) {
    if (Array.isArray(value) && value.length === 1 && value[0] !== null && typeof value[0] === "object" && value[0].agent && value[0].agent.id === key) {
      if (!maps.has(this)) {
        maps.add(this);
        total.mk_jobsByAgent++;
        site("jobsByAgent", 0, frames());
      }
      groups.add(value);
      total.mk_jobsByAgentRows++;
    }
    return mapSet.call(this, key, value);
  };
  const push = Array.prototype.push;
  Array.prototype.push = function (...args) {
    if (groups.has(this)) total.mk_jobsByAgentRows += args.length;
    return push.apply(this, args);
  };
  // Whole-list arrays made inside a method named apply or swap.
  const made = (rows) => {
    if (!(rows >= 1000)) return;
    const stack = frames();
    const names = stack.slice(0, 2).map(frame => frame.split("@")[0]);
    const label = names[0] === "swap" ? "swap" : names.includes("apply") ? "apply" : "";
    if (!label) return;
    total[`mk_${label}`]++;
    total[`mk_${label}Rows`] += rows;
    site(label, rows, stack);
  };
  for (const name of ["map", "filter", "slice", "concat", "toSorted", "with", "toSpliced"]) {
    const native = Array.prototype[name];
    if (!native) continue;
    Array.prototype[name] = function (...args) {
      const out = native.apply(this, args);
      made(out.length);
      return out;
    };
  }
  const from = Array.from;
  Array.from = function (...args) {
    const out = from.apply(this, args);
    made(out.length);
    return out;
  };
  const NativeArray = Array;
  const sized = (args) => { if (args.length === 1 && typeof args[0] === "number") made(args[0]); };
  window.Array = new Proxy(NativeArray, {
    construct(target, args, newTarget) { sized(args); return Reflect.construct(target, args, newTarget); },
    apply(target, self, args) { sized(args); return Reflect.apply(target, self, args); },
  });
  // for-of passes over a big list, kept by caller until a mark tells which maker each caller is.
  const passes = new Map();
  const iterate = NativeArray.prototype[Symbol.iterator];
  NativeArray.prototype[Symbol.iterator] = function (...args) {
    if (this.length >= 1000) {
      const stack = frames();
      const sum = passes.get(stack[0]) ?? passes.set(stack[0], [0, 0, stack]).get(stack[0]);
      sum[0]++;
      sum[1] += this.length;
    }
    return iterate.apply(this, args);
  };
  const chunks = new Map();
  const labels = new Map();
  const before = window.__wkBeforeMark;
  window.__wkBeforeMark = async (tag) => {
    await before?.(tag);
    for (const frame of passes.keys()) {
      if (labels.has(frame) || !frame) continue;
      const at = /([^@\s]+\.js):(\d+):(\d+)$/.exec(frame);
      if (!at) { labels.set(frame, ""); continue; }
      if (!chunks.has(at[1])) chunks.set(at[1], await fetch(`/assets/${at[1]}`).then(answer => answer.text()).catch(() => ""));
      const line = chunks.get(at[1]).split("\n")[Number(at[2]) - 1] ?? "";
      const text = line.slice(Math.max(0, Number(at[3]) - 20), Number(at[3]) + 110);
      labels.set(frame, /hostState\s*[!=]==?\s*[`"']away/.test(text) ? "awayThreads" : /\.agent\?\.id[^]{0,80}\.push\(/.test(text) ? "jobsByAgentPasses" : /\.keyOf\(/.test(text) ? "groupedPasses" : "");
    }
    total.mk_awayThreads = total.mk_awayRows = total.mk_jobsByAgentPasses = total.mk_groupedPasses = 0;
    for (const [frame, [n, rows, stack]] of passes) {
      const label = labels.get(frame);
      if (!label) continue;
      total[`mk_${label}`] += n;
      if (label === "awayThreads") total.mk_awayRows += rows;
      sites.set(`${label}\t${stack.slice(0, 3).join(" < ")}`, [n, rows]);
    }
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({
    ...(counts?.() ?? {}),
    ...total,
    mk_sites: JSON.stringify([...sites].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10).map(([key, [n, rows]]) => [n, n ? Math.round(rows / n) : 0, ...key.split("\t").map(part => part.slice(0, 220))])),
  });
}

/**
 * Says what every Map and Set of the page holds, by the place that made it, for a run that asks which of the client's caches an open
 * fills: each `new Map()` and `new Set()` is kept by a weak reference under its maker (the first two frames of the client's own code,
 * function@chunk:line:column; on an unminified build these carry the source's names, and the line of the chunk names the variable or
 * the field). At every tenth mark and at the last one, `caches` on the mark is a JSON text of the 60 makers in the client's own code
 * that hold most and the 10 of Svelte's runtime, as
 * [maker, live instances, entries in all, characters], where characters is the size of the entries as JSON would write them (strings
 * by length, numbers as 8, a node of the document, a function or a promise as 0, each object once). Arrays and plain objects that are
 * no Map's value are not seen; a heap snapshot covers those. The stack taken at each `new` costs time, so read no delay from this page.
 */
export function cacheSizes() {
  let made = [];
  const site = () => String(new Error().stack).split("\n").filter(line => line.includes("/assets/")).slice(0, 2).map(line => line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, "")).join(" < ");
  for (const name of ["Map", "Set"]) {
    const Native = window[name];
    window[name] = new Proxy(Native, {
      construct(target, args, newTarget) {
        const out = Reflect.construct(target, args, newTarget);
        made.push([new WeakRef(out), `${name} < ${site()}`]);
        if (made.length % 20000 === 0) made = made.filter(([ref]) => ref.deref());
        return out;
      },
    });
  }
  const sizeOf = (top) => {
    const seen = new WeakSet();
    let chars = 0;
    let budget = 3_000_000;
    const walk = (value, depth) => {
      if (budget-- <= 0) return;
      if (typeof value === "string") { chars += value.length + 2; return; }
      if (typeof value === "number" || typeof value === "boolean") { chars += 8; return; }
      if (value === null || typeof value !== "object" || depth > 12) return;
      if (seen.has(value)) return;
      seen.add(value);
      if (typeof Node !== "undefined" && value instanceof Node) return;
      if (typeof value.then === "function") return;
      if (Array.isArray(value)) { for (const one of value) walk(one, depth + 1); return; }
      if (value instanceof Map) { for (const [key, one] of value) { walk(key, depth + 1); walk(one, depth + 1); } return; }
      if (value instanceof Set) { for (const one of value) walk(one, depth + 1); return; }
      let keys;
      try { keys = Object.keys(value); } catch { return; }
      for (const key of keys) {
        chars += key.length + 3;
        let one;
        try { one = value[key]; } catch { continue; }
        walk(one, depth + 1);
      }
    };
    walk(top, 0);
    return chars;
  };
  let marks = 0;
  let last = "[]";
  const read = () => {
    made = made.filter(([ref]) => ref.deref());
    const by = new Map();
    for (const [ref, key] of made) {
      const held = ref.deref();
      if (!held) continue;
      const sum = by.get(key) ?? by.set(key, [0, 0, 0]).get(key);
      sum[0]++;
      sum[1] += held.size;
      if (held.size) sum[2] += sizeOf(held);
    }
    // Svelte's own Maps (its branches, batches and proxies) reach the components' state, so they would fill the list: 10 of them, 60 of the rest.
    const sorted = [...by].sort((a, b) => b[1][2] - a[1][2]);
    const runtime = ([key]) => /^(Map|Set) < \w+@live\.svelte/.test(key);
    last = JSON.stringify([...sorted.filter(one => !runtime(one)).slice(0, 60), ...sorted.filter(runtime).slice(0, 10)].map(([key, [n, entries, chars]]) => [key.slice(0, 130), n, entries, chars]));
  };
  const before = window.__wkBeforeMark;
  window.__wkBeforeMark = async (tag) => {
    await before?.(tag);
    marks++;
    if (marks % 10 === 0 || tag === "done") read();
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({ ...(counts?.() ?? {}), caches: last, cachesAt: marks - (marks % 10), madeLive: made.length });
}

/**
 * Keeps what the page's sockets bring, for a run that replays it later: every frame's time, size, type and conversation, and the whole
 * text of each `items`, `items_delta`, `status`, `queue` and `waits` frame, up to 40 MB of text. `window.__wkFrames()` gives them (a
 * plan's `pullAtDone`), with the pane's thread as the page shows it. A mark carries the frames and characters so far.
 */
export function recordFrames() {
  const frames = [];
  let kept = 0;
  let chars = 0;
  const Native = window.WebSocket;
  window.WebSocket = new Proxy(Native, {
    construct(target, args) {
      const socket = new target(...args);
      socket.addEventListener("message", (message) => {
        const text = String(message.data);
        chars += text.length;
        let type = "?";
        let conversation;
        try { ({ type, conversation } = JSON.parse(text)); } catch { /* not JSON */ }
        const whole = /^(items|items_delta|status|queue|waits)$/.test(type) && kept < 40_000_000;
        if (whole) kept += text.length;
        frames.push({ t: Math.round(performance.now()), n: text.length, type, conversation, ...(whole ? { text } : {}) });
      });
      return socket;
    },
  });
  window.__wkFrames = () => ({ frames, pane: document.querySelector('[data-testid="thread-pane"]')?.dataset.thread ?? null, href: location.href });
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({ ...(counts?.() ?? {}), frames: frames.length, frameChars: chars, pane: document.querySelector('[data-testid="thread-pane"]')?.dataset.thread ?? "none" });
}

/**
 * Feeds the page's own socket handler a recorded stream, so a pane hears an agent's answer grow with no agent and nothing sent to the
 * server: /assets/wk-replay.json of the client folder holds { "to": "<conversation the frames are addressed to>", "frames": [{ "t": ms,
 * "text": "<frame as the server sent it>" }] }, the first of them a whole `items` list. Starting 15 s after the load, each frame goes
 * to `socket.onmessage` at its recorded time with its conversation set to `to`, and after the last one the stream starts again at the
 * first, for as long as the page lives; "speed": n of the file plays the gaps n times shorter. A mark carries the frames fed, their
 * characters and the loops done.
 */
export function replayFrames() {
  let socket = null;
  const Native = window.WebSocket;
  window.WebSocket = new Proxy(Native, {
    construct(target, args) {
      socket = new target(...args);
      return socket;
    },
  });
  let fed = 0;
  let chars = 0;
  let loops = 0;
  let missed = 0;
  let state = "waiting";
  const start = async () => {
    const plan = await (await fetch("/assets/wk-replay.json")).json();
    const frames = plan.frames.map(one => ({ t: one.t, text: JSON.stringify({ ...JSON.parse(one.text), conversation: plan.to }) }));
    state = `playing ${frames.length}`;
    const play = (at) => {
      if (at >= frames.length) { loops++; setTimeout(() => play(0), 1000); return; }
      const one = frames[at];
      if (socket?.readyState === 1 && socket.onmessage) { socket.onmessage({ data: one.text }); fed++; chars += one.text.length; }
      else missed++;
      const next = frames[at + 1];
      setTimeout(() => play(at + 1), next ? Math.max(0, next.t - one.t) / (plan.speed ?? 1) : 0);
    };
    play(0);
  };
  setTimeout(() => start().catch(error => { state = `failed ${String(error).slice(0, 80)}`; }), 15_000);
  const counts = window.__wkCounts;
  window.__wkCounts = () => ({ ...(counts?.() ?? {}), fed, fedChars: chars, loops, missed, replay: state, pane: document.querySelector('[data-testid="thread-pane"]')?.dataset.thread ?? "none" });
}

/**
 * Lists the script chunks the page loaded, for a run that asks which lazily loaded code an open brings in: a mark carries `scripts`
 * (how many /assets/*.js files the page fetched so far), `scriptKB` (their sizes as fetched, decoded) and `scriptNames` (their file
 * names in load order, as one text).
 */
export function scriptsLoaded() {
  const seen = new Map();
  const read = () => {
    for (const entry of performance.getEntriesByType("resource")) {
      const name = entry.name.split("/assets/")[1];
      if (name && /\.js(\?|$)/.test(name) && !seen.has(name)) seen.set(name, entry.decodedBodySize || entry.transferSize || 0);
    }
  };
  try { performance.setResourceTimingBufferSize(4000); } catch { /* the default buffer */ }
  const counts = window.__wkCounts;
  window.__wkCounts = () => {
    read();
    return { ...(counts?.() ?? {}), scripts: seen.size, scriptKB: Math.round([...seen.values()].reduce((sum, size) => sum + size, 0) / 1024), scriptNames: [...seen.keys()].join(" ").slice(0, 6000) };
  };
}

/**
 * Counts the pictures the page showed, for a run whose threads have image attachments: once a second it reads the document's <img>
 * elements that loaded from /api/uploads or /api/images, and keeps each distinct address with its natural size. A mark carries
 * `imgNow` (such elements in the document now), `imgNowMB` (their natural pixels at 4 bytes each), `imgPeak` and `imgPeakMB` (the
 * most at one read), `imgSeen` and `imgSeenMB` (distinct addresses shown since the load), and from the page's resource entries
 * `imgFetched` and `imgFetchedKB` (requests of those two routes and the bytes they transferred).
 */
export function imagesShown() {
  const seen = new Map();
  let peak = 0;
  let peakBytes = 0;
  let now = 0;
  let nowBytes = 0;
  const ours = src => /\/api\/(uploads|images)\//.test(src);
  const read = () => {
    now = 0;
    nowBytes = 0;
    for (const img of document.images) {
      const src = img.currentSrc || img.src;
      if (!ours(src) || !img.naturalWidth) continue;
      const bytes = img.naturalWidth * img.naturalHeight * 4;
      now++;
      nowBytes += bytes;
      seen.set(src, bytes);
    }
    if (nowBytes > peakBytes) { peak = now; peakBytes = nowBytes; }
  };
  setInterval(read, 1000);
  try { performance.setResourceTimingBufferSize(4000); } catch { /* the default buffer */ }
  const MB = bytes => Math.round(bytes / 104857.6) / 10;
  const counts = window.__wkCounts;
  window.__wkCounts = () => {
    read();
    const fetched = performance.getEntriesByType("resource").filter(entry => ours(entry.name));
    return {
      ...(counts?.() ?? {}), imgNow: now, imgNowMB: MB(nowBytes), imgPeak: peak, imgPeakMB: MB(peakBytes), imgSeen: seen.size, imgSeenMB: MB([...seen.values()].reduce((sum, bytes) => sum + bytes, 0)),
      imgFetched: fetched.length, imgFetchedKB: Math.round(fetched.reduce((sum, entry) => sum + (entry.transferSize || entry.encodedBodySize || 0), 0) / 1024),
    };
  };
}

/**
 * Counts the page's own calls by what the client says they are (p466, the read-ahead arm): each batch the page posts to /api/timings
 * names every call with `bg` "ahead" (a read ahead), "shown" (a refresh behind a shown page) or neither (a call he waits on). The size
 * of a call comes from its Resource Timing entry (decoded body bytes). A read over the live socket is in no batch, so those are counted
 * apart by their answer frames' characters. Rides on every mark: aheadN and aheadKB, aheadRooms (distinct /api/c/<id> read ahead), shownN and shownKB, ownN and
 * ownKB, accountsN (GET /api/accounts*, whatever its kind), sockReadN and sockReadKB (reads over the socket), and unsized
 * (calls with no size found). It reads no body and wraps no constructor.
 */
export function aheadCount() {
  const sum = { aheadN: 0, aheadKB: 0, aheadRooms: 0, shownN: 0, shownKB: 0, ownN: 0, ownKB: 0, accountsN: 0, sockReadN: 0, sockReadKB: 0, unsized: 0 };
  const rooms = new Set();
  const sizes = new Map();
  const push = (key, size) => (sizes.get(key) ?? sizes.set(key, []).get(key)).push(size);
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const url = new URL(entry.name, location.href);
      if (url.pathname.startsWith("/api/")) push(url.pathname, entry.decodedBodySize || entry.encodedBodySize || 0);
    }
  }).observe({ type: "resource", buffered: true });
  const asked = new Map();
  const heard = new WeakSet();
  const sendFrame = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    if (!heard.has(this)) {
      heard.add(this);
      this.addEventListener("message", (event) => {
        if (typeof event.data !== "string" || !event.data.startsWith('{"type":"answer"')) return;
        const id = Number(/"id":(\d+)/.exec(event.data.slice(0, 60))?.[1]);
        const path = asked.get(id);
        if (path === undefined) return;
        asked.delete(id);
        sum.sockReadN++;
        sum.sockReadKB += event.data.length / 1024;
      });
    }
    if (typeof data === "string" && data.startsWith('{"type":"read"')) {
      try { const frame = JSON.parse(data); asked.set(frame.id, frame.path); } catch { /* not a read */ }
    }
    return sendFrame.call(this, data);
  };
  let pending = [];
  const settle = () => {
    pending = pending.filter(([kind, path, tries]) => {
      const size = sizes.get(path)?.shift();
      if (size === undefined) { if (tries < 3) return true; sum.unsized++; return false; }
      sum[`${kind}KB`] += size / 1024;
      return false;
    }).map(([kind, path, tries]) => [kind, path, tries + 1]);
  };
  const take = (samples) => {
    for (const sample of samples) {
      if (sample.m !== "GET") continue;
      const kind = sample.bg === "ahead" ? "ahead" : sample.bg === "shown" ? "shown" : "own";
      const path = String(sample.p ?? "");
      sum[`${kind}N`]++;
      if (path.startsWith("/api/accounts")) sum.accountsN++;
      const room = kind === "ahead" ? /^\/api\/c\/([^/?]+)/.exec(path)?.[1] : undefined;
      if (room) rooms.add(room);
      pending.push([kind, path, 0]);
    }
    sum.aheadRooms = rooms.size;
    settle();
  };
  const plain = window.fetch;
  window.fetch = (input, init) => {
    if (String(init?.method).toUpperCase() === "POST" && String(input).split("?")[0].endsWith("/api/timings") && typeof init.body === "string") {
      try { take(JSON.parse(init.body).samples ?? []); } catch { /* not the page's batch */ }
    }
    return plain(input, init);
  };
  const counts = window.__wkCounts;
  window.__wkCounts = () => {
    settle();
    return { ...(counts?.() ?? {}), ...Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, Math.round(value)])) };
  };
}

/**
 * Counts what the page's own code asks the engine to make, since the load, so two marks give a rate (p466, the allocation arm). The
 * shim sees native frames only; this names the JS side. Totals are exact and ride on every mark as `<kind>N` and `<kind>U`:
 *   jsonParse, jsonStringify   calls and characters (the input of a parse, the result of a stringify)
 *   responseText               Response.text() answers and their characters
 *   socket                     socket frames and their characters
 *   idbPut, idbGet             IndexedDB put and add values, and get and getAll results, weighed by walking them (string lengths, 8 a number)
 *   clone                      structuredClone calls, weighed the same way
 *   newMap, newSet             Maps and Sets made, and the entries they were made with
 *   arrays                     arrays that map, filter, slice, concat, flat, flatMap, toSorted, toSpliced, with, Array.from, Object.keys,
 *                              Object.values and Object.entries returned, and their rows
 * `allocSites` is a JSON text of the eight busiest callers of each kind as [kind, calls, units, "what < caller < caller"]. A caller is
 * read from a stack at every call for the JSON, IndexedDB and clone kinds, at every 8th Map or Set and every 32nd array (that call
 * then counts for 8 or 32), so read a Map or array site as a share. The hook slows the page; its browser gives counts and no bytes.
 */
export function allocRate() {
  let inside = false;
  const totals = new Map();
  const sites = new Map();
  const turn = new Map();
  const where = (what) => {
    const out = [what];
    for (const line of String(new Error().stack).split("\n")) {
      if (!line.includes("/assets/")) continue;
      out.push(line.trim().replace(/^at /, "").replace(/https?:\/\/[^/]+\/assets\//g, "").replace(/[()]/g, ""));
      if (out.length === 4) break;
    }
    return out.join(" < ");
  };
  const count = (kind, units, every, what = "") => {
    if (inside) return;
    inside = true;
    try {
      const total = totals.get(kind) ?? totals.set(kind, [0, 0]).get(kind);
      total[0]++;
      total[1] += units;
      const n = (turn.get(kind) ?? 0) + 1;
      turn.set(kind, n % every);
      if (n % every === 0) {
        const key = `${kind}\t${where(what)}`;
        const site = sites.get(key) ?? sites.set(key, [0, 0]).get(key);
        site[0] += every;
        site[1] += units * every;
      }
    } finally { inside = false; }
  };
  const weigh = (top) => {
    let chars = 0;
    let budget = 400_000;
    const seen = new Set();
    const walk = (value) => {
      if (budget-- <= 0) return;
      if (typeof value === "string") { chars += value.length + 2; return; }
      if (typeof value === "number" || typeof value === "boolean") { chars += 8; return; }
      if (value === null || typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) { chars += value.byteLength ?? value.size ?? 0; return; }
      if (Array.isArray(value)) { for (let at = 0; at < value.length; at++) walk(value[at]); return; }
      for (const key in value) { chars += key.length + 3; walk(value[key]); }
    };
    const was = inside;
    inside = true;
    try { walk(top); } catch { /* a value that throws on read */ } finally { inside = was; }
    return chars;
  };
  const parse = JSON.parse;
  JSON.parse = function (text, reviver) {
    if (typeof text === "string") count("jsonParse", text.length, 1);
    return parse.call(this, text, reviver);
  };
  const stringify = JSON.stringify;
  JSON.stringify = function (...args) {
    const out = stringify.apply(this, args);
    if (typeof out === "string") count("jsonStringify", out.length, 1);
    return out;
  };
  const text = Response.prototype.text;
  Response.prototype.text = function () {
    return text.call(this).then((body) => { count("responseText", body.length, 1); return body; });
  };
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      this.addEventListener("message", (event) => {
        if (typeof event.data === "string") count("socket", event.data.length, 1, /^\{"type":"(\w+)"/.exec(event.data.slice(0, 40))?.[1] ?? "other");
      });
    }
  };
  for (const name of ["put", "add"]) {
    const native = IDBObjectStore.prototype[name];
    IDBObjectStore.prototype[name] = function (value, ...rest) {
      if (!inside) count("idbPut", weigh(value), 1, `store ${this.name}`);
      return native.call(this, value, ...rest);
    };
  }
  for (const name of ["get", "getAll"]) {
    const native = IDBObjectStore.prototype[name];
    IDBObjectStore.prototype[name] = function (...args) {
      const request = native.apply(this, args);
      const store = this.name;
      if (!inside) request.addEventListener("success", () => count("idbGet", weigh(request.result), 1, `store ${store} ${name}`));
      return request;
    };
  }
  if (typeof window.structuredClone === "function") {
    const clone = window.structuredClone;
    window.structuredClone = function (value, ...rest) {
      if (!inside) count("clone", weigh(value), 1);
      return clone.call(this, value, ...rest);
    };
  }
  const sizeOf = { Map: Object.getOwnPropertyDescriptor(Map.prototype, "size").get, Set: Object.getOwnPropertyDescriptor(Set.prototype, "size").get };
  for (const name of ["Map", "Set"]) {
    const Native = window[name];
    window[name] = new Proxy(Native, {
      construct(target, args, newTarget) {
        const out = Reflect.construct(target, args, newTarget);
        // The native size: a subclass's own `size` getter may read a private field that its constructor has not set yet.
        if (!inside) count(`new${name}`, sizeOf[name].call(out), 8);
        return out;
      },
    });
  }
  for (const name of ["map", "filter", "slice", "concat", "flat", "flatMap", "toSorted", "toSpliced", "with"]) {
    const native = Array.prototype[name];
    if (typeof native !== "function") continue;
    Object.defineProperty(Array.prototype, name, {
      configurable: true, writable: true, enumerable: false,
      value: function (...args) {
        const out = native.apply(this, args);
        if (!inside) count("arrays", out.length, 32, name);
        return out;
      },
    });
  }
  const from = Array.from;
  Array.from = function (...args) {
    const out = from.apply(this, args);
    if (!inside && Array.isArray(out)) count("arrays", out.length, 32, "Array.from");
    return out;
  };
  for (const name of ["keys", "values", "entries"]) {
    const native = Object[name];
    Object[name] = function (value) {
      const out = native(value);
      if (!inside) count("arrays", out.length, 32, `Object.${name}`);
      return out;
    };
  }
  const counts = window.__wkCounts;
  window.__wkCounts = () => {
    inside = true;
    try {
      const out = { ...(counts?.() ?? {}) };
      for (const [kind, [n, units]] of totals) { out[`${kind}N`] = n; out[`${kind}U`] = units; }
      const by = new Map();
      for (const [key, [n, units]] of sites) {
        const [kind, site] = key.split("\t");
        (by.get(kind) ?? by.set(kind, []).get(kind)).push([kind, n, units, site.slice(0, 170)]);
      }
      out.allocSites = stringify([...by.values()].flatMap(list => list.sort((a, b) => b[2] - a[2] || b[1] - a[1]).slice(0, 8)));
      return out;
    } finally { inside = false; }
  };
}
