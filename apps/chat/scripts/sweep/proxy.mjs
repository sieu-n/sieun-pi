// The HTTP/2 over TLS front of the p155 sweep, as tailscale serve gives the owner. It runs inside the netem container and reaches the chat
// server through the bridge socket. POST /api/timings is answered here and each batch is appended to <timings.jsonl>, so the page's own
// timing lines stay out of the server's request log. A GET or HEAD passes. A write passes only when its path matches one of the regexes in
// <allow.json> (the sweep's throwaway test agent and rooms, setup.mjs), so a walk never changes the owner's own data; any other write
// gets a 403 and a line in <timings.jsonl>.blocked. An entry of <allow.json> is a regex over "<METHOD> <url>", or { "re", "body" } whose
// body regex must also match the request body. A Later item saved through this front (POST /api/later) may then be changed or removed
// (PATCH, PUT or DELETE /api/later/<its id>), and no other Later item may.
//
// It also times itself, so score.mjs can say where a slow call's time went (~/work/p155-sweep/rig-split.md). Beside <timings.jsonl> it writes:
//   proxy-requests.jsonl  one line per request it passed on: { id, m, p, sess, first, tIn, tBody, tUp, tFirst, tLast, tOut, tClose, s,
//     bytes, buf }. Times are epoch ms. tIn is when the request's headers came from the browser, tBody when a write's body ended, tUp when
//     the whole request had gone to the bridge, tFirst when the answer's headers came back, tLast when its last byte came back, tOut when
//     the last byte was handed to the browser's connection and tClose when the stream closed. bytes is the answer's body as the server
//     sent it (compressed), sess the browser connection (HTTP/2 session) it came on, first true on that connection's first request, and
//     buf the bytes still waiting in this process for that connection at tOut. The answer carries the line's id in x-sweep-rid, which
//     sweep.mjs reads from the browser's side.
//   proxy-requests.jsonl also holds { kind: "conn", sess, tcp, tls, at } per browser connection: when its TCP connect and TLS handshake ended.
//   proxy-lag.jsonl  one line a second: { at, lag: [ms late of each 100 ms timer] }, this process's own event loop lag.
// Usage: node proxy.mjs <listen port> <socket> <key.pem> <cert.pem> <timings.jsonl> <allow.json>
import http2 from "node:http2";
import http from "node:http";
import net from "node:net";
import { appendFile, appendFileSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
const [listen, socketPath, key, cert, timingsFile, allowFile] = process.argv.slice(2);
const allow = JSON.parse(readFileSync(allowFile, "utf8")).map(e => (typeof e === "string" ? { re: new RegExp(e) } : { re: new RegExp(e.re), body: new RegExp(e.body) }));
const ownLater = new Set();
const allowed = (line, body) => allow.some(a => a.re.test(line) && (!a.body || a.body.test(body))) || [...ownLater].some(id => decodeURIComponent(line.split("?")[0]).endsWith(`/api/later/${id}`) && /^(PATCH|PUT|DELETE) /.test(line));
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
const hop = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "http2-settings", "te", "host"]);

// A walk that compares two builds of the web client on the same live data sets the cookie sweep-client=<name> in one browser
// (walks/page-memory.mjs, a label with -ab). That browser gets its document and /assets/* from <sweep data>/clients/<name>/, a built
// web/dist folder, with the chat server's cache headers, and its /api calls and its socket go to the server as any other browser's.
// The walk can not serve the files itself: it switches the inspector's Network domain off, and a Playwright route sees no request then.
// A file the folder lacks is a 404, never the server's own build. Each file served is a line of proxy-clients.jsonl: { at, name, p, s }.
const clientsDir = join(dirname(allowFile), "clients");
const clientsFile = join(dirname(timingsFile), "proxy-clients.jsonl");
const FILE_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".woff": "font/woff", ".woff2": "font/woff2" };
function serveClient(req, path, res) {
  const name = /(?:^|;\s*)sweep-client=(\w[\w.-]*)/.exec(req.headers.cookie ?? "")?.[1];
  if (!name || req.method !== "GET" || (path !== "/" && !path.startsWith("/assets/"))) return false;
  const root = join(clientsDir, name);
  const file = normalize(join(root, path === "/" ? "index.html" : path));
  let body;
  try { if (file.startsWith(root + sep)) body = readFileSync(file); } catch { /* the folder has no such file */ }
  appendFile(clientsFile, JSON.stringify({ at: Date.now(), name, p: path, s: body ? 200 : 404 }) + "\n", () => {});
  if (body) res.writeHead(200, { "content-type": FILE_TYPES[extname(file)] ?? "application/octet-stream", "cache-control": path === "/" ? "no-cache" : "private, max-age=31536000, immutable" });
  else res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end(body ?? `sweep: the client ${name} has no ${path}`);
  return true;
}

const now = () => Math.round((performance.timeOrigin + performance.now()) * 10) / 10;
const requestsFile = join(dirname(timingsFile), "proxy-requests.jsonl");
const lagFile = join(dirname(timingsFile), "proxy-lag.jsonl");
const pending = { [requestsFile]: [], [lagFile]: [] };
const note = (file, line) => pending[file].push(JSON.stringify(line) + "\n");
const drain = sync => {
  for (const [file, lines] of Object.entries(pending)) {
    if (!lines.length) continue;
    const text = lines.splice(0).join("");
    if (sync) appendFileSync(file, text);
    else appendFile(file, text, () => {});
  }
};
setInterval(drain, 500);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { drain(true); process.exit(0); });
let due = performance.now() + 100, lags = [];
setInterval(() => {
  const t = performance.now();
  lags.push(Math.max(0, Math.round(t - due)));
  due = t + 100;
  if (lags.length >= 10) { note(lagFile, { at: now(), lag: lags }); lags = []; }
}, 100);

let requestCount = 0, sessionCount = 0;
const tcpAt = new Map();
const server = http2.createSecureServer({ key: readFileSync(key), cert: readFileSync(cert), allowHTTP1: true, settings: { maxConcurrentStreams: 250 } }, (req, res) => {
  const url = req.url ?? "/";
  const path = url.split("?")[0];
  const tIn = now();
  if (serveClient(req, path, res)) return;
  if (path === "/api/timings" && req.method === "POST") {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      appendFileSync(timingsFile, JSON.stringify({ at: Date.now(), body: Buffer.concat(chunks).toString() }) + "\n");
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"taken":0}');
    });
    return;
  }
  const socket = req.socket;
  const session = req.stream?.session;
  const holder = session ?? socket;
  const first = holder.__sweepSess === undefined;
  if (first) {
    holder.__sweepSess = ++sessionCount;
    const port = socket.remotePort;
    note(requestsFile, { kind: "conn", sess: holder.__sweepSess, h2: !!session, port, ...(tcpAt.get(port) ?? {}), at: tIn });
    tcpAt.delete(port);
  }
  const rec = { id: ++requestCount, m: req.method, p: url, sess: holder.__sweepSess, ...(first ? { first: true } : {}), tIn };
  res.on("finish", () => { rec.tOut = now(); rec.buf = (session?.socket ?? socket).bufferSize ?? 0; });
  res.on("close", () => { rec.tClose = now(); note(requestsFile, rec); });
  if (!["GET", "HEAD"].includes(req.method)) {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      rec.tBody = now();
      const body = Buffer.concat(chunks);
      if (!allowed(`${req.method} ${url}`, body.toString())) {
        appendFileSync(`${timingsFile}.blocked`, JSON.stringify({ at: Date.now(), m: req.method, p: url }) + "\n");
        rec.s = 403; rec.blocked = true;
        res.writeHead(403, { "content-type": "application/json", "x-sweep-rid": String(rec.id) });
        res.end(JSON.stringify({ error: `sweep guard: ${req.method} ${path} refused` }));
        return;
      }
      forward(req, res, url, body, rec);
    });
    return;
  }
  forward(req, res, url, null, rec);
});
server.on("connection", socket => {
  const port = socket.remotePort;
  tcpAt.set(port, { tcp: now() });
  socket.on("close", () => tcpAt.delete(port));
});
server.on("secureConnection", socket => {
  const entry = tcpAt.get(socket.remotePort);
  if (entry) entry.tls = now();
});
function forward(req, res, url, body, rec) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!k.startsWith(":") && !hop.has(k)) headers[k] = v;
  headers.host = "127.0.0.1:5184";
  if (body) headers["content-length"] = String(body.length);
  const laterSave = req.method === "POST" && url.split("?")[0] === "/api/later";
  if (laterSave) delete headers["accept-encoding"];
  const up = http.request({ socketPath, method: req.method, path: url, headers, agent }, answer => {
    rec.tFirst = now();
    rec.s = answer.statusCode;
    rec.bytes = 0;
    const out = { "x-sweep-rid": String(rec.id) };
    for (const [k, v] of Object.entries(answer.headers)) if (!hop.has(k)) out[k] = v;
    res.writeHead(answer.statusCode, out);
    const got = [];
    answer.on("data", c => { rec.bytes += c.length; if (laterSave) got.push(c); });
    answer.on("end", () => {
      rec.tLast = now();
      if (!laterSave) return;
      try { const id = JSON.parse(Buffer.concat(got).toString()).item?.id; if (id) ownLater.add(id); } catch { /* gzip or not JSON */ }
    });
    answer.pipe(res);
  });
  up.on("socket", socket => { if (!socket.__sweepUsed) { socket.__sweepUsed = true; rec.upNew = true; } });
  up.on("finish", () => { rec.tUp = now(); });
  up.on("error", error => { rec.err = String(error); if (!res.headersSent) res.writeHead(502); res.end(String(error)); });
  if (body) up.end(body);
  else req.pipe(up);
}
server.on("upgrade", (req, socket, head) => {
  const up = net.connect(socketPath, () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`, ...Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`), "", ""];
    up.write(lines.join("\r\n"));
    if (head?.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
});
server.listen(Number(listen), "127.0.0.1", () => console.log(`h2 ${listen} -> ${socketPath}`));
