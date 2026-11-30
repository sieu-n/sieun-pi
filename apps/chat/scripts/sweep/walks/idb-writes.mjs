// A walk for the sweep's rig container: how much does the web client write to IndexedDB a minute, which cache writes it, how much of it
// is a record written again with the same content, and how big does the browser's storage get on disk? Under a shot of his Mac's memory
// panel the owner asked "why so fucking fat" (#sw-factory-build p267, 11-30), and the page-memory walk had read WebKit's storage estimate
// going from 5 to 347 MB in 54 minutes while the JSON of every record stayed near 13 MB (~/work/p466-mac-memory/measure.md).
//
// It opens the chat the rig's proxy fronts, live :5184, in WebKit and in Chromium with the Mac app's layout, loads his busiest room,
// makes the first 40 opens of his day (<sweep data>/p466/nav.json, from make-nav.py), and then stays on the busiest room for 10 minutes
// with nothing clicked. Before the page's own code runs it wraps IDBObjectStore.put and .delete, so each write counts by database, store
// and cache with the size of its value as JSON. A put whose value equals the last one written under the same key, the `at` stamp apart,
// counts as `same`. Each minute it reads the counts since the last reading and navigator.storage.estimate(); fresh, after the opens and
// at the end it also sizes every record of IndexedDB by cache.
// It writes nothing on the server: every call but a GET is answered with {"ok":true} inside the page, as in page-memory.mjs.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/idb-writes
// It writes runs/<label>/idb-writes-<engine>.jsonl, one line a reading, and idb-writes.json with each engine's sums.
// `node apps/chat/scripts/sweep/walks/idb-writes.mjs <run folder>` prints the table of a run.
import { createRequire } from "node:module";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));

const MINUTE = 60_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Runs in the page before its own code: counts every IndexedDB write, and answers every call but a GET itself. */
function counters() {
  Object.assign(window, { __TAURI_INTERNALS__: {} });
  const idb = (window.__idb = { groups: {}, keys: {}, last: new Map(), calls: 0 });
  const hash = (text) => {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return `${text.length}:${h >>> 0}`;
  };
  const groupOf = (store, value) => `${store.transaction.db.name}/${store.name}${typeof value?.cache === "string" ? `/${value.cache}` : ""}`;
  const sumOf = name => (idb.groups[name] ??= { puts: 0, bytes: 0, same: 0, sameBytes: 0, deletes: 0 });
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (value, ...rest) {
    try {
      let blob = 0;
      const text = JSON.stringify(value, (key, part) => (part instanceof Blob ? ((blob += part.size), undefined) : part instanceof ArrayBuffer ? ((blob += part.byteLength), undefined) : key === "at" && part === value.at ? undefined : part)) ?? "";
      const bytes = text.length + blob;
      const group = groupOf(this, value);
      const key = `${group} ${String(value?.key ?? value?.id ?? rest[0] ?? "").slice(0, 120)}`;
      const digest = hash(text);
      const sum = sumOf(group);
      sum.puts++; sum.bytes += bytes;
      const again = !blob && idb.last.get(key) === digest;
      if (again) { sum.same++; sum.sameBytes += bytes; }
      idb.last.set(key, digest);
      const one = (idb.keys[key] ??= { puts: 0, bytes: 0, same: 0 });
      one.puts++; one.bytes += bytes;
      if (again) one.same++;
    } catch { /* a value JSON can not write still goes to the store */ }
    return put.call(this, value, ...rest);
  };
  const remove = IDBObjectStore.prototype.delete;
  IDBObjectStore.prototype.delete = function (...args) {
    try { sumOf(groupOf(this, { cache: Array.isArray(args[0]) ? args[0][0] : undefined })).deletes++; } catch { /* counted or not, it goes on */ }
    return remove.apply(this, args);
  };
  const send = window.fetch;
  window.fetch = (input, init) => {
    idb.calls++;
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "GET" || method === "HEAD") return send(input, init);
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  };
  navigator.sendBeacon = () => true;
  const openRequest = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, ...rest) { return openRequest.call(this, /^(get|head)$/i.test(method) ? method : "GET", ...rest); };
}

/** Runs in the page: the write counts since the page loaded, the storage estimate, and with `deep` the JSON size of every record by cache. */
async function probe(deep) {
  const idb = window.__idb;
  const out = {
    hash: location.hash,
    groups: JSON.parse(JSON.stringify(idb.groups)),
    topKeys: Object.entries(idb.keys).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 12).map(([key, one]) => ({ key, ...one })),
    storage: await navigator.storage?.estimate?.().then(e => ({ usage: e.usage ?? 0, detail: e.usageDetails }), () => null),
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
            let text = "";
            try { text = JSON.stringify(at.value, (_key, value) => (value instanceof Blob || value instanceof ArrayBuffer ? undefined : value)) ?? ""; } catch { /* a value JSON can not write */ }
            const group = `${name}/${storeName}${typeof at.value?.cache === "string" ? `/${at.value.cache}` : ""}`;
            const sum = (stores[group] ??= { n: 0, bytes: 0, biggest: 0, biggestKey: "" });
            sum.n++; sum.bytes += text.length;
            if (text.length > sum.biggest) { sum.biggest = text.length; sum.biggestKey = String(at.value?.key ?? at.primaryKey).slice(0, 100); }
            at.continue();
          };
        });
      }
      db.close();
    }
  } catch (error) {
    stores.error = String(error);
  }
  out.records = stores;
  return out;
}

async function session(engine, name, ctx, out, nav) {
  const file = join(out, `idb-writes-${name}.jsonl`);
  const browser = await engine.launch(name === "chromium" ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  await context.route("**/*", (route) => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
  await context.addInitScript(counters);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.length < 20 && errors.push(String(error).slice(0, 200)));
  const settle = async (quietMs = 1000, maxMs = 12_000) => {
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < maxMs;) {
      const n = await page.evaluate(() => window.__idb.calls);
      if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > quietMs) break;
      await sleep(150);
    }
  };
  let before = {};
  const read = async (tag, deep = false) => {
    const line = { tag, at: Date.now(), ...(await page.evaluate(probe, deep)) };
    // What each cache wrote since the last reading.
    line.since = Object.fromEntries(Object.entries(line.groups).map(([group, sum]) => [group, Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, value - (before[group]?.[key] ?? 0)]))]).filter(([, sum]) => Object.values(sum).some(Boolean)));
    before = line.groups;
    appendFileSync(file, JSON.stringify(line) + "\n");
    ctx.mark(`idb-writes:${name}:${tag} usage ${Math.round((line.storage?.usage ?? 0) / 104857.6) / 10} MB`);
    return line;
  };
  const go = async (route) => {
    await page.evaluate((hash) => { location.hash = hash; }, `/${route}`);
    await settle();
    await sleep(250);
  };
  const result = { name, engine: `${engine.name()} ${browser.version()}`, errors };
  try {
    await page.goto(`${ctx.base}/#/${nav.busyRoom}`);
    await page.getByRole("navigation").first().waitFor();
    await settle(5000, 120_000);
    // The read ahead of the sidebar's rooms goes on after the first hello: the load is over once no write came for 10 s.
    for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < 240_000;) {
      const n = await page.evaluate(() => Object.values(window.__idb.groups).reduce((sum, one) => sum + one.puts, 0));
      if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > 10_000) break;
      await sleep(1000);
    }
    result.release = await page.evaluate(() => fetch("/api/me").then(answer => answer.json()).then(me => me.version ?? null, () => null));
    result.fresh = await read("fresh", true);
    for (const route of nav.compressed.slice(0, 40)) await go(route);
    await go(nav.busyRoom);
    result.after40 = await read("after-40", true);
    result.minutes = [];
    for (let minute = 1; minute <= 10; minute++) {
      await sleep(MINUTE);
      result.minutes.push(await read(`minute-${minute}`, minute === 10));
    }
  } catch (error) {
    result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
  }
  await browser.close().catch(() => {});
  return result;
}

export default async function run(ctx) {
  const { chromium, webkit } = require("@playwright/test");
  const outFile = process.argv[4];
  const out = dirname(outFile);
  if (outFile.endsWith("kept-walk.json")) return ctx.mark("idb-writes: nothing in the kept pass");
  const nav = JSON.parse(readFileSync(join(dirname(dirname(out)), "p466", "nav.json"), "utf8"));
  const results = await Promise.all([[webkit, "webkit"], [chromium, "chromium"]].map(([engine, name]) => session(engine, name, ctx, out, nav).catch(error => ({ name, error: String(error?.stack ?? error).slice(0, 400) }))));
  writeFileSync(join(out, "idb-writes.json"), JSON.stringify({ label: basename(out), busyRoom: nav.busyRoom, results }, null, 1));
}

/** The table of a run: for each engine, what the 10 minutes on the busy room wrote by cache, and the storage estimate at each end. */
function table(folder) {
  const { results } = JSON.parse(readFileSync(join(folder, "idb-writes.json"), "utf8"));
  const kb = bytes => `${Math.round(bytes / 1024).toLocaleString("en-US")} KB`;
  for (const result of results) {
    console.log(`\n${result.name} (${result.engine ?? "did not start"}), chat ${result.release ?? "?"}${result.error ? `, ended early: ${result.error}` : ""}`);
    if (!result.minutes?.length) continue;
    const first = result.after40.groups, last = result.minutes.at(-1).groups;
    const minutes = (result.minutes.at(-1).at - result.after40.at) / MINUTE;
    console.log("| Cache | Puts a minute | Written a minute | Of it written again unchanged | Records at the end | JSON at the end |");
    console.log("|---|---|---|---|---|---|");
    let total = 0, same = 0;
    for (const group of Object.keys(last).sort((a, b) => (last[b].bytes - (first[b]?.bytes ?? 0)) - (last[a].bytes - (first[a]?.bytes ?? 0)))) {
      const d = key => last[group][key] - (first[group]?.[key] ?? 0);
      total += d("bytes"); same += d("sameBytes");
      const records = result.minutes.at(-1).records?.[group];
      console.log(`| ${group} | ${(d("puts") / minutes).toFixed(1)} | ${kb(d("bytes") / minutes)} | ${kb(d("sameBytes") / minutes)} (${d("same")} of ${d("puts")} puts) | ${records?.n ?? 0} | ${kb(records?.bytes ?? 0)} |`);
    }
    console.log(`| All | | ${kb(total / minutes)} | ${kb(same / minutes)} | | |`);
    const usage = line => `${(line.storage?.usage ?? 0) / 1048576 | 0} MB`;
    console.log(`Storage estimate: fresh ${usage(result.fresh)}, after 40 opens ${usage(result.after40)}, after ${minutes.toFixed(1)} more minutes ${usage(result.minutes.at(-1))}.`);
    console.log(`While loading and in the 40 opens: ${kb(Object.values(first).reduce((sum, one) => sum + one.bytes, 0))} in ${Object.values(first).reduce((sum, one) => sum + one.puts, 0)} puts, ${kb(Object.values(first).reduce((sum, one) => sum + one.sameBytes, 0))} of it unchanged.`);
    console.log(`Most written keys of the whole run: ${result.minutes.at(-1).topKeys.slice(0, 6).map(one => `${one.key} ${one.puts} puts (${one.same} unchanged) ${kb(one.bytes)}`).join("; ")}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const folder = process.argv[2];
  if (!folder || !existsSync(join(folder, "idb-writes.json"))) { console.error("usage: node idb-writes.mjs <run folder with idb-writes.json>"); process.exit(2); }
  table(folder);
}
