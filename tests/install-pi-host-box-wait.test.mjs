// The boot check's wait in scripts/install-pi-host-box.mjs against stand-in children: it waits while a child moves and fails at once on an exit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { cpuSeconds, psCpuSeconds, waitWhileMoving } from "../scripts/install-pi-host-box.mjs";

const dir = mkdtempSync(join(tmpdir(), "pi-host-wait-"));
const children = [];
after(() => { for (const child of children) child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

/** A node child running `code`, with `answer` the file it writes once it answers and `log` the file the wait watches. */
function standIn(name, code) {
  const answer = join(dir, `${name}.answer`);
  const log = join(dir, `${name}.log`);
  appendFileSync(log, "");
  const child = spawn(process.execPath, ["-e", code, answer, log], { stdio: "ignore" });
  children.push(child);
  const probe = async () => { if (!existsSync(answer)) throw new Error("no answer file"); return "answered"; };
  return { child, log, probe };
}

const timed = async run => { const started = Date.now(); try { return { value: await run(), ms: Date.now() - started }; } catch (error) { return { error, ms: Date.now() - started }; } };

test("a child that answers late while it burns CPU passes, though it answers well after the stall bound", async () => {
  // Answers after 3 s of its own CPU time, so the answer comes later the busier the box is.
  const { child, log, probe } = standIn("late", `
    const start = process.cpuUsage();
    while (true) { const used = process.cpuUsage(start); if (used.user + used.system > 3e6) break; }
    require("node:fs").writeFileSync(process.argv[1], "ok");
    setTimeout(() => {}, 60_000);`);
  const result = await timed(() => waitWhileMoving({ child, log, name: "stand-in", where: "on its file", probe, stallMs: 1_500, outerMs: 120_000 }));
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.value, "answered");
  assert.ok(result.ms > 1_500, `answered in ${result.ms} ms, inside the stall bound, so the case proves nothing`);
});

test("a child that writes its log while it waits passes with no CPU to speak of", async () => {
  const { child, log, probe } = standIn("logs", `
    const fs = require("node:fs");
    const tick = setInterval(() => fs.appendFileSync(process.argv[2], "loading\\n"), 300);
    setTimeout(() => { clearInterval(tick); fs.writeFileSync(process.argv[1], "ok"); setTimeout(() => {}, 60_000); }, 3_000);`);
  const result = await timed(() => waitWhileMoving({ child, log, name: "stand-in", where: "on its file", probe, stallMs: 1_500, outerMs: 120_000 }));
  assert.equal(result.error, undefined, result.error?.message);
});

test("a child that exits early fails the wait at once, with its exit code and the log's tail", async () => {
  const { child, log, probe } = standIn("exits", `require("node:fs").appendFileSync(process.argv[2], "Error: no module\\n"); setTimeout(() => process.exit(3), 200);`);
  const result = await timed(() => waitWhileMoving({ child, log, name: "stand-in", where: "on its file", probe, stallMs: 60_000, outerMs: 600_000 }));
  assert.match(result.error?.message ?? "", /^stand-in exited 3 during the boot check: no answer file; waited [\d.]+ s wall, [\d.]+ s of its CPU\nError: no module/);
  assert.ok(result.ms < 2_500, `the exit failed the wait after ${result.ms} ms`);
});

test("a child that hangs with no CPU and no log growth fails after the stall bound, not the outer one", async () => {
  const { child, log, probe } = standIn("hangs", "setTimeout(() => {}, 600_000);");
  const result = await timed(() => waitWhileMoving({ child, log, name: "stand-in", where: "on its file", probe, stallMs: 2_000, outerMs: 600_000 }));
  assert.match(result.error?.message ?? "", /^stand-in did not answer on its file: it used no CPU and wrote no log for 2 s; last: no answer file; waited [\d.]+ s wall, [\d.]+ s of its CPU/);
  assert.ok(result.ms >= 2_000 && result.ms < 15_000, `the stall failed the wait after ${result.ms} ms`);
});

test("a child that keeps moving but never answers fails at the outer bound", async () => {
  const { child, log, probe } = standIn("spins", "while (true) {}");
  const result = await timed(() => waitWhileMoving({ child, log, name: "stand-in", where: "on its file", probe, stallMs: 60_000, outerMs: 2_000 }));
  assert.match(result.error?.message ?? "", /^stand-in did not answer on its file within the 2 s bound/);
});

test("CPU seconds come from /proc on Linux and from ps's cputime on macOS", () => {
  assert.equal(psCpuSeconds("0:01.50"), 1.5);
  assert.equal(psCpuSeconds(" 1:02:03.25\n"), 3723.25);
  assert.equal(cpuSeconds(2 ** 22 + 12345), undefined);
  if (process.platform === "linux") assert.ok(cpuSeconds(process.pid) > 0);
});
