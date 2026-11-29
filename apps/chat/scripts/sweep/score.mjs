// Scores sweep passes the way the d2 duty (apps/chat/scripts/duties/api-speed.ts) scores the owner's lines: a read ahead (bg "ahead") and
// a line the page marks `shown` count nowhere, a refresh behind a page the screen already showed (bg "shown") counts as 0 ms, a line
// with status 0 counts nowhere, and every other line counts its ms less the ms the page was hidden. Routes are named by the server's own
// route table (route("M", "/path") in apps/chat/server/*.ts), so a row reads as d2's rows do.
//
// It also says where each counted wait went (~/work/p155-sweep/rig-split.md has the reasoning and the checks), from the files job.sh and rig.sh leave in the run folder:
//   page line -> the browser's own timing of the call (<pass>-chrome.jsonl, sweep.mjs) -> the proxy's line (proxy-requests.jsonl, joined by
//   the x-sweep-rid header) -> the chat server's request log line (~/.pi/agent/chat/requests/<UTC day>.jsonl, joined by method, path and time).
// Each wait is cut into five parts that add up to it:
//   rig     time only this test rig adds: the proxy holding the call (its event loop lag, a wait for a core), the bridge, the rig's Chrome
//           sending late or reading the answer late, and page time while the rig's cgroup waited for a core (cpu.pressure, pressure.jsonl).
//   page    the rest of the time between the page asking and the browser starting the call, and after the answer: the app's own main
//           thread and its read lane.
//   path    the netem link: 100 ms each way, a new connection's TCP and TLS handshakes, and the extra round trips an answer of this size
//           needs from a cold TCP window (12 KB in the first flight, then double each round trip).
//   queued  the return time over that, as far as other answers written on the same connection just before explain it.
//   server  the chat server: its handler (the request log line's ms) and the time the call waited for the server's loop before the handler.
// A wait "less rig" is the wait with the rig part taken out. A slow call is one whose wait is over 1,000 ms; it is "rig" when the wait less
// rig is 1,000 ms or under, and else it is named by its largest other part. A call that started within 20 s of a chat server restart
// (load.jsonl, a change of the server's pid) is marked and counts in neither.
// Usage: node score.mjs <out prefix> <pass label>=<timings.jsonl>,<walk.json> ...
// Writes <out prefix>.json and <out prefix>.md.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
const HERE = dirname(new URL(import.meta.url).pathname);
const SERVER = join(HERE, "../../server");
const ROUTES = JSON.parse(readFileSync(join(HERE, "routes.json"), "utf8"));
const [prefix, ...passArgs] = process.argv.slice(2);
const RUN = dirname(prefix);
const SLOW_MS = 1000;
/** One way on the rig's netem link (rig.sh). */
const ONE_WAY_MS = 100;
/** The first flight of a cold connection: 10 segments of 1,228 bytes at MTU 1280, less TLS and HTTP/2 framing. */
const FIRST_FLIGHT = 12_000;
const RESTART_NEAR_MS = 20_000;

const table = [];
for (const f of readdirSync(SERVER).filter(f => f.endsWith(".ts"))) {
  const found = [...readFileSync(join(SERVER, f), "utf8").matchAll(/route\("(GET|POST|PUT|PATCH|DELETE|HEAD)", ["`](\/api\/[^"`]*)["`]/g)]
    .flatMap(m => (m[2].includes("${scope}") ? ["agents", "threads"].map(scope => [m[0], m[1], m[2].replace("${scope}", scope)]) : [m]));
  for (const m of found) {
    const re = new RegExp(`^${m[2].split("/").map(s => (s.startsWith(":") ? "[^/]+" : s === "*" ? ".+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`);
    table.push({ m: m[1], r: m[2], re, fixed: m[2].split("/").filter(s => !s.startsWith(":")).length });
  }
}
table.sort((a, b) => b.fixed - a.fixed);
const routeOf = (m, p) => table.find(t => t.m === m && t.re.test(p))?.r ?? (p.endsWith("/*") ? p : "unmatched");
const pct = (xs, q) => xs[Math.max(0, Math.ceil(q * xs.length) - 1)];
const jsonl = file => (existsSync(file) ? readFileSync(file, "utf8").split("\n").flatMap(l => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } }) : []);
const ms = n => Math.round(n);

// ---- what the run folder holds beside the page's lines
const proxyLines = jsonl(join(RUN, "proxy-requests.jsonl"));
const proxyById = new Map(proxyLines.filter(l => l.id !== undefined).map(l => [l.id, l]));
const bySession = new Map();
for (const l of proxyById.values()) if (l.tFirst !== undefined) (bySession.get(l.sess) ?? bySession.set(l.sess, []).get(l.sess)).push(l);
const proxyLag = jsonl(join(RUN, "proxy-lag.jsonl")).flatMap(l => l.lag.map((lag, i) => ({ at: l.at - (l.lag.length - 1 - i) * 100, lag })));
const loads = jsonl(join(RUN, "load.jsonl"));
const pressure = jsonl(join(RUN, "pressure.jsonl"));
const from = loads[0]?.at ?? 0, to = loads.at(-1)?.at ?? 0;
const bridgeLag = jsonl(join(RUN, "bridge-lag.jsonl")).filter(l => l.at >= from - 5000 && l.at <= to + 5000);
const restarts = [];
for (let i = 1; i < loads.length; i++) if (loads[i].chatPid !== loads[i - 1].chatPid) {
  const stamp = /(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC/.exec(loads[i].chatStart ?? "");
  restarts.push({ at: stamp ? Date.parse(`${stamp[1]}T${stamp[2]}Z`) : loads[i].at - 5000, seen: loads[i].at });
}
const nearRestart = at => restarts.some(r => at >= Math.min(r.at, r.seen) - RESTART_NEAR_MS && at <= r.seen + RESTART_NEAR_MS);
const loadAt = at => (loads.length ? loads.reduce((a, b) => (Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a)).load1 : null);
/** The worst timer lateness of a lag series inside [a, b], each sample covering the 100 ms (or the second) before it. */
const lagIn = (series, a, b, span, key) => series.reduce((worst, l) => (l.at >= a && l.at - span <= b ? Math.max(worst, l[key]) : worst), 0);
/** The ms the group waited for a core inside [a, b], from the growth of cpu.pressure's `some` total, spread evenly inside each sample gap. */
function stalled(group, a, b) {
  let sum = 0;
  for (let i = 1; i < pressure.length; i++) {
    const p = pressure[i - 1], q = pressure[i];
    if (!p[group] || !q[group] || q.at <= a || p.at >= b) continue;
    sum += ((q[group].some - p[group].some) / 1000) * ((Math.min(q.at, b) - Math.max(p.at, a)) / (q.at - p.at));
  }
  return sum;
}

// ---- the chat server's own lines for the run's time, a browser's only (a script's line names its user agent)
const serverLines = [];
if (from) for (const day of new Set([from, to].map(at => new Date(at).toISOString().slice(0, 10)))) {
  const file = join(homedir(), ".pi/agent/chat/requests", `${day}.jsonl`);
  if (!existsSync(file)) continue;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw.includes('"src":"server"') || !raw.includes('"via":"local"') || raw.includes('"ua":')) continue;
    let l; try { l = JSON.parse(raw); } catch { continue; }
    if (l.at >= from - 5000 && l.at <= to + 60000) serverLines.push(l);
  }
}
const serverByCall = new Map();
for (const l of serverLines) (serverByCall.get(`${l.m} ${l.p}`) ?? serverByCall.set(`${l.m} ${l.p}`, []).get(`${l.m} ${l.p}`)).push(l);
function serverLineOf(px) {
  const path = px.p.split("?")[0];
  const sent = px.tUp ?? px.tBody ?? px.tIn, end = px.tLast ?? px.tFirst;
  let best;
  for (const l of serverByCall.get(`${px.m} ${decodeURIComponent(path)}`) ?? serverByCall.get(`${px.m} ${path}`) ?? []) {
    if (l.used || l.at - l.ms < sent - 20 || l.at > (px.tClose ?? end) + 100) continue;
    if (!best || Math.abs(l.at - end) < Math.abs(best.at - end)) best = l;
  }
  if (best) best.used = true;
  return best;
}

/** The extra round trips an answer of `bytes` needs from a cold TCP window. */
const extraTrips = bytes => (bytes <= FIRST_FLIGHT ? 0 : Math.ceil(Math.log2(bytes / FIRST_FLIGHT + 1)) - 1);

/** Cuts one counted wait into its parts; `c` is the browser's timing of the call. */
function splitOf(wait, c) {
  const none = { rig: 0, page: wait, path: 0, queued: 0, server: 0, why: [] };
  if (!c?.t || c.t.responseEnd < 0) return { ...none, page: 0, unsplit: wait, why: ["no browser timing for this line"] };
  const why = [];
  const t = c.t;
  const total = t.responseEnd;
  const begin = c.start, end = c.start + total;
  let pageAll = Math.max(0, wait - total);
  // The page's wait can be shorter than the call (hidden time taken off); the parts then shrink by the same share.
  const share = wait < total ? wait / total : 1;
  const rigCpu = Math.max(stalled("rig", end - wait, end), lagIn(walkLag, end - wait, end, 1000, "max"));
  const pageRig = Math.min(pageAll, rigCpu);
  const connect = t.connectStart >= 0 ? Math.max(0, t.connectEnd - t.connectStart) : 0;
  const stalledInChrome = Math.max(0, t.requestStart - connect);
  const parts = { rig: pageRig + stalledInChrome * share, page: pageAll - pageRig, path: connect * share, queued: 0, server: 0 };
  if (connect > 50) why.push(`new connection ${ms(connect)} ms`);
  if (stalledInChrome > 50) why.push(`Chrome held it ${ms(stalledInChrome)} ms before sending`);
  if (pageAll > 50) why.push(`page ${ms(pageAll)} ms outside the call, of which the rig waited for a core ${ms(pageRig)} ms`);
  const px = proxyById.get(c.rid);
  if (!px || px.tIn === undefined || (px.tFirst === undefined && !px.blocked)) {
    parts.unsplit = (total - t.requestStart) * share;
    why.push("no proxy line");
    return { ...parts, why, c };
  }
  const add = (part, n) => { parts[part] += Math.max(0, n) * share; };
  const sent = begin + t.requestStart;
  const inbound = px.tIn - sent;
  add("path", Math.min(inbound, ONE_WAY_MS));
  add("rig", inbound - ONE_WAY_MS);
  if (inbound - ONE_WAY_MS > 50) why.push(`reached the proxy ${ms(inbound - ONE_WAY_MS)} ms late`);
  let handed = px.tOut ?? px.tClose;
  if (px.blocked) add("rig", handed - px.tIn);
  else {
    const up = px.tUp ?? px.tBody ?? px.tIn;
    add("rig", up - px.tIn);
    if (up - px.tIn > 50) why.push(`proxy held it ${ms(up - px.tIn)} ms`);
    const upstream = px.tFirst - up;
    const line = serverLineOf(px);
    const handler = line ? Math.min(upstream, line.ms) : 0;
    const before = upstream - handler;
    const lag = lagIn(proxyLag, up, px.tFirst, 100, "lag") + lagIn(bridgeLag, up, px.tFirst, 1000, "max");
    const rigUp = Math.min(before, lag);
    add("server", handler);
    add("rig", rigUp);
    add("server", before - rigUp);
    add("server", (px.tLast ?? px.tFirst) - px.tFirst);
    add("rig", handed - (px.tLast ?? px.tFirst));
    if (line) why.push(`handler ${ms(line.ms)} ms${line.late ? `, begun behind a loop stall of ${ms(line.late)} ms` : ""}${line.stall ? `, loop stall ${ms(line.stall)} ms${line.stallCpu !== undefined ? ` (${ms(line.stallCpu)} ms on CPU)` : ""}` : ""}${line.stallBy ? `, ${/self: (\S+)/.exec(line.stallBy)?.[1] ?? ""}` : ""}`);
    else why.push("no server line");
    if (before - rigUp > 50) why.push(`${ms(before - rigUp)} ms before the handler ran`);
    if (rigUp > 50) why.push(`proxy or bridge lag ${ms(rigUp)} ms`);
    if (handed - (px.tLast ?? px.tFirst) > 50) why.push(`proxy wrote it out ${ms(handed - (px.tLast ?? px.tFirst))} ms late`);
  }
  const back = end - handed;
  const bytes = px.bytes ?? 0;
  const ahead = (bySession.get(px.sess) ?? []).filter(o => o.id !== px.id && o.tFirst <= handed && (o.tOut ?? o.tClose ?? o.tFirst) >= handed - 2 * ONE_WAY_MS - back).reduce((sum, o) => sum + (o.bytes ?? 0), 0);
  const solo = ONE_WAY_MS + 2 * ONE_WAY_MS * extraTrips(bytes);
  const behind = ONE_WAY_MS + 2 * ONE_WAY_MS * extraTrips(bytes + ahead);
  add("path", Math.min(back, solo));
  add("queued", Math.min(back, behind) - solo);
  add("rig", back - Math.max(solo, behind));
  if (solo > ONE_WAY_MS) why.push(`${(bytes / 1024).toFixed(0)} KB answer, up to ${extraTrips(bytes)} extra round trips`);
  if (Math.min(back, behind) - solo > 50) why.push(`behind ${(ahead / 1024).toFixed(0)} KB of other answers on connection ${px.sess}`);
  if (back - Math.max(solo, behind) > 50) why.push(`Chrome had the answer ${ms(back - Math.max(solo, behind))} ms after the link could deliver it`);
  return { ...parts, why, c, px };
}

let walkLag = [];
function readPass(label, timingsFile, walkFile) {
  const walk = existsSync(walkFile) ? JSON.parse(readFileSync(walkFile, "utf8")) : { marks: [] };
  const groupAt = at => [...walk.marks].reverse().find(k => k.name.startsWith("group:") && k.at <= at)?.name.slice(6) ?? "open";
  const chrome = jsonl(walkFile.replace(/-walk\.json$/, "-chrome.jsonl")).filter(c => !c.failed);
  walkLag = jsonl(walkFile.replace(/-walk\.json$/, "-lag.jsonl")).filter(l => l.src === "walk");
  const chromeByCall = new Map();
  for (const c of chrome) {
    const key = `${c.m} ${c.p.split("?")[0]}`;
    (chromeByCall.get(key) ?? chromeByCall.set(key, []).get(key)).push(c);
  }
  /** The browser's timing of a page line: the first unused call of its method and path that ended before `before`, its length nearest `net`. */
  const chromeOf = (m, p, net, before) => {
    const open = (chromeByCall.get(`${m} ${p}`) ?? []).filter(c => !c.used && c.t && c.start + c.t.responseEnd <= before + 50 && c.start + c.t.responseEnd >= before - 120_000);
    const pick = net === undefined ? open[0] : open.find(c => Math.abs(c.t.responseEnd - net) <= 3) ?? open.find(c => Math.abs(c.t.responseEnd - net) <= 25) ?? open[0];
    if (pick) pick.used = true;
    return pick;
  };
  const lines = [];
  for (const raw of readFileSync(timingsFile, "utf8").split("\n")) {
    if (!raw) continue;
    const batch = JSON.parse(raw);
    let body;
    try { body = JSON.parse(batch.body); } catch { continue; }
    for (const s of body.samples ?? []) {
      const p = s.p.split("?")[0];
      // Every line of the page takes its browser timing, counted or not, so a read ahead never lends its timing to a counted read.
      const c = s.s === 0 || s.shown ? undefined : chromeOf(s.m, encodeURI(p) === p ? p : p, s.net, batch.at);
      if (s.s === 0 || s.shown || s.bg === "ahead") continue;
      const wait = s.bg === "shown" ? 0 : s.ms - (s.hid ?? 0);
      lines.push({ at: batch.at, route: `${s.m} ${routeOf(s.m, p)}`, m: s.m, p: s.p, ms: s.ms, net: s.net, bg: s.bg, wait, group: groupAt(batch.at), c });
    }
  }
  // A call the page made outside its client (groups/50-writes.mjs) is a "timing" mark of the walk, scored as any other line.
  for (const k of walk.marks.filter(k => k.name === "timing" && k.s > 0)) lines.push({ at: k.at, route: `${k.m} ${k.route}`, m: k.m, p: k.p, ms: k.ms, net: k.net, wait: k.ms, group: groupAt(k.at), c: chromeOf(k.m, k.p, k.net, k.at) });
  for (const l of lines) {
    const split = l.wait > 0 ? splitOf(l.wait, l.c) : { rig: 0, page: 0, path: 0, queued: 0, server: 0, why: [] };
    const callAt = l.c ? l.c.start : l.at - l.ms;
    Object.assign(l, { split, lessRig: Math.max(0, l.wait - split.rig), callAt, load: loadAt(callAt), restart: nearRestart(callAt), pass: label });
    delete l.c;
  }
  const by = new Map();
  for (const l of lines) (by.get(l.route) ?? by.set(l.route, []).get(l.route)).push(l);
  const out = {};
  for (const [route, ls] of by) {
    const w = ls.map(l => l.wait).sort((a, b) => a - b);
    const less = ls.map(l => l.lessRig).sort((a, b) => a - b);
    const net = ls.flatMap(l => (l.net === undefined ? [] : [l.net])).sort((a, b) => a - b);
    const slow = ls.reduce((a, b) => (b.wait > a.wait ? b : a));
    out[route] = { calls: ls.length, shown: ls.filter(l => l.bg === "shown").length, p50: pct(w, 0.5), p90: pct(w, 0.9), max: w.at(-1), p90LessRig: ms(pct(less, 0.9)), maxLessRig: ms(less.at(-1)), netP90: net.length ? pct(net, 0.9) : null, slowest: { p: slow.p, ms: slow.ms, net: slow.net, group: slow.group } };
  }
  return { routes: out, errors: walk.errors ?? [], marks: walk.marks, lines, partial: !!walk.partial || !existsSync(walkFile) };
}

const passes = Object.fromEntries(passArgs.map(a => {
  const [label, files] = a.split("=");
  const [t, w] = files.split(",");
  return [label, readPass(label, t, w)];
}));
const labels = Object.keys(passes);
const all = [...new Set([...ROUTES, ...labels.flatMap(l => Object.keys(passes[l].routes))])];
const rows = all.map(route => {
  const cells = Object.fromEntries(labels.map(l => [l, passes[l].routes[route] ?? null]));
  const worst = Math.max(...labels.map(l => cells[l]?.p90 ?? -1));
  const worstLessRig = Math.max(...labels.map(l => cells[l]?.p90LessRig ?? -1));
  return { route, owner: ROUTES.includes(route), cells, worst, worstLessRig };
}).sort((a, b) => b.worstLessRig - a.worstLessRig || b.worst - a.worst);
const misses = rows.filter(r => r.worst > SLOW_MS).map(r => r.route);
const missesLessRig = rows.filter(r => r.worstLessRig > SLOW_MS).map(r => r.route);
const uncovered = rows.filter(r => r.owner && r.worst < 0).map(r => r.route);
const headline = Math.max(...rows.filter(r => r.owner).map(r => r.worst));
const top = rows.filter(r => r.owner).reduce((a, b) => (b.worstLessRig > a.worstLessRig ? b : a));

// ---- every wait over 1,000 ms, with where it went
const PARTS = ["rig", "page", "path", "queued", "server"];
const slow = labels.flatMap(l => passes[l].lines.filter(x => x.wait > SLOW_MS)).sort((a, b) => a.callAt - b.callAt).map(l => {
  const real = PARTS.slice(1).reduce((a, b) => (l.split[b] > l.split[a] ? b : a));
  const verdict = l.restart ? "restart" : l.split.unsplit !== undefined ? "no split" : l.lessRig <= SLOW_MS ? "rig" : real;
  return { ...l, verdict };
});
const count = v => slow.filter(l => l.verdict === v).length;
const realCount = PARTS.slice(1).reduce((n, v) => n + count(v), 0);
const loadSpan = loads.length ? `${Math.min(...loads.map(l => l.load1)).toFixed(0)} to ${Math.max(...loads.map(l => l.load1)).toFixed(0)}` : "not sampled";
const topLoad = (() => {
  const ls = labels.flatMap(l => passes[l].lines.filter(x => x.route === top.route && x.load !== null));
  return ls.length ? `${Math.min(...ls.map(l => l.load)).toFixed(0)} to ${Math.max(...ls.map(l => l.load)).toFixed(0)}` : "not sampled";
})();
const groupErrors = labels.flatMap(l => passes[l].errors.map(e => `${l} ${e.group}: ${String(e.error).split("\n")[0]}`));
const died = labels.filter(l => passes[l].partial);

writeFileSync(`${prefix}.json`, JSON.stringify({ headline, headlineLessRig: top.worstLessRig, slowestLessRig: top.route, misses, missesLessRig, uncovered, restarts, slow: slow.map(({ split: { c, px, ...split }, ...l }) => ({ ...l, split, rid: px?.id })), rows, errors: Object.fromEntries(labels.map(l => [l, passes[l].errors])) }, null, 1));
const cell = c => (c ? `${c.calls} / ${c.p50} / ${c.p90} / ${c.max}` : "none");
const clock = at => new Date(at).toISOString().slice(11, 19);
const md = [
  `Slowest owner route with the rig's own time taken out: ${top.route}, p90 ${top.worstLessRig} ms at box load ${topLoad} (${headline} ms is the slowest p90 as the rig's browser saw it). ` +
    `${slow.length} calls waited over 1,000 ms: ${count("rig")} were rig time, ${realCount} were real (server ${count("server")}, link ${count("path")}, queued behind another answer ${count("queued")}, page ${count("page")}), ${count("restart")} came within 20 s of a chat restart and ${count("no split")} have no split. ` +
    `Routes over 1,000 ms p90 with rig time out: ${missesLessRig.length ? missesLessRig.join(", ") : "none"}. Owner routes with no line: ${uncovered.length ? uncovered.join(", ") : "none"}.`,
  "",
  `Box load over the run: ${loadSpan}. Chat restarts inside the run: ${restarts.length ? restarts.map(r => clock(r.at)).join(", ") + " UTC" : "none"}.${died.length ? ` The ${died.join(" and ")} pass ended before its walk file was whole.` : ""}${groupErrors.length ? ` Groups that failed: ${groupErrors.join("; ")}.` : ""}`,
  "",
  "## Calls over 1,000 ms and where the time went",
  "",
  slow.length ? "Each part is in ms and the parts add up to the wait. The header of score.mjs says what each part holds." : "No counted call waited over 1,000 ms.",
  "",
  ...(slow.length ? [
    "| UTC | Pass, group | Call | Wait | Rig | Page | Link | Queued | Server | Load | Verdict | Detail |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...slow.map(l => `| ${clock(l.callAt)} | ${l.pass}, ${l.group} | ${l.m} ${l.p} | ${l.wait} | ${ms(l.split.rig)} | ${ms(l.split.page)} | ${ms(l.split.path)} | ${ms(l.split.queued)} | ${ms(l.split.server)} | ${l.load?.toFixed(0) ?? ""} | ${l.verdict} | ${l.split.why.join("; ")} |`),
    "",
  ] : []),
  "## Every route",
  "",
  `| Route | Owner route | ${labels.map(l => `${l} calls / p50 / p90 / max ms | ${l} p90 less rig`).join(" | ")} |`,
  `| --- | --- | ${labels.map(() => "--- | ---").join(" | ")} |`,
  ...rows.map(r => `| ${r.route} | ${r.owner ? "yes" : "no"} | ${labels.map(l => `${cell(r.cells[l])} | ${r.cells[l]?.p90LessRig ?? ""}`).join(" | ")} |`),
].join("\n");
writeFileSync(`${prefix}.md`, md + "\n");
console.log(md);
