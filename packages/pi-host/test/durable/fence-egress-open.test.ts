/**
 * A test agent's egress proxy (fence-net.ts) logs a request when it reaches the far side, so a tunnel or a download the agent keeps open
 * shows in its egress log (fence-log.ts) while the agent lives. On 12-03 a kernel's requests.get("https://example.com/") kept its tunnel
 * alive, the proxy wrote its line only at the tunnel's close, and a driver that copied the log before the archive saw no call (p551).
 * The test speaks to the proxy's socket itself, as the fenced command's HTTP(S)_PROXY does, and routes its host names to a local server.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-egress-open.test.ts
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type ServerResponse, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { egressRoute, fenceNet } from "../../src/durable/fence-net.ts";
import { egressLogPath, egressLogsFlushed, type EgressLine } from "../../src/durable/fence-log.ts";

const TUNNEL = "kept-open.invalid";
const DOWNLOAD = "slow-download.invalid";
let home: string;
let server: Server;
/** The answers the local server holds open, which a test ends. */
const held: ServerResponse[] = [];
const was = process.env.HOME;

before(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-egress-open-")));
  process.env.HOME = home;
  // Each answer sends its head and a first chunk, then waits, as a long download does.
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("first chunk\n");
    held.push(res);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const to = { address: "127.0.0.1", port: (server.address() as AddressInfo).port };
  egressRoute(TUNNEL, to);
  egressRoute(DOWNLOAD, to);
});

after(() => {
  egressRoute(TUNNEL);
  egressRoute(DOWNLOAD);
  for (const res of held) res.destroy();
  server.close();
  process.env.HOME = was;
  rmSync(home, { recursive: true, force: true });
});

/** A socket to the agent's egress proxy, as its fenced command reaches it. */
async function proxySocket(agent: string): Promise<Socket> {
  const net = await fenceNet(agent, 9, "egress-open-test");
  const socket = net.tcp ? connect(net.tcp.proxy, "127.0.0.1") : connect(net.proxy);
  await new Promise<void>((done, fail) => socket.once("connect", done).once("error", fail));
  return socket;
}

/** Reads `socket` until its text so far matches `pattern`. */
function readUntil(socket: Socket, pattern: RegExp): Promise<string> {
  return new Promise((done, fail) => {
    let text = "";
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (pattern.test(text)) {
        socket.off("data", onData);
        done(text);
      }
    };
    socket.on("data", onData);
    socket.once("error", fail);
  });
}

const lines = async (agent: string): Promise<EgressLine[]> => {
  await egressLogsFlushed();
  const path = egressLogPath(agent);
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as EgressLine) : [];
};

/** Waits for the log to hold `count` lines, since a close reaches the proxy a moment after the socket's destroy. */
async function linesOnce(agent: string, count: number): Promise<EgressLine[]> {
  for (let tries = 0; ; tries++) {
    const got = await lines(agent);
    if (got.length >= count || tries > 100) return got;
    await new Promise(done => setTimeout(done, 20));
  }
}

test("a tunnel the agent keeps open is in its egress log from its start, and its end line joins it by id once it closes", async () => {
  const agent = "ag_egress-kept-open";
  const socket = await proxySocket(agent);
  socket.write(`CONNECT ${TUNNEL}:443 HTTP/1.1\r\nhost: ${TUNNEL}:443\r\n\r\n`);
  await readUntil(socket, /200 Connection Established\r\n\r\n/);
  socket.write(`GET / HTTP/1.1\r\nhost: ${TUNNEL}\r\n\r\n`);
  await readUntil(socket, /first chunk/);

  const open = await lines(agent);
  assert.equal(open.length, 1, `the open tunnel has its line: ${JSON.stringify(open)}`);
  const [first] = open;
  assert.deepEqual({ ...first, id: "", start: "", ms: 0 }, {
    agent, id: "", phase: "open", kind: "connect", method: "CONNECT", host: TUNNEL, port: 443, status: 200, bytesIn: 0, bytesOut: 0, start: "", ms: 0,
  });
  assert.match(first!.id, /^[0-9a-f]{12}$/);
  assert.ok(Date.parse(first!.start) > Date.now() - 60_000, first!.start);

  socket.destroy();
  const both = await linesOnce(agent, 2);
  assert.equal(both.length, 2, JSON.stringify(both));
  const end = both[1]!;
  assert.equal(end.phase, "end");
  assert.equal(end.id, first!.id);
  assert.equal(end.start, first!.start);
  assert.equal(end.status, 200);
  assert.ok(end.bytesIn > 0 && end.bytesOut > 0 && end.ms >= first!.ms, JSON.stringify(end));
});

test("a plain http download the agent keeps reading is in its egress log once its answer's head comes", async () => {
  const agent = "ag_egress-slow-download";
  const socket = await proxySocket(agent);
  socket.write(`GET http://${DOWNLOAD}/big HTTP/1.1\r\nhost: ${DOWNLOAD}\r\n\r\n`);
  await readUntil(socket, /first chunk/);

  const open = await lines(agent);
  assert.equal(open.length, 1, `the open download has its line: ${JSON.stringify(open)}`);
  assert.deepEqual({ ...open[0], id: "", start: "", ms: 0 }, {
    agent, id: "", phase: "open", kind: "http", method: "GET", host: DOWNLOAD, port: 80, status: 200, bytesIn: 0, bytesOut: 0, start: "", ms: 0,
  });

  socket.destroy();
  const both = await linesOnce(agent, 2);
  assert.equal(both.length, 2, JSON.stringify(both));
  assert.equal(both[1]!.phase, "end");
  assert.equal(both[1]!.id, open[0]!.id);
});
