// 10-19 us-metal02 at 01:2xZ: /tmp, a tmpfs, held 9.2 GB with swap at 13.2 of 16 GB though no turn had run for most of the evening, 5.1 GB of it in
// 13,912 entries nobody held or named. The sweep deletes an entry once it sat unchanged for the idle window, no loaded or waking session names
// it and no process holds it, and keeps one with a live socket. It signals no process (10-19 02:06Z: a job's end SIGTERMed four release processes
// of other jobs that only named a shared helper's folder).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getHeapStatistics } from "node:v8";
import { ThreadIndex } from "../../../../packages/pi-host/src/durable/index-db.ts";
import { type InsideProcess, leftoverSource } from "../src/job-leftovers.ts";
import { keepersOf, namedIn, namedSince, piHostNamed, pruneCaches, sweepLines, sweepTmp, tmpEntries, type TmpEntry, type TmpSweepSource } from "../src/tmp-sweep.ts";

const HOUR = 3_600_000;

test("a sweep deletes the stale entries no keeper names and no process holds, signals nothing, and keeps the rest", async () => {
  const now = Date.parse("2026-10-19T02:00:00Z");
  const entry = (name: string, changedAgoMs: number, extra: Partial<TmpEntry> = {}): TmpEntry =>
    ({ path: `/tmp/${name}`, name, bornMs: now - 20 * HOUR, changedMs: now - changedAgoMs, liveSocket: false, ...extra });
  const proc = (pid: number, dir: string, extra: Partial<InsideProcess> = {}): InsideProcess =>
    ({ pid, bytes: 1, started: pid, command: "x", dir, session: null, prime: false, shared: false, ...extra });
  let removed: readonly string[] = [];
  let read: [string, number][] = [];
  const source: TmpSweepSource = {
    root: "/tmp", idleMs: () => 10 * 60_000, now: () => now,
    entries: async () => [entry("cs", 14 * HOUR), entry("fresh", 60_000), entry("sock", 3 * HOUR, { liveSocket: true }), entry("named", 5 * HOUR),
      entry("p8iso-old", 6 * HOUR), entry("served", 4 * HOUR), entry("kernel-cwd", 4 * HOUR), entry("pm2-cwd", 4 * HOUR), entry("fixture.git", 2 * HOUR)],
    keepers: async () => [{ sessionFile: "/s/a.jsonl" }],
    namedSince: async (file, since, root) => { read.push([file, since]); return namedIn('ran "python3 /tmp/named/x.py" and ls /tmp/cs-other /tmp/nope', root); },
    piHostNamed: async entries => new Map(entries.some(entry => entry.name === "fixture.git") ? [["fixture.git", "72ba1ed2"]] : []),
    inside: async paths => {
      assert.deepEqual([...paths].sort(), ["/tmp/cs", "/tmp/kernel-cwd", "/tmp/p8iso-old", "/tmp/pm2-cwd", "/tmp/served"]);
      return [proc(11, "/tmp/p8iso-old"), proc(12, "/tmp/p8iso-old"), proc(13, "/tmp/served", { session: "01a14fbe-0000-7000-8000-000000000001" }),
        proc(14, "/tmp/kernel-cwd", { prime: true }), proc(15, "/tmp/pm2-cwd", { shared: true })];
    },
    remove: async entries => { removed = entries.map(entry => entry.path); return entries.map(entry => ({ ...entry, bytes: 8192 })); },
    pruneCaches: async () => 4096,
  };
  const swept = await sweepTmp(source);
  assert.deepEqual([...removed].sort(), ["/tmp/cs"]);
  assert.equal(swept.cacheBytes, 4096);
  assert.deepEqual(read, [["/s/a.jsonl", now - 20 * HOUR]]);
  assert.deepEqual(Object.fromEntries(swept.kept.map(entry => [entry.path, entry.by])), {
    "/tmp/sock": { kind: "socket" }, "/tmp/named": { kind: "prime", session: "a" }, "/tmp/fixture.git": { kind: "pi-host", thread: "72ba1ed2" },
    "/tmp/p8iso-old": { kind: "process", pid: 11, command: "x" }, "/tmp/served": { kind: "process", pid: 13, command: "x" },
    "/tmp/kernel-cwd": { kind: "process", pid: 14, command: "x" }, "/tmp/pm2-cwd": { kind: "process", pid: 15, command: "x" },
  });

  read = [];
  removed = [];
  const off = await sweepTmp({ ...source, idleMs: () => null });
  assert.deepEqual(off, { removed: [], kept: [], cacheBytes: 0 });
  assert.deepEqual(read, []);
});

test("a sweep logs each deletion with its age and size, and each kept entry's reason once a day", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const logged = new Map<string, number>();
  const swept = { cacheBytes: 0, removed: [{ path: "/tmp/old", bornMs: now - 3 * HOUR, changedMs: now - 20 * 60_000, bytes: 3 * 1024 ** 2 }],
    kept: [{ path: "/tmp/fixture.git", by: { kind: "pi-host", thread: "72ba1ed2" } }, { path: "/tmp/run", by: { kind: "process", pid: 7, command: "node --test" } }] } as const;
  assert.deepEqual(sweepLines(swept, now, logged), [
    "tmp sweep: deleted 1 entries nobody held or named (3.0 MB), pruned 0 MB of compile cache",
    "tmp sweep: deleted /tmp/old, born 3.0 h ago, unchanged 20 min, 3.0 MB",
    "tmp sweep: kept /tmp/fixture.git, pi-host thread 72ba1ed2 names it",
    "tmp sweep: kept /tmp/run, process 7 (node --test) holds it",
  ]);
  const quiet = { cacheBytes: 0, removed: [], kept: swept.kept };
  assert.deepEqual(sweepLines(quiet, now + HOUR, logged), [], "a kept reason shows once a day");
  assert.deepEqual(sweepLines(quiet, now + 25 * HOUR, logged).length, 2);
  sweepLines({ cacheBytes: 0, removed: [], kept: [] }, now + 26 * HOUR, logged);
  assert.equal(logged.size, 0, "an entry no longer kept leaves the log state");
});

// 12-02 us-metal02: agent factory's driver (pi-host thread 72ba1ed2) made the bare remote /tmp/api-portal-landing.git for a test fixture and
// named it in its transcript, and the sweep deleted it at 09:40Z, 10:30Z and 11:10Z, since only Prime sessions counted as keepers.
test("a live pi-host thread that names an entry since its birth keeps it, through pi-host's own index", { skip: process.platform !== "linux" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "tmp-sweep-pi-"));
  const file = `${root}-index.sqlite`;
  t.after(() => { rmSync(root, { recursive: true, force: true }); for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true }); });
  for (const name of ["api-portal-landing.git", "api-portal-landing", "old-thread", "reborn", "nobody"]) mkdirSync(join(root, name));
  const now = Date.now();
  const index = new ThreadIndex(file);
  const thread = (id: string, updatedAt: number) => index.insertThread({ id, name: id, provider: "p", modelId: "m", thinkingLevel: "medium", cwd: "/", createdAt: updatedAt, updatedAt });
  thread("live", now - HOUR);
  thread("stale", now - 30 * HOUR);
  index.addEntries("live", [
    { thread: "live", conversation: 0, entryId: 1, kind: "pi.tool-result", author: "tool:bash", at: now - 5 * HOUR, text: `made ${root}/reborn` },
    { thread: "live", conversation: 3, entryId: 2, kind: "pi.assistant", author: "m", at: now - HOUR,
      text: `ipython {"code":"bash('git init --bare ${root}/api-portal-landing.git')"}` },
  ], []);
  index.addEntries("stale", [{ thread: "stale", conversation: 0, entryId: 1, kind: "pi.tool-result", author: "tool:bash", at: now - 60_000, text: `cd ${root}/old-thread` }], []);
  index.close();
  await new Promise(resolve => setTimeout(resolve, 100));
  const source: TmpSweepSource = {
    root, idleMs: () => 50, now: () => Date.now(),
    entries: () => tmpEntries(root, Date.now() - 50),
    keepers: async () => [], namedSince: async () => new Set(),
    piHostNamed: (entries, under) => piHostNamed(file, entries, under, Date.now()),
    inside: async () => [],
    remove: async entries => { for (const entry of entries) rmSync(entry.path, { recursive: true }); return entries.map(entry => ({ ...entry, bytes: 0 })); },
    pruneCaches: async () => 0,
  };
  const swept = await sweepTmp(source);
  assert.deepEqual(swept.kept.map(entry => [entry.path.slice(root.length + 1), entry.by]), [["api-portal-landing.git", { kind: "pi-host", thread: "live" }]]);
  assert.deepEqual(swept.removed.map(entry => entry.path.slice(root.length + 1)).sort(), ["api-portal-landing", "nobody", "old-thread", "reborn"],
    "a name that only starts the same, a thread that wrote nothing in a day and a mention hours before the entry's birth keep nothing");
  assert.equal(existsSync(join(root, "api-portal-landing.git")), true);
});

// 12-06 00:45Z and 00:55Z: one FTS5 query over pi-host's 5.8 GB index waited up to 2.4 s on the disk with 21 ms of CPU, and since node:sqlite
// blocks its thread, the chat's event loop stalled 2.8 s and 1.6 s. A FIFO stands in for the slow disk: SQLite's open blocks until a writer comes.
test("the pi-host index queries leave the event loop free while SQLite waits on the file", { skip: process.platform !== "linux" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "tmp-sweep-fifo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fifo = join(dir, "index.sqlite");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const writer = spawn("sh", ["-c", `sleep 0.6; printf 'not a database' > '${fifo}'`], { stdio: "ignore" });
  t.after(() => writer.kill());
  let last = performance.now();
  let longest = 0;
  const ticks = setInterval(() => { const at = performance.now(); longest = Math.max(longest, at - last); last = at; }, 20);
  const entry: TmpEntry = { path: "/tmp/fixture.git", name: "fixture.git", bornMs: Date.now() - HOUR, changedMs: Date.now() - HOUR, liveSocket: false };
  await assert.rejects(piHostNamed(fifo, [entry], "/tmp", Date.now()));
  clearInterval(ticks);
  longest = Math.max(longest, performance.now() - last);
  assert.ok(longest < 300, `the event loop stalled ${Math.round(longest)} ms while SQLite waited on the index`);
});

// worker-footprint.py `--inside` reads each process's cwd, open files, mapped files, arguments and environment from /proc, so a test run whose
// cwd or TMPDIR lies in an entry keeps it while it runs.
test("a running process whose cwd or TMPDIR lies in an entry keeps it, through the real footprint helper", { skip: process.platform !== "linux" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "tmp-sweep-proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["cwd-held", "tmpdir-held", "idle"]) mkdirSync(join(root, name));
  const children = [spawn("sleep", ["60"], { cwd: join(root, "cwd-held"), stdio: "ignore" }),
    spawn("sleep", ["60"], { cwd: "/", env: { ...process.env, TMPDIR: join(root, "tmpdir-held") }, stdio: "ignore" })];
  t.after(() => { for (const child of children) child.kill(); });
  await new Promise(resolve => setTimeout(resolve, 200));
  const source: TmpSweepSource = {
    root, idleMs: () => 50, now: () => Date.now(),
    entries: () => tmpEntries(root, Date.now() - 50),
    keepers: async () => [], namedSince: async () => new Set(), piHostNamed: async () => new Map(),
    inside: paths => leftoverSource.inside(paths),
    remove: async entries => entries.map(entry => ({ ...entry, bytes: 0 })),
    pruneCaches: async () => 0,
  };
  const swept = await sweepTmp(source);
  assert.deepEqual(swept.removed.map(entry => entry.path), [join(root, "idle")]);
  const by = new Map(swept.kept.map(entry => [entry.path.slice(root.length + 1), entry.by]));
  assert.deepEqual([...by.keys()].sort(), ["cwd-held", "tmpdir-held"]);
  const cwd = by.get("cwd-held"), env = by.get("tmpdir-held");
  assert.ok(cwd?.kind === "process" && env?.kind === "process");
  assert.equal(cwd.pid, children[0]!.pid);
  assert.equal(env.pid, children[1]!.pid);
});

test("the keepers are the loaded sessions and the ones a board.wake waits on", () => {
  const rows = [
    { sessionId: "a", sessionFile: "a.jsonl", activeSessionId: "x", lifecycle: "live" },
    { sessionId: "b", sessionFile: "b.jsonl", lifecycle: "live" },
    { sessionId: "c", sessionFile: "c.jsonl", lifecycle: "live" },
    { sessionId: "d", sessionFile: "d.jsonl", activeSessionId: "y", lifecycle: "archived" },
  ];
  assert.deepEqual(keepersOf(rows, new Set(["c"])).map(keeper => keeper.sessionFile), ["a.jsonl", "c.jsonl"]);
});

test("entries carry their newest change and live sockets, shared names stay out, and old compile cache files go", { skip: process.platform !== "linux" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "tmp-sweep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = new Date(Date.now() - 5 * HOUR);
  for (const dir of ["tree/deep", "listen", "tsx-1001/a", "pytest-of-sieun"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "tree/deep/old.txt"), "x");
  writeFileSync(join(root, "tree/deep/new.txt"), "y");
  writeFileSync(join(root, "tsx-1001/a/stale.js"), "z".repeat(5000));
  writeFileSync(join(root, "tsx-1001/a/hot.js"), "w");
  for (const path of ["tree/deep/old.txt", "tree/deep", "tree", "tsx-1001/a/stale.js"]) utimesSync(join(root, path), old, old);
  const server = createServer();
  await new Promise<void>(resolve => server.listen(join(root, "listen/s.sock"), resolve));
  t.after(() => server.close());
  const found = new Map((await tmpEntries(root, Date.now() + HOUR)).map(entry => [entry.name, entry]));
  assert.deepEqual([...found.keys()].sort(), ["listen", "tree"]);
  assert.ok(found.get("tree")!.changedMs > Date.now() - 60_000, "the newest change below the tree counts");
  assert.equal(found.get("tree")!.liveSocket, false);
  assert.equal(found.get("listen")!.liveSocket, true);
  const bytes = await pruneCaches(root, Date.now() - HOUR);
  assert.ok(bytes >= 4096);
  assert.deepEqual((await tmpEntries(join(root, "tsx-1001"), 0)).map(entry => entry.name), ["a"]);
  assert.equal(existsSync(join(root, "tsx-1001/a/stale.js")), false);
  assert.equal(existsSync(join(root, "tsx-1001/a/hot.js")), true);
});

test("a transcript's text since a time reaches back past it and names its entries", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tmp-sweep-text-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const line = (at: string, text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text }] } });
  writeFileSync(file, [line("2026-10-18T10:00:00.000Z", "mkdir /tmp/early"), line("2026-10-18T12:00:00.000Z", "cd /tmp/later && ls")].join("\n") + "\n");
  writeFileSync(file, JSON.stringify({ type: "message", timestamp: "2026-10-18T12:30:00.000Z", message: { role: "toolResult", content: [{ type: "text", text: "made\n/tmp/listed\n" }] } }) + "\n", { flag: "a" });
  const named = await namedSince(file, Date.parse("2026-10-18T11:00:00Z"), "/tmp");
  assert.ok(named.has("later"));
  assert.ok(named.has("listed"), "a path after an escaped newline counts");
});

// 10-24 us-metal02: the chat's CPU profile pid626077 shows textSince decoding a whole transcript tail at once and holding the event loop up to
// 298 ms. The tail is now read and matched one chunk of whole lines at a time.
test("names read in small chunks match the names of the whole tail, a name across a chunk edge included, and stop at the old stamp", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tmp-sweep-chunks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const line = (at: string, text: string) => JSON.stringify({ type: "message", timestamp: at, message: { content: [{ type: "text", text }] } });
  const lines = [line("2026-10-18T09:00:00.000Z", "mkdir /tmp/too-old"), line("2026-10-18T10:00:00.000Z", "x".repeat(300) + " /tmp/long-one")];
  for (let i = 0; i < 40; i++) lines.push(line(`2026-10-18T12:${String(i).padStart(2, "0")}:00.000Z`, `cd /tmp/dir-${i} && ls /tmp/caf\u00e9-${i} é`));
  writeFileSync(file, lines.join("\n") + "\n");
  const since = Date.parse("2026-10-18T11:00:00Z");
  const whole = await namedSince(file, since, "/tmp", 1 << 30);
  for (const chunk of [7, 64, 100, 333, 4096]) {
    const named = await namedSince(file, since, "/tmp", chunk);
    assert.deepEqual([...named].filter(name => name !== "too-old").sort(), [...whole].filter(name => name !== "too-old").sort(), `chunk ${chunk}`);
    if (chunk < 300) assert.equal(named.has("too-old"), false, `chunk ${chunk} reads past the line stamped before the time`);
  }
  assert.ok(whole.has("dir-39") && whole.has("dir-0") && whole.has("long-one") && whole.has("caf"));
});

test("naming the entries of a 64 MB transcript never holds the event loop 100 ms", { skip: process.platform !== "linux" }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "tmp-sweep-big-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const block = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ type: "message", timestamp: "2026-10-18T12:00:00.000Z",
    message: { content: [{ type: "text", text: `ran /tmp/job-${i}/run.py ` + "y".repeat(400) }] } })).join("\n") + "\n";
  writeFileSync(file, block.repeat(Math.ceil(64 * 1024 ** 2 / block.length)));
  // A gap counts the main thread's own CPU time, not wall time: the release suite on us-metal02 at load 125 to 157 on 80 cores on 10-25 read
  // wall gaps of 124 ms twice for code that passed alone, since a held core's wait for the scheduler is no work the sweep holds the loop for.
  // Each test file runs in its own process, so other files' work never counts here. measured: on us-metal02 on 10-25 at 934b2b60 the longest
  // CPU gap read 30 to 42 ms alone and 35 to 41 ms in 6 full suites at load 110 to 200, whose wall gaps read 67 to 186 ms, and a 200 ms busy
  // loop added after each chunk read 229 to 241 ms.
  const cpuMs = (): number => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; };
  let last = cpuMs();
  let lastWall = performance.now();
  let longest = 0;
  let longestWall = 0;
  const tick = setInterval(() => {
    const now = cpuMs(), wall = performance.now();
    longest = Math.max(longest, now - last); longestWall = Math.max(longestWall, wall - lastWall);
    last = now; lastWall = wall;
  }, 1);
  const named = await namedSince(file, Date.parse("2026-10-18T11:00:00Z"), "/tmp");
  clearInterval(tick);
  assert.equal(named.size, 2000);
  assert.ok(longest < 100, `the main thread ran ${longest.toFixed(0)} ms of CPU between two timer ticks (longest wall gap ${longestWall.toFixed(0)} ms)`);
});

// 11-02 us-metal02: at 14:25Z the sweep read 375 MB of the 36 loaded transcripts back to 10-28, the birth of its oldest stale entry, and decoded
// each 4 MB chunk to a string, and the chat's loop stalled 1,009 ms around a 542 ms major GC (d7 clean_min_30). The chunks are searched as bytes.
test("naming the entries of a 32 MB transcript allocates under an eighth of it on the JS heap", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tmp-sweep-heap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "s.jsonl");
  const block = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ type: "message", timestamp: "2026-10-18T12:00:00.000Z",
    message: { content: [{ type: "text", text: `ran /tmp/job-${i}/run.py ` + "y".repeat(400) }] } })).join("\n") + "\n";
  const size = 32 * 1024 ** 2;
  writeFileSync(file, block.repeat(Math.ceil(size / block.length)));
  const before = getHeapStatistics().total_allocated_bytes;
  const named = await namedSince(file, Date.parse("2026-10-18T11:00:00Z"), "/tmp");
  const allocated = getHeapStatistics().total_allocated_bytes - before;
  assert.equal(named.size, 1000);
  assert.ok(allocated < size / 8, `namedSince allocated ${(allocated / 1024 ** 2).toFixed(1)} MB on the JS heap for a ${size / 1024 ** 2} MB transcript`);
});
