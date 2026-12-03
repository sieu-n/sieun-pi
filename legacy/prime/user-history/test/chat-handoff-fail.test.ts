// Guards the 06:33:37Z hand-over of 12-03: the successor of release-ab0772c exited 1 before it took the port, and the running chat, fenced
// read-only, ran its stop with its writes refused (agent-outbox.done.json EACCES), exited 1, and left the port unanswered for 22 s until
// systemd's restart. It now lifts its fence and asks systemd for a plain restart, answering reads until it stops.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ownUnit, restartUnit } from "../src/chat-handoff.ts";

const fixture = fileURLToPath(new URL("./handoff-fixture.ts", import.meta.url));

const read = (port: number): Promise<{ who: string }> => new Promise((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path: "/api/x", agent: false }, res => {
    let body = "";
    res.on("data", chunk => { body += chunk; });
    res.on("end", () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
  });
  req.on("error", reject);
  req.end();
});

test("a successor that ends before it takes the port leaves the running chat answering, with its fence lifted so its writes land", { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-fail-"));
  const dataDir = join(dir, "browser-chat");
  mkdirSync(dataDir);
  const old = fork(fixture, [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, FIXTURE_START_MS: "0", FIXTURE_SUCCESSOR_EXIT: "1", FIXTURE_DATA_DIR: dataDir, SIEUN_PI_FENCED_AGENT_DIRS: dir } });
  let log = "";
  old.stderr!.on("data", chunk => { log += chunk; });
  t.after(() => { old.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
  const { port } = await new Promise<{ port: number }>(resolve => old.once("message", value => resolve(value as { port: number })));
  const ended = await new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), 50_000);
    const check = () => { if (/^fail: /m.test(log)) { clearTimeout(timer); old.stderr!.off("data", check); resolve(true); } };
    old.stderr!.on("data", check);
    old.send("go");
  });
  assert.ok(ended, log);
  assert.match(log, /^fenced: file EACCES, daemon refused$/m, "the fence held while the successor started");
  assert.match(log, /handoff: the successor \d+ ended \(exit 1\) before it took the port; this process lifted its write fence/);
  assert.match(log, /^fail: the successor \d+ ended \(exit 1\) before it took the port; file ok, daemon ok$/m, `its writes land again\n${log}`);
  for (let index = 0; index < 3; index++) assert.equal((await read(port)).who, "old", "the running chat still answers reads");
  assert.equal(old.exitCode, null, "the running chat did not exit on its own");
});

test("the plain restart names the service the chat runs in, never the user manager's own unit", async () => {
  const cgroup = "0::/user.slice/user-1001.slice/user@1001.service/app.slice/sieun-pi-chat.service\n";
  assert.equal(ownUnit(cgroup), "sieun-pi-chat.service");
  assert.equal(ownUnit("0::/user.slice/user-1001.slice/user@1001.service/init.scope\n"), null);
  const calls: string[][] = [], lines: string[] = [];
  await restartUnit(line => lines.push(line), async (file, args) => { calls.push([file, ...args]); }, cgroup);
  assert.deepEqual(calls, [["systemctl", "--user", "restart", "--no-block", "sieun-pi-chat.service"]]);
  assert.match(lines[0]!, /asked systemd for a plain restart of sieun-pi-chat.service/);
  await assert.rejects(restartUnit(() => {}, async () => {}, "0::/init.scope\n"), /runs in no systemd service/);
});
