import { mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatImage } from "./chat-images.ts";
import type { WriteSlot } from "./daemon-write.ts";
import type { OutboxAccepted, OutboxEntry } from "./shared/outbox.ts";
import type { SendMode } from "./shared/types.ts";

/*
 * The owner's sends wait on disk here until the daemon takes them. 10-18 08:16Z his send bounced with 'Timed out after 30000ms waiting for
 * the Prime Agent daemon response to "attach"' because the chat's worker had hung on a 38 to 40 GB heap since 07:49Z; the supervisor reset it
 * at 08:16:19Z "without replaying uncertain operations". So the POST answers once the send is on disk, and a loop per thread delivers in
 * order and retries every failure but a final one, for as long as the worker takes. A send that may have reached the daemon is looked for
 * (in the session file, then the worker's queue) before it goes again, so it lands once.
 */

/** One send as it is kept on disk: the page's entry, plus what the daemon needs and when a send of it began. */
export interface Stored extends OutboxEntry {
  images: ChatImage[];
  mode: SendMode;
  fingerprint: string;
  /** Set before each daemon request that may land: a failure after it is looked for before the next try. */
  sentAt?: number;
  /**
   * The daemon command id of the try whose answer never came (src/daemon-write.ts), so the next try sends the same id and the daemon runs the
   * write once. Each try that has none gets `<id>:<attempt>`, written with `sentAt` before its request; it counts only with `sentAt`.
   */
  write?: WriteSlot & { again?: boolean };
  /** When it was delivered or failed; such entries stay to answer a resend of their id and go after `keepMs`. */
  doneAt?: number;
  /** Its tries that failed with a logged error, counted on disk for `OutboxDeps.maxMisses`; an entry kept before 11-30 counts its attempts. */
  misses?: number;
  /** Agent messages only: the tree root to start when the daemon knows no such target (src/agent-outbox.ts). */
  root?: string;
  /** Agent messages only: what the sender meant it as, set when it is queued (`AgentKind`); absent reads as "message". */
  kind?: AgentKind;
  /** Wakes only: when the session set the wake (`Wake.since`), so a wake an archived chat set after its archive still goes. */
  setAt?: number;
  /**
   * A delivered or obsolete entry read back from the stop's `doneFile` without its file: no text, bundle or images. A resend of its id reads
   * the file for them (`submit`).
   */
  stub?: true;
  /**
   * Agent messages only: the queued messages that go in this entry's send, its own first, oldest first; `text` is their rendering
   * (src/agent-outbox.ts `bundleText`). Each keeps what its own entry held, so a resubmit of any of them finds this entry.
   */
  bundle?: Bundled[];
}

/** One message inside a bundled agent message, as its own entry held it. */
export interface Bundled { id: string; at: number; kind: AgentKind; fingerprint: string; text: string; setAt?: number }

/** What a delivery writes on its entry together with `sentAt`, before the request that may land. */
export type Sending = Partial<Pick<Stored, "text" | "kind" | "bundle">>;

/**
 * Why the service sends an agent message: "wake" for a board.wake of a time or a CI run, "retry" for a resend of a send that was already tried
 * (a spawn brief resent) or a cut run's resume continue (resume_paused.py deliver), and "message" for anything an agent or the owner says (a
 * report, an instruction, a relay, an alert).
 */
export type AgentKind = "wake" | "retry" | "message";

/** What a caller hands the outbox. */
export type OutboxSubmit = Pick<Stored, "id" | "threadId" | "text" | "images" | "mode" | "fingerprint"> & { root?: string; kind?: AgentKind; setAt?: number };

/** Where a send that may have gone is. "unknown": the daemon did not answer, so it is looked for again later and not sent. */
export type Copy = "landed" | "queued" | "absent" | "unknown";

/** A delivery's answer that the entry need not go: the proof, kept on the entry as its note. */
export interface Obsolete { obsolete: string }

export interface OutboxDeps {
  dir: string;
  /**
   * One delivery. Awaits `sending()` right before the daemon request that may land, passing any change to the entry, which is written with
   * `sentAt` in one write. Throws on failure; answers `Obsolete` when it sent nothing on proof.
   */
  deliver(entry: Stored, sending: (change?: Sending) => Promise<void>): Promise<void | Obsolete>;
  /** Where a send that began at `since` is. */
  copy(entry: Stored, since: number): Promise<Copy>;
  /**
   * A send goes to the daemon while its entry is written, and every entry read back at a start is looked for (`copy`) before it goes, so a send
   * that left just before a crash is found instead of sent twice. The owner's sends take it: each file step of a write waits for a turn on the
   * chat service's main thread, 83% busy on us-metal02 on 10-27, when the owner POST of a follow-up to a Mac chat took 24 to 354 ms while one
   * write and fsync alone took 5 ms. The agent outbox, which held 93 entries left to send then, keeps its writes first, since each would be
   * looked for at a start.
   */
  sendBeforeWrite?: boolean;
  /** Plain words when the error is final and the entry fails, null when it is tried again. */
  final(error: unknown): string | null;
  /**
   * The failed tries after which an entry ends as "failed" with its last error; absent, it is tried for as long as it takes. A wait the deps
   * logged (`quiet`) and a hold (`held`) are no failed try.
   */
  maxMisses?: number;
  /**
   * How long a send that may have gone can read `copy` "unknown" before the entry ends as "failed"; absent, it is looked for as long as it takes.
   * Such looks count no failed try, so without this an entry whose target no daemon knows is looked for on every pass for good.
   */
  maxUnknownMs?: number;
  /** The entry ended as "failed" at `maxMisses` or `maxUnknownMs`, with why, so its sender or the box's owner can be told. */
  spent?(entry: Stored, reason: string): void;
  /** Whether a send that failed this way may still have reached the daemon, so it is looked for before a resend; absent means always. */
  uncertain?: (error: unknown) => boolean;
  /** Whether a failure is a wait the deps already logged, so each try of it writes no line; absent means none is. */
  quiet?: (error: unknown) => boolean;
  /** Whether a failure is a wait the deps already sat out, such as the daemon's update window, so the entry goes again with no backoff. */
  again?: (error: unknown) => boolean;
  /** Whether the entry's target cannot be reached now, such as a session on a box that is offline: it waits, with no try and no line. */
  held?: (entry: Stored) => Promise<boolean>;
  /** The thread's queued, sending and failed entries changed; `left` is the one that was just delivered. */
  changed(threadId: string, outbox: OutboxEntry[], left?: OutboxEntry): void;
  log(line: string): void;
  /** How a line names the thread: its short id, and for an agent message to another box's session the box (`01a11d25 on mac`). */
  where?: (threadId: string) => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  keepMs?: number;
  /** How long a draining close waits for the sends out now (DRAIN_MS). */
  drainMs?: number;
}

export class OutboxConflict extends Error {}
/** A delivery that reached `sending()` after the outbox closed; it stays queued for the next start. */
export class Closed extends Error {}

const KEEP_MS = 7 * 24 * 60 * 60_000;

/**
 * The delivered and obsolete entries a stop saves beside the outbox folder, as stubs, so the next start reads none of their files. On 11-03 the
 * agent outbox held 22,677 entry files (42 MB), 22,642 of them done, and reading them back took 1.3 s of the main thread in 7.7 to 10.4 s of
 * each start, while the reopened tabs' api/threads/<id>/older pages waited 2.3 to 3.8 s behind the start (d7 07:34 and 07:37Z). Each entry
 * stays in its own file for the readers outside the service; the file is deleted as it is read, so a start after a crash reads every file.
 */
export const doneFile = (dir: string): string => `${dir.replace(/\/+$/, "")}.done.json`;
const isDone = (entry: Stored): boolean => entry.doneAt !== undefined && (entry.state === "delivered" || entry.state === "obsolete");
function stubOf(entry: Stored): Stored {
  // The fingerprint holds the text too (14 of the 21 MB of 11-03's stubs); only a resend reads it, from the file.
  const { text: _text, bundle: _bundle, images: _images, write: _write, sentAt: _sentAt, fingerprint: _fingerprint, ...rest } = entry;
  return { ...rest, text: "", fingerprint: "", images: [], stub: true };
}
/**
 * How long a draining close waits for the answers of the sends out now. The chat's daemon prompts from 10-27 to 11-03 (prime-calls.jsonl, 6,432
 * of them) answered at p99 in 5.1 s on this box and 6.0 s on the Mac, and a prompt waits up to 24 h for its session to take it
 * (PROMPT_REQUEST_MS). With no bound, the stops at 23:28Z on 10-29 and 18:57Z on 11-03 waited on a prompt to the Mac, whose relay had gone
 * silent, until systemd killed the service 90 s later. A send still out after this stays `sending` on disk, and the next start looks for it
 * (`copy`) before it goes again, as after a crash.
 */
export const DRAIN_MS = 6_000;
/** The longest wait between two tries of one entry that failed in different ways. */
export const MAX_BACKOFF_MS = 30_000;
/**
 * The longest wait between two tries that failed the same way. On 10-22 a message to chat-057a (01a14210) failed on "No API key found for
 * openai-codex." from 15:00:17Z and went on try 452 at 18:54:03Z, one try each 30 s for 234 min; with this wait that outage takes about 32.
 */
export const SAME_ERROR_MAX_BACKOFF_MS = 10 * 60_000; // measured: the messaging audit's target is no outbox message waits over 10 min (harness-feed messaging.ts LATE_MS)
/** The wait after a try; a run of `same` tries that failed the same way doubles it past MAX_BACKOFF_MS each time, up to SAME_ERROR_MAX_BACKOFF_MS. */
const backoff = (attempt: number, same = 0) =>
  Math.min(SAME_ERROR_MAX_BACKOFF_MS, Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempt, 5)) * 2 ** Math.max(0, same - 5));
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function publicEntry(entry: Stored): OutboxEntry {
  const { images: _images, mode: _mode, fingerprint: _fingerprint, sentAt: _sentAt, doneAt: _doneAt, bundle: _bundle, write: _write, misses: _misses, ...shown } = entry;
  return shown;
}

export class Outbox {
  private readonly entries = new Map<string, Stored>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly lanes = new Map<string, Promise<void>>();
  /** Lanes whose delivery passed `sending()`: a request that may land is out, and a draining close waits for its answer. */
  private readonly out = new Set<string>();
  private readonly ready: Promise<void>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timers = new Set<() => void>();
  /** Each entry's last failure and how many tries in a row failed with it. */
  private readonly failures = new Map<string, { error: string; times: number }>();
  private last = 0;
  private temp = 0;
  private closed = false;

  constructor(private readonly deps: OutboxDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => {
      const timer = setTimeout(() => { this.timers.delete(stop); resolve(); }, ms);
      const stop = () => { clearTimeout(timer); resolve(); };
      this.timers.add(stop);
    }));
    this.ready = this.load();
    this.ready.catch(error => deps.log(`outbox: load: ${message(error)}`));
  }

  /**
   * Keeps the send on disk and starts its delivery. A resend of an id answers its entry as it is now and sends nothing; the same id with other
   * content throws OutboxConflict.
   */
  async submit(input: OutboxSubmit): Promise<OutboxAccepted> {
    await this.ready;
    let held = this.entries.get(input.id);
    if (held?.stub) {
      const full = await readFile(join(this.deps.dir, `${held.id}.json`), "utf8").then(text => JSON.parse(text) as Stored, () => null);
      if (full?.id === held.id) { held = full; this.entries.set(full.id, full); }
    }
    if (held) {
      if (held.fingerprint !== input.fingerprint) throw new OutboxConflict("This request ID belongs to a different message.");
      await this.writes.get(input.id);
      return { accepted: true, outbox: publicEntry(held) };
    }
    this.last = Math.max(this.now(), this.last + 1);
    const entry: Stored = { ...input, imageCount: input.images.length, state: "queued", at: this.last, attempts: 0, ...this.deps.maxMisses === undefined ? {} : { misses: 0 } };
    this.entries.set(entry.id, entry);
    const saved = this.save(entry);
    if (this.deps.sendBeforeWrite) {
      this.publish(entry.threadId);
      this.kick(entry.threadId);
      // The answer still waits for the write, so a send the page lets go of is on disk or already gone. A failed write leaves the entry going
      // from memory, and a resend of its id finds it instead of sending it twice.
      await saved.catch(error => this.deps.log(`outbox: write ${entry.id}: ${message(error)}; it goes from memory`));
      return { accepted: true, outbox: publicEntry(this.entries.get(entry.id) ?? entry) };
    }
    try { await saved; } catch (error) { this.entries.delete(entry.id); throw error; }
    this.publish(entry.threadId);
    this.kick(entry.threadId);
    return { accepted: true, outbox: publicEntry(entry) };
  }

  /** An entry not delivered or failed yet that `match` accepts. */
  async pending(match: (entry: Stored) => boolean): Promise<Stored | undefined> {
    await this.ready;
    return [...this.entries.values()].find(entry => entry.doneAt === undefined && match(entry));
  }

  /** The thread's entries not delivered or failed yet, oldest first. */
  async waiting(threadId: string): Promise<Stored[]> {
    await this.ready;
    return this.lane(threadId).filter(entry => entry.doneAt === undefined);
  }

  /** The thread's entries the page shows: queued, sending and failed, oldest first. */
  view(threadId: string): OutboxEntry[] {
    return this.lane(threadId).filter(entry => entry.state !== "delivered" && entry.state !== "obsolete").map(publicEntry);
  }

  /** Resolves when every lane has nothing left to try now; tests use it. */
  async idle(): Promise<void> {
    await this.ready;
    while (this.lanes.size) await Promise.all([...this.lanes.values()]);
  }

  /**
   * Stops the loops and waits for the writes out now; the rest goes on at the next start. `drain` also waits up to DRAIN_MS for the deliveries out now, so a
   * refusal that comes during a service stop is recorded as one: 10-18 06:33Z a release closed the daemon link under a wake's relay, the daemon
   * refused it, and a record that read it as maybe held kept the wake behind "the target is busy" until 06:43Z. A lane still before its send
   * (its room, obsolete and tree checks are daemon reads) is not waited for: its `sending()` refuses, so nothing goes out, and the entry waits
   * on disk for the next start. On 10-18 a stop at 21:42:19Z waited 49 s and one at 21:51:01Z 22 s, while the daemon took 30 s per read.
   */
  async close(drain = false): Promise<void> {
    this.closed = true;
    for (const stop of [...this.timers]) stop();
    if (drain) await this.drained(this.deps.drainMs ?? DRAIN_MS);
    await Promise.allSettled([...this.writes.values()]);
    await this.ready.catch(() => {});
    const file = doneFile(this.deps.dir), tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify([...this.entries.values()].filter(isDone).map(entry => entry.stub ? entry : stubOf(entry))))
      .then(() => rename(tmp, file)).catch(error => this.deps.log(`outbox: save ${file}: ${message(error)}`));
  }

  /** Waits up to `ms` for the lanes with a send out now; a lane still out after it goes on and is named in the log. */
  private async drained(ms: number): Promise<void> {
    const out = [...this.lanes].filter(([threadId]) => this.out.has(threadId));
    if (!out.length) return;
    let timer: NodeJS.Timeout | undefined;
    const late = await Promise.race([Promise.allSettled(out.map(([, lane]) => lane)).then(() => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(true), ms); })]);
    clearTimeout(timer);
    if (late) {
      const left = out.filter(([threadId]) => this.out.has(threadId)).map(([threadId]) => this.where(threadId));
      if (left.length) this.deps.log(`outbox: stop: ${left.join(", ")} had no answer ${ms / 1000} s into the stop; the next start looks for each before it sends again`);
    }
  }

  private where(threadId: string): string { return this.deps.where?.(threadId) ?? threadId.slice(0, 8); }

  private lane(threadId: string): Stored[] {
    return [...this.entries.values()].filter(entry => entry.threadId === threadId).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  private kick(threadId: string): void {
    if (this.closed || this.lanes.has(threadId)) return;
    const run = this.drain(threadId).catch(error => this.deps.log(`outbox ${this.where(threadId)}: ${message(error)}`))
      .finally(() => { this.lanes.delete(threadId); if (this.lane(threadId).some(entry => entry.state === "queued" || entry.state === "sending")) this.kick(threadId); });
    this.lanes.set(threadId, run);
  }

  /** Delivers the thread's entries one at a time, in the order they came; an entry that is not done holds the ones after it. */
  private async drain(threadId: string): Promise<void> {
    let entry: Stored | undefined;
    while (!this.closed && (entry = this.lane(threadId).find(item => item.state === "queued" || item.state === "sending"))) await this.attempt(entry);
  }

  private async attempt(entry: Stored): Promise<void> {
    if (await this.deps.held?.(entry).catch(() => false)) {
      if (!this.closed) await this.sleep(MAX_BACKOFF_MS);
      return;
    }
    if (entry.sentAt !== undefined) {
      const copy = await this.deps.copy(entry, entry.sentAt).catch(() => "unknown" as const);
      if (copy === "landed" || copy === "queued") {
        this.deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} is ${copy} from the send at ${new Date(entry.sentAt).toISOString()}; not sent again`);
        return this.finish(entry, "delivered");
      }
      if (copy === "unknown") {
        const max = this.deps.maxUnknownMs;
        if (max !== undefined && this.now() - entry.sentAt >= max) {
          const reason = `in ${(max / 3_600_000).toFixed(1)} h of looks since the send at ${new Date(entry.sentAt).toISOString()}, neither the target's file nor its daemon showed whether it went`;
          this.deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} ended as failed: ${reason}`);
          this.deps.spent?.(entry, reason);
          return this.finish(entry, "failed", reason);
        }
        await this.sleep(backoff(entry.attempts));
        return;
      }
    }
    const { sentAt: _sentAt, ...unsent } = entry;
    // The try shows on the page at once and reaches the disk with `sentAt` (or its failure), so a send waits for one write before its request
    // instead of two; load() reads a "sending" entry back as queued anyway.
    // A try whose answer never came left its command id, which this try sends again (`again`); the deliveries keep its text as it went.
    const write = entry.sentAt !== undefined && entry.write?.id ? { ...entry.write, again: true } : { id: `${entry.id}:${entry.attempts + 1}` };
    let current = this.update(unsent, { state: "sending", attempts: entry.attempts + 1, write }, false);
    const sending = async (change?: Sending) => {
      if (this.closed) throw new Closed();
      this.out.add(current.threadId);
      current = this.update(current, { ...change, sentAt: this.now() });
      if (!this.deps.sendBeforeWrite) await this.writes.get(current.id);
    };
    try {
      const result = await this.deps.deliver(current, sending);
      if (result) {
        this.deps.log(`outbox ${this.where(current.threadId)}: ${current.id} obsolete, not sent: ${result.obsolete}`);
        return this.finish(current, "obsolete", result.obsolete);
      }
      return this.finish(current, "delivered");
    } catch (error) {
      if (error instanceof Closed) {
        current = this.update({ ...current, ...entry.sentAt === undefined ? {} : { sentAt: entry.sentAt }, ...entry.write ? { write: entry.write } : {} }, { state: "queued" });
        return;
      }
      const final = this.deps.final(error);
      if (final !== null) return this.finish(current, "failed", final);
      if (current.sentAt !== undefined && this.deps.uncertain && !this.deps.uncertain(error)) { const { sentAt: _at, ...refused } = current; current = refused; }
      // A logged wait, such as a full target, is read again each MAX_BACKOFF_MS, since it ends on its own.
      const quiet = this.deps.quiet?.(error) ?? false;
      const said = message(error);
      const held = this.failures.get(current.id);
      const times = !quiet && held?.error === said ? held.times + 1 : 1;
      this.failures.set(current.id, { error: said, times });
      const wait = backoff(current.attempts, times);
      const max = quiet ? undefined : this.deps.maxMisses;
      const misses = max === undefined ? undefined : (current.misses ?? current.attempts - 1) + 1;
      if (misses !== undefined && misses >= max!) {
        const reason = `${misses} tries failed, and the last said: ${said}`;
        this.deps.log(`outbox ${this.where(current.threadId)}: ${current.id} try ${current.attempts}: ${said}; it ended as failed, since ${misses} tries failed`);
        this.deps.spent?.(current, reason);
        return this.finish({ ...current, misses }, "failed", reason);
      }
      if (!quiet) {
        this.deps.log(`outbox ${this.where(current.threadId)}: ${current.id} try ${current.attempts}${current.sentAt === undefined ? "" : " (may have gone)"}: ${said}` +
          (wait > MAX_BACKOFF_MS ? ` (the same failure ${times} tries in a row; next try in ${Math.round(wait / 1000)} s)` : ""));
      }
      const { write: slot, ...answered } = current;
      current = this.update(current.sentAt !== undefined && slot?.id ? { ...current, write: { id: slot.id, ...slot.supervisor ? { supervisor: slot.supervisor } : {} } } : answered,
        { state: "queued", ...misses === undefined ? {} : { misses } });
      if (!this.closed && !this.deps.again?.(error)) await this.sleep(wait);
    } finally { this.out.delete(current.threadId); }
  }

  /**
   * Ends a queued entry as obsolete with `note`, for a delivery of the same thread that took it into its own send or proved it needless; an
   * entry that is gone, done or under way is left as it is.
   */
  async settle(id: string, note: string): Promise<void> {
    await this.ready;
    const entry = this.entries.get(id);
    if (entry && entry.doneAt === undefined && entry.state === "queued") await this.finish(entry, "obsolete", note);
  }

  private finish(entry: Stored, state: "delivered" | "failed" | "obsolete", error?: string): Promise<void> {
    this.failures.delete(entry.id);
    const { images: _images, sentAt: _sentAt, write: _write, ...rest } = entry;
    const done: Stored = { ...rest, images: [], state, doneAt: this.now(), ...(error ? { error } : {}) };
    this.entries.set(done.id, done);
    void this.save(done).catch(failure => this.deps.log(`outbox: write ${done.id}: ${message(failure)}`));
    this.publish(done.threadId, state === "delivered" ? publicEntry(done) : undefined);
    this.prune();
    return this.writes.get(done.id) ?? Promise.resolve();
  }

  /** Changes the entry in memory, writes it unless `write` is false, and tells the page; the write's promise is in `writes`. */
  private update(entry: Stored, change: Partial<Stored>, write = true): Stored {
    const next = { ...entry, ...change };
    this.entries.set(next.id, next);
    if (write) void this.save(next).catch(error => this.deps.log(`outbox: write ${next.id}: ${message(error)}`));
    this.publish(next.threadId);
    return next;
  }

  private publish(threadId: string, left?: OutboxEntry): void {
    try { this.deps.changed(threadId, this.view(threadId), left); } catch (error) { this.deps.log(`outbox ${threadId.slice(0, 8)}: push: ${message(error)}`); }
  }

  /** One write per entry at a time, each a fsynced temp file renamed over `<id>.json`, so a crash leaves the old or the new entry whole. */
  private save(entry: Stored): Promise<void> {
    const write = (this.writes.get(entry.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const file = join(this.deps.dir, `${entry.id}.json`);
      const tmp = `${file}.${process.pid}.${++this.temp}.tmp`;
      const handle = await open(tmp, "w", 0o600);
      try { await handle.writeFile(JSON.stringify(entry)); await handle.sync(); } finally { await handle.close(); }
      await rename(tmp, file);
      const dir = await open(this.deps.dir, "r");
      try { await dir.sync(); } finally { await dir.close(); }
    });
    this.writes.set(entry.id, write);
    return write;
  }

  private prune(): void {
    const before = this.now() - (this.deps.keepMs ?? KEEP_MS);
    for (const entry of [...this.entries.values()]) {
      if (entry.doneAt === undefined || entry.doneAt >= before) continue;
      this.entries.delete(entry.id);
      const write = this.writes.get(entry.id) ?? Promise.resolve();
      this.writes.delete(entry.id);
      void write.catch(() => {}).then(() => unlink(join(this.deps.dir, `${entry.id}.json`))).catch(() => {});
    }
  }

  /** Reads every entry back after a service start and resumes the threads with sends left; a send that was in flight is looked for first. */
  private async load(): Promise<void> {
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const saved = doneFile(this.deps.dir);
    const stubs = new Map<string, Stored>();
    // Read beside the folder list, so a start with no saved file takes no more steps before `ready` than before.
    const [text, names] = await Promise.all([readFile(saved, "utf8").catch(() => null), readdir(this.deps.dir)]);
    if (text !== null) {
      await unlink(saved).catch(error => this.deps.log(`outbox: delete ${saved}: ${message(error)}`));
      try { for (const stub of JSON.parse(text) as Stored[]) if (typeof stub?.id === "string" && isDone(stub)) stubs.set(stub.id, { ...stub, stub: true }); }
      catch (error) { this.deps.log(`outbox: skip ${saved}: ${message(error)}`); }
    }
    for (const name of names) {
      const file = join(this.deps.dir, name);
      if (name.endsWith(".tmp")) { await unlink(file).catch(() => {}); continue; }
      if (!name.endsWith(".json")) continue;
      const stub = stubs.get(name.slice(0, -".json".length));
      if (stub) { this.entries.set(stub.id, stub); this.last = Math.max(this.last, stub.at); continue; }
      try {
        const entry = JSON.parse(await readFile(file, "utf8")) as Stored;
        if (typeof entry.id !== "string" || typeof entry.threadId !== "string" || typeof entry.at !== "number") continue;
        const back = entry.state === "sending" ? { ...entry, state: "queued" as const } : entry;
        this.entries.set(entry.id, this.deps.sendBeforeWrite && back.doneAt === undefined && back.sentAt === undefined ? { ...back, sentAt: back.at } : back);
        this.last = Math.max(this.last, entry.at);
      } catch (error) { this.deps.log(`outbox: skip ${name}: ${message(error)}`); }
    }
    this.prune();
    for (const threadId of new Set([...this.entries.values()].filter(entry => entry.doneAt === undefined).map(entry => entry.threadId))) {
      this.publish(threadId);
      this.kick(threadId);
    }
  }
}
