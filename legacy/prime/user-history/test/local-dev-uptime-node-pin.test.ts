// Guards d12 after 12-01 05:43 KST: the us-metal02 dev portal ran Node 26.12.1 while .node-version pinned 24.22.1, and an aborted HTTP/2 fetch ended it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEV_NODE_PORTS, devNodeCommand, measureDevNode, parseDevNode, uptimeLights, type Exec } from "../scripts/duties/local-dev-uptime.ts";

const reads = (local: string, mac?: string): Exec => async (file) => {
  if (file === "sh") return local;
  if (file === "ssh" && mac !== undefined) return mac;
  throw Object.assign(new Error("ssh: connect to host mac: Operation timed out"), { code: 255 });
};

test("a dev server on another Node than .node-version reads red, on this host and on the Mac", async () => {
  const result = await measureDevNode({ platform: "linux", exec: reads("pin 24.22.1\nnode 5174 v24.22.1\nnode 5175 v26.12.1\n", "pin 24.22.1\nnode 5174 v26.12.1\nnode 5175 unread\n") }, 0);
  assert.deepEqual(result.metrics, { dev_node_off_pin: 2 });
  assert.equal(result.n, 3);
  assert.match(result.flagged[0]!.excerpt, /:5175 v26\.12\.1.*pins 24\.22\.1, so :5175 run another Node/);
  assert.match(result.flagged[1]!.excerpt, /^Mac dev servers run :5174 v26\.12\.1, :5175 unread; .*so :5174 run another Node/);
  assert.equal(result.flagged[1]!.kind, "dev_node_off_pin");
  const light = uptimeLights({ metrics: result.metrics, n: { dev_node_off_pin: result.n } }).find(one => one.label.startsWith("dev servers off"));
  assert.equal(light?.color, "red");
});

test("dev servers on the pinned Node read green, and a port with no node is not counted", async () => {
  const result = await measureDevNode({ platform: "linux", exec: reads("pin 24.22.1\nnode 5174 v24.22.1\nnode 5175 unread\n", "pin 24.22.1\nnode 5174 v24.22.1\nnode 5175 unread\n") }, 0);
  assert.deepEqual(result.metrics, { dev_node_off_pin: 0 });
  assert.equal(result.n, 2);
  assert.equal(result.flagged.length, 2);
});

test("a Mac that ssh does not reach adds a read line and no count", async () => {
  const result = await measureDevNode({ platform: "linux", exec: reads("pin 24.22.1\nnode 5174 v24.22.1\nnode 5175 v24.22.1\n") }, 0);
  assert.deepEqual(result.metrics, { dev_node_off_pin: 0 });
  assert.equal(result.n, 2);
  assert.equal(result.flagged[1]!.kind, "mac_dev_node_read");
});

test("a read with no .node-version leaves the light not measured", async () => {
  const result = await measureDevNode({ platform: "linux", exec: reads("cat: .node-version: No such file\n") }, 0);
  assert.deepEqual(result.metrics, {});
  assert.equal(uptimeLights({ metrics: result.metrics, n: { dev_node_off_pin: result.n } }).find(one => one.label.startsWith("dev servers off"))?.color, "amber");
});

test("the read finds each listener's own binary on both systems", () => {
  assert.match(devNodeCommand("linux", "/repo", DEV_NODE_PORTS), /for p in 5174 5175.*readlink \/proc\/\$pid\/exe/s);
  assert.match(devNodeCommand("darwin", "$HOME/repo", [5174]), /lsof -a -p "\$pid" -d txt/);
  assert.match(devNodeCommand("linux", "/repo", [5174]), /\[ "\$n" != "v\$pin" \]/);
  assert.deepEqual(parseDevNode("pin 24.22.1\nnode 5174 v24.22.1\n").nodes, { 5174: "v24.22.1" });
});
