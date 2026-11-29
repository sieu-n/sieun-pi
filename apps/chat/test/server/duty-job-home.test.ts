/**
 * A duty job runs in its agent's home, the folder its work thread runs in, when its precheck runs in another folder: API portal's 9
 * prechecks ran in sieun-pi and the :5182 release folder, and its duty jobs read sieun-pi's AGENTS.md there until 11-30 (p442).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-job-home.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DutyRunRecord } from "../../web/src/lib/api/shared/chat-duties.ts";
import type { DutyFile } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until } from "./helpers.ts";

const HOUR = 3_600_000;

test("a duty job starts in its agent's home and its brief names the precheck's folder", async () => {
  const s = await start();
  const elsewhere = mkdtempSync(join(tmpdir(), "duty-job-home-"));
  try {
    const now = Date.now();
    const duty = {
      id: "d1", name: "Home duty", ownerWords: "keep it up", goal: "it stays up", metrics: [{ key: "up", label: "Up", op: ">=", target: 99, headline: true }],
      schedule: { kind: "daily", at: "07:04" }, onMiss: "fix it", status: "active", createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now - HOUR, runCount: 1,
      precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ metrics: { up: 90 } }))`], cwd: elsewhere, timeoutMs: 30_000 },
    };
    await s.app.boards.saveDuties(agents.vent, { duties: [duty], runs: {} } as DutyFile);
    const home = s.app.threads.thread(ids.vent)!.cwd;
    assert.notEqual(home, elsewhere);

    await s.send("POST", `/api/threads/${agents.vent}/duties`, { duty: "d1", action: "run" });
    const file = await until(() => Promise.resolve(s.app.boards.dutyFile(agents.vent) as { runs: Record<string, DutyRunRecord[]> }), f => !!f.runs.d1?.[0]?.job);
    const job = file.runs.d1![0]!.job!.id;
    const host = s.host as FixtureHost;
    assert.equal(host.threadsById.get(job)!.row.cwd, home);
    const [brief] = (await host.entries(job, { conversation: 1, limit: 50 })).entries.filter(entry => entry.kind === "agent.message");
    assert.ok(JSON.stringify(brief).includes(` in ${elsewhere}; read its script there`), "the brief names the precheck's folder");
  } finally {
    await s.close();
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
