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
