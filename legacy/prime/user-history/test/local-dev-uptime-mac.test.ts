// Guards d1's Mac metrics: mac_servers_not_answering from ssh, and mac_unusable_min from the Mac usable watch, which replaced the one-sample
// load-under-20 check on 10-23 (~/work/mac-load-root-cause/metric-findings.md on us-metal02). Vent :8791 and the crawler API :8787 joined the servers on 10-27, and
// mac_convex_push_stale reads the Mac's Convex watcher, whose pushes all failed from 10-22 to 10-27 while its status read healthy.
// store_box_swap_used_mb joined on 10-27, after the M2 Air store box reached 8.5 GB of swap and local Convex schema evals passed 1 s.
// convex_push_stale reads us-metal02's own watcher, whose pushes all failed from 10-24 to 10-27 while a retry kept its newest push at running.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WatchLine } from "../src/mac-usable-watch.ts";
import { hostAwayOf, judge, type DutyMetric, type FlaggedSlice } from "../src/shared/chat-duties.ts";
import { type UptimeDeps, measureUptime } from "../scripts/duties/local-dev-uptime.ts";
import { convexCommand, convexPushStale, crawlerHeld, LOCAL_CONVEX_COMMAND, MAC_COMMAND, measureLocalConvex, MAC_RETRY_MS, MAC_WINDOW_MS, MAC_PORTS, macDown, macLastReadOf, macLastSeen, macRedHolders, macUnusableMinutes, MAC_UNREAD_DAYS, measureMac, measureStoreBox, parseConvexReading, parseMacReading, parseStoreBox, STORE_BOX, STORE_COMMAND, STORE_VM_IO_FULL_PCT, uptimeLights } from "../scripts/duties/local-dev-uptime.ts";

const push = (outcome: string, at: string, lastGoodAt: string | null) =>
  `convex-push {  "count": 1,  "watchers": [],  "push": {    "outcome": "${outcome}",    "at": "${at}",    "reason": ${outcome === "failed" ? '"schema eval timed out (1s)"' : "null"},    "lastGoodAt": ${lastGoodAt ? `"${lastGoodAt}"` : "null"}  }}\n`;
const reading = (load: string, free: number, codes: [string, string, string?, string?, string?], convex = push("ok", "2026-10-28T02:44:38", "2026-10-28T02:44:38") + "convex-src 2026-10-28T02:40:00\n") =>
  `{ ${load} 6.95 7.77 }\nThe system has 34359738368 (2097152 pages with a page size of 16384).\nSystem-wide memory free percentage: ${free}%\nport 5174 ${codes[0]}\nport 5180 ${codes[1]}\nport 8791 ${codes[2] ?? "200"}\nport 8787 ${codes[3] ?? "200"}\nport 3210 ${codes[4] ?? "200"}\n${convex}`;
const minute = (kernelTaskPct: number, swapoutsPerS = 0, at = "2026-10-23T04:39:00.000Z"): WatchLine => ({ host: "us-metal02", at, usable: null, workers: 0, workerGb: 0, top: [],
  hosts: [{ name: "mac", usable: { pressureLevel: 1, swapoutsPerS, kernelTaskPct }, workers: 0, workerGb: 0, top: [] }] } as unknown as WatchLine);

test("parses load, free memory and each dev server's code", () => {
  assert.deepEqual(parseMacReading(reading("7.26", 37, ["200", "200"], "")), { load1: 7.26, freePct: 37, ports: { 5174: "200", 5180: "200", 8791: "200", 8787: "200", 3210: "200" } });
  assert.throws(() => parseMacReading("ssh banner only\n"), /unparsed Mac reading/);
});

test("a high load is detail, and only a dev server with no 200 counts", () => {
  assert.deepEqual(macDown(parseMacReading(reading("38.59", 43, ["200", "200"]))), []);
  assert.deepEqual(macDown(parseMacReading(reading("7.26", 37, ["200", "000"]))), ["design demo :5180 gave no answer"]);
});

test("Vent :8791 is probed on /healthz, and a Vent with no answer counts as a server down", () => {
  assert.match(MAC_COMMAND, /http:\/\/localhost:8791\/healthz/);
  assert.match(MAC_COMMAND, /http:\/\/localhost:5174\/;/);
  assert.deepEqual(macDown(parseMacReading(reading("7.26", 37, ["200", "200", "000"]))), ["Vent :8791 gave no answer"]);
});

test("the crawler API is probed at the local Vent's target URL on /health under the 8787 key, and a crawler with no 200 counts as a server down", () => {
  assert.match(MAC_COMMAND, /-w 'port 8787 %\{http_code\}\\n' \$\(sed -n 's\/\^CRAWLER_API_URL=\/\/p' "\$HOME\/Documents\/Github\/auto-sns-agent\/\.cache\/dev\/vent-crawler\.env" 2>\/dev\/null\)\/health;/);
  assert.deepEqual(macDown(parseMacReading(reading("7.26", 37, ["200", "200", "200", "000"]))), ["crawler API :8787 gave no answer"]);
});

test("the Convex forward :3210 counts as down when /version gives no HTTP answer in 5 s, though its socat accepts the connect (11-03)", () => {
  assert.match(MAC_COMMAND, /curl -s -o \/dev\/null -m 5 -w 'port 3210 %\{http_code\}\\n' http:\/\/localhost:3210\/version;/);
  assert.deepEqual(macDown(parseMacReading(reading("7.26", 37, ["200", "200", "200", "200", "000"]))), ["Convex :3210 gave no answer"]);
});

test("the Convex push is stale only when the newest push failed and no good push came after the newest convex/ change", () => {
  const stale = (convex: string) => convexPushStale(parseMacReading(reading("7.26", 37, ["200", "200"], convex)))?.stale;
  assert.equal(stale(push("ok", "2026-10-28T02:44:38", "2026-10-28T02:44:38") + "convex-src 2026-10-28T02:50:00\n"), false);
  assert.equal(stale(push("failed", "2026-10-27T09:00:00", "2026-10-23T02:49:00") + "convex-src 2026-10-27T08:59:58\n"), true);
  assert.equal(stale(push("failed", "2026-10-27T09:00:00", null) + "convex-src 2026-10-27T08:59:58\n"), true);
  assert.equal(stale(push("failed", "2026-10-27T09:00:00", "2026-10-27T08:00:00") + "convex-src 2026-10-27T07:00:00\n"), false);
  assert.equal(stale(push("running", "2026-10-27T09:00:00", "2026-10-23T02:49:00") + "convex-src 2026-10-27T08:59:58\n"), false);
  assert.equal(stale("convex-push \nconvex-src 2026-10-27T08:59:58\n"), undefined);
  assert.equal(stale("convex-push {not json\nconvex-src \n"), undefined);
});

test("counts the watched minutes that read unusable, by cause", () => {
  assert.deepEqual(macUnusableMinutes([minute(25, 0, "2026-10-23T04:39:30.000Z"), minute(123, 11971, "2026-10-23T04:40:30.000Z"), minute(108, 0, "2026-10-23T04:41:30.000Z")]),
    { read: 3, unusable: 2, by: { swapouts: 1, kernel_task: 2 }, lastAt: Date.parse("2026-10-23T04:41:30.000Z") });
});

test("two watch lines in one clock minute count as one minute, as at 20:16:10Z and 20:16:30Z on 10-27", () => {
  assert.deepEqual(macUnusableMinutes([minute(94, 10758, "2026-10-27T20:16:10.870Z"), minute(114, 4364, "2026-10-27T20:16:30.013Z"), minute(25, 0, "2026-10-27T20:17:30.000Z")]),
    { read: 2, unusable: 1, by: { swapouts: 1, kernel_task: 1 }, lastAt: Date.parse("2026-10-27T20:16:30.013Z") });
});

// 11-25 10:27:30Z: the Mac swapped out 7,690 pages a second at pressure 1 while the owner's closed tabs took swap from 12.3 to 9.2 GB. d7 read
// that minute usable and d12 counted it unusable until both judged it with swapFellAt.
test("a pressure 1 swapouts minute whose swap fell counts 0, and one at warn pressure still counts 1", () => {
  const swapped = (at: string, pressureLevel: number, swapoutsPerS: number, swapGb: number): WatchLine => ({ host: "us-metal02", at, usable: null, workers: 0, workerGb: 0, top: [],
    hosts: [{ name: "mac", usable: { pressureLevel, swapoutsPerS, kernelTaskPct: 20 }, workers: 0, workerGb: 0, top: [], swapGb }] } as unknown as WatchLine);
  assert.equal(macUnusableMinutes([swapped("2026-11-25T10:26:30.000Z", 1, 0, 12.3), swapped("2026-11-25T10:27:30.000Z", 1, 7690, 9.2)]).unusable, 0);
  assert.deepEqual(macUnusableMinutes([swapped("2026-11-25T10:26:30.000Z", 2, 0, 12.3), swapped("2026-11-25T10:27:30.000Z", 2, 7690, 9.2)]).by, { swapouts: 1 });
  assert.equal(macUnusableMinutes([swapped("2026-11-25T10:26:30.000Z", 1, 0, 9.2), swapped("2026-11-25T10:27:30.000Z", 1, 7690, 12.3)]).unusable, 1);
});

test("the unusable excerpt names each red minute's largest owner and the newest one's groups, so the owner's own Chrome reads apart from agent load (p754)", async () => {
  const held = (at: string, label: string, swapoutsPerS: number): WatchLine => ({ host: "us-metal02", at, usable: null, workers: 0, workerGb: 0, top: [], hosts: [{ name: "mac",
    usable: { pressureLevel: 2, swapoutsPerS, kernelTaskPct: 20, owners: [{ owner: "x", label, gb: 21.5 }], groups: { browsers: 28.38, agents: 3.27 } }, workers: 0, workerGb: 0, top: [] }] } as unknown as WatchLine);
  const result = await measureMac({ platform: "linux", exec: async () => reading("4.5", 44, ["200", "200"]), wait: async () => {},
    watch: async () => [held("2026-11-03T14:10:30.000Z", "run_mps_bench.sh", 9000), held("2026-11-04T03:53:30.000Z", "Google Chrome", 0), held("2026-11-04T03:54:30.014Z", "Google Chrome", 8014)] }, 0);
  assert.equal(result.flagged[0]!.excerpt, "Mac: 2 of 3 watched minutes in the last 24 h read unusable (swapouts 2; largest owner run_mps_bench.sh in 1, Google Chrome in 1; the newest at 03:54:30Z with browsers 28.38 GB, agents 3.27 GB)");
});

// 11-26 06:16:30Z: d12 named only Google Chrome, which held 16.75 GB all hour, while a job's vitest over ssh rose to 7.47 GB that minute.
test("the newest red minute names the owner that rose most since the line before", () => {
  const line = (at: string, swapoutsPerS: number, owners: { label: string; gb: number }[]): WatchLine => ({ host: "us-metal02", at, usable: null, workers: 0, workerGb: 0, top: [],
    hosts: [{ name: "mac", usable: { pressureLevel: swapoutsPerS ? 2 : 1, swapoutsPerS, kernelTaskPct: 20, owners: owners.map(owner => ({ owner: `x:${owner.label}`, ...owner })) },
      workers: 0, workerGb: 0, top: [] }] } as unknown as WatchLine);
  const day = macUnusableMinutes([line("2026-11-26T06:15:30.000Z", 0, [{ label: "Google Chrome", gb: 16.74 }]),
    line("2026-11-26T06:16:30.021Z", 9313, [{ label: "Google Chrome", gb: 16.75 }, { label: "sshd-session", gb: 7.47 }])]);
  assert.match(macRedHolders(day), /largest owner Google Chrome in 1; .*sshd-session rose most since the line before, by 7.47 GB/);
});

// 11-08 11:12:30Z: a us-metal02 job's check, run on the Mac over ssh, read as other:bash at 5.17 GB, and d1 named no job.
test("a red minute whose largest owner is a script carries the minute's largest job rig, and a browser owner does not", () => {
  const at = (when: string, owner: string, label: string): WatchLine => ({ host: "us-metal02", at: when, usable: null, workers: 0, workerGb: 0, top: [], hosts: [{ name: "mac",
    usable: { pressureLevel: 2, swapoutsPerS: 10686, kernelTaskPct: 20, owners: [{ owner, label, gb: 5.17 }], groups: { other: 6.2 } }, workers: 0, workerGb: 0, top: [],
    jobRigs: [{ dir: "scratch/01a1bad2-9505-72c1-9f7e-c9fb67d3c820", gb: 5.02, pids: 4, command: "node ../../packages/config/kit-check.mjs" }] }] } as unknown as WatchLine);
  assert.deepEqual(macUnusableMinutes([at("2026-11-08T11:12:30.000Z", "other:bash", "bash"), at("2026-11-08T11:20:30.000Z", "browser:chrome", "Google Chrome")]).ledBy,
    { "bash (job rig ~/scratch/01a1bad2-9505-72c1-9f7e-c9fb67d3c820)": 1, "Google Chrome": 1 });
});

test("mac_unusable_min reports its 24 h window and its newest unusable minute, so d9 reads old red minutes as a lagging window", async () => {
  const deps = { platform: "linux", exec: async () => reading("7.26", 37, ["200", "200"]), wait: async () => {} } as const;
  const red = await measureMac({ ...deps, watch: async () => [minute(113, 0, "2026-10-28T01:17:30.013Z"), minute(98, 10969, "2026-10-28T03:13:30.038Z"), minute(40, 0, "2026-10-28T06:24:30.000Z")] }, 0);
  assert.equal(red.metrics.mac_unusable_min, 2);
  assert.deepEqual({ lastEventAt: red.lastEventAt, windowMs: red.windowMs }, { lastEventAt: { mac_unusable_min: Date.parse("2026-10-28T03:13:30.038Z") }, windowMs: { mac_unusable_min: MAC_WINDOW_MS } });
  const clean = await measureMac({ ...deps, watch: async () => [minute(40)] }, 0);
  assert.deepEqual({ lastEventAt: clean.lastEventAt, windowMs: clean.windowMs }, { lastEventAt: undefined, windowMs: { mac_unusable_min: MAC_WINDOW_MS } });
});

test("a Mac ssh cannot reach is unreachable, and its watched minutes still count", async () => {
  const asleep = Object.assign(new Error("Command failed: ssh mac"), { code: 255 });
  const result = await measureMac({ platform: "linux", exec: async () => { throw asleep; }, watch: async () => [minute(25)], wait: async () => {} }, 0);
  assert.deepEqual(result.metrics, { mac_unusable_min: 0, mac_unreachable: 1 });
  // d12 wrote no n until 11-26, so agent factory's d7 flagged it no_sample_size; an asleep Mac reads its servers on n = 0.
  assert.deepEqual(result.n, { mac_unusable_min: 1, mac_servers_not_answering: 0 });
  const awake = await measureMac({ platform: "linux", exec: async () => reading("38.59", 43, ["200", "000"]), watch: async () => [minute(25), minute(140)], wait: async () => {} }, 0);
  assert.deepEqual(awake.metrics, { mac_unusable_min: 1, mac_servers_not_answering: 1, mac_unreachable: 0, mac_convex_push_stale: 0 });
  assert.deepEqual(awake.n, { mac_unusable_min: 1, mac_servers_not_answering: MAC_PORTS.length });
  const failing = await measureMac({ platform: "linux", exec: async () => reading("7.26", 37, ["200", "200"], push("failed", "2026-10-27T09:00:00", "2026-10-23T02:49:00") + "convex-src 2026-10-27T08:59:58\n"), watch: async () => [], wait: async () => {} }, 0);
  assert.deepEqual(failing.metrics, { mac_servers_not_answering: 0, mac_unreachable: 0, mac_convex_push_stale: 1 });
  assert.match(failing.flagged.find(item => item.kind === "mac_convex_stale")!.excerpt, /newest push failed at 2026-10-27T09:00:00: schema eval timed out \(1s\), last good push 2026-10-23T02:49:00/);
  const unread = await measureMac({ platform: "linux", exec: async () => reading("7.26", 37, ["200", "200"], "convex-push \n"), watch: async () => [], wait: async () => {} }, 0);
  assert.deepEqual(unread.metrics, { mac_servers_not_answering: 0, mac_unreachable: 0 });
});

test("a dev server that answers on the read 30 s later, as :5180 does after a pm2 restart, is no miss", async () => {
  const codes: [string, string][] = [["200", "000"], ["200", "200"]];
  const waits: number[] = [];
  const result = await measureMac({ platform: "linux", exec: async () => reading("7.26", 37, codes.shift()!), watch: async () => [], wait: async ms => { waits.push(ms); } }, 0);
  assert.deepEqual(result.metrics, { mac_servers_not_answering: 0, mac_unreachable: 0, mac_convex_push_stale: 0 });
  assert.deepEqual(waits, [MAC_RETRY_MS]);
});

const store = (used: string, level: number) => `total = 9216.00M  used = ${used}M  free = 690.56M  (encrypted)\n${level}\ncom.docker.krun  7995M 6458M\nsandboxd         5424M 5420M\nSystem Events    1186M 1184M\n`;

test("parses the store box's swap use, pressure level and top processes", () => {
  assert.deepEqual(parseStoreBox(store("8525.44", 2)), { swapUsedMb: 8525, pressureLevel: 2, top: ["com.docker.krun 7995M 6458M", "sandboxd 5424M 5420M", "System Events 1186M 1184M"] });
  assert.throws(() => parseStoreBox("Permission denied\n"), /unparsed store box reading/);
});

test("the store box over its swap line is flagged, under it is detail, and an unreachable box leaves the metric unmeasured", async () => {
  const calls: string[][] = [];
  const full = await measureStoreBox({ exec: async (file, args) => { calls.push([file, ...args]); return store("8525.44", 2); } }, 0);
  assert.deepEqual(calls, [["ssh", "-o", "BatchMode=yes", STORE_BOX, STORE_COMMAND]]);
  assert.deepEqual(full.metrics, { store_box_swap_used_mb: 8525 });
  assert.equal(full.flagged[0]!.kind, "store_box_swap");
  assert.match(full.flagged[0]!.excerpt, /8525 MB host swap used, over the 6000 MB line.*memory pressure warn, top com.docker.krun 7995M 6458M; sandboxd/);
  const freed = await measureStoreBox({ exec: async () => store("1431.06", 2) }, 0);
  assert.deepEqual(freed.metrics, { store_box_swap_used_mb: 1431 });
  assert.equal(freed.flagged[0]!.kind, "store_box");
  const away = await measureStoreBox({ exec: async () => { throw Object.assign(new Error("Command failed: ssh"), { code: 255 }); } }, 0);
  assert.deepEqual(away.metrics, {});
  assert.equal(away.flagged[0]!.kind, "store_box_unreachable");
});

test("the store box's Docker VM IO stall is flagged over its line while host swap reads fine, as when local Convex stalled on 11-03", async () => {
  const vm = (avg60: string) => `${store("1457.62", 1)}vm-io-full avg10=63.14 avg60=${avg60} avg300=46.37 total=97981372538\nvm-swap-total:       6291444 kB\nvm-swap-free:        2179072 kB\n`;
  assert.match(STORE_COMMAND, /docker run --rm alpine:latest cat \/proc\/pressure\/io \/proc\/meminfo/);
  const stalled = await measureStoreBox({ exec: async () => vm("62.38") }, 0);
  assert.deepEqual(stalled.metrics, { store_box_swap_used_mb: 1458, store_box_vm_io_full_pct: 62.38 });
  assert.equal(stalled.flagged[0]!.kind, "store_box_vm_io");
  assert.match(stalled.flagged[0]!.excerpt, new RegExp(`Docker VM IO full avg60 62.38%, over the ${STORE_VM_IO_FULL_PCT}% line.*VM swap 4016 MB; 1458 MB host swap used, memory`));
  assert.ok(!stalled.flagged[0]!.excerpt.includes("vm-"));
  const calm = await measureStoreBox({ exec: async () => vm("8.21") }, 0);
  assert.deepEqual(calm.metrics, { store_box_swap_used_mb: 1458, store_box_vm_io_full_pct: 8.21 });
  assert.equal(calm.flagged[0]!.kind, "store_box");
});

const localPush = (push: Record<string, string | null>, src: string) => `convex-push {"count": 1, "watchers": [], "push": ${JSON.stringify(push)}}\nconvex-src ${src}\n`;

test("this host's watcher is stale while a retry runs after a failed push and no push succeeded after the newest convex/ change", async () => {
  const calls: string[][] = [];
  const read = (text: string) => measureLocalConvex({ platform: "linux", exec: async (file, args) => { calls.push([file, ...args]); return text; } }, 0);
  const retrying = await read(localPush({ outcome: "running", at: "2026-10-27T20:37:13", reason: "Schema validation failed.", lastGoodAt: "2026-10-24T07:24:28", lastFailedAt: "2026-10-27T20:37:13" }, "2026-10-27T20:30:00"));
  assert.deepEqual(calls[0], ["sh", "-c", LOCAL_CONVEX_COMMAND]);
  assert.deepEqual(retrying.metrics, { convex_push_stale: 1 });
  assert.equal(retrying.flagged[0]!.kind, "convex_stale");
  assert.match(retrying.flagged[0]!.excerpt, /newest push running at 2026-10-27T20:37:13 after a push failed at 2026-10-27T20:37:13: Schema validation failed\., last good push 2026-10-24T07:24:28/);
  const healed = await read(localPush({ outcome: "running", at: "2026-10-27T20:41:04", reason: null, lastGoodAt: "2026-10-27T20:41:03", lastFailedAt: "2026-10-27T20:39:32" }, "2026-10-27T20:30:00"));
  assert.deepEqual(healed.metrics, { convex_push_stale: 0 });
  const unread = await read("convex-push \nconvex-src \n");
  assert.deepEqual(unread.metrics, {});
  assert.equal(unread.flagged[0]!.kind, "convex_read");
  assert.deepEqual(await measureLocalConvex({ platform: "darwin", exec: async () => { throw new Error("not called"); } }, 0), { metrics: {}, flagged: [] });
});

test("the local read lists GNU find mtimes cut to the pm2 stamp's 19 characters", () => {
  assert.match(LOCAL_CONVEX_COMMAND, /scripts\/repo\/agent\/convex-watcher\.mjs status --json/);
  assert.match(LOCAL_CONVEX_COMMAND, /-printf '%TY-%Tm-%TdT%TT\\n' \| cut -c1-19 \| sort \| tail -1/);
});

test("the shell line keeps a failed push's multi-line reason on one convex-push line", () => {
  const repo = mkdtempSync(join(tmpdir(), "d1-convex-"));
  try {
    mkdirSync(join(repo, "scripts/repo/agent"), { recursive: true });
    mkdirSync(join(repo, "convex"));
    writeFileSync(join(repo, "convex/a.ts"), "");
    const status = { push: { outcome: "running", at: "2026-10-28T07:19:41", reason: "TypeScript typecheck via `tsc` failed.\nconvex/x.ts:1:1 - error", lastGoodAt: "2026-10-28T07:16:44", lastFailedAt: "2026-10-28T07:18:18" } };
    writeFileSync(join(repo, "scripts/repo/agent/convex-watcher.mjs"), `console.log(${JSON.stringify(JSON.stringify(status, null, 2))});`);
    const text = execFileSync("/bin/sh", ["-c", convexCommand(process.execPath, repo, "-printf '%TY-%Tm-%TdT%TT\\n' | cut -c1-19")], { encoding: "utf8" });
    const parsed = parseConvexReading(text);
    assert.deepEqual(parsed.convexPush, status.push);
    assert.match(parsed.convexSrc ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// Since c97f586c (11-02) a run that leaves a counted metric unmeasured reads error. ops guy's d1 left mac_servers_not_answering unmeasured on each
// run the Mac slept through, with no host_away item, so those runs read a plain error that no host-back rerun would follow.
test("a Mac ssh and tailscale ping both miss is flagged host_away, so d1's error run waits for the Mac and reruns when it is back", async () => {
  const asleep = Object.assign(new Error("Command failed: ssh mac"), { code: 255 });
  const away: FlaggedSlice = { at: 0, kind: "host_away", host: "mac", excerpt: "the Mac answered no ssh and no tailscale ping" };
  const asked: string[] = [];
  const result = await measureMac({ platform: "linux", exec: async () => { throw asleep; }, watch: async () => [minute(25)], wait: async () => {},
    macAway: async what => { asked.push(what); return away; } }, 0);
  assert.equal(asked.length, 1);
  assert.equal(hostAwayOf({ metrics: result.metrics, flagged: result.flagged }), "mac");
  const metrics: DutyMetric[] = [{ key: "servers_not_answering", label: "s", op: "<=", target: 0, headline: true }, { key: "mac_unusable_min", label: "m", op: "<=", target: 0 },
    { key: "mac_servers_not_answering", label: "n", op: "<=", target: 0 }];
  const judged = judge(metrics, { metrics: { servers_not_answering: 0, ...result.metrics }, flagged: result.flagged });
  assert.equal(judged.verdict, "error");
  assert.ok(Object.values(judged.metrics).every(item => item.met), "every number it read is on target, so the runner reads the run as waiting");
});

// 5 of ops guy's 154 d1 runs read mac_read when exec's 30 s timeout killed an ssh to the sleeping Mac, which left mac_servers_not_answering unmeasured.
test("an ssh that exec's timeout killed counts as an unreachable Mac", async () => {
  const killed = Object.assign(new Error("Command failed: ssh mac"), { code: null, killed: true, signal: "SIGTERM" });
  const result = await measureMac({ platform: "linux", exec: async () => { throw killed; }, watch: async () => [minute(25)], wait: async () => {} }, 0);
  assert.deepEqual(result.metrics, { mac_unusable_min: 0, mac_unreachable: 1 });
  assert.deepEqual(result.flagged.map(item => item.kind), ["mac_usable", "mac_unreachable"]);
  const refused = await measureMac({ platform: "linux", exec: async () => { throw Object.assign(new Error("Command failed: ssh mac"), { code: 1 }); }, watch: async () => [], wait: async () => {} }, 0);
  assert.deepEqual(refused.flagged.map(item => item.kind), ["mac_read", "mac_read"]);
});

test("a Mac that answers a tailscale ping but not ssh gets no host_away, so its failed read stays a source error", async () => {
  const asleep = Object.assign(new Error("Command failed: ssh mac"), { code: 255 });
  const result = await measureMac({ platform: "linux", exec: async () => { throw asleep; }, watch: async () => [], wait: async () => {}, macAway: async () => undefined }, 0);
  assert.equal(hostAwayOf({ metrics: result.metrics, flagged: result.flagged }), undefined);
  assert.deepEqual(result.flagged.map(item => item.kind), ["mac_read", "mac_unreachable"]);
});

// 11-20 10:48:51Z: a job ran `docker compose stop crawler-v3` on the store box under c230, and each d1 run after it read :8787 as a down server.
test("a crawler API whose store box container was stopped on purpose is no miss, and a crashed or restarting one still is", async () => {
  const box = (line: string) => `${store("1457.62", 1)}${line}\n`;
  assert.match(STORE_COMMAND, /docker inspect -f 'crawler-v3 \{\{\.State\.Status\}\} \{\{\.State\.ExitCode\}\} \{\{\.RestartCount\}\}/);
  const stopped = parseStoreBox(box("crawler-v3 exited 0 0 2026-11-20T10:48:51.585814716Z"));
  assert.deepEqual(stopped.crawler, { status: "exited", exitCode: 0, restarts: 0, finishedAt: "2026-11-20T10:48:51.585814716Z" });
  assert.equal(stopped.top.length, 3);
  const mac = (crawler: string) => measureMac({ platform: "linux", exec: async () => reading("4.5", 44, ["200", "200", "200", "000"]), watch: async () => [], wait: async () => {} }, 0,
    measureStoreBox({ exec: async () => box(crawler) }, 0).then(result => result.crawler));
  const held = await mac("crawler-v3 exited 0 0 2026-11-20T10:48:51.585814716Z");
  assert.equal(held.metrics.mac_servers_not_answering, 0);
  assert.match(held.flagged.find(item => item.kind === "crawler_stopped")!.excerpt, /stopped on purpose \(exited 0 at 2026-11-20T10:48:51/);
  for (const line of ["crawler-v3 exited 1 0 2026-10-27T17:51:00Z", "crawler-v3 restarting 1 4116 2026-11-10T03:00:00Z", "crawler-v3 exited 137 0 2026-11-04T00:00:00Z", ""]) {
    const down = await mac(line);
    assert.equal(down.metrics.mac_servers_not_answering, 1, line);
    assert.ok(!down.flagged.some(item => item.kind === "crawler_stopped"), line);
  }
  assert.equal(crawlerHeld("502", stopped.crawler), false);
});

test("the lights read a sleeping Mac's servers and an unread store box as not measured, and the rest as numbers", () => {
  const awake = uptimeLights({ metrics: { servers_not_answering: 1, mac_unusable_min: 0, mac_servers_not_answering: 0, store_box_swap_used_mb: 2910, dev_node_off_pin: 0 },
    n: { servers_not_answering: 4, mac_unusable_min: 1440, mac_servers_not_answering: 5, store_box_swap_used_mb: 1, dev_node_off_pin: 2 }, flagged: [] });
  assert.deepEqual(awake.map(one => [one.label, one.value, one.color]), [
    ["local servers not answering", 1, "red"],
    ["minutes his Mac was unusable, 24 h", "0 min", "green"],
    ["Mac dev servers not answering", 0, "green"],
    ["swap used on the M2 Air store box", "2,910 MB", "green"],
    ["dev servers off the .node-version Node", 0, "green"],
  ]);
  const asleep = uptimeLights({ metrics: { servers_not_answering: 0, mac_unusable_min: 0, mac_unreachable: 1 },
    n: { servers_not_answering: 4, mac_unusable_min: 600, mac_servers_not_answering: 0, store_box_swap_used_mb: 0 }, flagged: [] });
  assert.deepEqual(asleep.map(one => [one.value, one.color]), [[0, "green"], ["0 min", "green"], ["no read on record", "red"], ["not measured", "amber"], ["not measured", "amber"]]);
});

// From 11-28 17:14 KST to 12-05 the Mac slept at every 08:08 run of d12, sw factory started no rerun when it woke, and the light read an
// amber "not measured" for a week (agent factory's d7 run 261205-061510, light_quiet).
test("a Mac servers light the run could not read on a Mac that is not away shows how long ago they were read, amber at first and red from MAC_UNREAD_DAYS", () => {
  const now = Date.parse("2026-12-05T06:15:00+09:00");
  const lastRead = Date.parse("2026-11-28T17:14:43+09:00");
  const asleep = (at: number) => uptimeLights({ metrics: { servers_not_answering: 0, mac_unreachable: 1 }, n: { mac_servers_not_answering: 0 }, flagged: [],
    macLastRead: { at, down: 0 } }, now)[2]!;
  assert.deepEqual(asleep(lastRead), { label: "Mac dev servers not answering", value: "not read for 6 days, 0 on 2026-11-28 KST", target: `at most 0, read within ${MAC_UNREAD_DAYS} days`, color: "red" });
  assert.deepEqual([asleep(now - 86_400_000).value, asleep(now - 86_400_000).color], ["not read for 1 day, 0 on 2026-12-04 KST", "amber"]);
  const awake = uptimeLights({ metrics: { mac_servers_not_answering: 1 }, n: { mac_servers_not_answering: 5 }, flagged: [], macLastRead: { at: lastRead, down: 0 } }, now)[2]!;
  assert.deepEqual([awake.value, awake.color], [1, "red"]);
});

test("the Mac's last read comes from the newest run whose Mac servers light read a number, under its old label too", () => {
  const runs = [
    { at: 5, lights: [{ label: "Mac dev servers not answering", value: "not measured", color: "amber" }] },
    { at: 4, lights: [] },
    { at: 3, lights: [{ label: "mac servers not answering", value: 0, color: "green" }] },
    { at: 2, lights: [{ label: "mac servers not answering", value: 2, color: "red" }] },
  ];
  assert.deepEqual(macLastReadOf(runs), { at: 3, down: 0 });
  assert.equal(macLastReadOf([runs[0], runs[1]]), undefined);
  assert.equal(macLastReadOf("not runs"), undefined);
});

test("a run keeps the Mac's last read in its state: a read sets it, and a run that cannot read the Mac carries it and says when it was", async () => {
  const at = Date.parse("2026-12-05T06:15:00+09:00");
  const deps = (macAnswers: boolean): UptimeDeps => ({
    fetch: (async () => new Response("ok")) as typeof fetch, now: () => at, platform: "linux", env: {},
    wiki: "https://us-metal02-dev.tail0c093d.ts.net:5176", pm2: { bin: "pm2", home: "/pm2" }, watch: async () => [], wait: async () => {},
    read: async path => { throw new Error(`ENOENT: ${path}`); },
    exec: async (file, args) => {
      if (macAnswers && file === "ssh" && args.at(-1) === MAC_COMMAND) return reading("4.5", 44, ["200", "000"]);
      throw Object.assign(new Error(`Command failed: ${file}`), { code: 255 });
    },
  });
  const read = await measureUptime(deps(true), { restarts: {}, mac: { at: 1, down: 0 } });
  assert.deepEqual(read.state?.mac, { at, down: 1 });
  assert.deepEqual(read.output.macLastRead, { at, down: 1 });
  const before = Date.parse("2026-11-28T17:14:43+09:00");
  const asleep = await measureUptime(deps(false), { restarts: {}, mac: { at: before, down: 0 } });
  assert.deepEqual(asleep.state?.mac, { at: before, down: 0 });
  assert.match(asleep.output.flagged?.find(item => item.kind === "mac_unread")?.excerpt ?? "", /^Mac dev servers were last read at 2026-11-28T08:14:43.000Z \(0 not answering\); the runner reruns this duty once the Mac is back$/);
  assert.equal(uptimeLights(asleep.output, at)[2]!.color, "red");
  const never = await measureUptime(deps(false), undefined);
  assert.equal(never.output.macLastRead, undefined);
  assert.equal(uptimeLights(never.output, at)[2]!.value, "no read on record");
});

// From 11-28 to 12-06 the light read red "not read for 7 days, 0 on 2026-11-28 KST" on 20 runs of d12, and every one of them found the Mac
// asleep or in a dark wake: ssh timed out and tailscale ping got no pong (fable auditor's sweep, 12-06 12:49 KST).
test("a run that finds the Mac away reads amber Mac away since the newest minute the watch saw it awake, never red with the stale count", async () => {
  const at = Date.parse("2026-12-06T12:31:46+09:00");
  const lastRead = Date.parse("2026-11-28T17:14:43+09:00");
  const awake = Date.parse("2026-12-05T17:41:30+09:00");
  const asked: number[] = [];
  const deps = (seen: number | undefined, away = true): UptimeDeps => ({
    fetch: (async () => new Response("ok")) as typeof fetch, now: () => at, platform: "linux", env: {},
    wiki: "https://us-metal02-dev.tail0c093d.ts.net:5176", pm2: { bin: "pm2", home: "/pm2" }, watch: async () => [], wait: async () => {},
    read: async path => { throw new Error(`ENOENT: ${path}`); },
    exec: async file => { throw Object.assign(new Error(`Command failed: ${file}`), { code: 255 }); },
    macAway: async () => away ? { at, kind: "host_away", host: "mac", excerpt: "the Mac answered no ssh and no tailscale ping" } : undefined,
    macSeen: async since => { asked.push(since); return seen; },
  });
  const run = await measureUptime(deps(awake), { restarts: {}, mac: { at: lastRead, down: 0 } });
  assert.deepEqual(asked, [lastRead], "the watch is read from the last read on");
  assert.deepEqual(run.output.macAway, { since: awake });
  assert.deepEqual(run.state?.mac, { at: lastRead, down: 0 });
  assert.deepEqual(uptimeLights(run.output, at)[2], { label: "Mac dev servers not answering", value: "Mac away since 2026-12-05 17:41 KST, last read 0 on 2026-11-28 KST",
    target: `at most 0, read within ${MAC_UNREAD_DAYS} days`, color: "amber" });
  assert.match(run.output.flagged?.find(item => item.kind === "mac_unread")?.excerpt ?? "", /the Mac is away since 2026-12-05T08:41:30\.000Z, so the runner reruns/);
  const unseen = await measureUptime(deps(undefined), { restarts: {}, mac: { at: lastRead, down: 0 } });
  assert.equal(uptimeLights(unseen.output, at)[2]!.value, "Mac away since 2026-11-28 17:14 KST, last read 0 on 2026-11-28 KST");
  const never = await measureUptime(deps(undefined), undefined);
  assert.deepEqual([uptimeLights(never.output, at)[2]!.value, uptimeLights(never.output, at)[2]!.color], ["Mac away, no read on record", "amber"]);
  const reached = await measureUptime(deps(awake, false), { restarts: {}, mac: { at: lastRead, down: 0 } });
  assert.equal(reached.output.macAway, undefined);
  assert.deepEqual([uptimeLights(reached.output, at)[2]!.value, uptimeLights(reached.output, at)[2]!.color], ["not read for 7 days, 0 on 2026-11-28 KST", "red"]);
});

test("the Mac was last seen at the newest watch line with a Mac reading, and a Linux reading named the Mac or an offline Mac line is not one", () => {
  const offline = { host: "us-metal02", at: "2026-12-06T03:00:00.000Z", usable: null, workers: 0, workerGb: 0, top: [],
    hosts: [{ name: "mac", usable: null, offline: true, workers: 0, workerGb: 0, top: [] }] } as unknown as WatchLine;
  assert.equal(macLastSeen([minute(25, 0, "2026-12-05T08:41:30.000Z"), minute(25, 0, "2026-12-04T18:00:00.000Z"), offline]), Date.parse("2026-12-05T08:41:30.000Z"));
  assert.equal(macLastSeen([offline]), undefined);
});
