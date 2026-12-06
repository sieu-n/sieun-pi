/**
 * Skills: the inventory of every skill on the boxes, which sieun-pi's scripts/skills-inventory.py writes to ~/work/skills-health/inventory.json,
 * served to the Skills section of Settings (GET /api/skills). A read answers from the parsed inventory this module keeps, which it reads
 * again only when the file's change time or size moved, and it never starts or waits for a scan. POST /api/skills/scan starts one, and its
 * start and end go to every page as a `skills` live event, after the new inventory is parsed. On 11-20 a read that started the scanner,
 * or waited for it, took p90 2.2 s and once 118 s, and each read parsed the 725 KB file again. The scanner is the one tool that builds the
 * inventory, so this module only runs it and reads its file.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { NotFound } from "./app.ts";
import type { ParsedOffThread } from "./skills-parse-worker.ts";
import { parseInventory, type SkillDoc, type SkillInventory, type SkillScan, type SkillsReport } from "../web/src/lib/api/shared/skills.ts";

export type SkillsConfig = {
  /** The inventory file the scanner writes. */
  inventory: string;
  /** The scanner and its folder, or null where none runs, as on the fixture. */
  scanner: { command: string; args: string[]; cwd: string; env?: Record<string, string> } | null;
};

/**
 * What the skills DB adds to the scanner (server/skills-db.ts): it takes each new inventory, gives the review its rule verdicts, and says
 * when a box was last scanned, for the schedule.
 */
export type SkillsHooks = {
  ingest: (json: unknown) => void;
  /** The ingest of an inventory this module parsed off its thread, which has no parsed copy to hand over: the hook reads `file` itself. */
  ingestFile?: (file: string, stamp: string) => void;
  overlay: (rows: Record<string, unknown>[]) => Record<string, unknown>[];
  lastAttempt: () => number | null;
  /** Each box's install paths, which the scanner also reads where they sit outside every folder it walks, such as a scratch path. */
  installPaths?: () => Record<string, string[]>;
};

/** The live inventory, which only the live chat server's scan writes (config.ts `skillsConfig`). */
export const LIVE_SKILLS_INVENTORY = join(homedir(), "work/skills-health/inventory.json");

/** Whether this process runs node:test tests: a file the runner started in its own process, or one run in the runner (`--test-isolation=none`). */
const underTest = (): boolean =>
  !!process.env.NODE_TEST_CONTEXT || process.execArgv.includes("--test") || /\.(test|spec)\.[cm]?[jt]s$/.test(process.argv[1] ?? "");

/** The test file on the stack, else the script this process runs. */
function testFile(stack = new Error().stack ?? ""): string {
  return /(?:file:\/\/)?(\/[^\s:()]+\.(?:test|spec)\.[cm]?[jt]s)/.exec(stack)?.[1] ?? process.argv[1] ?? "an unknown test";
}

/**
 * The scan runs every hour inside the chat server. A full scan of both boxes took 72 s on metal and 72 s on the Mac when its use caches were
 * rebuilt on 11-21, and 11 s and 4 s with warm caches, so an hourly scan keeps the use counts and drift under an hour old for about 2% of
 * one core. In the server it shares the single running scan with POST /api/skills/scan, and needs no unit on each box beside the server.
 */
export const SCAN_EVERY_MS = 60 * 60_000;
/** How often the server looks whether the hourly scan is due, so a restart scans within ten minutes of when it was due. */
const SCAN_CHECK_MS = 10 * 60_000;

/**
 * From what size an inventory is parsed in a worker thread, how many rows a chunk of its answer holds, and how long the server works on
 * the chunks before it gives its loop a turn. On 11-29 the live inventory was 30.5 MB (1,384 skills with 9.4 MB of SKILL.md text, and as
 * much again in `copies`): its JSON.parse held the server's loop 89 to 133 ms after each scan and the copy of the parsed list to the
 * ingest's worker 129 ms more, and server lines read 216 to 268 ms late behind it (~/work/p155-sweep/rig-split.md). A parse costs about
 * 4 ms a MB, so a file under 1 MB, as every fixture's and test's is, stays on the thread. A test sets `bytes` to 0. A chunk of 25 rows
 * is about 0.5 MB of the live file and parses in 1 to 7 ms, so with 5 ms of work a turn the longest pass is about 12 ms at a quiet box.
 */
export const skillsOffThread = { bytes: 1_000_000, rows: 25, sliceMs: 5 };

/** The inventory file as last parsed, its raw rows for the fields the page does not get, such as a row's carried `text`. */
type Read = { inventory: SkillInventory | null; raw: Record<string, unknown>[]; error: string | null };

/** The parsed file and the change time and size it was parsed at, or "missing" when no file was there. */
type Parsed = { stamp: string; read: Read };

export class Skills {
  private running: Promise<void> | null = null;
  private scan: SkillScan = { running: false, startedAt: null, endedAt: null, error: null };
  private parsed: Promise<Parsed> | null = null;
  private hooks: SkillsHooks | null = null;
  private timer: NodeJS.Timeout | null = null;
  private firstTick: NodeJS.Timeout | null = null;
  private child: ChildProcess | null = null;
  private stopped = false;

  constructor(
    private readonly config: SkillsConfig,
    private readonly box: string,
    private readonly log: (line: string) => void = () => {},
    private readonly onScan: (scan: SkillScan) => void = () => {},
  ) {
    // On 12-05 and 12-06 test servers built on the live config scanned into the live inventory: 12 scans outlived their servers with 34 GB,
    // and one that read none of metal's Prime transcripts became the live skills DB's use counts. A test server's scanner writes elsewhere.
    if (config.scanner && underTest() && resolve(config.inventory) === LIVE_SKILLS_INVENTORY) {
      throw new Error(`skills: ${testFile()} started a server whose skills scan writes the live ${LIVE_SKILLS_INVENTORY}; build its config with fixtureConfig (server/config.ts).`);
    }
    void this.read();
  }

  /** The last inventory and the scan state, from the parsed copy unless the file changed since. */
  async report(): Promise<SkillsReport> {
    const read = await this.read();
    return { inventory: read.inventory, readError: read.error, scan: { ...this.scan } };
  }

  /** The inventory's raw rows, with the fields the page does not get and the rule verdicts as `useful`, for the skills review (server/skills-review.ts). */
  async rawRows(): Promise<{ rows: Record<string, unknown>[]; generatedAt: string | null; error: string | null }> {
    const read = await this.read();
    return { rows: this.hooks ? this.hooks.overlay(read.raw) : read.raw, generatedAt: read.inventory?.generatedAt ?? null, error: read.error };
  }

  /** Joins the skills DB: every inventory parsed from now on is ingested, and the hourly scan starts when one is due. */
  attach(hooks: SkillsHooks, schedule: boolean): void {
    this.hooks = hooks;
    void this.read().then(() => this.ingestCurrent());
    if (!schedule || !this.config.scanner) return;
    // A DB that never took a scan, such as a new data dir's, counts the inventory file's own time instead, so a server that starts beside a
    // fresh file takes that file and scans at the hour like the rest: on 12-05 each test server on the live config scanned at its start.
    const tick = async () => {
      const last = hooks.lastAttempt() ?? (await stat(this.config.inventory).then(file => file.mtimeMs, () => null));
      if (!this.running && !this.stopped && (last === null || Date.now() - last >= SCAN_EVERY_MS)) void this.start();
    };
    this.timer = setInterval(tick, SCAN_CHECK_MS);
    this.timer.unref();
    this.firstTick = setTimeout(tick, hooks.lastAttempt() === null ? 0 : 30_000).unref();
  }

  /**
   * Ends the schedule and kills the scan that runs now. A test server deletes its data dir once it stopped, and a scanner it left running
   * wrote into that dir's skills-db folder while the delete ran, which failed with ENOTEMPTY (dm-threads.test.ts at a box load of 150 on 11-23).
   * The kill goes to the scan's whole process group (`start`).
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.firstTick) clearTimeout(this.firstTick);
    this.timer = this.firstTick = null;
    const pid = this.child?.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      this.child?.kill();
    }
  }

  /** Settles once the scan that runs now, if any, ended and its inventory was read. */
  scanned(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  private json: unknown = null;
  /** The stamp of the inventory parsed off this thread, which left no parsed copy here (`json` is null then). */
  private offThread: string | null = null;

  private ingestCurrent(): void {
    if (!this.hooks) return;
    if (this.offThread !== null) {
      const stamp = this.offThread;
      try {
        if (this.hooks.ingestFile) return this.hooks.ingestFile(this.config.inventory, stamp);
      } catch (error) {
        return this.log(`skills: the ingest failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      }
      // A DB that takes only a parsed inventory gets one parsed here, as before.
      void readFile(this.config.inventory, "utf8").then(text => {
        if (this.offThread === stamp) this.hooks?.ingest(JSON.parse(text));
      }).catch(error => this.log(`skills: the ingest failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`));
      return;
    }
    if (this.json === null) return;
    try {
      this.hooks.ingest(this.json);
    } catch (error) {
      this.log(`skills: the ingest failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    }
  }

  /** Starts a scan unless one runs, and answers the scan state at once. `done` settles when that scan ends and its inventory is parsed. */
  startScan(): { scan: SkillScan; done: Promise<void> } {
    const done = this.start();
    return { scan: { ...this.scan }, done };
  }

  /** The SKILL.md of one row: the text the scanner carried for a row off this box, else the file the row names on this box. */
  async doc(id: string): Promise<SkillDoc> {
    const { inventory, raw, error } = await this.read();
    const row = inventory?.skills.find(skill => skill.id === id);
    if (!inventory || !row) throw new NotFound(error ?? `No skill ${id} in the inventory.`);
    const related = inventory.skills.filter(other => other.id !== id && (row.duplicateOf.includes(other.id) || other.duplicateOf.includes(id) || other.id === row.useful.mergeInto));
    const carried = raw.find(entry => entry.id === id)?.text;
    if (typeof carried === "string") return { row, text: carried, textError: null, related };
    if (row.box !== this.box) return { row, text: null, textError: `${row.name} lives on ${row.box}, and the inventory carries no text for it.`, related };
    try {
      return { row, text: await readFile(row.path, "utf8"), textError: null, related };
    } catch (reason) {
      return { row, text: null, textError: `${row.path} did not read: ${reason instanceof Error ? reason.message : String(reason)}`, related };
    }
  }

  /** Writes the skills DB's install paths beside the inventory, for the scanner's --install-paths. */
  private async installArgs(): Promise<string[]> {
    const paths = this.hooks?.installPaths?.();
    if (!paths) return [];
    const file = join(dirname(this.config.inventory), "install-paths.json");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(paths));
    return ["--install-paths", file];
  }

  private start(): Promise<void> {
    const scanner = this.config.scanner;
    if (!scanner || this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.scan = { running: true, startedAt: Date.now(), endedAt: null, error: null };
    this.onScan({ ...this.scan });
    this.running = this.installArgs().catch(() => [] as string[]).then(extra => new Promise<void>(resolve => {
      let stderr = "";
      const finish = async (failure: string | null) => {
        if (failure) this.log(`skills: the scan failed: ${failure}`);
        await this.read(true);
        this.scan = { running: false, startedAt: this.scan.startedAt, endedAt: Date.now(), error: failure };
        this.running = null;
        this.child = null;
        this.onScan({ ...this.scan });
        resolve();
      };
      if (this.stopped) return void finish("the server stopped before the scan started");
      // Its own process group, so `stop` ends the workers the scan forks too: on 12-05 a test server's close killed only the scanner, and
      // 12 scans' workers lived on after their servers.
      const child = (this.child = spawn(scanner.command, [...scanner.args, ...extra], { cwd: scanner.cwd, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...scanner.env }, detached: true }));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4000);
      });
      child.on("error", error => void finish(error.message));
      child.on("close", (code, signal) => {
        // A clean scan says on stderr what it left out, such as the Mac scan on a box with no ssh client (scripts/skills-inventory.py).
        if (code === 0) for (const line of stderr.split("\n")) if (line.startsWith("skipped ")) this.log(`skills: ${line}`);
        void finish(code === 0 ? null : stderr.trim().split("\n").slice(-3).join(" ") || `exit ${code ?? signal}`);
      });
    }));
    return this.running;
  }

  /** The read a parse off this thread replaces once it ends, and that parse: a read that need not be `fresh` answers from it meanwhile. */
  private behind: { last: Parsed; next: Promise<Parsed> } | null = null;

  /**
   * The parsed inventory, parsed again only when the file's change time or size moved; reads that arrive during a parse share it. While a
   * large file's new parse runs in its worker, about 0.5 s for the live 30.5 MB at box load 30, a read answers from the last parse
   * unless it is `fresh`, as the end of a scan is, so no page's call waits for the worker.
   */
  private async read(fresh = false): Promise<Read> {
    const file = await stat(this.config.inventory).catch(() => null);
    const stamp = file ? `${file.mtimeMs}:${file.size}` : "missing";
    const current = this.parsed;
    let last: Parsed | null = null;
    if (current) {
      if (!fresh && this.behind?.next === current) return this.behind.last.read;
      last = await current;
      if (last.stamp === stamp) return last.read;
      if (this.parsed !== current) return this.read(fresh);
    }
    if (!file || file.size < skillsOffThread.bytes) {
      const next = this.parse(stamp);
      this.parsed = next;
      return (await next).read;
    }
    const next = this.parseOffThread(stamp);
    this.parsed = next;
    if (!last) return (await next).read;
    const behind = (this.behind = { last, next });
    void next.finally(() => {
      if (this.behind === behind) this.behind = null;
    });
    return fresh ? (await next).read : last.read;
  }

  private async parse(stamp: string): Promise<Parsed> {
    if (stamp === "missing") return { stamp, read: { inventory: null, raw: [], error: `No inventory at ${this.config.inventory} yet.` } };
    let text: string;
    try {
      text = await readFile(this.config.inventory, "utf8");
    } catch {
      return { stamp: "missing", read: { inventory: null, raw: [], error: `No inventory at ${this.config.inventory} yet.` } };
    }
    try {
      const json = JSON.parse(text) as { skills?: unknown };
      this.json = json;
      this.offThread = null;
      this.ingestCurrent();
      const inventory = parseInventory(json);
      const raw = Array.isArray(json.skills) ? (json.skills as Record<string, unknown>[]) : [];
      return { stamp, read: inventory ? { inventory, raw, error: null } : { inventory: null, raw: [], error: `${this.config.inventory} holds no skills list.` } };
    } catch (reason) {
      return { stamp, read: { inventory: null, raw: [], error: `${this.config.inventory} is not JSON: ${reason instanceof Error ? reason.message : String(reason)}` } };
    }
  }

  /**
   * The same read for a large file, parsed in a worker thread (skills-parse-worker.ts): the rows come back as UTF-8 JSON in chunks, and
   * this thread parses a chunk at a time with a turn of its loop each `sliceMs` of work. The ingest reads the file itself (`ingestFile`),
   * so the whole inventory is never an object on this thread.
   */
  private async parseOffThread(stamp: string): Promise<Parsed> {
    const none = `No inventory at ${this.config.inventory} yet.`;
    const answer = await new Promise<ParsedOffThread>((resolve, reject) => {
      const worker = new Worker(new URL("./skills-parse-worker.ts", import.meta.url), { workerData: { file: this.config.inventory, rows: skillsOffThread.rows } });
      worker.once("message", (message: ParsedOffThread) => {
        resolve(message);
        void worker.terminate();
      });
      worker.once("error", reject);
    }).catch((error: unknown): ParsedOffThread => ({ notJson: `its parse failed: ${error instanceof Error ? error.message : String(error)}` }));
    if ("missing" in answer) return { stamp: "missing", read: { inventory: null, raw: [], error: none } };
    if ("notJson" in answer) return { stamp, read: { inventory: null, raw: [], error: `${this.config.inventory} is not JSON: ${answer.notJson}` } };
    this.json = null;
    this.offThread = stamp;
    this.ingestCurrent();
    if (answer.head === null) return { stamp, read: { inventory: null, raw: [], error: `${this.config.inventory} holds no skills list.` } };
    const head = JSON.parse(answer.head) as Record<string, unknown>;
    const raw: Record<string, unknown>[] = [];
    const skills: SkillInventory["skills"] = [];
    const decoder = new TextDecoder();
    let worked = performance.now();
    for (const chunk of answer.chunks) {
      const rows = JSON.parse(decoder.decode(chunk)) as Record<string, unknown>[];
      for (const row of rows) raw.push(row);
      // Each row parses by itself (`parseRow`), so the rows of a chunk give the rows the whole list would.
      for (const row of parseInventory({ skills: rows })?.skills ?? []) skills.push(row);
      if (performance.now() - worked < skillsOffThread.sliceMs) continue;
      await new Promise(resolve => setImmediate(resolve));
      worked = performance.now();
    }
    const inventory = parseInventory({ ...head, skills: [] });
    return { stamp, read: inventory ? { inventory: { ...inventory, skills }, raw, error: null } : { inventory: null, raw: [], error: `${this.config.inventory} holds no skills list.` } };
  }
}
