/**
 * A duty job reads up to 3 red flagged rows of its helper under the lights, then how many more the helper's file holds; amber, green and
 * uncoloured rows and malformed ones stay in the file alone.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-red-rows.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dutyBrief, helperRun, lightsMessage } from "../../server/duty-run.ts";
import type { Duty, DutyRun } from "../../web/src/lib/api/shared/duty.ts";

delete process.env.INVOCATION_ID;

const duty = (helper: string): Duty => ({
  id: "d1", name: "Speed", text: "Keep it fast.", schedule: { kind: "every", minutes: 60 }, helper, status: "active", createdAt: 1, updatedAt: 1, runCount: 0,
});
const at = Date.parse("2026-12-01T06:30:00+09:00");
const lights = [{ label: "slowest api p90", value: "640 ms", target: "at most 1000 ms", color: "green" }];

async function runWith(output: unknown): Promise<{ run: DutyRun; helper: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "duty-red-rows-"));
  const source = join(dir, "output.json");
  writeFileSync(source, JSON.stringify(output));
  const helper = `cp ${source} "$OUTPUT_FILE"`;
  return { run: await helperRun({ duty: duty(helper), cwd: dir, dir, at, trigger: "schedule", lastRuns: [], tag: "red" }), helper, dir };
}

const failed = (n: number) => ({ kind: "failed_send", sig: `s${n}`, color: "red", excerpt: `2026-12-01T0${n}:00:00.000Z POST /api/c/ch_1/send answered 502 (owner): send ${n}` });

test("a run with 4 red rows and 1 amber row gives the job 3 red lines and 1 more, and no amber line", async () => {
  const { run, helper, dir } = await runWith({
    lights, flagged: [failed(1), { kind: "slow_api", color: "amber", excerpt: "an amber row" }, failed(2), failed(3), failed(4), { color: "red" }, "a string row"],
  });
  try {
    assert.equal(run.error, undefined);
    const red = [
      "- red   failed_send: 2026-12-01T01:00:00.000Z POST /api/c/ch_1/send answered 502 (owner): send 1",
      "- red   failed_send: 2026-12-01T02:00:00.000Z POST /api/c/ch_1/send answered 502 (owner): send 2",
      "- red   failed_send: 2026-12-01T03:00:00.000Z POST /api/c/ch_1/send answered 502 (owner): send 3",
      "and 1 more red row in the file",
    ];
    assert.equal(dutyBrief({ duty: duty(helper), agent: "agent factory", run, boardApi: "http://b/board" }), [
      "# The Speed duty of agent factory",
      "Keep it fast.",
      ["## This run's lights (2026-12-01 06:30 KST)", "- green slowest api p90: 640 ms (target at most 1000 ms)", ...red,
        `The helper's full output: ${run.detail}. The helper: ${helper}.`].join("\n"),
      "You decide what this needs: find the cause of anything wrong and fix it, or end at once when nothing needs work. A light is the helper's reading, so check the real state. Your board is GET http://b/board.",
      "End with a report of at most 3 lines, sent with send_message; when nothing needs the agent, send nothing.",
    ].join("\n\n"));
    assert.equal(lightsMessage({ duty: duty(helper), run }),
      ["The Speed run of 06:30 KST read:", "- green slowest api p90: 640 ms (target at most 1000 ms)", ...red, `Full output: ${run.detail}.`].join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a red row's long excerpt is cut, and a row with no kind reads as flagged", async () => {
  const { run, helper, dir } = await runWith({ lights, flagged: [{ color: "red", excerpt: "x".repeat(900) }] });
  try {
    const brief = dutyBrief({ duty: duty(helper), agent: "agent factory", run, boardApi: "http://b/board" });
    assert.ok(brief.includes(`\n- red   flagged: ${"x".repeat(299)}…\nThe helper's full output: `), brief);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an output with no flagged key, or a flagged value that is no list, gives the job the text it got before", async () => {
  for (const output of [{ lights }, { lights, flagged: "none" }, { lights, flagged: [{ kind: "slow_api", excerpt: "no colour" }] }]) {
    const { run, helper, dir } = await runWith(output);
    try {
      assert.equal(run.error, undefined);
      assert.deepEqual(Object.keys(run).sort(), ["at", "detail", "lights", "ms", "trigger"]);
      assert.equal(dutyBrief({ duty: duty(helper), agent: "agent factory", run, boardApi: "http://b/board" }), [
        "# The Speed duty of agent factory",
        "Keep it fast.",
        `## This run's lights (2026-12-01 06:30 KST)\n- green slowest api p90: 640 ms (target at most 1000 ms)\nThe helper's full output: ${run.detail}. The helper: ${helper}.`,
        "You decide what this needs: find the cause of anything wrong and fix it, or end at once when nothing needs work. A light is the helper's reading, so check the real state. Your board is GET http://b/board.",
        "End with a report of at most 3 lines, sent with send_message; when nothing needs the agent, send nothing.",
      ].join("\n\n"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
