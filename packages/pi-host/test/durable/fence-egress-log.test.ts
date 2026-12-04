/**
 * A test agent's egress proxy (fence-net.ts) puts one line per request in ~/.prime/agent/pi-host/fence/<agent>.jsonl (fence-log.ts): a
 * plain http request and a CONNECT tunnel with their bytes, and a refused host with its reason. The agent finds no file there and cannot
 * make one, since the fence shows the log's folder as absent (fence.ts `FENCE_TREES`, d60c6f1e1), and a write that waits on the disk
 * never holds the proxy's loop. The fenced curl reaches a 127.0.0.1-only server through the proxy's
 * test route (`egressRoute`), since the proxy refuses a loopback target.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-egress-log.test.ts
 */
import "./run-folder.ts";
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
import { egressRoute, fenceNet, parseRefuseHosts, refusedHost } from "../../src/durable/fence-net.ts";
import { egressLogPath, egressLogsFlushed, type EgressLine } from "../../src/durable/fence-log.ts";
import { parseAgentRef } from "../../src/durable/agent-profile.ts";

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
async function fenced(agent: string, script: string, refuse?: string[]): Promise<string> {
  const net = await fenceNet(agent, 9, "egress-test", "linux", refuse);
  const argv = fenceArgv({ ...fenceOf({ agent, dir: join(home, "agents", agent) }, {}, home), net });
  // A refused CONNECT makes curl exit 7, so the script ends with a true.
  const out = await run(argv[0]!, [...argv.slice(1), "sh", "-c", `${script}; true`], { encoding: "utf8", timeout: 60_000 });
  return out.stdout + out.stderr;
}

const lines = (agent: string): EgressLine[] => readFileSync(egressLogPath(agent), "utf8").trim().split("\n").map(line => JSON.parse(line) as EgressLine);

test("each request of the agent's proxy is one line in its egress log, a refused one with its reason, and the agent finds no log to read or write", { skip: !LINUX }, async () => {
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
  const all = lines(agent);
  const [plain, tunnel, refused, tunnelRefused, ...rest] = all.filter(line => line.phase === "end");
  assert.deepEqual(rest, []);
  assert.deepEqual({ ...plain, id: "", start: "", ms: 0 }, { agent, id: "", phase: "end", kind: "http", method: "GET", host: ROUTE, port: 80, status: 200, bytesIn: 5000, bytesOut: 0, start: "", ms: 0 });
  // The two requests that reached the far side each have an open line before their end line, and the refused ones have none.
  assert.deepEqual(all.filter(line => line.phase === "open").map(line => [line.id, line.status]), [[plain!.id, 200], [tunnel!.id, 200]]);
  assert.equal(new Set(all.map(line => line.id)).size, 4);
  assert.equal(tunnel!.kind, "connect");
  assert.equal(tunnel!.method, "CONNECT");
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

  const write = await fenced(agent, `test -e ${path}; echo "seen=$?"; ls ${dirname(path)}; echo "ls=$?"; echo '{}' >> ${path}; echo "write=$?"; rm -f ${path}`);
  assert.match(write, /seen=1/, `the agent finds no log: ${write}`);
  assert.match(write, /ls=[1-9]/, `the agent finds no log folder: ${write}`);
  assert.match(write, /write=[1-9]/, write);
  assert.equal(lines(agent).length, 6, "the agent's write and remove changed nothing");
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
    while (text.split("\n").length < 7) text += buffer.toString("utf8", 0, (await pipe.read(buffer, 0, buffer.length)).bytesRead);
    await egressLogsFlushed();
  } finally {
    await pipe.close();
  }
  const got = text.trim().split("\n").map(line => JSON.parse(line) as EgressLine);
  assert.deepEqual(got.map(line => `${line.phase} ${line.status}`), ["open 200", "end 200", "open 200", "end 200", "open 200", "end 200"]);
});

/** The prompt job's list for its blind sets (p538), copied here: 19 exact virev.ai hosts and two suffixes, and the hosts that stay open. */
const LIST = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "refused-hosts.json"), "utf8")) as { refuse: string[]; keep_open: string[] };

test("a driver's host list reads in one form, and a suffix matches below the domain and never the domain itself", () => {
  const hosts = parseRefuseHosts(LIST.refuse)!;
  assert.equal(hosts.length, 21);
  assert.ok(hosts.includes(".convex.cloud") && hosts.includes(".convex.site") && !hosts.some(host => host.includes("*")));
  assert.deepEqual(parseRefuseHosts(["*.convex.cloud", ".convex.cloud", "API.virev.ai."]), [".convex.cloud", "api.virev.ai"]);
  for (const bad of ["convex.virev.ai", ["https://convex.virev.ai"], ["*"], [7], ["a b"]]) assert.equal(parseRefuseHosts(bad), undefined, JSON.stringify(bad));
  for (const host of ["a.b.convex.cloud", "x.convex.site", "CONVEX.virev.ai", "convex.virev.ai.", "[convex.virev.ai]"]) assert.ok(refusedHost(hosts, host), host);
  for (const host of [...LIST.keep_open, "convex.cloud", "convex.site", "notconvex.cloud", "convex.virev.ai.evil.com", "x.virev.ai"]) assert.ok(!refusedHost(hosts, host), host);
});

test("a closed host fails at connect, plain or tunneled, and is logged; open hosts pass; an agent with no list reaches all", { skip: !LINUX }, async () => {
  const closed = [...LIST.refuse.filter(host => !host.startsWith("*")), "a.b.convex.cloud", "x.convex.site"];
  const open = [...LIST.keep_open, "convex.cloud"];
  // Every name goes to the test server, so only the list stops a closed one.
  for (const host of [...closed, ...open]) egressRoute(host, { address: "127.0.0.1", port: (server.address() as AddressInfo).port });
  // A host the proxy cannot connect to, for the shape a dead host shows.
  egressRoute("dead.invalid", { address: "127.0.0.1", port: 9 });
  try {
    const agent = "ag_egress-closed";
    const curl = (name: string, host: string) => [
      `curl -s -m 10 -o /dev/null -w "${name} plain %{http_code}\\n" http://${host}/ ; echo "${name} plain exit=$?"`,
      `curl -s -S -m 10 -p -o /dev/null -w "${name} tunnel %{http_code}\\n" http://${host}/ 2>&1; echo "${name} tunnel exit=$?"`,
    ].join("; ");
    const node = (name: string, host: string) => `node -e 'fetch("http://${host}/").then(r => console.log("${name} node", r.status), e => console.log("${name} node", e.message, e.cause?.code ?? e.cause?.message))'`;
    const out = await fenced(agent, [
      ...closed.map(host => curl(host, host)), ...open.map(host => curl(host, host)), curl("dead", "dead.invalid"),
      node("closed", "convex.virev.ai"), node("open", "demo.virev.ai"), node("dead", "dead.invalid"),
    ].join("; "), parseRefuseHosts(LIST.refuse));
    console.log(out);
    for (const host of closed) {
      assert.match(out, new RegExp(`^${host} plain exit=52$`, "m"), `${host}\n${out}`);
      assert.match(out, new RegExp(`^${host} tunnel exit=56$`, "m"), `${host}\n${out}`);
    }
    for (const host of open) {
      assert.match(out, new RegExp(`^${host} plain 200$`, "m"), `${host}\n${out}`);
      assert.match(out, new RegExp(`^${host} tunnel 200$`, "m"), `${host}\n${out}`);
    }
    assert.match(out, /^dead plain exit=52$/m, "a closed host fails as a host the proxy cannot connect to does");
    assert.match(out, /^dead tunnel exit=56$/m, out);
    assert.match(out, /^closed node fetch failed UND_ERR_SOCKET$/m, out);
    assert.match(out, /^dead node fetch failed UND_ERR_SOCKET$/m, out);
    assert.match(out, /^open node 200$/m, out);
    assert.doesNotMatch(out, /fence|egress-closed|refused-host/i, "the failure names no fence, agent or list");
    await egressLogsFlushed();
    const logged = lines(agent).filter(line => line.reason === "refused-host");
    assert.equal(logged.length, closed.length * 2 + 1, "a curl plain and tunneled per host, and the node fetch");
    assert.deepEqual(new Set(logged.map(line => line.host)), new Set(closed));
    assert.ok(logged.every(line => line.status === 0 && line.bytesIn === 0));

    const free = await fenced("ag_egress-open", curl("convex.virev.ai", "convex.virev.ai"));
    assert.match(free, /^convex\.virev\.ai plain 200$/m, `an agent with no list keeps its reach\n${free}`);
  } finally {
    for (const host of [...LIST.refuse, "a.b.convex.cloud", "x.convex.site", ...LIST.keep_open, "convex.cloud", "dead.invalid"]) egressRoute(host);
  }
});

test("a test agent's ref keeps its closed hosts in one form, and a real agent's ref or a bad list reads as no ref", () => {
  const dir = join(home, "agents", "ag_ref");
  assert.deepEqual(parseAgentRef({ agent: "ag_ref", dir, role: "job", test: true, refuseHosts: ["*.convex.cloud", "API.virev.ai"] })?.refuseHosts, [".convex.cloud", "api.virev.ai"]);
  assert.equal(parseAgentRef({ agent: "ag_ref", dir, role: "job", refuseHosts: ["api.virev.ai"] }), undefined);
  assert.equal(parseAgentRef({ agent: "ag_ref", dir, role: "job", test: true, refuseHosts: ["https://api.virev.ai/"] }), undefined);
  assert.equal(parseAgentRef({ agent: "ag_ref", dir, role: "job", test: true })?.refuseHosts, undefined);
});
