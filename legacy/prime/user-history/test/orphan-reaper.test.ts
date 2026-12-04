// Guards p661 (10-31): a Mac job's Chrome driver ran 2 days on us-metal02 after its job ended, so d2 stops a process only when its own env or its
// group names a session that ended over 1 h ago, and lists a group with no owner without signalling it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ENDED_FOR_MS, KILL_AFTER_MS, REAP_EVERY_MS, type Group, type ProcRow, type Verdict, containerGroups, decide, describe, groupProcesses, hostMatcher, kernelScopes, leftParent, missedByReaper, ownerOf, piThreadRow, readUnitHolds, readVerdicts, reader, remotePiJob, stopGroups, unitFileNames, unitOf, verdict } from "../src/orphan-reaper.ts";

const JOB = "01a183f7-0a0b-725c-984d-d59f150e6420";
const LIVE = "01a190a3-1b2e-74ad-88ca-f217e0f956a8";
const USER = "/user.slice/user-1001.slice/user@1001.service/app.slice";
const row = (pid: number, ppid: number, command: string, extra: Partial<ProcRow> = {}): ProcRow => ({ pid, ppid, started: 1000 + pid, bytes: 1 << 20, command,
  sessionDir: null, harnessSession: null, lcSession: null, sshFrom: null, prime: false, shared: false, cgroup: `${USER}/prime-agent-daemon.service`, cwd: null, ...extra });
const base = [row(4578, 1, "/usr/lib/systemd/systemd --user", { cgroup: `/user.slice/user-1001.slice/user@1001.service/init.scope` })];
const hosts = hostMatcher([{ name: "us-metal02", hostname: "us-metal02", address: "100.83.139.73" }, { name: "mac", hostname: "Sieuns-MacBook-Pro", address: "100.66.173.18" }]);
const group = (rows: ProcRow[], files: string[] = []) => groupProcesses([...base, ...rows], new Set(files), hosts, "us-metal02");

test("a Chrome with a wiped environ takes the owner of the detached driver it runs under, and the driver's ssh tag names the Mac job", () => {
  const groups = group([
    row(10, 4578, "node driver.mjs --port 47811", { lcSession: `${JOB}@Sieuns-MacBook-Pro`, sshFrom: "100.66.173.18" }),
    row(11, 10, "/opt/google/chrome/chrome --remote-debugging-pipe", { cgroup: `${USER}/app-com.google.Chrome-11.scope` }),
    row(12, 11, "/opt/google/chrome/chrome --type=renderer", { cgroup: `${USER}/app-com.google.Chrome-11.scope` }),
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0]!.pids.sort(), [10, 11, 12]);
  assert.deepEqual(groups[0]!.owners, [{ session: JOB, host: "mac" }]);
});

test("nothing under a live kernel, pm2, a service with a unit file, a container or an ssh mux master forms a group", () => {
  const groups = group([
    row(20, 4578, "/home/sieun/.local/share/prime-agent/releases/x/prime-agent --mode daemon", { prime: true }),
    row(21, 20, "python -m rlm.repl", { prime: true }),
    row(22, 21, "node server.mjs", { sessionDir: "/h/.prime/agent/session-artifacts/r/sub-1" }),
    row(30, 4578, "PM2 v6.0.0: God Daemon (/home/sieun/.pm2)", { shared: true }),
    row(31, 30, "node vite dev", { sessionDir: "/h/.prime/agent/session-artifacts/r/sub-1" }),
    row(40, 4578, "node chat-service.mjs", { cgroup: `${USER}/sieun-pi-chat.service` }),
    row(50, 900, "next-server", { cgroup: "/system.slice/docker-abc.scope" }),
    row(60, 4578, "ssh: /home/sieun/.ssh/cm/x [mux]"),
  ], ["sieun-pi-chat.service"]);
  assert.deepEqual(groups, []);
});

test("a transient unit is one group whose owner any member names, and a unit file keeps a service out", () => {
  const unit = `${USER}/aw-drv.service`;
  const groups = group([
    row(70, 4578, "/usr/bin/sh -c npx tsx driver.mts", { cgroup: unit, lcSession: `${JOB}@Sieuns-MacBook-Pro` }),
    row(71, 70, "chrome", { cgroup: `${USER}/app-org.chromium.Chromium-71.scope` }),
    row(72, 4578, "chrome-headless-shell", { cgroup: unit }),
  ]);
  assert.equal(groups.length, 2, "the reparented Chrome of the unit groups with the unit, its child Chrome with its tree");
  const byUnit = groups.find(entry => entry.unit === "aw-drv.service")!;
  assert.deepEqual(byUnit.pids.sort(), [70, 72]);
  assert.deepEqual(byUnit.owners, [{ session: JOB, host: "mac" }]);
  assert.equal(unitOf(`${USER}/aw-drv.service`), "aw-drv.service");
  assert.deepEqual([...unitFileNames("llm-wiki.service enabled enabled\naw-drv.service transient -\n")], ["llm-wiki.service"]);
});

test("11-03: a runner unit take-in.service started is kept like take-in.service, and one a transient unit started is still listed", () => {
  const land = `${USER}/convex-save-check-land-object-1089253.service`;
  const runner = "node scripts/repo/agent/convex-save-check.mjs run --session land-object";
  const groups = group([
    row(80, 4578, runner, { cgroup: land, ownerUnit: "take-in.service" }),
    row(81, 80, "node --test touched.test.mjs", { cgroup: land, ownerUnit: "take-in.service" }),
    row(90, 4578, runner, { cgroup: `${USER}/convex-save-check-land-object-90.service`, ownerUnit: "aw-drv.service" }),
  ], ["take-in.service"]);
  assert.deepEqual(groups.map(entry => entry.unit), ["convex-save-check-land-object-90.service"]);
});

test("11-22: a runner whose owner is a Komodo container and every process of a container scope are kept", () => {
  const groups = group([
    row(95, 4578, "node scripts/repo/agent/convex-save-check.mjs run", { cgroup: `${USER}/convex-save-check-probe-95.service`, ownerUnit: "komodo:box-services/ci-cache" }),
    row(96, 900, "node server.mjs", { cgroup: "/user.slice/user-serve.slice/docker-c285685a37f0.scope" }),
    row(97, 900, "node scripts/dev/ci-cache.mjs poll", { cgroup: "/dev.slice/docker-3c057784b74b.scope" }),
  ]);
  assert.deepEqual(groups, []);
});

test("RLM_SESSION_DIR on this box wins over the ssh tag, and a tag with no host takes the box its ssh came from", () => {
  const dir = "/home/sieun/.prime/agent/session-artifacts/01a11af8-962e-773d-a19a-ee4104011987";
  assert.deepEqual(ownerOf(row(1, 0, "x", { sessionDir: dir, lcSession: `${JOB}@Sieuns-MacBook-Pro` }), hosts, "us-metal02"),
    { session: "01a11af8-962e-773d-a19a-ee4104011987", host: "us-metal02", dir });
  assert.deepEqual(ownerOf(row(1, 0, "x", { lcSession: JOB, sshFrom: "100.66.173.18" }), hosts, "us-metal02"), { session: JOB, host: "mac" });
  assert.equal(ownerOf(row(1, 0, "x", { harnessSession: "95399ef6-9e52-4b9e-8d71-737332eee4dd-6769" }), hosts, "us-metal02"), null);
});

test("a pi-host thread's kernel dir defers to its LC_PRIME_SESSION tag", () => {
  // 11-04: convex-save-check runners of live pi-host threads read as orphan_unknown, because their kernel dir names no Prime transcript.
  const thread = "39ca7bbb-37a8-47e5-a06a-d6cea515b3cc";
  const dir = `/home/sieun/.prime/agent/pi-host/durable/session-artifacts/${thread}-15158`;
  assert.deepEqual(ownerOf(row(1, 0, "x", { sessionDir: dir, lcSession: `${thread}@us-metal02` }), hosts, "us-metal02"), { session: thread, host: "us-metal02" });
});

test("a session is live while its roster says running or idle, a wake waits, it is an unarchived chat or a job above it is live", () => {
  assert.equal(verdict({ rosterStatus: "idle", topLevel: false, endedAt: 1 }).state, "live");
  assert.equal(verdict({ rosterStatus: "inactive", live: "its board.wake is pending", topLevel: false, endedAt: 1 }).state, "live");
  assert.equal(verdict({ topLevel: true, endedAt: 1 }).state, "live");
  assert.equal(verdict({ topLevel: true, archived: true, endedAt: 1 }).state, "ended");
  assert.equal(verdict({ topLevel: false, endedAt: 1, parentLive: "its parent job is live" }).state, "live");
  assert.deepEqual(verdict({ rosterStatus: "inactive", topLevel: false, endedAt: 5 }), { state: "ended", at: 5, why: "it is not resident and nothing waits to wake it" });
  assert.equal(verdict({ topLevel: false, endedAt: null }).state, "unknown");
});

test("a group stops only when every owner ended over 1 h ago; a live owner, a recent end or an owner's host that did not answer holds it, and no owner lists it", () => {
  const now = 10 * ENDED_FOR_MS;
  const mk = (key: string, owners: Group["owners"]): Group => ({ key, root: 1, pids: [1], bytes: 0, started: 0, command: key, owners });
  const verdicts = new Map<string, Verdict>([[`mac/${JOB}`, { state: "ended", at: now - 2 * ENDED_FOR_MS, why: "" }],
    [`us-metal02/${LIVE}`, { state: "live", why: "its roster status is running" }], ["mac/recent", { state: "ended", at: now - 60_000, why: "" }], ["mac/asleep", { state: "unreachable", why: "mac did not answer" }]]);
  const decision = decide([mk("old", [{ session: JOB, host: "mac" }]), mk("mixed", [{ session: JOB, host: "mac" }, { session: LIVE, host: "us-metal02" }]),
    mk("recent", [{ session: "recent", host: "mac" }]), mk("asleep", [{ session: "asleep", host: "mac" }]), mk("none", [])], verdicts, now);
  assert.deepEqual(decision.stop.map(entry => entry.key), ["old"]);
  assert.deepEqual(decision.held.map(entry => entry.group.key), ["mixed", "recent", "asleep"]);
  assert.deepEqual(decision.unknown.map(entry => entry.key), ["none"]);
});

test("11-23: d2 counts a stopped group only once the 15 min reaper should have stopped it", () => {
  const now = 10 * ENDED_FOR_MS;
  const owned = (key: string): Group => ({ key, root: 1, pids: [1], bytes: 0, started: 0, command: key, owners: [{ session: key, host: "us-metal02" }] });
  const ended = (key: string, ago: number): [string, Verdict] => [`us-metal02/${key}`, { state: "ended", at: now - ago, why: "" }];
  const verdicts = new Map<string, Verdict>([ended("fresh", ENDED_FOR_MS + 11 * 60_000), ended("missed", ENDED_FOR_MS + REAP_EVERY_MS)]);
  assert.equal(missedByReaper(owned("fresh"), verdicts, now), false);
  assert.equal(missedByReaper(owned("missed"), verdicts, now), true);
  const worker = (started: number): Group => ({ key: "w", root: 1, pids: [1], bytes: 0, started, command: "python -c from multiprocessing.forkserver import main", owners: [] });
  assert.equal(missedByReaper(worker((now - ENDED_FOR_MS - 60_000) / 1000), verdicts, now), false);
  assert.equal(missedByReaper(worker((now - ENDED_FOR_MS - REAP_EVERY_MS) / 1000), verdicts, now), true);
});

test("the stop skips a reused pid, sends SIGTERM, and sends SIGKILL after 10 s only to the processes that still run", async () => {
  const rows = [row(1, 0, "a"), row(2, 0, "b"), row(3, 0, "c")];
  const sent: string[] = [];
  let waited = 0;
  let reads = 0;
  const result = await stopGroups([{ key: "g", root: 1, pids: [1, 2, 3], bytes: 0, started: 0, command: "", owners: [] }], rows, {
    starts: async () => reads++ === 0 ? new Map([[1, 1001], [2, 1002], [3, 9999]]) : new Map([[2, 1002]]),
    kill: (pid, signal) => { sent.push(`${signal} ${pid}`); },
    wait: async ms => { waited = ms; },
    stopContainer: async () => true,
  });
  assert.deepEqual(sent, ["SIGTERM 1", "SIGTERM 2", "SIGKILL 2"]);
  assert.equal(waited, KILL_AFTER_MS);
  assert.deepEqual(result, { signalled: [1, 2], killed: [2], containers: [] });
});

// 11-13: the ClickHouse rig fh-ch-test held 1.3 GiB on us-metal02 3 days after the follower-history job 01a1c526 started it with `docker run -d
// --rm`, and 7 h after that job was deleted, because a container's processes name no session. unit-env/docker now labels each run with its owner.
test("a labelled container with no restart policy is a group of its owner, stopped with docker stop once that owner ended over 1 h ago", async () => {
  const FH = "01a1c526-6baa-71bd-bef7-cb61aa719c82";
  const started = "2026-11-10T23:07:45.433713059Z";
  const container = (name: string, labels: Record<string, string> | null, restart: string) =>
    ({ Name: `/${name}`, Path: "/entrypoint.sh", Args: [], State: { Pid: 268833, StartedAt: started }, Config: { Image: "clickhouse/clickhouse-server:26.3.9.8", Labels: labels }, HostConfig: { RestartPolicy: { Name: restart } } });
  const groups = containerGroups([
    container("fh-ch-test", { "ai.virev.owner": `${FH}@us-metal02` }, "no"),
    container("mac-rig", { "ai.virev.owner": `${JOB}@Sieuns-MacBook-Pro` }, ""),
    container("kernel-rig", { "ai.virev.owner": "/h/.prime/agent/session-artifacts/r/sub-1" }, "no"),
    container("auto-sns-agent-clickhouse-1", { "ai.virev.owner": `${FH}@us-metal02`, "com.docker.compose.project": "auto-sns-agent" }, "unless-stopped"),
    container("us-metal02-slack-green-1", null, "unless-stopped"),
    container("modest_lehmann", {}, "no"),
  ], hosts, "us-metal02", () => 1_417_000_000);
  assert.deepEqual(groups.map(entry => [entry.key, entry.owners]), [
    ["container:fh-ch-test", [{ session: FH, host: "us-metal02" }]],
    ["container:mac-rig", [{ session: JOB, host: "mac" }]],
    ["container:kernel-rig", [{ session: "", host: "us-metal02", dir: "/h/.prime/agent/session-artifacts/r/sub-1" }]],
  ]);
  const [fh] = groups;
  assert.deepEqual({ pids: fh!.pids, bytes: fh!.bytes, started: fh!.started, command: fh!.command }, { pids: [], bytes: 1_417_000_000, started: Date.parse(started) / 1000, command: "clickhouse/clickhouse-server:26.3.9.8 /entrypoint.sh" });
  assert.ok(leftParent(fh!, []));
  const now = Date.parse("2026-11-13T14:55:00Z");
  const decision = decide([fh!], new Map([[`us-metal02/${FH}`, { state: "ended", at: Date.parse("2026-11-13T08:06:00Z"), why: "" }]]), now);
  assert.deepEqual(decision.stop.map(entry => entry.key), ["container:fh-ch-test"]);
  assert.match(describe(fh!, now), /^container fh-ch-test: 1351 MB, 63\.8 h, clickhouse/);
  const sent: string[] = [];
  const result = await stopGroups(decision.stop, [], { starts: async () => new Map(), kill: () => { sent.push("kill"); }, wait: async () => {}, stopContainer: async name => { sent.push(`docker stop ${name}`); return true; } });
  assert.deepEqual(sent, ["docker stop fh-ch-test"]);
  assert.deepEqual(result, { signalled: [], killed: [], containers: ["fh-ch-test"] });
});

test("a job's dir names its transcript, a pending wake keeps it live, and a live parent job holds an ended child", async () => {
  const home = await mkdtemp(join(tmpdir(), "orphan-reaper-"));
  try {
    const root = join(home, ".prime/agent/session-artifacts/01a11af8-962e-773d-a19a-ee4104011987");
    const parentDir = join(root, "sub-parent");
    const childDir = join(parentDir, "sub-child");
    const ids = { parent: "01a18aa9-438f-70b1-81d2-b9e9a19a7ed0", child: "01a18e2c-0436-776c-a83f-cbe605a11f75", lone: "01a189fd-2015-71f2-be40-9d4317453f72" };
    const loneDir = join(root, "sub-lone");
    for (const [dir, id] of [[parentDir, ids.parent], [childDir, ids.child], [loneDir, ids.lone]] as const) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${id}.jsonl`), "{}\n");
      await writeFile(join(dir, "rlm-subagent.json"), JSON.stringify({ sessionFile: join(dir, `${id}.jsonl`) }));
      await utimes(join(dir, `${id}.jsonl`), 1_000, 1_000);
    }
    const dataDir = join(home, "browser-chat");
    await mkdir(join(dataDir, "wakes"), { recursive: true });
    await writeFile(join(dataDir, "wakes", `${ids.parent}-time-1.json`), JSON.stringify({ session: ids.parent, on: { kind: "time", at: 9e15 }, note: "", since: 1 }));
    const groups: Group[] = [childDir, loneDir].map(dir => ({ key: dir, root: 1, pids: [1], bytes: 0, started: 0, command: "", owners: [{ session: "", host: "us-metal02", dir }] }));
    const verdicts = await readVerdicts(groups, { here: "us-metal02", home, dataDir, now: 5_000_000, remote: async () => "", piThread: async () => null,
      list: async () => JSON.stringify({ sessions: [{ sessionId: ids.child, rosterStatus: "inactive" }] }) });
    assert.equal(verdicts.get(`us-metal02/${ids.child}`)?.state, "live");
    assert.match((verdicts.get(`us-metal02/${ids.child}`) as { why: string }).why, /parent job 01a18aa9.*board\.wake/);
    assert.deepEqual(verdicts.get(`us-metal02/${ids.lone}`), { state: "ended", at: 1_000_000, why: "it is not resident and nothing waits to wake it" });
  } finally { await rm(home, { recursive: true, force: true }); }
});

// The pi-host half of p661: a pi thread's kernel and bash tool tag their processes with LC_PRIME_SESSION=<thread id>@<host> (pi-host owner-tag.ts), and a
// thread is the owner's chat, so its processes stop only once it is archived.
test("a pi-host thread from the durable index is live until it is archived, and an archived one has ended at its last update", async () => {
  const home = await mkdtemp(join(tmpdir(), "orphan-reaper-pi-"));
  try {
    const file = join(home, "index.sqlite");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)");
    const live = "39ca7bbb-37a8-47e5-a06a-d6cea515b3cc";
    const archived = "230bbdbf-1111-4222-8333-444455556666";
    db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(live, 0, 1_000);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(archived, 1, 2_000);
    db.close();
    assert.deepEqual(piThreadRow(file, live), { archived: false, updatedAt: 1_000 });
    assert.equal(piThreadRow(file, "01a10000-0000-7000-8000-000000000000"), null);
    assert.equal(piThreadRow(join(home, "none.sqlite"), live), null);
    const groups: Group[] = [live, archived].map(session => ({ key: session, root: 1, pids: [1], bytes: 0, started: 0, command: "", owners: [{ session, host: "us-metal02" }] }));
    const verdicts = await readVerdicts(groups, { here: "us-metal02", home, dataDir: join(home, "chat"), now: 9_000_000, remote: async () => "",
      list: async () => JSON.stringify({ sessions: [] }), piThread: async id => piThreadRow(file, id) });
    assert.equal(verdicts.get(`us-metal02/${live}`)?.state, "live");
    assert.deepEqual(verdicts.get(`us-metal02/${archived}`), { state: "ended", at: 2_000, why: "it is archived" });
    const tagged = group([row(80, 4578, "/usr/bin/sh -c python drive.py cold", { cgroup: `${USER}/vent-lat-cold.service`, lcSession: `${live}@us-metal02` })]);
    assert.deepEqual(tagged[0]!.owners, [{ session: live, host: "us-metal02" }]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

// The 10-31 miss: d2 stopped check4-sampler.service at 20:38Z. Its starter, the subagent 01a1935f-4388 (sub-af91d8cb) of the top-level chat
// 01a1935d, ended at 19:37Z, while 01a1935d recorded the unit with board.own and waited on a board.wake to read it after the next promote.
const CHAT = "01a1935d-b65f-752c-9215-65d1e346f5e5";
const STARTER = "01a1935f-4388-77ab-afa0-7cb13d3bbe9d";
const SAMPLER = "check4-sampler.service";
async function check4Rig(options: { wake: boolean; nested?: boolean }): Promise<{ home: string; dataDir: string; chatDir: string; ownerDir: string }> {
  const home = await mkdtemp(join(tmpdir(), "orphan-reaper-1031-"));
  const chatDir = join(home, ".prime/agent/session-artifacts", CHAT);
  const subDir = join(chatDir, "sub-af91d8cb");
  await mkdir(subDir, { recursive: true });
  await writeFile(join(subDir, `${STARTER}.jsonl`), "{}\n");
  await writeFile(join(subDir, "rlm-subagent.json"), JSON.stringify({ sessionFile: join(subDir, `${STARTER}.jsonl`) }));
  await utimes(join(subDir, `${STARTER}.jsonl`), 1_000, 1_000);
  const nestedDir = join(chatDir, "session-artifacts", STARTER);
  await mkdir(nestedDir, { recursive: true });
  await writeFile(join(chatDir, "owned.json"), JSON.stringify({ paths: [], units: [SAMPLER] }));
  const dataDir = join(home, "browser-chat");
  await mkdir(join(dataDir, "wakes"), { recursive: true });
  if (options.wake) await writeFile(join(dataDir, "wakes", `${CHAT}-check-1793473866766.json`),
    JSON.stringify({ session: CHAT, on: { kind: "check", command: "false", every: 300_000, at: 9e15 }, note: "p122 promote", since: 1793473866766 }));
  return { home, dataDir, chatDir, ownerDir: options.nested ? nestedDir : subDir };
}
const check4Context = (home: string, dataDir: string, chatStatus = "idle") => ({ here: "us-metal02", home, dataDir, now: 10 * ENDED_FOR_MS, remote: async () => "",
  piThread: async () => null, list: async () => JSON.stringify({ sessions: [{ sessionId: CHAT, rosterStatus: chatStatus }, { sessionId: STARTER, rosterStatus: "inactive" }] }) });
const samplerGroup = (owners: Group["owners"]): Group => ({ key: `unit:${SAMPLER}`, unit: SAMPLER, root: 1, pids: [1, 2], bytes: 0, started: 0, command: "/usr/bin/sh -c python3 check4-sampler.py", owners });

test("10-31: a job in <chat>/sub-<x> is held by its top-level chat's pending wake, which the walk past sub- dirs used to miss", async () => {
  const rig = await check4Rig({ wake: true });
  try {
    const group = samplerGroup([{ session: "", host: "us-metal02", dir: rig.ownerDir }]);
    const verdicts = await readVerdicts([group], check4Context(rig.home, rig.dataDir));
    const read = verdicts.get(`us-metal02/${STARTER}`);
    assert.equal(read?.state, "live");
    assert.match((read as { why: string }).why, new RegExp(`parent chat ${CHAT} is live: its board\\.wake is pending`));
    assert.deepEqual(decide([group], verdicts, 10 * ENDED_FOR_MS).stop, []);
  } finally { await rm(rig.home, { recursive: true, force: true }); }
});

test("10-31: a child in <chat>/session-artifacts/<uuid> finds its transcript in the chat's sub- dir and is held by the chat's wake", async () => {
  const rig = await check4Rig({ wake: true, nested: true });
  try {
    const group = samplerGroup([{ session: "", host: "us-metal02", dir: rig.ownerDir }]);
    const verdicts = await readVerdicts([group], check4Context(rig.home, rig.dataDir));
    assert.equal(group.owners[0]!.session, STARTER);
    assert.equal(verdicts.get(`us-metal02/${STARTER}`)?.state, "live");
  } finally { await rm(rig.home, { recursive: true, force: true }); }
});

test("an idle, unarchived top-level chat with no wake does not hold its ended job's leftovers, and a running one does", async () => {
  const rig = await check4Rig({ wake: false });
  try {
    const group = samplerGroup([{ session: "", host: "us-metal02", dir: rig.ownerDir }]);
    assert.deepEqual(await readVerdicts([group], check4Context(rig.home, rig.dataDir)), new Map([[`us-metal02/${STARTER}`,
      { state: "ended", at: 1_000_000, why: "it is not resident and nothing waits to wake it" }]]));
    const running = await readVerdicts([samplerGroup([{ session: "", host: "us-metal02", dir: rig.ownerDir }])], check4Context(rig.home, rig.dataDir, "running"));
    assert.match((running.get(`us-metal02/${STARTER}`) as { why: string }).why, /parent chat .* its roster status is running/);
  } finally { await rm(rig.home, { recursive: true, force: true }); }
});

test("10-31: a unit a live session recorded with board.own is held even when the owner its env names ended, and only while that session is live", async () => {
  const ended = new Map<string, Verdict>([[`us-metal02/${STARTER}`, { state: "ended", at: 0, why: "" }]]);
  const live = await check4Rig({ wake: true });
  try {
    const group = samplerGroup([{ session: STARTER, host: "us-metal02" }]);
    const holds = await readUnitHolds([group, { ...samplerGroup([]), key: "unit:other.service", unit: "other.service" }], check4Context(live.home, live.dataDir));
    assert.deepEqual([...holds.keys()], [SAMPLER]);
    assert.match(holds.get(SAMPLER)!, new RegExp(`${CHAT} recorded ${SAMPLER} with board\\.own and is live`));
    const decision = decide([group, samplerGroup([])], ended, 10 * ENDED_FOR_MS, holds);
    assert.deepEqual([decision.stop.length, decision.held.length, decision.unknown.length], [0, 2, 0]);
  } finally { await rm(live.home, { recursive: true, force: true }); }
  const gone = await check4Rig({ wake: false });
  try {
    await mkdir(join(gone.home, ".prime/agent/sessions"), { recursive: true });
    await writeFile(join(gone.home, ".prime/agent/sessions", `${CHAT}.jsonl`), `${JSON.stringify({ type: "session", id: CHAT })}\n` +
      `${JSON.stringify({ type: "session_state", id: "s1", state: { status: "archived", reason: "owner_archive" } })}\n`);
    const archived = { ...check4Context(gone.home, gone.dataDir, "inactive"), list: async () => JSON.stringify({ sessions: [] }) };
    assert.equal((await readUnitHolds([samplerGroup([])], archived)).size, 0);
  } finally { await rm(gone.home, { recursive: true, force: true }); }
});

// Guards 11-20: the live pi-host thread 28350de8 recorded p106-fx-new.service with board.own in its kernel dir under pi-host/durable/session-artifacts,
// which the walk of ~/.prime/agent/session-artifacts never read, so d2 listed the unit as orphan_unknown.
test("11-20: a unit a pi-host thread recorded with board.own in its kernel dir is held until the thread is archived", async () => {
  const home = await mkdtemp(join(tmpdir(), "orphan-reaper-pi-own-"));
  try {
    const thread = "28350de8-55d3-46c6-bcf5-a440f7956d17";
    const unit = "p106-fx-new.service";
    const dir = join(home, ".prime/agent/pi-host/durable/session-artifacts", `${thread}-61`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "owned.json"), JSON.stringify({ paths: [], units: [unit] }));
    const fixture: Group = { key: `unit:${unit}`, unit, root: 1, pids: [1, 2, 3], bytes: 0, started: 0, command: "node --import tsx server/main.ts --fixture", owners: [] };
    const context = (archived: boolean) => ({ here: "us-metal02", home, dataDir: join(home, "chat"), now: 10 * ENDED_FOR_MS, remote: async () => "",
      list: async () => JSON.stringify({ sessions: [] }), piThread: async (id: string) => id === thread ? { archived, updatedAt: 1_000 } : null });
    const holds = await readUnitHolds([fixture], context(false));
    assert.match(holds.get(unit) ?? "", new RegExp(`${thread} recorded ${unit} with board\\.own and is live`));
    assert.deepEqual(decide([fixture], new Map(), 10 * ENDED_FOR_MS, holds).unknown, []);
    assert.equal((await readUnitHolds([fixture], context(true))).size, 0);
  } finally { await rm(home, { recursive: true, force: true }); }
});

// Guards 11-13: `prime-agent list --all` passed the Prime CLI's fixed 30 s daemon timeout three times from 15:18Z, and each failure lost d2's whole
// orphan read, while a herd of such lists held every other daemon call up to 657 s. The read now asks the daemon only for its live list and
// reads a top-level session's archive state from its file.
test("the orphan read never asks for the full list, and reads a top-level chat's archive state from its file's last session_state", async () => {
  const rig = await check4Rig({ wake: false });
  try {
    const asked: unknown[][] = [];
    const sessions = join(rig.home, ".prime/agent/sessions");
    await mkdir(sessions, { recursive: true });
    const state = (status: string) => `${JSON.stringify({ type: "session_state", id: status, state: { status } })}\n`;
    await writeFile(join(sessions, `${CHAT}.jsonl`), `${JSON.stringify({ type: "session", id: CHAT })}\n${state("archived")}${state("active")}`);
    const context = { ...check4Context(rig.home, rig.dataDir, "inactive"), list: async (...args: unknown[]) => { asked.push(args); return JSON.stringify({ sessions: [] }); } };
    assert.equal((await readUnitHolds([samplerGroup([])], context)).size, 1, "a chat unarchived again holds the unit it recorded");
    await writeFile(join(sessions, `${CHAT}.jsonl`), `${JSON.stringify({ type: "session", id: CHAT })}\n${state("active")}${state("archived")}`);
    assert.equal((await readUnitHolds([samplerGroup([])], context)).size, 0, "an archived chat holds nothing");
    const verdicts = await readVerdicts([samplerGroup([{ session: CHAT, host: "us-metal02" }])], context);
    assert.deepEqual(verdicts.get(`us-metal02/${CHAT}`)?.state, "ended");
    assert.deepEqual(asked, [["us-metal02"], ["us-metal02"], ["us-metal02"]]);
  } finally { await rm(rig.home, { recursive: true, force: true }); }
});

test("a top-level session file that does not read leaves its archive state unknown, holds it as live and names the failure once", async () => {
  const rig = await check4Rig({ wake: false });
  try {
    let reads = 0;
    const context = { ...check4Context(rig.home, rig.dataDir, "inactive"), list: async () => JSON.stringify({ sessions: [] }),
      archived: () => { reads += 1; return null; } };
    const read = reader(context);
    const verdicts = await readVerdicts([samplerGroup([{ session: "", host: "us-metal02", dir: rig.chatDir }])], context, read);
    assert.equal(verdicts.get(`us-metal02/${CHAT}`)?.state, "live");
    assert.match((verdicts.get(`us-metal02/${CHAT}`) as { why: string }).why, new RegExp(`${CHAT}\\.jsonl did not read, so whether it is archived is unknown`));
    assert.equal((await readUnitHolds([samplerGroup([])], context, read)).size, 1);
    assert.equal(reads, 2);
    assert.match(read.failure() ?? "", new RegExp(`${CHAT}\\.jsonl did not read$`));
  } finally { await rm(rig.home, { recursive: true, force: true }); }
});

// Guards 11-02: the Mac's login shell is zsh, whose nomatch error failed every remote transcript lookup with an unmatched glob, so each Mac
// owner read "unknown" and d2 listed 22 orphan_unknown. bash -O failglob fails the same way zsh does; the lookup runs under sh -c, so it passes.
test("a Mac owner's transcript is found through a login shell that fails on an unmatched glob, and the host name matches in any case", async () => {
  const { execFile } = await import("node:child_process");
  const home = await mkdtemp(join(tmpdir(), "reaper-mac-"));
  try {
    const file = join(home, ".prime", "agent", "session-artifacts", "chat", "sub-a", `${JOB}.jsonl`);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{}\n");
    await utimes(file, 1_000, 1_000);
    const remote = (_host: string, command: string): Promise<string> => new Promise((done, fail) =>
      execFile("bash", ["-O", "failglob", "-c", command], { env: { ...process.env, HOME: home } }, (error, stdout) => error ? fail(error) : done(stdout)));
    const groups: Group[] = [{ key: "g", root: 1, pids: [1], bytes: 0, started: 0, command: "", owners: [{ session: JOB, host: "mac" }] }];
    const verdicts = await readVerdicts(groups, { here: "us-metal02", home: tmpdir(), dataDir: join(home, "chat"), now: 9_000_000, remote,
      list: async () => JSON.stringify({ sessions: [] }), piThread: async () => null });
    assert.equal(verdicts.get(`mac/${JOB}`)?.state, "ended");
    assert.equal(hosts("Mac"), "mac");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("11-03: a vitest fork worker or a multiprocessing forkserver that lost its parent stops even while the chat its env names is live", () => {
  const live = new Map<string, Verdict>([[`us-metal02/${LIVE}`, { state: "live", why: "its roster status is idle" }]]);
  const owners = [{ session: LIVE, host: "us-metal02" }];
  const at = (command: string): Group => ({ key: command, root: 1, pids: [1], bytes: 0, started: 0, command, owners });
  const vitest = at("/home/sieun/.local/node-v26.12.1-linux-x64/bin/node --experimental-import-meta-resolve --require /home/sieun/Documents/Github/auto-sns-agent/node_modules/vitest/suppress-warnings.cjs --conditions node".slice(0, 200));
  const forkserver = at("python -c import sys; from multiprocessing.forkserver import main; main(29, 30, ['__main__'])");
  const driver = at("node /scratch/chrome.mjs --user-data-dir=/scratch/profile");
  const decision = decide([vitest, forkserver, driver], live, 2 * ENDED_FOR_MS);
  assert.deepEqual(decision.stop.map(group => group.key), [vitest.key, forkserver.key]);
  assert.deepEqual(decision.held.map(entry => entry.group.key), [driver.key]);
});

test("a crashpad handler that a live Chrome names stays with it, while one whose Chrome is gone left its parent (11-04)", () => {
  // On 11-04 a Mac job's aside box on us-metal02 had two chrome_crashpad_handler under pid 1, listed as orphan_unknown while the Mac did not answer.
  const handler = row(1561414, 1, "/opt/google/chrome/chrome_crashpad_handler --monitor-self --database=/home/sieun/.config/google-chrome/Crash Reports");
  const chrome = row(1561424, 1561019, "/opt/google/chrome/chrome --type=zygote --no-sandbox --crashpad-handler-pid=1561414 --enable-crash-reporter=,");
  const group = (root: ProcRow): Group => ({ key: `pid ${root.pid}`, root: root.pid, pids: [root.pid], bytes: 1 << 20, started: root.started, command: root.command, owners: [] });
  assert.equal(leftParent(group(handler), [...base, handler, chrome]), false);
  assert.equal(leftParent(group(handler), [...base, handler]), true);
  const monitor = row(1561417, 1, "/opt/google/chrome/chrome_crashpad_handler --no-periodic-tasks --monitor-self-annotation=ptype=crashpad-handler", { started: handler.started });
  assert.equal(leftParent(group(monitor), [...base, handler, monitor, chrome]), false);
  assert.equal(leftParent(group(monitor), [...base, handler, monitor]), true);
  const shell = row(700, 600, "bash");
  assert.equal(leftParent(group(shell), [...base, row(600, 4578, "sshd"), shell]), false);
});

test("an orphan_unknown line names why its owner read as unknown", () => {
  // 11-04 10:17 d2 listed a live Mac job's walk server as orphan_unknown with no cause to read.
  const walk: Group = { key: "unit:funnel-walk.service", unit: "funnel-walk.service", root: 1, pids: [1], bytes: 0, started: 0, command: "node walk-server.mjs", owners: [{ session: JOB, host: "mac" }] };
  const line = describe(walk, 0, new Map<string, Verdict>([[`mac/${JOB}`, { state: "unknown", why: "mac did not answer: timeout" }]]));
  assert.match(line, /unread \(mac did not answer: timeout\)/);
});

// p481 (11-30): p466dd-fix0.service, the fixture server of a job of the pi-host thread 72ba1ed2, ran 15 h after its job, held as its
// thread's, and a thread lives for weeks. A transient unit now names the jobs it was started in, and the reaper judges it by them.
test("a pi-host job's transient unit is judged by its job: stopped an hour after the job ended, while its thread lives on", async () => {
  const thread = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";
  const tag = { lcSession: `${thread}@us-metal02`, lcJob: `${thread}:362058/379971` };
  const inUnit = row(90, 4578, "node server/main.ts --fixture", { cgroup: `${USER}/p466dd-fix0.service`, ...tag });
  assert.deepEqual(ownerOf(inUnit, hosts, "us-metal02"), { session: thread, host: "us-metal02", job: { jobs: [362058, 379971], outlives: false } });
  assert.deepEqual(ownerOf({ ...inUnit, lcJob: "01a183f7-0a0b-725c-984d-d59f150e6420:5" }, hosts, "us-metal02"), { session: thread, host: "us-metal02" }, "a job tag of another thread adds nothing");
  assert.deepEqual(ownerOf({ ...inUnit, lcJob: null, outlivesJob: true }, hosts, "us-metal02"), { session: thread, host: "us-metal02", outlives: true }, "what a root conversation started to outlive it");
  const groups = group([
    inUnit,
    row(91, 4578, "node server/main.ts --fixture", { cgroup: `${USER}/p466px-keep.service`, ...tag, outlivesJob: true }),
    row(92, 4578, "node release.mjs", { cgroup: `${USER}/p466dd-release.service`, lcSession: tag.lcSession, lcJob: `${thread}:362058/380008` }),
    row(93, 4578, "node suite.mjs", { cgroup: `${USER}/root-suite.service`, lcSession: tag.lcSession }),
    row(94, 1, "python -m http.server", tag),
  ]);
  const asked: string[] = [];
  const now = 20_000_000;
  const verdicts = await readVerdicts(groups, { here: "us-metal02", home: "/nonexistent", dataDir: "/nonexistent/chat", now, remote: async () => "",
    list: async () => JSON.stringify({ sessions: [] }), piThread: async () => ({ archived: false, updatedAt: now }),
    piJob: async (id, jobs, outlives) => {
      asked.push(`${id}:${jobs.join("/")}${outlives ? "+" : ""}`);
      if (outlives) return { state: "live", why: "it was started to outlive job 379971" };
      return jobs.at(-1) === 379971 ? { state: "ended", at: now - ENDED_FOR_MS - 1, why: "job 379971 has no task left" } : { state: "live", why: "job 380008 has a rlm.deliver task that is not over" };
    } });
  assert.deepEqual(asked, [`${thread}:362058/379971`, `${thread}:362058/379971+`, `${thread}:362058/380008`]);
  const decision = decide(groups, verdicts, now);
  assert.deepEqual(decision.stop.map(entry => entry.unit ?? `pid ${entry.root}`), ["p466dd-fix0.service", "pid 94"], "a detached process of the ended job stops with its unit");
  assert.deepEqual(decision.held.map(entry => entry.group.unit).sort(), ["p466dd-release.service", "p466px-keep.service", "root-suite.service"]);
  assert.match(describe(decision.stop[0]!, now, verdicts), /owner 72ba1ed2-e04e-4284-a4da-3547edb6a3d9 job 362058\/379971 on us-metal02 ended/);
});

test("a pi-host job's unit falls back to its thread when the job does not read, and ends with an archived thread", async () => {
  const thread = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";
  const owner = { session: thread, host: "us-metal02", job: { jobs: [5], outlives: false } };
  const groups: Group[] = [{ key: "unit:x.service", unit: "x.service", root: 1, pids: [1], bytes: 0, started: 0, command: "", owners: [owner] }];
  const context = { here: "us-metal02", home: "/nonexistent", dataDir: "/nonexistent/chat", now: 9_000_000, remote: async () => "", list: async () => JSON.stringify({ sessions: [] }) };
  const unread = await readVerdicts(groups, { ...context, piThread: async () => ({ archived: false, updatedAt: 1_000 }), piJob: async () => null });
  assert.equal(unread.get(`us-metal02/${thread}:5`)?.state, "live", "held as its live thread's");
  const failed = await readVerdicts(groups, { ...context, piThread: async () => ({ archived: false, updatedAt: 1_000 }), piJob: async () => { throw new Error("database is locked"); } });
  assert.equal(failed.get(`us-metal02/${thread}:5`)?.state, "live");
  const archived = await readVerdicts(groups, { ...context, piThread: async () => ({ archived: true, updatedAt: 2_000 }), piJob: async () => ({ state: "live", why: "x" }) });
  assert.deepEqual(archived.get(`us-metal02/${thread}:5`), { state: "ended", at: 2_000, why: "its thread is archived" });
});

// 11-30: a `vite.mjs serve` whose env named no session ran 25.8 h in the kernel scope of the job 72ba1ed2:363976, which rlm.delete_subagent
// had removed 10 h before, and `node /tmp/upg-test.mjs child` of the job thread c3ee453c listened on every address 15.7 h after its last run.
test("a process in a pi-host kernel's scope takes that kernel's conversation, and a thread that is a job ends with its last task", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orphan-reaper-scopes-"));
  try {
    const thread = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";
    const jobThread = "c3ee453c-674e-4e37-b1ab-3f104bdba502";
    const relay = (id: string, conversation: number) => `# transient\n[Unit]\nDescription=[systemd-run] /venv/bin/python kernel_relay.py --socket /run/user/1001/pi-rlm/kernel-${id}-${conversation}.sock -- /venv/bin/python -m rlm.repl\n`;
    await writeFile(join(dir, "pi-rlm-kernel-72ba1ed2-mx27elfi.scope"), relay(thread, 363976));
    await writeFile(join(dir, "pi-rlm-kernel-c3ee453c-mx2t9fnl.scope"), relay(jobThread, 1));
    await writeFile(join(dir, "app-chrome-1.scope"), "[Unit]\nDescription=Chrome\n");
    const scopes = await kernelScopes(dir);
    assert.deepEqual([...scopes], [["pi-rlm-kernel-72ba1ed2-mx27elfi.scope", { thread, conversation: 363976 }], ["pi-rlm-kernel-c3ee453c-mx2t9fnl.scope", { thread: jobThread, conversation: 1 }]]);
    assert.deepEqual([...await kernelScopes(join(dir, "none"))], []);
    const groups = groupProcesses([...base,
      row(95, 4578, "node spec-clean/vite.mjs serve 41703", { cgroup: `${USER}/pi-rlm-kernel-72ba1ed2-mx27elfi.scope` }),
      row(96, 4578, "node /tmp/upg-test.mjs child", { cgroup: `${USER}/pi-rlm-kernel-c3ee453c-mx2t9fnl.scope`, lcSession: `${jobThread}@us-metal02` }),
      row(97, 4578, "node other.mjs", { cgroup: `${USER}/app-chrome-1.scope` }),
    ], new Set(), hosts, "us-metal02", scopes);
    assert.deepEqual(groups.map(entry => entry.owners), [[{ session: thread, host: "us-metal02", job: { jobs: [363976], outlives: false } }], [{ session: jobThread, host: "us-metal02" }], []]);
    const now = 20_000_000;
    const context = { here: "us-metal02", home: "/nonexistent", dataDir: "/nonexistent/chat", now, remote: async () => "", list: async () => JSON.stringify({ sessions: [] }),
      piThread: async () => ({ archived: false, updatedAt: now }), piJob: async () => ({ state: "ended" as const, at: now - 2 * ENDED_FOR_MS, why: "job 363976 was removed" }) };
    const ended = await readVerdicts(groups, { ...context, piRootJob: async id => id === jobThread ? { state: "ended", at: now - 2 * ENDED_FOR_MS, why: "the job thread has no task left" } : null });
    assert.deepEqual(decide(groups, ended, now).stop.map(entry => entry.root), [95, 96]);
    const working = await readVerdicts(groups, { ...context, piRootJob: async () => ({ state: "live", why: "its conversation 1 has a pi.generation task that is not over" }) });
    assert.deepEqual(decide(groups, working, now).stop.map(entry => entry.root), [95], "a job thread that works holds its processes, as a work thread does (null)");
    const chat = await readVerdicts(groups, { ...context, piRootJob: async () => null });
    assert.deepEqual(decide(groups, chat, now).stop.map(entry => entry.root), [95]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a container's labels name the pi-host job that started it", () => {
  const thread = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";
  const groups = containerGroups([
    { Name: "/p224-rig", State: { Pid: 0 }, Config: { Image: "playwright", Labels: { "ai.virev.owner": `${thread}@us-metal02`, "ai.virev.job": `${thread}:5469` } }, HostConfig: { RestartPolicy: { Name: "no" } } },
    { Name: "/kept-rig", State: { Pid: 0 }, Config: { Image: "playwright", Labels: { "ai.virev.owner": `${thread}@us-metal02`, "ai.virev.job": `${thread}:5469`, "ai.virev.outlives-job": "the parent walks it" } }, HostConfig: { RestartPolicy: { Name: "" } } },
  ], hosts, "us-metal02");
  assert.deepEqual(groups.map(entry => [entry.container, entry.owners]), [
    ["p224-rig", [{ session: thread, host: "us-metal02", job: { jobs: [5469], outlives: false } }]],
    ["kept-rig", [{ session: thread, host: "us-metal02", job: { jobs: [5469], outlives: true } }]],
  ]);
});

// 12-05: three box Chrome runners that Mac jobs of the designer's thread started here over ssh ran up to 56 h after both jobs were removed.
// Their owner was a Mac pi-host job, which has no transcript, so the reaper read it as unknown and held it.
test("a Mac job's leftover on this box is judged by its job on the Mac, and stops an hour after the job was removed", async () => {
  const thread = "4f9dad47-ee36-446b-a689-7611335e0354";
  const box = (pid: number, job: number) => row(pid, 1, "node box.mjs", { lcSession: `${thread}@Sieuns-MacBook-Pro`, lcJob: `${thread}:${job}`, sshFrom: "100.66.173.18" });
  const groups = group([box(200, 18480), box(300, 18444)]);
  assert.deepEqual(groups.map(entry => entry.owners), [[{ session: thread, host: "mac", job: { jobs: [18480], outlives: false } }], [{ session: thread, host: "mac", job: { jobs: [18444], outlives: false } }]]);
  const now = 20_000_000;
  const asked: string[] = [];
  const verdicts = await readVerdicts(groups, { here: "us-metal02", home: "/nonexistent", dataDir: "/nonexistent/chat", now, remote: async () => "",
    list: async () => JSON.stringify({ sessions: [] }), piThread: async () => null,
    piJob: async (id, jobs, outlives, host) => {
      asked.push(`${host}:${id}:${jobs.join("/")}`);
      return jobs[0] === 18480 ? { state: "ended", at: now - 2 * ENDED_FOR_MS, why: "job 18480 was removed" } : { state: "live", why: "job 18444 has a pi.tool task that is not over" };
    } });
  assert.deepEqual(asked, [`mac:${thread}:18480`, `mac:${thread}:18444`]);
  const decision = decide(groups, verdicts, now);
  assert.deepEqual(decision.stop.map(entry => entry.root), [200]);
  assert.deepEqual(decision.held.map(entry => entry.group.root), [300]);
});

test("remotePiJob runs pi-job-state.ts on the job's box and reads its line", async () => {
  const home = await mkdtemp(join(tmpdir(), "orphan-reaper-remote-job-"));
  try {
    const thread = "4f9dad47-ee36-446b-a689-7611335e0354";
    const threads = join(home, ".prime/agent/pi-host/durable/threads");
    await mkdir(threads, { recursive: true });
    await mkdir(join(home, ".prime/agent/extensions"), { recursive: true });
    await symlink(dirname(dirname(fileURLToPath(import.meta.url))), join(home, ".prime/agent/extensions/user-history"));
    const db = new DatabaseSync(join(threads, `${thread}.sqlite`));
    db.exec(`CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER, record TEXT NOT NULL);
      CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, family INTEGER NOT NULL, key_value TEXT NOT NULL, scope_kind TEXT NOT NULL, owner_id INTEGER NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER, record TEXT NOT NULL);
      CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (document_id, seq));
      CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, abort_requested INTEGER NOT NULL, background INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL);
      INSERT INTO documents VALUES (1, '"rlm.child"', 0, '""', 'conversation', 18480, 0, NULL, '{}');`);
    db.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify({ status: "cancelled", endedAt: 1_796_276_516_158, deleted: true }));
    db.close();
    const remote = (command: string) => new Promise<string>((resolve, reject) => execFile("sh", ["-c", command], { env: { ...process.env, HOME: home, SHELL: "/bin/sh" } },
      (error, stdout, stderr) => (error ? reject(new Error(`${error.message}: ${stderr}`)) : resolve(stdout))));
    assert.deepEqual(await remotePiJob(remote, thread, [18480], false), { state: "ended", at: 1_796_276_516_158, why: "job 18480 was removed" });
    assert.equal(await remotePiJob(remote, thread, [18444], false), null, "a job with no record");
    await assert.rejects(remotePiJob(remote, "not-a-thread; rm -rf ~", [1], false), /not a job tag/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
