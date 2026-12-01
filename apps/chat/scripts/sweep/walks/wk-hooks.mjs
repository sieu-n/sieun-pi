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
 *   listBuilds, listRows   arrays of 1,000 or more rows made by map, filter, slice, concat, sort or a spread through Array.from
 *   ev_<type>      socket events by type, and evKB their size
 */
export function counts() {
  const n = { svgClones: 0, svgFreed: 0, svgParsed: 0, mapBuilds: 0, mapRows: 0, listBuilds: 0, listRows: 0, evKB: 0 };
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
