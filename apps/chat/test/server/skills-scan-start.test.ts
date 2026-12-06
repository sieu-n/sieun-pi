/**
 * When the chat server's skills scan starts and ends (server/skills.ts): a test server never scans into the live inventory, a server with an
 * empty skills DB takes an inventory file under an hour old instead of scanning at its start, and `stop` ends the workers a scan forked.
 * On 12-05 test servers on the live config each scanned the live inventory at boot, and 12 scans with their workers outlived their servers.
 * The scanners here are shells, so no real scan runs.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/skills-scan-start.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LIVE_SKILLS_INVENTORY, SCAN_EVERY_MS, Skills, type SkillsHooks } from "../../server/skills.ts";

function folder(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "skills-scan-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Whether a process still runs: gone, a zombie or one with SIGTERM or SIGKILL waiting counts as ended (Linux /proc). */
function running(pid: number): boolean {
  let status: string;
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    return false;
  }
  const field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)`, "m").exec(status)?.[1] ?? "";
  if (/^[ZX]/.test(field("State"))) return false;
  const pending = BigInt(`0x${field("SigPnd") || "0"}`) | BigInt(`0x${field("ShdPnd") || "0"}`);
  return (pending & ((1n << 8n) | (1n << 14n))) === 0n;
}

async function until(what: string, check: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`${what} did not happen in ${ms} ms`);
    await sleep(20);
  }
}

const hooks = (ingested: unknown[], last: number | null = null): SkillsHooks => ({ ingest: json => ingested.push(json), overlay: rows => rows, lastAttempt: () => last });

test("a test's server whose skills scan would write the live inventory fails at once and names the test file", () => {
  assert.throws(
    () => new Skills({ inventory: LIVE_SKILLS_INVENTORY, scanner: { command: "true", args: [], cwd: tmpdir() } }, "test-box"),
    (error: unknown) => error instanceof Error && error.message.includes("skills-scan-start.test.ts") && error.message.includes(LIVE_SKILLS_INVENTORY),
  );
});

test("a server whose skills DB is empty takes an inventory file under an hour old and starts no scan; an older file is scanned at once", async t => {
  const dir = folder(t);
  const inventory = join(dir, "inventory.json");
  const marker = join(dir, "scanned");
  const scanner = { command: "sh", args: ["-c", `echo yes > '${marker}'`], cwd: dir };
  writeFileSync(inventory, JSON.stringify({ generatedAt: "2026-12-06T00:30:40Z", skills: [], copies: [] }));

  const ingested: unknown[] = [];
  const fresh = new Skills({ inventory, scanner }, "test-box");
  t.after(() => fresh.stop());
  fresh.attach(hooks(ingested), true);
  await until("the fresh file's ingest", () => ingested.length > 0);
  await sleep(300);
  assert.equal(existsSync(marker), false, "no scan for a file under an hour old");
  fresh.stop();

  const old = (Date.now() - SCAN_EVERY_MS - 60_000) / 1000;
  utimesSync(inventory, old, old);
  const stale = new Skills({ inventory, scanner }, "test-box");
  t.after(() => stale.stop());
  stale.attach(hooks([]), true);
  await until("the scan of an hour-old file", () => existsSync(marker));
});

test("stop ends the scan's whole process group, with a worker that has no pipe to the server", { skip: !existsSync("/proc/self/status") && "reads /proc" }, async t => {
  const dir = folder(t);
  const pidFile = join(dir, "worker.pid");
  const scanner = { command: "sh", args: ["-c", `sleep 600 </dev/null >/dev/null 2>&1 & echo $! > '${pidFile}'; wait`], cwd: dir };
  const skills = new Skills({ inventory: join(dir, "inventory.json"), scanner }, "test-box");
  const { done } = skills.startScan();
  await until("the worker's pid", () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(running(pid));
  skills.stop();
  await done;
  await until(`the end of worker ${pid}`, () => !running(pid), 5_000);
});
