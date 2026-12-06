/**
 * A check-in job's report to a box whose relay sends hello and its close frame in one read (a pi-host restart, 11-30 and 12-01) waits for
 * the link's next up: a few tries and log lines, no loop hold, and the report goes once the link is back (boards.ts `reportCheckIn`,
 * RelayHost `closing` and `upAfter`). Before the fix the report retried in a loop of promises that never let the close event run, and
 * systemd's watchdog killed the server (~/work/p485-watchdog-kill/causes.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/check-in-report-away.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const TOKEN = "test-token";
const WAITS = /its job's report waits for mac/;
/** Past this many wait lines the test stops the boards, so the old loop ends instead of holding the test process forever. */
const RUNAWAY = 200;
let dataDir: string;
let relay: FakeRelay;
let remote: RelayHost;
let app: App;
let server: ReturnType<typeof serve>;
let base: string;
const lines: string[] = [];

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-report-away-"));
  const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  mkdirSync(config.projects[0]!, { recursive: true });
  const local = new FixtureHost();
  local.wordMs = 0;
  relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  app = new App(config, host, line => {
    lines.push(line);
    if (lines.filter(one => WAITS.test(one)).length === RUNAWAY) app.boards.stop();
  });
  await app.start();
  server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await app.stop();
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("a held check-in report waits for the link that comes up after its failed try, with no loop hold", async () => {
  const response = await fetch(`${base}/api/agents`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "report away agent", host: "test-box", cwd: app.config.projects[0] }) });
  const agent = (await response.json()) as { id: string };
  assert.equal(response.status, 200, JSON.stringify(agent));
  const job = await relay.host.create({ name: "check-in report away agent 07:00" });
  const { submission } = await relay.host.submit(job.id, { text: "check in" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(job.id); }, row => row?.box === "mac");

  relay.drop(true);
  await until(async () => remote.state().state, state => state === "away");
  const boards = app.boards as unknown as { reportCheckIn(chat: string, job: { id: string; submission: number }): Promise<void>; waiting: Set<string> };
  const report = boards.reportCheckIn(agent.id, { id: job.id, submission });
  await until(async () => lines.filter(line => WAITS.test(line)).length, n => n === 1);

  // A hold is this thread's CPU time between two 10 ms pulses. The wall gap also counts time the kernel ran other work: at box loads of 745
  // to 1,090 on 12-05 the gaps reached 256 ms of wall time on 2 ms of CPU, and no gap of the fixed code used more than 20 ms of CPU
  // (~/work/p604/check-in-report-away/report.md). The old loop's 200 waits fail the wait count below.
  const cpuMs = (): number => { const { user, system } = process.threadCpuUsage(); return (user + system) / 1000; };
  let last = cpuMs();
  let held = 0;
  const pulse = setInterval(() => {
    const now = cpuMs();
    held = Math.max(held, now - last);
    last = now;
  }, 10);
  relay.closeAfterHello = true;
  relay.down = false;
  await Promise.race([report, new Promise(resolve => setTimeout(resolve, 5_000))]);
  clearInterval(pulse);

  const waits = lines.filter(line => WAITS.test(line)).length;
  assert.ok(waits <= 3, `the report waited ${waits} times; each wait ends only on a link that came up after the failed try`);
  assert.ok(held < 100, `the event loop was held for ${Math.round(held)} ms of CPU`);
  assert.equal(boards.waiting.has(job.id), false, "the report went once the link was back");
  assert.ok(relay.calls.filter(call => call.op === "durable_wait" && (call.args as { thread: string }).thread === job.id).length >= 1, "the wait reached the box");
});
