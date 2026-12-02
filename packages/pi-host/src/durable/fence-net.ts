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
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect, isIP, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { FENCE_AGENT_HEADER, fenceDir, type FenceNet } from "./fence.ts";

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

/** The public address `host` resolves to, or the reason the proxy refuses it. */
async function publicAddress(host: string, port: number): Promise<{ address: string } | { refused: string }> {
  if (!EGRESS_PORTS.has(port)) return { refused: `port ${port} is closed to a test agent; only 80 and 443 are open` };
  const name = host.replace(/^\[|\]$/g, "");
  const addresses = isIP(name) ? [{ address: name }] : await lookup(name, { all: true }).catch(() => []);
  if (!addresses.length) return { refused: `${host} does not resolve` };
  const bad = addresses.find(entry => privateAddress(entry.address));
  return bad ? { refused: `${host} is ${bad.address}, a private or local address` } : { address: addresses[0]!.address };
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
  socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nrefused for a test agent: ${why}\n`);
};

/** The egress proxy: CONNECT host:port and plain http requests, to public addresses on ports 80 and 443. */
function egressProxy(): Server {
  const server = createServer(async (req: IncomingMessage, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("refused for a test agent: a proxy request names a full http:// URL\n");
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end("refused for a test agent: use CONNECT for https\n");
      return;
    }
    const port = Number(url.port || 80);
    const target = await publicAddress(url.hostname, port);
    if ("refused" in target) {
      res.writeHead(403).end(`refused for a test agent: ${target.refused}\n`);
      return;
    }
    const upstream = httpRequest({ host: target.address, port, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...req.headers, host: url.host } }, answer => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", error => {
      if (!res.headersSent) res.writeHead(502);
      res.end(`proxy: ${error.message}\n`);
    });
    req.pipe(upstream);
  });
  server.on("connect", async (req: IncomingMessage, client: Socket, head: Buffer) => {
    const at = (req.url ?? "").lastIndexOf(":");
    const host = at > 0 ? req.url!.slice(0, at) : "";
    const port = Number(at > 0 ? req.url!.slice(at + 1) : NaN);
    const target = host && Number.isInteger(port) ? await publicAddress(host, port) : { refused: `CONNECT names host:port, not ${req.url}` };
    if ("refused" in target) return refuseSocket(client, target.refused);
    const upstream = connect(port, target.address, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  return server;
}

const nets = new Map<string, Promise<FenceNet>>();

/**
 * The two sockets of `agent`'s network in this process, started on first use. `tag` keeps two processes that serve the same agent, pi-host
 * and the chat server's duty helpers, on sockets of their own.
 */
export function fenceNet(agent: string, chatPort: number, tag = "pi-host", platform = process.platform): Promise<FenceNet> {
  const key = `${agent}:${chatPort}:${tag}`;
  const known = nets.get(key);
  if (known) return known;
  const base = join(fenceDir(), "net", `${agent.replace(/[^\w.-]/g, "_")}.${tag}`);
  const started = platform === "linux"
    ? Promise.all([listen(chatProxy(agent, chatPort), `${base}.chat.sock`), listen(egressProxy(), `${base}.proxy.sock`)]).then(([chat, proxy]) => ({ chat, chatPort, proxy }))
    : Promise.all([listenTcp(chatProxy(agent, chatPort)), listenTcp(egressProxy())])
      .then(([chat, proxy]) => ({ chat: `127.0.0.1:${chat}`, chatPort, proxy: `127.0.0.1:${proxy}`, tcp: { chat, proxy } }));
  nets.set(key, started);
  started.catch(() => nets.delete(key));
  return started;
}
