/**
 * A page load's marks (web input-delay.ts `LoadMarks`): the request log keeps them on a load with every mark checked, and the speed duty
 * splits his loads by them (scripts/duties/api-speed.ts `pageLoads`).
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { pageLoads } from "../../scripts/duties/api-speed.ts";
import { inputDelays, type InputDelay } from "../../server/request-log.ts";

const minute = (opens: unknown[]) => ({
  id: "pg.1", keyMs: [], frames: 0, slowFrames: 0, slowMs: 0, frameMax: 0, gaps: 0, gapMax: 0, ageH: 0.02, room: "other", page: "visible", engine: "webkit", tauri: true, form: "event", opens,
});
const marks = { html: 260.4, files: 760, main: 1010, kept: 1180, mount: 1290 };

test("the request log keeps a load's marks rounded and drops a load whose marks are wrong or an open that has marks with no load", () => {
  const load = { ms: 1400, room: "other", drew: "kept", load: true, files: 245000, marks };
  assert.deepEqual(inputDelays({ input: [minute([load])] })[0]!.opens, [{ ms: 1400, room: "other", drew: "kept", load: true, files: 245000, marks: { ...marks, html: 260 } }]);
  const wire = { dns: 3.2, tcp: 200, tls: 410, first: 620 };
  assert.deepEqual(inputDelays({ input: [minute([{ ...load, marks: { ...marks, ...wire } }])] })[0]!.opens![0]!.marks, { ...marks, html: 260, ...wire, dns: 3 }, "a load keeps the HTML request's own marks");
  assert.deepEqual(inputDelays({ input: [minute([{ ...load, marks: { ...marks, tls: "x" } }])] }), [], "a wrong wire mark drops the minute");
  assert.deepEqual(inputDelays({ input: [minute([{ ...load, marks: undefined }])] })[0]!.opens, [{ ms: 1400, room: "other", drew: "kept", load: true, files: 245000 }], "a load from a page before the marks");
  for (const bad of [{ ...load, marks: { ...marks, kept: -1 } }, { ...load, marks: { html: 1 } }, { ...load, marks: "x" }, { ms: 50, room: "thread", drew: "kept", marks }])
    assert.deepEqual(inputDelays({ input: [minute([bad])] }), [], JSON.stringify(bad));
});

test("the speed duty splits his marked loads into the p50 of each part", () => {
  const line = (ms: number, m: typeof marks): InputDelay => ({ ...(inputDelays({ input: [minute([{ ms, room: "other", drew: "kept", load: true, files: 0, marks: m }])] })[0]!), at: 0, src: "input", via: "tailnet" });
  const loads = pageLoads([line(1400, marks), line(1000, { html: 240, files: 300, main: 600, kept: 700, mount: 800 }), { ...line(900, marks), via: "local" }]);
  assert.equal(loads.count, 2);
  assert.deepEqual(loads.split, { loads: 2, html: 240, files: 60, run: 250, kept: 100, mount: 100, paint: 110 });
});
