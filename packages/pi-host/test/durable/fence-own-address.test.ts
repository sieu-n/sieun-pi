/**
 * A test agent's egress proxy (fence-net.ts) refuses every address of the box itself, as it does a closed host: the connection ends with
 * no answer and its log line says own-address. On 12-03 a fenced curl reached us-metal02's public addresses 155.254.27.166 and
 * 104.249.59.220 to .223 through the proxy, since they are public, so a service listening there would have answered it (p551).
 * The box's public addresses come from its interfaces, and a test adds a stand-in (`ownAddressFor`) for a box with none.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-own-address.test.ts
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { fenceNet, ownAddressFor, privateAddress } from "../../src/durable/fence-net.ts";
import { egressLogPath, egressLogsFlushed, type EgressLine } from "../../src/durable/fence-log.ts";

const LINUX = process.platform === "linux";
const run = promisify(execFile);
/** A documentation address (RFC 5737), which no box routes, added as the box's own. */
const STAND_IN = "203.0.113.9";
/** The box's own public IPv4 addresses, as on us-metal02. */
const PUBLIC = Object.values(networkInterfaces()).flatMap(list => list ?? []).filter(entry => entry.family === "IPv4" && !privateAddress(entry.address)).map(entry => entry.address);
let home: string;
const was = process.env.HOME;

before(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-own-address-")));
  process.env.HOME = home;
  ownAddressFor(STAND_IN);
});

after(() => {
  ownAddressFor(STAND_IN, false);
  process.env.HOME = was;
  rmSync(home, { recursive: true, force: true });
});

test("a request to one of the box's own addresses, plain or tunneled, ends with no answer and is logged as own-address", { skip: !LINUX }, async () => {
  const agent = "ag_own-address";
  const targets = [STAND_IN, ...PUBLIC];
  const net = await fenceNet(agent, 9, "own-address-test", "linux");
  const argv = fenceArgv({ ...fenceOf({ agent, dir: join(home, "agents", agent) }, {}, home), net });
  const script = targets.flatMap(address => [
    `curl -s -m 10 -o /dev/null -w "plain ${address} %{http_code}\\n" http://${address}/`,
    `curl -s -m 10 -p -o /dev/null -w "tunnel ${address} %{http_code}\\n" https://${address}/`,
  ]).join("; ");
  const out = await run(argv[0]!, [...argv.slice(1), "sh", "-c", `${script}; true`], { encoding: "utf8", timeout: 120_000 });
  for (const address of targets) {
    assert.match(out.stdout, new RegExp(`^plain ${address.replace(/\./g, "\\.")} 000$`, "m"), out.stdout + out.stderr);
    assert.match(out.stdout, new RegExp(`^tunnel ${address.replace(/\./g, "\\.")} 000$`, "m"), out.stdout + out.stderr);
  }
  await egressLogsFlushed();
  const lines = readFileSync(egressLogPath(agent), "utf8").trim().split("\n").map(line => JSON.parse(line) as EgressLine);
  assert.equal(lines.length, targets.length * 2, JSON.stringify(lines));
  for (const line of lines) {
    assert.ok(targets.includes(line.host), JSON.stringify(line));
    assert.equal(line.reason, "own-address", JSON.stringify(line));
    assert.equal(line.status, 0, JSON.stringify(line));
  }
});
