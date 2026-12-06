import { existsSync } from "node:fs";
import { lstat, open, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Worker } from "node:worker_threads";
import { type InsideProcess, leftoverSource, SHARED_TMP } from "./job-leftovers.ts";
import { hostExecFile } from "./spawn-host.ts";
import { removeTree } from "./walk-tree.ts";

/**
 * The /tmp sweep while nobody works there. /tmp is a tmpfs, so each byte is RAM or swap, and a job's end (src/job-leftovers.ts) deletes no /tmp
 * tree, since a transcript naming a path proves no owner. On 10-19 at 01:2xZ us-metal02's /tmp held 9.2 GB with swap at 13.2 of 16 GB, though no turn had run for most
 * of the evening: 13,912 entries nobody held or named, 5.1 GB, among them names several jobs reused (/tmp/cs, /tmp/dd, /tmp/wr), which the
 * job's end keeps because a later job wrote them, mkdtemp dirs no transcript names (tmpma5xa9vn, KbW6bCzDrJoP7_ZCFnABR), a 12 h old land clone
 * of a chat that never ends (clone-metal-land-01a11d24), and 0.93 GB of the tsx compile cache, which grows by every export a job compiles from.
 * Removing them took /tmp to 2.7 GB and swap to 9.8 GB.
 * An entry goes once nothing at or below it changed for the idle window (idleEvictionMinutes, the time after which an idle session stops), no
 * live socket lies in it, no session the daemon holds loaded or that waits on a board.wake names it in its transcript since the entry's birth,
 * no live pi-host thread names it (`piHostNamed`), and no process holds it (worker-footprint.py `--inside`). The sweep signals no process: a
 * process whose files, cwd, arguments or environment lie in an entry keeps it, because on 10-19 at 02:06Z a job's end SIGTERMed four release
 * processes of other jobs that only named a shared helper's folder. Old files of the tsx cache go the same way, since a missing one is only
 * compiled again.
 */

export interface TmpEntry { path: string; name: string; bornMs: number; changedMs: number; liveSocket: boolean }
export interface Keeper { sessionFile: string }
/** Why an idle entry stays: a live socket in it, a Prime session or a pi-host thread that names it, or a process that holds it. */
export type KeptBy =
  | { kind: "socket" }
  | { kind: "prime"; session: string }
  | { kind: "pi-host"; thread: string }
  | { kind: "process"; pid: number; command: string };
export interface Kept { path: string; by: KeptBy }
export interface Removed { path: string; bornMs: number; changedMs: number; bytes: number }
export interface TmpSweepSource {
  /** The top-level entries of `root` our user owns, except shared ones (SHARED_TMP) and symlinks, with their newest change at or below. */
  entries: () => Promise<readonly TmpEntry[]>;
  /** The transcripts of the sessions the daemon holds loaded and of those a board.wake waits on. */
  keepers: () => Promise<readonly Keeper[]>;
  /** The entries of `root` a transcript names from `sinceMs` on (at least), as `namedIn` finds them. */
  namedSince: (file: string, sinceMs: number, root: string) => Promise<Set<string>>;
  /** The names of these entries a live pi-host thread names since the entry's birth, each with that thread's id (`piHostNamed`). */
  piHostNamed: (entries: readonly TmpEntry[], root: string) => Promise<ReadonlyMap<string, string>>;
  inside: (paths: readonly string[]) => Promise<readonly InsideProcess[]>;
  /** Deletes these entries; returns the ones it deleted with the bytes each held. */
  remove: (entries: readonly TmpEntry[]) => Promise<readonly Removed[]>;
  /** Deletes the files of the shared compile caches unchanged and unread since `beforeMs`; returns their bytes. */
  pruneCaches: (beforeMs: number) => Promise<number>;
  root: string;
  idleMs: () => number | null;
  now: () => number;
}

export interface TmpSweep { removed: readonly Removed[]; kept: readonly Kept[]; cacheBytes: number }

const CACHES = /^tsx-\d+$/;
const TMP_NAME = "[A-Za-z0-9._+@-]+";

function escaped(text: string): string { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/**
 * The entries of `root` a transcript text names, as `<root>/<name>` anywhere, since a name that only seems to be one keeps an entry a while
 * longer and a missed one deletes a live job's file: in a JSONL line a path at the start of a line follows an escaped `\n`.
 */
export function namedIn(text: string, root: string): Set<string> {
  return new Set([...text.matchAll(new RegExp(namedPattern(root), "g"))].map(match => match[1]!));
}

/** The pattern `namedIn` matches, whose first group is the entry's name. */
function namedPattern(root: string): string { return `${escaped(root)}/(${TMP_NAME})`; }

/** One sweep: returns what it deleted and why each idle entry it left stays. With idle eviction off, nothing goes. */
export async function sweepTmp(source: TmpSweepSource): Promise<TmpSweep> {
  const idleMs = source.idleMs();
  if (idleMs === null) return { removed: [], kept: [], cacheBytes: 0 };
  const cutoff = source.now() - idleMs;
  const cacheBytes = await source.pruneCaches(cutoff).catch(() => 0);
  const idle = (await source.entries()).filter(entry => entry.changedMs < cutoff);
  const kept: Kept[] = idle.filter(entry => entry.liveSocket).map(entry => ({ path: entry.path, by: { kind: "socket" } }));
  let stale = idle.filter(entry => !entry.liveSocket);
  const keep = (by: (entry: TmpEntry) => KeptBy | undefined): void => {
    stale = stale.filter(entry => {
      const reason = by(entry);
      if (reason) kept.push({ path: entry.path, by: reason });
      return !reason;
    });
  };
  if (!stale.length) return { removed: [], kept, cacheBytes };
  const since = Math.min(...stale.map(entry => entry.bornMs));
  for (const keeper of await source.keepers()) {
    if (!stale.length) break;
    const named = await source.namedSince(keeper.sessionFile, since, source.root).catch(() => new Set<string>());
    keep(entry => named.has(entry.name) ? { kind: "prime", session: basename(keeper.sessionFile, ".jsonl") } : undefined);
  }
  if (stale.length) {
    const threads = await source.piHostNamed(stale, source.root);
    keep(entry => { const thread = threads.get(entry.name); return thread ? { kind: "pi-host", thread } : undefined; });
  }
  if (!stale.length) return { removed: [], kept, cacheBytes };
  const held = new Map<string, InsideProcess>();
  for (const holder of await source.inside(stale.map(entry => entry.path))) if (!held.has(holder.dir)) held.set(holder.dir, holder);
  keep(entry => { const holder = held.get(entry.path); return holder ? { kind: "process", pid: holder.pid, command: holder.command } : undefined; });
  return { removed: stale.length ? await source.remove(stale) : [], kept, cacheBytes };
}

/** The bound unix socket paths of live sockets (Linux /proc/net/unix); null where it cannot be read, so every socket counts as live. */
async function liveSockets(): Promise<Set<string> | null> {
  const text = await readFile("/proc/net/unix", "utf8").catch(() => null);
  if (text === null) return null;
  return new Set(text.split("\n").slice(1).map(line => line.trim().split(/\s+/)[7]).filter((path): path is string => !!path && path.startsWith("/")));
}

/** Birth, newest change (mtime or ctime) and whether a live socket lies at or below `path`; the walk stops at the first change after `stopAfter`. */
async function scan(path: string, stopAfter: number, sockets: Set<string> | null): Promise<{ changedMs: number; liveSocket: boolean }> {
  let changedMs = 0;
  let liveSocket = false;
  const walk = async (at: string): Promise<void> => {
    const item = await lstat(at).catch(() => null);
    if (!item) return;
    changedMs = Math.max(changedMs, item.mtimeMs, item.ctimeMs);
    if (item.isSocket() && (sockets === null || sockets.has(at))) liveSocket = true;
    if (!item.isDirectory() || liveSocket || changedMs >= stopAfter) return;
    for (const entry of await readdir(at).catch(() => [])) {
      await walk(join(at, entry));
      if (liveSocket || changedMs >= stopAfter) return;
    }
  };
  await walk(path);
  return { changedMs, liveSocket };
}

export async function tmpEntries(root: string, stopAfter: number): Promise<TmpEntry[]> {
  const uid = process.getuid?.();
  const sockets = await liveSockets();
  const found: TmpEntry[] = [];
  for (const name of await readdir(root).catch(() => [])) {
    if (SHARED_TMP.test(name)) continue;
    const path = join(root, name);
    const item = await lstat(path).catch(() => null);
    if (!item || item.isSymbolicLink() || (uid !== undefined && item.uid !== uid)) continue;
    found.push({ path, name, bornMs: item.birthtimeMs > 0 ? item.birthtimeMs : item.ctimeMs, ...await scan(path, stopAfter, sockets) });
  }
  return found;
}

/** Deletes the files under the compile caches of `root` (CACHES) whose last write and read are before `beforeMs`; returns their bytes. */
export async function pruneCaches(root: string, beforeMs: number): Promise<number> {
  const uid = process.getuid?.();
  let bytes = 0;
  for (const name of await readdir(root).catch(() => [])) {
    if (!CACHES.test(name)) continue;
    const dir = join(root, name);
    const top = await lstat(dir).catch(() => null);
    if (!top?.isDirectory() || (uid !== undefined && top.uid !== uid)) continue;
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const item = await lstat(file).catch(() => null);
      if (!item || Math.max(item.mtimeMs, item.atimeMs) >= beforeMs) continue;
      if (await rm(file, { force: true }).then(() => true, () => false)) bytes += item.blocks * 512;
    }
  }
  return bytes;
}

const CHUNK = 4 * 1024 * 1024;
/** The buffer `namedSince` reads into, kept from one transcript to the next, and whether a read holds it now. */
let sweepBuffer: Buffer | undefined;
let sweepBufferBusy = false;
const STAMP_KEY = Buffer.from('"timestamp":"');
const STAMP = /^"timestamp":"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/;
/** The bytes of a name `namedIn` matches: TMP_NAME's characters. */
const NAME_BYTE = new Uint8Array(128).map((_, code) => /[A-Za-z0-9._+@-]/.test(String.fromCharCode(code)) ? 1 : 0);

/** Adds the names `namedIn` finds in `bytes` to `named`, searching the UTF-8 bytes so only the names are decoded. */
function namesIn(bytes: Buffer, prefix: Buffer, named: Set<string>): void {
  for (let at = bytes.indexOf(prefix); at !== -1;) {
    let end = at + prefix.length;
    while (end < bytes.length && NAME_BYTE[bytes[end]!] === 1) end++;
    if (end > at + prefix.length) named.add(bytes.toString("latin1", at + prefix.length, end));
    at = bytes.indexOf(prefix, Math.max(end, at + 1));
  }
}

/** The first timestamp STAMP reads in `bytes`, in ms, or null. */
function stampIn(bytes: Buffer): number | null {
  for (let at = bytes.indexOf(STAMP_KEY); at !== -1; at = bytes.indexOf(STAMP_KEY, at + 1)) {
    const stamp = STAMP.exec(bytes.toString("latin1", at, Math.min(bytes.length, at + 64)));
    if (stamp) return Date.parse(stamp[1]!);
  }
  return null;
}

/**
 * The entries of `root` a transcript names in its tail back to the first line stamped before `sinceMs`, read from the end one chunk of whole
 * lines at a time into one buffer, so a read sits between two chunks' searches. On 10-24 decoding and matching the whole tail at once held the
 * chat's event loop up to 298 ms (CPU profile pid626077). The bytes are searched as they are: at 14:25Z on 11-02 a sweep read 375 MB of 36
 * transcripts back to 10-28, and decoding each chunk to a string preceded a 542 ms major GC in a 1,009 ms loop stall.
 */
export async function namedSince(file: string, sinceMs: number, root: string, chunk = CHUNK): Promise<Set<string>> {
  const named = new Set<string>();
  const prefix = Buffer.from(`${root}/`);
  const handle = await open(file, "r");
  // The sweep reads its transcripts one after another into one buffer. Until 11-04 each transcript got a fresh buffer of up to 4 MB, outside
  // the V8 heap, and at 01:02:01Z on 11-04 the 01:02:13Z sweep's reads ran beside 541 ms of garbage collection in a 750 ms run, part of the
  // 1.19 s loop stall d7 read for 01:02Z.
  const owned = !sweepBufferBusy;
  if (owned) sweepBufferBusy = true;
  let buffer = owned && sweepBuffer ? sweepBuffer : Buffer.allocUnsafe(1);
  try {
    const { size } = await handle.stat();
    // A line longer than a chunk is read again with a chunk more room, and the chunk after it gets the usual room.
    for (let end = size, room = chunk; end > 0;) {
      const start = Math.max(0, end - room);
      if (end - start > buffer.length) buffer = Buffer.allocUnsafe(end - start);
      const read = buffer.subarray(0, end - start);
      await handle.read(read, 0, read.length, start);
      // `end` is the start of a line, so the bytes before the first newline belong to a line the next chunk reads whole.
      const lineStart = start === 0 ? 0 : read.indexOf(10) + 1;
      if (start > 0 && (lineStart === 0 || lineStart === read.length)) { room += chunk; continue; }
      room = chunk;
      const lines = read.subarray(lineStart);
      namesIn(lines, prefix, named);
      end = start + lineStart;
      const stamp = stampIn(lines.subarray(0, 64 * 1024));
      if (stamp !== null && stamp < sinceMs) break;
    }
    return named;
  } finally {
    if (owned) { sweepBuffer = buffer; sweepBufferBusy = false; }
    await handle.close();
  }
}

/** The loaded or waking sessions among the daemon's rows, by their transcripts. */
export function keepersOf(rows: readonly { sessionId: string; sessionFile?: string; activeSessionId?: string; lifecycle?: string }[], waking: ReadonlySet<string>): Keeper[] {
  return rows.flatMap(row => row.sessionFile && ((row.activeSessionId !== undefined && row.lifecycle !== "archived") || waking.has(row.sessionId)) ? [{ sessionFile: row.sessionFile }] : []);
}

/** pi-host's thread index on this box, which apps/chat's sw factory threads and their jobs write (packages/pi-host/src/durable/index-db.ts). */
export const PI_HOST_INDEX = join(homedir(), ".prime", "agent", "pi-host", "durable", "index.sqlite");
/**
 * A pi-host thread keeps the entries it names while it wrote in the last day or waits on a wake. pi-host closes a thread's file after 10
 * idle minutes and has no loaded row as the Prime daemon has, so the window is the brief of 12-02: agent factory's driver made the bare
 * remote /tmp/api-portal-landing.git for a test fixture, left it idle over 15 minutes between runs, and the sweep deleted it at 09:40Z,
 * 10:30Z and 11:10Z on 12-02 while thread 72ba1ed2 still used it.
 */
export const PI_HOST_LIVE_MS = 24 * 3_600_000;
/**
 * How long before an entry's birth a mention of it still counts: a tool call is stamped with its model turn, before the call makes the
 * entry. Over 130,151 tool calls in pi-host's index in the two days to 12-02 the result came at most 5,468 s after the turn's stamp.
 */
export const PI_HOST_BIRTH_SLACK_MS = 2 * 3_600_000;

/** The FTS5 phrase that finds `path` in pi-host's `entries` table (unicode61 splits on every character but letters and digits), or null. */
export function ftsPhrase(path: string): string | null {
  const words = path.match(/[A-Za-z0-9]+/g);
  return words && words.length > 1 ? `"${words.join(" ")}"` : null;
}

const PI_HOST_NAMED_SQL = `SELECT thread, text FROM entries WHERE entries MATCH ? AND at >= ?
  AND thread IN (SELECT id FROM threads WHERE updated_at >= ? OR wake_active = 1 OR wake_at IS NOT NULL)`;

/**
 * The names of `entries` that a live pi-host thread (`PI_HOST_LIVE_MS`) names since the entry's birth, each with the first such thread's id.
 * One FTS5 phrase query per entry finds the candidate rows, and `namedIn`'s pattern on each row's text decides, so `/tmp/ab` never keeps
 * `/tmp/ab.c`. The queries run on a worker thread (pi-host-named-worker.mjs), because node:sqlite blocks its thread while it reads pages: on
 * 12-06 single queries waited up to 2.4 s on the disk with 21 ms of CPU, and at 00:45Z and 00:55Z they stalled the chat's event loop 2.8 s and 1.6 s.
 */
export async function piHostNamed(file: string, entries: readonly TmpEntry[], root: string, now: number): Promise<Map<string, string>> {
  if (!entries.length || !existsSync(file)) return new Map();
  const queries = entries.flatMap(entry => {
    const phrase = ftsPhrase(`${root}/${entry.name}`);
    return phrase ? [{ name: entry.name, phrase, since: entry.bornMs - PI_HOST_BIRTH_SLACK_MS }] : [];
  });
  if (!queries.length) return new Map();
  const workerData = { file, sql: PI_HOST_NAMED_SQL, queries, liveSince: now - PI_HOST_LIVE_MS, pattern: namedPattern(root) };
  return new Map(await new Promise<[string, string][]>((resolve, reject) => {
    const worker = new Worker(new URL("./pi-host-named-worker.mjs", import.meta.url), { workerData });
    worker.once("message", (reply: { found: [string, string][] } | { error: string }) => {
      if ("found" in reply) resolve(reply.found);
      else reject(new Error(`pi-host index: ${reply.error}`));
    });
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`the pi-host index worker exited with code ${code} before it replied`)));
  }));
}

/** The disk bytes of the tree at `path` from `du`, which runs outside the chat's thread pool as `removeTree` does; 0 when it fails. */
function treeBytes(path: string): Promise<number> {
  return new Promise(resolve => {
    hostExecFile("du", ["-s", "-B1", "--", path], {}, (error, stdout) => resolve(error ? 0 : Number.parseInt(String(stdout), 10) || 0));
  });
}

const ago = (ms: number): string => ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : ms < 48 * 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${Math.round(ms / 86_400_000)} d`;
const size = (bytes: number): string => bytes < 1024 ** 2 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

/** What a kept entry's log line says keeps it. */
export function keptWhy(by: KeptBy): string {
  switch (by.kind) {
    case "socket": return "a live socket lies in it";
    case "prime": return `Prime session ${by.session} names it`;
    case "pi-host": return `pi-host thread ${by.thread} names it`;
    case "process": return `process ${by.pid} (${by.command.slice(0, 80)}) holds it`;
  }
}

/** How often one kept entry's reason is logged again. */
const KEPT_LOG_EVERY_MS = 24 * 3_600_000;

/**
 * The log lines of one sweep: a total, a line per deleted entry with its age, idle time and size, and a line per kept idle entry whose
 * reason `logged` has not shown in a day. `logged` drops the entries no longer kept.
 */
export function sweepLines(swept: TmpSweep, now: number, logged: Map<string, number>): string[] {
  const lines: string[] = [];
  if (swept.removed.length || swept.cacheBytes) {
    const bytes = swept.removed.reduce((sum, entry) => sum + entry.bytes, 0);
    lines.push(`tmp sweep: deleted ${swept.removed.length} entries nobody held or named (${size(bytes)}), pruned ${(swept.cacheBytes / 1024 ** 2).toFixed(0)} MB of compile cache`);
  }
  for (const entry of swept.removed) lines.push(`tmp sweep: deleted ${entry.path}, born ${ago(now - entry.bornMs)} ago, unchanged ${ago(now - entry.changedMs)}, ${size(entry.bytes)}`);
  const kept = new Set(swept.kept.map(entry => entry.path));
  for (const path of logged.keys()) if (!kept.has(path)) logged.delete(path);
  for (const entry of swept.kept) {
    if (now - (logged.get(entry.path) ?? -Infinity) < KEPT_LOG_EVERY_MS) continue;
    logged.set(entry.path, now);
    lines.push(`tmp sweep: kept ${entry.path}, ${keptWhy(entry.by)}`);
  }
  return lines;
}

/** Runs `sweepTmp` every `everyMs` on /tmp, one sweep at a time, and logs what each one freed and kept. Returns the stop. */
export function startTmpSweep(input: { rows: () => readonly { sessionId: string; sessionFile?: string; activeSessionId?: string; lifecycle?: string }[];
  waking: () => Promise<ReadonlySet<string>>; idleMs: () => number | null; log: (line: string) => void; everyMs: number; root?: string; piHostIndex?: string }): () => void {
  const root = input.root ?? "/tmp";
  const source: TmpSweepSource = {
    root, idleMs: input.idleMs, now: () => Date.now(),
    entries: () => { const idleMs = input.idleMs(); return tmpEntries(root, Date.now() - (idleMs ?? 0)); },
    keepers: async () => keepersOf(input.rows(), await input.waking().catch(() => new Set<string>())),
    namedSince,
    piHostNamed: (entries, under) => piHostNamed(input.piHostIndex ?? PI_HOST_INDEX, entries, under, Date.now()),
    inside: paths => leftoverSource.inside(paths),
    remove: async entries => {
      const removed: Removed[] = [];
      for (const entry of entries) {
        const bytes = await treeBytes(entry.path);
        if (await removeTree(entry.path)) removed.push({ path: entry.path, bornMs: entry.bornMs, changedMs: entry.changedMs, bytes });
      }
      return removed;
    },
    pruneCaches: beforeMs => pruneCaches(root, beforeMs),
  };
  const logged = new Map<string, number>();
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void sweepTmp(source).then(swept => { for (const line of sweepLines(swept, Date.now(), logged)) input.log(line); })
      .catch(error => input.log(`tmp sweep: ${error instanceof Error ? error.message : String(error)}`)).finally(() => { running = false; });
  };
  const timer = setInterval(run, input.everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
