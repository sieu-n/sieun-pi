// Guards designer bro's d1 run of 12-03 04:07Z: the 02:36Z run started a walk, the Mac slept, and the walk's 45 min stop fired at 03:26:08Z,
// 4.6 min past due. The run read walk_problems 1 and started a duty job, though the next walk at 04:07Z on an awake Mac was clean. The 12-01
// walk started at 04:19:32Z and stopped at 05:24:06Z the same way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { measureSandbox, WALK_ERR_FILE, WALK_FILE, WALK_SLEPT, type WalkReport } from "../scripts/duties/demo-sandbox.ts";
import { sleepWake, stopLine } from "../scripts/duties/demo-sandbox-walk.ts";

const NOW = Date.parse("2026-12-03T04:07:03Z");
const REPORT_AT = Date.parse("2026-12-02T00:52:10Z");
const WALK_START = Date.parse("2026-12-03T02:36:33Z");
const STOP = Date.parse("2026-12-03T03:26:08Z");
const SYSCTL = (slept: string, woke: string) => [slept, woke].map(at => `{ sec = ${Date.parse(at) / 1000}, usec = 250000 } Thu Dec  3 00:00:00 2026`).join("\n") + "\n";
const HUNG = "demo-sandbox-walk: the walk ran past 45 min and stopped";

const report: WalkReport = {
  stats: { startTime: new Date(REPORT_AT).toISOString() },
  suites: [{ file: "demo-sandbox-walk.ts", specs: [{ title: "kbeauty-brand: every browser and server request stays on localhost", file: "demo-sandbox-walk.ts", tests: [{ results: [{ status: "passed", annotations: [
    { type: "page-timing", description: JSON.stringify({ scenario: "kbeauty-brand", path: "/app", switches: [{ ms: 500, long_ms: 0 }], loads: [{ ms: 900, long_ms: 100 }] }) },
  ] }] }] }] }],
};

const run = async (err: string) => {
  let started = 0;
  const output = await measureSandbox({
    fetch: (async () => new Response("ok")) as unknown as typeof fetch,
    exec: async file => file === "ps" ? "" : "[]",
    now: () => NOW,
    read: async path => {
      if (path.endsWith(WALK_FILE)) return JSON.stringify(report);
      if (path.endsWith(WALK_ERR_FILE)) return err;
      if (path.endsWith(".log")) return "";
      throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    },
    mtime: async path => path.endsWith(WALK_ERR_FILE) ? STOP : REPORT_AT,
    repo: "/repo",
    platform: "darwin",
    pm2: { bin: "pm2", home: "/pm2", zone: "UTC" },
    startWalk: () => { started++; return 31277; },
  });
  const kinds = (kind: string) => (output.flagged ?? []).filter(slice => slice.kind === kind).map(slice => slice.excerpt);
  return { output, started, kinds };
};

test("sleepWake reads sysctl's kern.sleeptime and kern.waketime", () => {
  assert.deepEqual(sleepWake(SYSCTL("2026-12-03T02:52:10Z", "2026-12-03T03:26:07Z")), { sleptAt: Date.parse("2026-12-03T02:52:10.250Z"), wokeAt: Date.parse("2026-12-03T03:26:07.250Z") });
  assert.equal(sleepWake("sysctl: unknown oid 'kern.waketime'\n"), null);
});

test("the 45 min stop names the Mac's sleep when it slept or woke after the walk started, and a hang on an awake Mac keeps the old line", () => {
  const slept = stopLine(WALK_START, STOP, sleepWake(SYSCTL("2026-12-03T02:52:10Z", "2026-12-03T03:26:07Z")));
  assert.equal(slept, `${WALK_SLEPT}the walk started 02:36:33Z and stopped 03:26:08Z, and the Mac last slept at 02:52:10Z and woke at 03:26:07Z, so the walk stopped with no report`);
  assert.equal(stopLine(WALK_START, STOP, sleepWake(SYSCTL("2026-12-02T14:00:00Z", "2026-12-03T02:30:00Z"))), HUNG, "a Mac awake the whole walk");
  assert.equal(stopLine(WALK_START, STOP, null), HUNG, "no sysctl reading");
});

test("a walk the Mac slept through reads as a gap: walk_problems 0, no slowest_page_ms, and the next walk starts", async () => {
  const { output, kinds, started } = await run(stopLine(WALK_START, STOP, sleepWake(SYSCTL("2026-12-03T02:52:10Z", "2026-12-03T03:26:07Z"))) + "\n");
  assert.equal(output.metrics.walk_problems, 0);
  assert.ok(!("slowest_page_ms" in output.metrics));
  assert.deepEqual(kinds("walk_stale"), []);
  assert.deepEqual(kinds("walk_command"), []);
  assert.match(kinds("gap")[0]!, /over 25 h ago, and the walk started after it stopped because the Mac slept during it, so walk_problems does not count it: the walk started 02:36:33Z/);
  assert.equal(started, 1);
});

test("a walk that hung 45 min on an awake Mac still counts in walk_problems", async () => {
  const { output, kinds, started } = await run(HUNG + "\n");
  assert.equal(output.metrics.walk_problems, 1);
  assert.equal(kinds("walk_stale").length, 1);
  assert.match(kinds("walk_command")[0]!, /the walk ran past 45 min and stopped/);
  assert.equal(started, 1);
});
