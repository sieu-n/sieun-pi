/**
 * The owner's way in to apps/chat: https://<box>.ts.net:5184 on the box's own tailnet addresses, passed to 127.0.0.1:5184, in place of
 * `tailscale serve --https=5184`. tailscale serve ends his TCP connections in tailscaled's user-space stack, which starts each answer
 * after a few seconds of quiet with a small window again. On 12-02 his Mac's first GET of an 11.7 KB answer after 10 s of quiet took
 * 461 ms there, two round trips of 228 ms, and 241 ms through a kernel socket on a spare port (~/work/d2-tailnet-rtt/summary.md).
 * This front listens on kernel sockets, where the box's net.ipv4.tcp_slow_start_after_idle=0 keeps the window.
 *
 * It answers as tailscale serve did: the certificate tailscaled keeps for the box's name, HTTP/2 with HTTP/1.1 for live sockets, and
 * Tailscale-User-Login, Tailscale-User-Name and X-Forwarded-For on each call from tailscaled's whois of the caller, after it dropped
 * every such header the client sent (request-log.ts `viaOf` and http.ts `oneShot` read them). The server's hand-overs see it as they
 * saw tailscale serve: kept connections to 127.0.0.1:5184, each closed after 60 s idle, below the server's 100 s keepAliveTimeout, and
 * a GET that a closing kept connection drops is sent once more on a new one.
 *
 * Runs as the Komodo service tailnet-front (auto-sns-agent apps/infra/box/compose.sieun-pi.yml).
 * Usage: node scripts/tailnet-front.mjs [port, 5184] [upstream port, 5184]
 * Back to tailscale serve: `docker stop box-sieun-pi-tailnet-front-1 && tailscale serve --bg --https=5184 http://127.0.0.1:5184`.
 */
import { Agent, request } from "node:http";
import { createSecureServer } from "node:http2";
import { connect, createServer } from "node:net";
import { createSecureContext } from "node:tls";

const hopHeaders = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "http2-settings"]);
/** Headers only this front sets; a client's own would let any caller name itself the owner. */
const ours = key => key.startsWith("tailscale-") || key.startsWith("x-forwarded-");

/** The headers that name the caller: its tailnet address, and its login and name when tailscaled's whois knew it. */
export const callerHeaders = (ip, who) => {
  const headers = { "x-forwarded-for": ip, "x-forwarded-proto": "https" };
  if (who?.LoginName) headers["tailscale-user-login"] = who.LoginName;
  if (who?.DisplayName && /^[\x20-\x7e]+$/.test(who.DisplayName)) headers["tailscale-user-name"] = who.DisplayName;
  return headers;
};

/** A call's headers for 127.0.0.1: the client's own, less HTTP/2 pseudo headers, hop-by-hop headers and the caller headers. */
export const callHeaders = (headers, caller) => {
  const host = headers[":authority"] ?? headers.host;
  const own = Object.entries(headers).filter(([key]) => !key.startsWith(":") && !hopHeaders.has(key.toLowerCase()) && !ours(key.toLowerCase()));
  return { ...Object.fromEntries(own), host, ...caller, "x-forwarded-host": host };
};

/** An answer's headers for the client; HTTP/2 refuses connection-level headers such as the hand-over's `Connection: close`. */
export const answerHeaders = (headers, http2) => http2 ? Object.fromEntries(Object.entries(headers).filter(([key]) => !hopHeaders.has(key))) : headers;

/** A live socket's upgrade request as it goes to 127.0.0.1, with the client's raw headers less the caller headers. */
export const upgradeHead = (method, url, rawHeaders, caller) => {
  const lines = [`${method} ${url} HTTP/1.1`];
  for (let i = 0; i < rawHeaders.length; i += 2) if (!ours(rawHeaders[i].toLowerCase())) lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  for (const [key, value] of Object.entries(caller)) lines.push(`${key}: ${value}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
};

/**
 * The kernel listeners' options. Without `noDelay` a TLS socket's small writes wait for the ACK of the one before (Nagle): on 12-02 a
 * fresh HTTP/1.1 connection from his MacBook Air got its first answer byte two round trips after TLS, 384 ms p50 over 8 paired rounds, and
 * 208 ms with it. Each live socket's upgrade goes over HTTP/1.1 (~/work/d2-page-load/summary.md).
 */
export const LISTEN_OPTIONS = { noDelay: true };

const localapi = path => new Promise((resolve, reject) => {
  const req = request({ socketPath: "/var/run/tailscale/tailscaled.sock", path, headers: { host: "local-tailscaled.sock" } }, res => {
    const parts = [];
    res.on("data", part => parts.push(part));
    res.on("end", () => res.statusCode === 200 ? resolve(Buffer.concat(parts).toString()) : reject(new Error(`tailscaled ${path}: ${res.statusCode}`)));
  });
  req.on("error", reject);
  req.end();
});

const main = async (port, upstreamPort) => {
  const upstream = { host: "127.0.0.1", port: Number(upstreamPort) };
  const agent = new Agent({ keepAlive: true, timeout: 60_000 });
  const self = JSON.parse(await localapi("/localapi/v0/status")).Self;
  const name = self.DNSName.replace(/\.$/, "");
  const loadCert = async () => {
    const pair = await localapi(`/localapi/v0/cert/${name}?type=pair`);
    return createSecureContext({ key: pair, cert: pair });
  };
  let cert = await loadCert();
  // tailscaled renews the certificate itself 30 days before it ends; a read twice a day picks up the new one.
  setInterval(() => loadCert().then(next => { cert = next; }, error => console.error(error.message)), 12 * 3600_000).unref();

  const people = new Map();
  const caller = async socket => {
    const ip = socket.remoteAddress.replace(/^::ffff:/, "");
    let kept = people.get(ip);
    if (!kept || kept.until < Date.now()) {
      const addr = ip.includes(":") ? `[${ip}]:${socket.remotePort}` : `${ip}:${socket.remotePort}`;
      const who = await localapi(`/localapi/v0/whois?addr=${encodeURIComponent(addr)}`).then(text => JSON.parse(text).UserProfile, () => null);
      kept = { who, until: Date.now() + 300_000 };
      people.set(ip, kept);
    }
    return callerHeaders(ip, kept.who);
  };

  const pass = (req, res, headers, again) => {
    const up = request({ ...upstream, agent, method: req.method, path: req.url, headers }, answer => {
      res.writeHead(answer.statusCode, answerHeaders(answer.headers, req.httpVersionMajor === 2));
      answer.pipe(res);
    });
    up.on("error", error => {
      if (again && up.reusedSocket && !res.headersSent) return void pass(req, res, headers, false).end();
      console.error(`${req.method} ${req.url}: ${error.code ?? error.message}`);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on("close", () => { if (!res.writableFinished) up.destroy(); });
    return up;
  };

  const server = createSecureServer({ allowHTTP1: true, SNICallback: (_servername, done) => done(null, cert) }, async (req, res) => {
    const headers = callHeaders(req.headers, await caller(req.socket));
    const bodiless = req.method === "GET" || req.method === "HEAD";
    const up = pass(req, res, headers, bodiless);
    if (bodiless) up.end();
    else req.pipe(up);
  });

  // Node closes an idle HTTP/1.1 connection after 5 s by default, and on 12-02 his Mac's probe lost its kept connection at its first 10 s
  // pause. tailscale serve kept idle connections open, so this does too; HTTP/2 sessions have no idle limit.
  server.keepAliveTimeout = 0;

  server.on("upgrade", async (req, socket, head) => {
    const extra = await caller(socket);
    const up = connect(upstream, () => {
      up.write(upgradeHead(req.method, req.url, req.rawHeaders, extra));
      if (head.length) up.write(head);
      up.pipe(socket).pipe(up);
    });
    const end = () => { up.destroy(); socket.destroy(); };
    for (const side of [up, socket]) { side.on("error", end); side.on("close", end); }
  });

  // One kernel listener per tailnet address, as tailscale serve had, since MagicDNS can give the name an IPv6 address too. Each passes
  // its connections to the one TLS server. While `tailscale serve --https=<port>` holds the port, or tailscaled has not put the address
  // up yet at boot, the bind fails and is tried again each second, so the switch from tailscale serve is its one `off` command.
  const listen = host => {
    const listener = createServer(LISTEN_OPTIONS, socket => server.emit("connection", socket));
    listener.once("error", error => {
      if (error.code !== "EADDRINUSE" && error.code !== "EADDRNOTAVAIL") throw error;
      setTimeout(() => listen(host), 1000);
    });
    listener.listen({ port: Number(port), host }, () => console.log(`tailnet front https://${name}:${port} on ${host}, to 127.0.0.1:${upstreamPort}`));
  };
  for (const host of self.TailscaleIPs) listen(host);
};

if (import.meta.main) await main(process.argv[2] ?? "5184", process.argv[3] ?? "5184");
