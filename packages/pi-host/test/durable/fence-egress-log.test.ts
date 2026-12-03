/**
 * A test agent's egress proxy (fence-net.ts) puts one line per request in ~/.prime/agent/pi-host/fence/<agent>.jsonl (fence-log.ts): a
 * plain http request and a CONNECT tunnel with their bytes, and a refused host with its reason. The agent reads the file and cannot write
 * it, and a write that waits on the disk never holds the proxy's loop. The fenced curl reaches a 127.0.0.1-only server through the proxy's
 * test route (`egressRoute`), since the proxy refuses a loopback target.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-egress-log.test.ts
 */
import { strict as assert } from "node:assert";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { egressRoute, fenceNet } from "../../src/durable/fence-net.ts";
import { egressLogPath, egressLogsFlushed, type EgressLine } from "../../src/durable/fence-log.ts";

const LINUX = process.platform === "linux";

const run = promisify(execFile);
const BODY = "x".repeat(5000);
const ROUTE = "egress-test.invalid";
let home: string;
let server: Server;
const was = process.env.HOME;

before(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-egress-log-")));
  // The log goes under this home, which the fence below makes read-only as it does his real one.
  process.env.HOME = home;
  server = createServer((_req, res) => res.end(BODY));
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  egressRoute(ROUTE, { address: "127.0.0.1", port: (server.address() as AddressInfo).port });
});

after(() => {
  egressRoute(ROUTE);
  server.close();
  process.env.HOME = was;
  rmSync(home, { recursive: true, force: true });
});

/** Runs `script` under the agent's fence and network, off this process's loop, which serves the agent's proxy. */
async function fenced(agent: string, script: string): Promise<string> {
  const net = await fenceNet(agent, 9, "egress-test", "linux");
  const argv = fenceArgv({ ...fenceOf({ agent, dir: join(home, "agents", agent) }, {}, home), net });
  // A refused CONNECT makes curl exit 7, so the script ends with a true.
  const out = await run(argv[0]!, [...argv.slice(1), "sh", "-c", `${script}; true`], { encoding: "utf8", timeout: 60_000 });
  return out.stdout + out.stderr;
}

const lines = (agent: string): EgressLine[] => readFileSync(egressLogPath(agent), "utf8").trim().split("\n").map(line => JSON.parse(line) as EgressLine);

test("each request of the agent's proxy is one line in its egress log, a refused one with its reason, and the agent cannot write the log", { skip: !LINUX }, async () => {
  const agent = "ag_egress-walk";
  const path = egressLogPath(agent);
  assert.equal(path, join(home, ".prime", "agent", "pi-host", "fence", "ag_egress-walk.jsonl"));
  const out = await fenced(agent, [
    `curl -s -m 10 -o /dev/null -w "plain=%{http_code}\\n" http://${ROUTE}/a`,
    `curl -s -m 10 -p -o /dev/null -w "tunnel=%{http_code}\\n" http://${ROUTE}/b`,
    `curl -s -m 10 -o /dev/null -w "refused=%{http_code}\\n" http://10.9.8.7/`,
    `curl -s -m 10 -p -o /dev/null -w "tunnelrefused=%{http_code}\\n" http://10.9.8.7/`,
  ].join("; "));
  assert.match(out, /plain=200/, out);
  assert.match(out, /tunnel=200/, out);
  assert.match(out, /refused=403/, out);
  await egressLogsFlushed();
  const [plain, tunnel, refused, tunnelRefused, ...rest] = lines(agent);
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...plain, start: "", ms: 0 }, { agent, kind: "http", method: "GET", host: ROUTE, port: 80, status: 200, bytesIn: 5000, bytesOut: 0, start: "", ms: 0 });
  assert.equal(tunnel!.kind, "connect");
  assert.equal(tunnel!.status, 200);
  assert.equal(`${tunnel!.host}:${tunnel!.port}`, `${ROUTE}:80`);
  assert.ok(tunnel!.bytesIn > 5000 && tunnel!.bytesOut > 40, JSON.stringify(tunnel));
  assert.equal(refused!.status, 403);
  assert.equal(refused!.host, "10.9.8.7");
  assert.match(refused!.reason ?? "", /10\.9\.8\.7 is 10\.9\.8\.7, a private or local address/);
  assert.equal(tunnelRefused!.kind, "connect");
  assert.match(tunnelRefused!.reason ?? "", /private or local address/);
  for (const line of [plain, tunnel, refused, tunnelRefused]) {
    assert.ok(Date.parse(line!.start) > Date.now() - 120_000 && line!.ms >= 0 && line!.ms < 60_000, JSON.stringify(line));
  }

  const write = await fenced(agent, `cat ${path} | wc -l; echo '{}' >> ${path}; echo "write=$?"; rm -f ${path}; echo "rm=$?"`);
  assert.match(write, /^4$/m, "the agent reads its log");
  assert.match(write, /write=[1-9]/, write);
  assert.equal(lines(agent).length, 4, "the agent's write and remove changed nothing");
});

test("a log write that waits on the disk does not hold the proxy's loop, and its lines go out in order once it can", { skip: !LINUX }, async () => {
  const agent = "ag_egress-stuck";
  const path = egressLogPath(agent);
  // A pipe with no reader: opening it to append waits until one comes, as a disk that hangs would.
  mkdirSync(dirname(path), { recursive: true });
  assert.equal(spawnSync("mkfifo", [path]).status, 0);
  const out = await fenced(agent, `for n in 1 2 3; do curl -s -m 10 -o /dev/null -w "got=%{http_code}\\n" http://${ROUTE}/$n; done`);
  assert.deepEqual(out.match(/got=\d+/g), ["got=200", "got=200", "got=200"], out);
  const started = Date.now();
  await new Promise(done => setTimeout(done, 50));
  assert.ok(Date.now() - started < 1000, "a timer of the proxy's process still fires");

  // A reader that also holds the pipe open for writing, so a later append never reads as its end.
  const pipe = await open(path, "r+");
  let text = "";
  try {
    const buffer = Buffer.alloc(65536);
    while (text.split("\n").length < 4) text += buffer.toString("utf8", 0, (await pipe.read(buffer, 0, buffer.length)).bytesRead);
    await egressLogsFlushed();
  } finally {
    await pipe.close();
  }
  const got = text.trim().split("\n").map(line => JSON.parse(line) as EgressLine);
  assert.deepEqual(got.map(line => line.status), [200, 200, 200]);
});
