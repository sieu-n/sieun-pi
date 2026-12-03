/**
 * Two runs of one test file serve the same agent id with the same tag, each with its own chat server (fence-net.ts `fenceNet`). On 12-03 the
 * sockets were named by the agent and the tag alone, so the second run's sockets replaced the first's. The first run's agent then reached the
 * second run's chat, which got the call, and test-fence.test.ts saw chat=200 with no call of its own (p551). Here one process starts both.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fenceNet } from "../../src/durable/fence-net.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-net-ports-"));
const saved = process.env.XDG_RUNTIME_DIR;
process.env.XDG_RUNTIME_DIR = dir;
const servers: Server[] = [];
after(() => {
  for (const server of servers) server.close();
  if (saved === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

/** A chat server that answers with its own name and the agent header the call carried. */
async function chat(name: string): Promise<number> {
  const server = createServer((req, res) => res.end(`${name} ${req.headers["x-pi-fence-agent"]}`));
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

const call = (socketPath: string): Promise<string> =>
  new Promise((done, fail) => {
    const req = request({ socketPath, path: "/api/x", method: "POST" }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => done(body));
    });
    req.on("error", fail);
    req.end();
  });

test("two chat servers that serve one agent each get its calls on sockets of their own", { skip: process.platform !== "linux" && "the sockets are files on Linux only" }, async () => {
  const first = await fenceNet("ag_net-ports", await chat("first"), "pi-host", "linux");
  const second = await fenceNet("ag_net-ports", await chat("second"), "pi-host", "linux");
  assert.notEqual(first.chat, second.chat);
  assert.notEqual(first.proxy, second.proxy);
  assert.equal(await call(first.chat), "first ag_net-ports");
  assert.equal(await call(second.chat), "second ag_net-ports");
});
