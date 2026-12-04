/**
 * A test agent's network on Linux. A fenced command runs in a network namespace of its own (`fence.ts`, bwrap --unshare-net), where
 * `fence-bin/net-init` forwards two loopback ports to the two sockets of this file:
 * 1. the chat server's port, whose calls this proxy passes to the chat server with the header `x-pi-fence-agent: <agent>`, put on by this
 *    process alone, so the server reads each of them as that test agent's and never as the owner's (apps/chat server/fence-guard.ts);
 * 2. port 3128, an HTTP proxy (CONNECT and plain http) to public addresses on ports 80 and 443 only, so loopback services such as the
 *    Prime chat on :5182, the tailnet and the private networks are out of its reach.
 * Nothing else leaves the namespace: no ssh, no raw socket, no other loopback port.
 *
 * macOS has no network namespace, so there the two proxies listen on loopback TCP ports instead, the fenced command's PI_HOST_CHAT_URL and
 * HTTP(S)_PROXY name them, and its sandbox profile refuses every other outbound connection (fence.ts `sandboxProfile`).
 */
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { Readable } from "node:stream";
import { dirname, join } from "node:path";
import { agentKey, FENCE_AGENT_HEADER, fenceDir, type FenceNet, heldNet, holderArgv, PROXY_PORT } from "./fence.ts";
import { egressId, logEgress } from "./fence-log.ts";
import { boundOptions } from "./unit-bind.ts";

const SYSTEMD_RUN = "/usr/bin/systemd-run";

/** Ports the egress proxy opens. */
const EGRESS_PORTS = new Set([80, 443]);

/** Whether an address is loopback, private, link-local, the tailnet's CGNAT range, multicast or unspecified, which the proxy refuses. */
export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || a >= 224;
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith("::ffff:")) return privateAddress(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe8") || v6.startsWith("fe9") || v6.startsWith("fea")
    || v6.startsWith("feb") || v6.startsWith("ff");
}

/**
 * The hosts a test agent's driver closed to it (apps/chat `POST /api/agents {test: true, refuseHosts}`), in one form: an exact lowercase
 * host, or a suffix that starts with a dot. `*.convex.cloud` and `.convex.cloud` both read as `.convex.cloud`, which matches
 * a.b.convex.cloud and never convex.cloud itself. Undefined for a value that is not a list of host names.
 */
export function parseRefuseHosts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const hosts = value.map(entry => typeof entry === "string" ? entry.trim().toLowerCase().replace(/^\*\./, ".").replace(/\.$/, "") : "");
  return hosts.every(host => /^\.?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(host)) ? [...new Set(hosts)] : undefined;
}

/** Whether `host`, as the client named it, is one of `hosts` (`parseRefuseHosts`). */
export function refusedHost(hosts: readonly string[], host: string): boolean {
  const name = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return hosts.some(entry => entry.startsWith(".") ? name.endsWith(entry) : name === entry);
}

/** Each agent's closed hosts, which `fenceNet` sets on every call, so its proxies read the agent's list as it is now. */
const refuseLists = new Map<string, readonly string[]>();

/** Host names the egress proxy sends to a set address and port, past its public address check. Only a test sets one (fence-egress-log.test.ts). */
const routes = new Map<string, { address: string; port: number }>();
export const egressRoute = (host: string, to?: { address: string; port: number }): void => void (to ? routes.set(host, to) : routes.delete(host));

/**
 * Addresses a test adds as the box's own (fence-own-address.test.ts). The proxy reads the box's own from its interfaces at each request,
 * since a public one, such as 155.254.27.166 on us-metal02, reached the box itself through the proxy on 12-03 (p551).
 */
const addedOwn = new Set<string>();
export const ownAddressFor = (address: string, on = true): void => void (on ? addedOwn.add(address) : addedOwn.delete(address));
const plain = (address: string): string => address.toLowerCase().replace(/^::ffff:/, "").replace(/%.*$/, "");
function ownAddress(address: string): boolean {
  const name = plain(address);
  return addedOwn.has(name) || Object.values(networkInterfaces()).some(list => list?.some(entry => plain(entry.address) === name));
}
/** The reason a request to one of the box's own addresses gets, which ends its connection with no answer, as a closed host does. */
const OWN_ADDRESS = "own-address";

/** The public address `host` resolves to, or the reason the proxy refuses it. */
async function publicAddress(host: string, port: number): Promise<{ address: string; port?: number } | { refused: string }> {
  if (!EGRESS_PORTS.has(port)) return { refused: `port ${port} is closed to this agent; only 80 and 443 are open` };
  const name = host.replace(/^\[|\]$/g, "");
  const routed = routes.get(name);
  if (routed) return routed;
  const addresses = isIP(name) ? [{ address: name }] : await lookup(name, { all: true }).catch(() => []);
  if (!addresses.length) return { refused: `${host} does not resolve` };
  const bad = addresses.find(entry => privateAddress(entry.address));
  if (bad) return { refused: `${host} is ${bad.address}, a private or local address` };
  return addresses.some(entry => ownAddress(entry.address)) ? { refused: OWN_ADDRESS } : { address: addresses[0]!.address };
}

/** Starts `server` on a loopback TCP port of its own and answers the port. */
const listenTcp = (server: Server): Promise<number> =>
  new Promise((done, fail) => {
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.timeout = 0;
    server.unref();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port));
  });

const listen = (server: Server, path: string): Promise<string> =>
  new Promise((done, fail) => {
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) unlinkSync(path);
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.timeout = 0;
    server.unref();
    server.once("error", fail);
    server.listen(path, () => done(path));
  });

/** The chat proxy: each call goes to 127.0.0.1:`port` with the agent's header in place of any the caller sent. */
function chatProxy(agent: string, port: number): Server {
  const server = createServer((req, res) => {
    const headers = { ...req.headers, [FENCE_AGENT_HEADER]: agent };
    const upstream = httpRequest({ host: "127.0.0.1", port, method: req.method, path: req.url, headers }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", error => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`chat proxy: ${error.message}\n`);
    });
    req.pipe(upstream);
  });
  server.on("upgrade", (_req, socket: Socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
  return server;
}

const refuseSocket = (socket: Socket, why: string): void => {
  socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nrefused: ${why}\n`);
};

/**
 * The egress proxy of `agent`: CONNECT host:port and plain http requests, to public addresses on ports 80 and 443. Each request, refused
 * or not, puts an `end` line in the agent's egress log once it ends, and one that reaches the far side an `open` line before it, when the
 * tunnel connects or the answer's head comes (`fence-log.ts`).
 */
function egressProxy(agent: string): Server {
  const server = createServer(async (req: IncomingMessage, res) => {
    const start = new Date();
    const line = { agent, id: egressId(), kind: "http" as const, method: req.method, host: "", port: 0, bytesIn: 0, bytesOut: 0, reason: undefined as string | undefined, status: undefined as number | undefined };
    res.once("close", () => logEgress({ ...line, phase: "end", status: line.status ?? res.statusCode, start: start.toISOString(), ms: Date.now() - start.getTime() }));
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      line.reason = "a proxy request names a full http:// URL";
      res.writeHead(400).end(`refused: ${line.reason}\n`);
      return;
    }
    line.host = url.hostname;
    line.port = Number(url.port || 80);
    if (url.protocol !== "http:") {
      line.reason = "use CONNECT for https";
      res.writeHead(400).end(`refused: ${line.reason}\n`);
      return;
    }
    // A closed host ends the connection with no answer, as a host that cannot be reached does, and its line says why.
    if (refusedHost(refuseLists.get(agent) ?? [], url.hostname)) {
      Object.assign(line, { reason: "refused-host", status: 0 });
      res.socket?.destroy();
      return;
    }
    const target = await publicAddress(url.hostname, line.port);
    if ("refused" in target && target.refused === OWN_ADDRESS) {
      Object.assign(line, { reason: OWN_ADDRESS, status: 0 });
      res.socket?.destroy();
      return;
    }
    if ("refused" in target) {
      line.reason = target.refused;
      res.writeHead(403).end(`refused: ${target.refused}\n`);
      return;
    }
    const upstream = httpRequest({ host: target.address, port: target.port ?? line.port, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...req.headers, host: url.host } }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      logEgress({ ...line, phase: "open", status: res.statusCode, bytesIn: 0, bytesOut: 0, start: start.toISOString(), ms: Date.now() - start.getTime() });
      answer.on("data", (chunk: Buffer) => { line.bytesIn += chunk.length; });
      answer.pipe(res);
    });
    // A host it cannot connect to ends the connection with no answer, as a CONNECT to it does and a closed host does.
    upstream.on("error", error => {
      line.reason = error.message;
      line.status = 0;
      res.socket?.destroy();
    });
    // Counted from here, as a data listener puts the request in flowing mode and a chunk read before the pipe would be lost.
    req.on("data", (chunk: Buffer) => { line.bytesOut += chunk.length; });
    req.pipe(upstream);
  });
  server.on("connect", async (req: IncomingMessage, client: Socket, head: Buffer) => {
    const start = new Date();
    const at = (req.url ?? "").lastIndexOf(":");
    const host = at > 0 ? req.url!.slice(0, at) : "";
    const port = Number(at > 0 ? req.url!.slice(at + 1) : NaN);
    const id = egressId();
    const log = (status: number, bytesIn: number, bytesOut: number, reason?: string, phase: "open" | "end" = "end") => logEgress({
      agent, id, phase, kind: "connect", method: "CONNECT", host: host || (req.url ?? ""), port: Number.isInteger(port) ? port : 0, status, bytesIn,
      bytesOut, start: start.toISOString(), ms: Date.now() - start.getTime(), ...reason ? { reason } : {},
    });
    if (host && refusedHost(refuseLists.get(agent) ?? [], host)) {
      log(0, 0, 0, "refused-host");
      return client.destroy();
    }
    const target = host && Number.isInteger(port) ? await publicAddress(host, port) : { refused: `CONNECT names host:port, not ${req.url}` };
    if ("refused" in target && target.refused === OWN_ADDRESS) {
      log(0, 0, 0, OWN_ADDRESS);
      return client.destroy();
    }
    if ("refused" in target) {
      log(403, 0, 0, target.refused);
      return refuseSocket(client, target.refused);
    }
    let status = 502;
    let reason: string | undefined;
    const upstream = connect(target.port ?? port, target.address, () => {
      status = 200;
      // Its line now, since a client may keep the tunnel open for as long as it lives.
      log(200, 0, 0, undefined, "open");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.once("close", () => log(status, upstream.bytesRead, upstream.bytesWritten, reason));
    upstream.on("error", error => {
      reason = error.message;
      client.destroy();
    });
    client.on("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
  });
  return server;
}

const nets = new Map<string, Promise<FenceNet>>();

/**
 * The two sockets of `agent`'s network in this process, started on first use. `tag` keeps two processes that serve the same agent, pi-host
 * and the chat server's duty helpers, on sockets of their own, and `chatPort` keeps two runs of one test file apart: on 12-03 the second
 * run's sockets replaced the first's, and its agent's chat calls reached the other run's chat server. `refuseHosts` are the agent's closed
 * hosts (`parseRefuseHosts`).
 */
export function fenceNet(agent: string, chatPort: number, tag = "pi-host", platform = process.platform, refuseHosts: readonly string[] = [], dir?: string): Promise<FenceNet> {
  refuseLists.set(agent, refuseHosts);
  const key = `${agent}:${chatPort}:${tag}`;
  const folder = platform === "linux" ? dir : undefined;
  const held = (net: Promise<FenceNet>) => (folder === undefined ? net : net.then(async got => ({ ...got, ...await holdNet(agent, got, folder) })));
  const known = nets.get(key);
  if (known) return held(known);
  const base = join(fenceDir(), "net", agentKey(key));
  const started = platform === "linux"
    ? Promise.all([listen(chatProxy(agent, chatPort), `${base}.chat.sock`), listen(egressProxy(agent), `${base}.proxy.sock`)]).then(([chat, proxy]) => ({ chat, chatPort, proxy }))
    : Promise.all([listenTcp(chatProxy(agent, chatPort)), listenTcp(egressProxy(agent))])
      .then(([chat, proxy]) => ({ chat: `127.0.0.1:${chat}`, chatPort, proxy: `127.0.0.1:${proxy}`, tcp: { chat, proxy } }));
  nets.set(key, started);
  started.catch(() => nets.delete(key));
  return held(started);
}

const holding = new Map<string, Promise<{ held?: string }>>();

/**
 * The holder of `agent`'s one network namespace on Linux (fence.ts `FenceNet.held`), started when none lives: a bwrap in a user scope of
 * its own, so it outlives a pi-host restart as kernels do, that ends once `dir`, the agent's folder, is gone. Its scope and file names are
 * a hash alone. A holder that fails to start leaves each command in a network of its own, which host.log says.
 */
function holdNet(agent: string, net: FenceNet, dir: string): Promise<{ held?: string }> {
  const name = `net-${createHash("sha256").update(`${net.chat}\0${net.chatPort}\0${dir}`).digest("hex").slice(0, 12)}`;
  const file = join(fenceDir(), "net", `${name}.json`);
  // A folder not made yet gets its holder on a later call, as the holder ends once its folder is gone.
  if (heldNet(file) || !existsSync(dir)) return Promise.resolve(existsSync(dir) ? { held: file } : {});
  const known = holding.get(file);
  if (known) return known;
  const started = startHolder(net, dir, file, name).then(() => ({ held: file }), (error: unknown) => {
    process.stderr.write(`${new Date().toISOString()} pi-host fence-net: no network holder for ${agent}: ${error instanceof Error ? error.message : String(error)}\n`);
    return {};
  }).finally(() => holding.delete(file));
  holding.set(file, started);
  return started;
}

async function startHolder(net: FenceNet, dir: string, file: string, name: string): Promise<void> {
  const argv = holderArgv(net, dir, file);
  const [cmd, ...args] = existsSync(SYSTEMD_RUN) ? [SYSTEMD_RUN, "--user", "--scope", "--quiet", "--collect", ...boundOptions(), `--unit=${name}-${Date.now().toString(36)}`, ...argv] : argv;
  // No stderr pipe: the holder's processes would keep it open for good.
  const child = spawn(cmd!, args, { stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true });
  const ended = new Promise<string>(done => child.once("exit", (code, signal) => done(`${cmd} ended with ${signal ?? `code ${code}`}`)));
  const info = await text(child.stdio[3] as Readable);
  child.unref();
  const parsed = /"child-pid": (\d+)[\s\S]*"net-namespace": (\d+)/.exec(info);
  if (!parsed) throw new Error(`bwrap gave no pid: ${await Promise.race([ended, new Promise<string>(done => setTimeout(() => done("no pid in its info"), 2000))])}`);
  const holder = { pid: Number(parsed[1]), net: Number(parsed[2]), dir };
  // Ready once the proxy port listens in its namespace, so the first command that joins it finds both forwards.
  const until = Date.now() + 10_000;
  while (!listening(holder.pid, PROXY_PORT)) {
    if (Date.now() > until) throw new Error(`port ${PROXY_PORT} did not open in 10 s in pid ${holder.pid}`);
    await new Promise(done => setTimeout(done, 25));
  }
  const part = `${file}.${process.pid}`;
  writeFileSync(part, JSON.stringify(holder), { mode: 0o600 });
  renameSync(part, file);
}

/** Read to its end; bwrap closes its info fd once it wrote it. */
const text = (stream: Readable): Promise<string> =>
  new Promise(done => {
    let out = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => { out += chunk; });
    stream.once("close", () => done(out));
    stream.once("error", () => done(out));
  });

/** Whether a TCP socket listens on 127.0.0.1:`port` in the network namespace of `pid`. */
function listening(pid: number, port: number): boolean {
  try {
    const hex = port.toString(16).toUpperCase().padStart(4, "0");
    return readFileSync(`/proc/${pid}/net/tcp`, "utf8").split("\n").some(line => line.includes(`0100007F:${hex} `) && / 0A /.test(line));
  } catch {
    return false;
  }
}
