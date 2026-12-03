#!/usr/bin/env node
// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../utils/http1-fetch/http1-fetch.mjs";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, readFileSync, realpathSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { hostStats, poolReading, usableRaw } from "./host-stats.ts";
import { DEFLATE_HEADER, deflateStream } from "./deflate.ts";
import { cutFirstMessages, FIRST_CHARS_HEADER } from "./first-chars.ts";
import { DELTA_HEADER, encodeLineDeltas } from "./line-delta.ts";
import { startGroupPush } from "./metrics-push.ts";
import { firstPromptTunnel } from "./first-prompt.mjs";
import { ownerTurnLines, piPoolLead, piPoolOwnerTurn, piPoolSet, SESSION } from "./owner-turn.mjs";
import { SLIM_HEADER, slimSnapshots } from "./slim-snapshot.mjs";

const VERSION = 8;
const UPGRADE = "prime-daemon";

const expand = path => path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

/** pi-history's socket as packages/pi-history/src/client.ts finds it: $XDG_RUNTIME_DIR/pi-history on Linux, ~/.local/state/pi-history on macOS. */
const historySocket = () => process.platform === "linux"
  ? join(process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`, "pi-history", "history.sock")
  : join(homedir(), ".local", "state", "pi-history", "history.sock");

/** Reads relay.json: { listen, port, daemonSocket, roots, tokenFile, historySocket? }. */
export function loadConfig(file) {
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const config = {
    listen: String(raw.listen), port: Number(raw.port), daemonSocket: expand(String(raw.daemonSocket)),
    roots: (raw.roots ?? ["~/.prime/agent/sessions", "~/.prime/agent/session-artifacts", "~/.prime/agent/logs", "~/.prime/agent/browser-chat/prompts", "~/.prime/agent/update-restarts"]).map(root => expand(String(root))),
    token: readFileSync(expand(String(raw.tokenFile)), "utf8").trim(),
    historySocket: raw.historySocket ? expand(String(raw.historySocket)) : historySocket(),
  };
  if (!config.listen || !Number.isInteger(config.port) || !isAbsolute(config.daemonSocket) || config.token.length < 32) throw new Error(`${file}: needs listen, port, an absolute daemonSocket and a tokenFile with at least 32 characters`);
  return config;
}

const digest = text => createHash("sha256").update(text).digest();

function authorized(request, token) {
  const header = request.headers.authorization ?? "";
  return header.startsWith("Bearer ") && timingSafeEqual(digest(header.slice(7).trim()), digest(token));
}

function daemonAnswers(socketPath) {
  return new Promise(resolve => {
    const socket = createConnection(socketPath);
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(1500, () => done(false));
    socket.once("data", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * The real path of `path` when it lies inside one of the roots, else null. A `~/` path is this box's home, so another box reads a folder such
 * as `~/.prime/agent/update-restarts` without knowing this box's user (d7's `hostUpdateSpans`).
 */
async function allowed(asked, roots) {
  const path = expand(asked);
  if (!isAbsolute(path)) return null;
  let real;
  try { real = await realpath(path); } catch { return undefined; }
  for (const root of roots) {
    let base;
    try { base = await realpath(root); } catch { continue; }
    if (real === base || real.startsWith(base + sep)) return real;
  }
  return null;
}

async function serveFile(request, response, url, roots) {
  const real = await allowed(url.searchParams.get("path") ?? "", roots);
  if (real === undefined) return send(response, 404, { error: "no such file" });
  if (real === null) return send(response, 403, { error: "path is outside the relay roots" });
  const info = await stat(real);
  if (info.isDirectory()) {
    const entries = await Promise.all((await readdir(real, { withFileTypes: true })).map(async entry => {
      const child = await stat(join(real, entry.name)).catch(() => null);
      return { name: entry.name, type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other", size: child?.size ?? 0, mtimeMs: child?.mtimeMs ?? 0 };
    }));
    return send(response, 200, { entries });
  }
  const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? "");
  const start = range ? Number(range[1]) : 0;
  const headers = { "Last-Modified": info.mtime.toUTCString(), "X-File-Size": String(info.size), "Accept-Ranges": "bytes", "Content-Type": "application/octet-stream" };
  if (start > info.size) { response.writeHead(416, { ...headers, "Content-Range": `bytes */${info.size}` }); return response.end(); }
  const status = range ? 206 : 200;
  response.writeHead(status, { ...headers, "Content-Length": String(info.size - start), ...(range ? { "Content-Range": `bytes ${start}-${Math.max(start, info.size - 1)}/${info.size}` } : {}) });
  if (request.method === "HEAD" || start === info.size) return response.end();
  createReadStream(real, { start, end: info.size - 1 }).pipe(response);
}

/** sieun-pi's worker footprint helper, installed beside the relay (install.mjs), so the chat service on another box can measure this box's workers. */
const FOOTPRINT_HELPER = join(dirname(fileURLToPath(import.meta.url)), "worker-footprint.py");
/** Worker pids are small integers; a body past this is no pid list. */
const WATCH_BODY_BYTES = 64 * 1024;

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; if (body.length > limit) { reject(new Error("body too large")); request.destroy(); } });
    request.once("end", () => resolve(body));
    request.once("error", reject);
  });
}

/** The footprint helper's answer for `pids`, as the chat service's own watch runs it (src/mac-usable-watch.ts runHelper). */
function footprints(pids) {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/python3", ["-B", FOOTPRINT_HELPER], { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(code === null ? `footprint helper was killed by ${signal}` : `footprint helper exited ${code}`));
      try { resolve(JSON.parse(out)); } catch (error) { reject(error); }
    });
    child.stdin.end(pids.join("\n") + "\n");
  });
}

/**
 * POST /v1/watch: the body lists worker pids, one per line; the answer is this box's usability reading and those workers' footprints. A failed
 * helper leaves `footprints` null with its error and keeps the reading: from 10:45Z on 10-18, at load 440 on the Mac, the helper passed its 30 s
 * kill in every read, and each 500 lost the Mac's reading with it.
 */
async function serveWatch(request, response, readUsable) {
  const pids = (await readBody(request, WATCH_BODY_BYTES)).split("\n").map(line => line.trim()).filter(line => /^\d+$/.test(line)).map(Number);
  const [usable, measured] = await Promise.all([readUsable(), footprints(pids).then(value => ({ footprints: value }),
    error => ({ footprints: null, footprintsError: error instanceof Error ? error.message : String(error) }))]);
  send(response, 200, { usable, ...measured });
}

/**
 * POST /v1/lead: the body lists session ids, one per line, and this box's turn queue starts their queued runs first (`pi-pool lead`); an empty
 * body clears the list. The chat service on another box sends the chats that run here, since this box's pi-pool gets no list of its own.
 */
async function serveLead(request, response, lead) {
  const sessions = (await readBody(request, WATCH_BODY_BYTES)).split("\n").map(line => line.trim()).filter(Boolean);
  const bad = sessions.find(session => !SESSION.test(session));
  if (bad !== undefined) return send(response, 400, { error: `not a session id: ${bad.slice(0, 40)}` });
  await lead(sessions);
  send(response, 200, { lead: sessions });
}

/**
 * The turn queue settings another box may write here, each with its whole-number range: the switch takes 0 or 1, and the two limits 1 to 999,
 * the chat's own input bounds (LIMIT_MAX in legacy/prime/user-history/src/chat-agent-queue.ts).
 */
const POOL_KEYS = { agent_queue_on: [0, 1], working_max: [1, 999], tree_working_max: [1, 999] };

/**
 * POST /v1/pool: the body is `{"key": ..., "value": ...}`, this box's `pi-pool set <key> <value>` writes it, and the answer is the box's fresh
 * pool reading, as GET /v1/host gives it. Settings > Hosts on the chat service on another box sends it, so each box's queue limits change from
 * the chat the owner has open. A key outside POOL_KEYS or a value outside its range gets 400 and never reaches pi-pool.
 */
async function servePool(request, response, setPool, readPool) {
  let body;
  try { body = JSON.parse(await readBody(request, WATCH_BODY_BYTES)); } catch { return send(response, 400, { error: "send a JSON body with key and value" }); }
  const { key, value } = typeof body === "object" && body !== null ? body : {};
  const range = typeof key === "string" && Object.hasOwn(POOL_KEYS, key) ? POOL_KEYS[key] : null;
  if (!range) return send(response, 400, { error: `key must be one of ${Object.keys(POOL_KEYS).join(", ")}` });
  if (!Number.isInteger(value) || value < range[0] || value > range[1]) return send(response, 400, { error: `${key} takes a whole number from ${range[0]} to ${range[1]}` });
  await setPool(key, value);
  send(response, 200, { pool: await readPool() });
}

/** `/v1/history/<route>` goes to this box's pi-history socket as `/v1/<route>`, query and answer unchanged, so another box's search reaches this index. */
function serveHistory(request, response, url, socketPath) {
  const upstream = httpRequest({ socketPath, method: request.method, path: `/v1/${url.pathname.slice("/v1/history/".length)}${url.search}` }, answer => {
    response.writeHead(answer.statusCode ?? 502, { "Content-Type": answer.headers["content-type"] ?? "application/json" });
    answer.pipe(response);
  });
  upstream.on("error", error => {
    if (!response.headersSent) send(response, 503, { error: `pi-history does not answer on ${socketPath}: ${error.message}` });
    else response.destroy();
  });
  request.pipe(upstream);
}

function send(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

/** How many minute readings `usableRing` keeps: four 30-minute d7 windows. */
const RING_MINUTES = 120;

/**
 * This box's own usability readings, one per `take`, the last `keep` of them. The relay takes one at the middle of each minute on macOS
 * (`everyMinuteMiddle`), and the chat service on another box asks GET /v1/usable/recent for the minutes its relay reads did not reach. From
 * 05:31Z to 05:44Z on 12-03 the Mac answered over Tailscale's hkg DERP relay at 0.2 to 4.6 s ping, 4 relay reads passed the 35 s abort or
 * failed to connect, and d7 counted those minutes unknown while the Mac's pressure feed was fresh.
 */
export function usableRing(read, keep = RING_MINUTES, now = Date.now) {
  const samples = [];
  return {
    take: async () => {
      const at = now();
      const usable = await read(at).catch(() => null);
      if (usable === null) return;
      samples.push({ at, usable });
      if (samples.length > keep) samples.splice(0, samples.length - keep);
    },
    since: from => samples.filter(sample => sample.at >= from),
  };
}

/** Runs `run` at hh:mm:30 of each minute, the phase the chat service's watch samples at (mac-usable-watch.ts `nextSampleAt`). */
function everyMinuteMiddle(run) {
  const arm = () => {
    const now = Date.now();
    setTimeout(() => { void Promise.resolve(run()).finally(arm); }, Math.floor((now - 30_000) / 60_000) * 60_000 + 90_000 - now).unref();
  };
  arm();
}

/**
 * The relay: checks the bearer token, tunnels `GET /v1/daemon` upgrades to the daemon socket (byte for byte, unless the client asks for slim
 * snapshots, `slimSnapshots`, or message update deltas, `encodeLineDeltas`, with a prompt's `ownerTurn` marked first, `ownerTurnLines`, and with a
 * create's `relayFirstPrompt` sent as soon as the create answers, `firstPromptTunnel`),
 * serves reads under the roots and the box's CPU, memory and turn queue, and writes the turn queue's lead list and settings. `markOwnerTurn`,
 * `lead`, `setPool` and `readPool` stand in for this box's pi-pool in tests, and `readUsable` for this box's usable reading, whose Linux rig
 * read walks every /proc pid and took 12 to 38 s per test at load 580 on us-metal02 on 12-03. `recent` gives the box's own minute readings
 * since a time (`usableRing`), none where no ring runs.
 */
export function createRelay(config, log = () => {}, { markOwnerTurn = piPoolOwnerTurn, lead = piPoolLead, setPool = piPoolSet, readPool = poolReading,
  readUsable = usableRaw, recent = () => [] } = {}) {
  const server = createServer(async (request, response) => {
    try {
      if (!authorized(request, config.token)) return send(response, 401, { error: "unauthorized" });
      const url = new URL(request.url ?? "/", "http://relay");
      if (request.method === "GET" && url.pathname === "/v1/health") return send(response, 200, { ok: true, daemon: await daemonAnswers(config.daemonSocket) ? "answering" : "down", version: VERSION });
      if (request.method === "GET" && url.pathname === "/v1/host") return send(response, 200, await hostStats(readPool));
      if (request.method === "GET" && url.pathname === "/v1/usable") return send(response, 200, await readUsable());
      if (request.method === "GET" && url.pathname === "/v1/usable/recent") {
        const since = Number(url.searchParams.get("since"));
        return Number.isFinite(since) ? send(response, 200, { samples: recent(since) }) : send(response, 400, { error: "since must be a time in ms" });
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/v1/file") return await serveFile(request, response, url, config.roots);
      if (request.method === "POST" && url.pathname === "/v1/watch") return await serveWatch(request, response, readUsable);
      if (request.method === "POST" && url.pathname === "/v1/lead") return await serveLead(request, response, lead);
      if (request.method === "POST" && url.pathname === "/v1/pool") return await servePool(request, response, setPool, readPool);
      if (url.pathname.startsWith("/v1/history/")) return serveHistory(request, response, url, config.historySocket ?? historySocket());
      send(response, 404, { error: "unknown route" });
    } catch (error) {
      if (!response.headersSent) send(response, 500, { error: error instanceof Error ? error.message : String(error) });
      else response.destroy();
    }
  });
  server.on("upgrade", (request, socket, head) => {
    const refuse = status => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    if (!authorized(request, config.token)) return refuse("401 Unauthorized");
    if (new URL(request.url ?? "/", "http://relay").pathname !== "/v1/daemon" || String(request.headers.upgrade).toLowerCase() !== UPGRADE) return refuse("404 Not Found");
    const daemon = createConnection(config.daemonSocket);
    let opened = false;
    daemon.once("connect", () => {
      opened = true;
      const slim = request.headers[SLIM_HEADER] === "images";
      const deltas = request.headers[DELTA_HEADER] === "1";
      const deflate = request.headers[DEFLATE_HEADER] === "1";
      const firstChars = /^[1-9]\d{0,6}$/.test(String(request.headers[FIRST_CHARS_HEADER] ?? "")) ? Number(request.headers[FIRST_CHARS_HEADER]) : 0;
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${UPGRADE}\r\n${deflate ? `${DEFLATE_HEADER}: 1\r\n` : ""}\r\n`);
      if (head.length) daemon.write(head);
      const firstPrompt = firstPromptTunnel(log);
      socket.pipe(firstPrompt.outbound).pipe(ownerTurnLines(markOwnerTurn, log)).pipe(daemon);
      // The daemon's bytes are read as they come and wait here for the box, never in the daemon's socket. When its socket backs up, the
      // supervisor drops a session's events and sends the whole snapshot again, and over the Mac link each resent snapshot backed it up anew.
      const stages = [firstPrompt.inbound, ...(firstChars ? [cutFirstMessages(firstChars)] : []), ...(slim ? [slimSnapshots()] : []), ...(deltas ? [encodeLineDeltas()] : []), ...(deflate ? [deflateStream()] : [])];
      for (let at = 1; at < stages.length; at++) stages[at - 1].pipe(stages[at]);
      const last = stages.at(-1);
      last.on("data", chunk => { socket.write(chunk); });
      last.on("end", () => socket.end());
      const first = stages[0];
      daemon.on("data", chunk => { first.write(chunk); });
      daemon.on("end", () => first.end());
      log(`tunnel open from ${socket.remoteAddress}${slim ? ", snapshots without older images" : ""}${deltas ? ", message updates as deltas" : ""}${firstChars ? `, first messages cut to ${firstChars} characters` : ""}${deflate ? ", deflated" : ""}`);
    });
    daemon.once("error", error => { if (opened) socket.destroy(); else refuse("502 Bad Gateway"); log(`daemon socket: ${error.message}`); });
    socket.once("error", () => daemon.destroy());
    // A daemon that closed cleanly ended the stages above, and the box still gets the bytes waiting here.
    daemon.once("close", hadError => { if (hadError) socket.destroy(); });
    socket.once("close", () => daemon.destroy());
  });
  // A box's chat service keeps its file reads on open connections (src/hosts.ts agentFor); Node's 5 s default closed them between bursts.
  server.keepAliveTimeout = 10 * 60_000;
  return server;
}

/** One `list` over the daemon socket: true when a session is in a turn, a tool call or a compaction; null when the daemon did not answer. */
export function daemonWorking(socketPath, timeoutMs = 10_000) {
  return new Promise(resolve => {
    const socket = createConnection(socketPath);
    let buffer = "";
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.once("error", () => done(null));
    socket.on("data", chunk => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.type === "daemon_hello") {
          const protocol = message.protocol;
          socket.write(`${JSON.stringify({ type: "command", id: "awake", protocol, clientId: "prime-relay", command: { id: "awake", type: "list" } })}\n`);
        } else if (message.id === "awake") {
          const rows = message.success && Array.isArray(message.data?.sessions) ? message.data.sessions : null;
          done(rows && rows.some(row => row.activity === "working" || row.isStreaming || row.isRunningTools || row.isCompacting));
        }
      }
    });
  });
}

/** The Mac may idle-sleep again once no session has worked for this long; the chat service's own hold (chat-awake.ts) uses the same 2 min. */
const AWAKE_RELEASE_MS = 2 * 60_000;
const AWAKE_POLL_MS = 30_000;

/**
 * On macOS, `caffeinate -i -s -w <relay pid>` runs while `working()` says the box has work in a turn and until AWAKE_RELEASE_MS after the last,
 * so a turn on this Mac never idle-sleeps when the chat service runs on another box. `-s` also holds the Mac on AC power in dark wake when the
 * lid closes (pmset -g log on the owner's Mac, 10-26 to 10-30: each 'Clamshell Sleep' under a `caffeinate -s` stayed in DarkWake while on AC
 * and slept only on battery). `-w` ends caffeinate with the relay, so a crashed relay leaves no hold behind. `working` defaults to the Prime
 * daemon's `list`; the agent relay passes pi-host's durable threads (agents/awake.ts). `check()` runs one reading now, after the ones before.
 */
export function holdAwake(socketPath, log, options = {}) {
  if ((options.platform ?? process.platform) !== "darwin") return { check: async () => {}, stop: () => {} };
  const working = options.working ?? (() => daemonWorking(socketPath));
  const start = options.spawn ?? spawn;
  let hold = null;
  let lastWorkAt = null;
  let stopped = false;
  const once = async () => {
    const busy = await working();
    const now = Date.now();
    if (busy) lastWorkAt = now;
    if (stopped) return;
    if (busy && !hold) {
      hold = start("caffeinate", ["-i", "-s", "-w", String(process.pid)], { stdio: "ignore" });
      const child = hold;
      child.once("exit", () => { if (hold === child) hold = null; });
      child.once("error", error => log(`awake: caffeinate: ${error.message}`));
      log("awake: work is running; holding sleep off");
    } else if (!busy && hold && (lastWorkAt === null || now - lastWorkAt >= AWAKE_RELEASE_MS)) {
      hold.kill();
      hold = null;
      log("awake: nothing has worked for 2 min; sleep allowed again");
    }
  };
  let queue = Promise.resolve();
  const check = () => (queue = queue.then(once).catch(error => log(`awake: ${error instanceof Error ? error.message : String(error)}`)));
  void check();
  const timer = setInterval(() => { void check(); }, AWAKE_POLL_MS);
  return { check, stop: () => { stopped = true; clearInterval(timer); hold?.kill(); hold = null; } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const file = expand(process.argv[2] ?? "~/.config/prime-relay/relay.json");
  const config = loadConfig(file);
  const log = line => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  // Only macOS keeps a ring: the Mac's reading is a file read and one pmset call, while a Linux reading walks every /proc pid.
  const ring = process.platform === "darwin" ? usableRing(usableRaw) : null;
  if (ring) everyMinuteMiddle(ring.take);
  createRelay(config, log, ring ? { recent: ring.since } : {}).listen(config.port, config.listen, () => log(`prime-relay ${VERSION} on ${config.listen}:${config.port} for ${config.daemonSocket}`));
  holdAwake(config.daemonSocket, log);
  startGroupPush(log);
}
