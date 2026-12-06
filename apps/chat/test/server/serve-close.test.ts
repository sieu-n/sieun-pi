/**
 * A server's close stops what `serve` started (http.ts `serve`): the skills parts it built, with a scan that runs. On 12-05 the test servers'
 * scans outlived their servers, and 12 of them held up to 14.4 GB per test unit and froze the box for 5 minutes. The scanner here is a shell
 * that waits, so the test starts no real scan.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/serve-close.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { serve } from "../../server/http.ts";

const SIGKILL = 1n << 8n;
const SIGTERM = 1n << 14n;

/** Whether a process is still running: gone, a zombie or one with a kill signal waiting to be taken counts as ended (Linux /proc). */
function running(pid: number): boolean {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return false;
  }
  const field = (name: string) => status.match(new RegExp(`^${name}:\\s*(\\S+)`, "m"))?.[1] ?? "";
  if (/^[ZX]/.test(field("State"))) return false;
  const pending = BigInt(`0x${field("SigPnd") || "0"}`) | BigInt(`0x${field("ShdPnd") || "0"}`);
  return (pending & (SIGKILL | SIGTERM)) === 0n;
}

test("a server's close kills the skills scan its own parts started", { skip: !existsSync("/proc/self/status") && "reads /proc" }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-serve-close-"));
  const pidFile = join(dataDir, "scan.pid");
  const scanner = { command: "sh", args: ["-c", `echo $$ > '${pidFile}'; exec sleep 600`, "scan"], cwd: dataDir };
  const config = {
    ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json"),
    skills: { inventory: join(dataDir, "skills", "inventory.json"), scanner },
    skillsReview: { dir: join(dataDir, "skills-review"), fixture: false, macHost: null },
  };
  const lines: string[] = [];
  let scanEnded = () => {};
  const ended = new Promise<void>(resolve => (scanEnded = resolve));
  const app = new App(config, new FixtureHost(), line => {
    lines.push(line);
    if (line.startsWith("skills: the scan failed")) scanEnded();
  });
  let scanStarted = () => {};
  const started = new Promise<void>(resolve => (scanStarted = resolve));
  const broadcast = app.broadcast.bind(app);
  app.broadcast = event => {
    if (event.type === "skills" && event.scan.running) scanStarted();
    broadcast(event);
  };
  await app.start();
  const server = serve(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  let pid = 0;
  try {
    await started;
    // The scan writes its pid as its first act.
    while (!pid) {
      pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
      if (!pid) await sleep(10);
    }
    assert.ok(running(pid), "the scan runs before the close");
    server.close();
    // The server's close handler sends the kill, so the scan is gone or holds the signal once the close event ran.
    await once(server, "close");
    assert.ok(!running(pid), `the scan ${pid} still runs after the server closed: ${lines.join(" | ")}`);
    await ended;
  } finally {
    if (pid && running(pid)) process.kill(pid, "SIGKILL");
    server.closeAllConnections();
    await app.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
