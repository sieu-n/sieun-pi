/**
 * d7's reading of who waits for a model account (scripts/duties/agent-boards.ts `jobsNow`, duty-health.ts `dutySystemFaults`). A duty counts
 * in duty_jobs_waiting_account only while the job of its newest run, or a job under it, waits now by the fable sweep's rule: its turn sleeps
 * on pi-pool's slot, or is in flight while pi-pool holds its tree in a reserved wait. The words a past run stored count nobody: a newest run
 * that still says its job waits, while the job waits for nothing, is listed apart as job_wait_stale with what the job does instead.
 *
 * The fixtures are the 07:02 KST run of 11-29, which counted 6 waits from the stored words. One job waited, gpt guy's d2 on openai-codex.
 * The runner had stopped agent factory's d3 job, its d6 job had answered and was idle, and fable auditor's d6 job slept on its own wake.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-account-wait.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { jobsNow, type DutyRow } from "../../scripts/duties/agent-boards.ts";
import { dutySystemFaults } from "../../scripts/duties/duty-health.ts";
import { reservedTrees, type Job } from "../../scripts/duties/fable-sweep.ts";

const NOW = Date.parse("2026-11-28T22:02:00Z");
const HOUR = 3_600_000;
const dir = mkdtempSync(join(tmpdir(), "duty-account-wait-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const fileOf = (thread: string): string => join(dir, `${thread}.sqlite`);

/** A pi-host thread file with one foreground task per `[conversation, status, handle id]` and one entry per `[conversation, role, time]`. */
function threadFile(thread: string, tasks: readonly (readonly [number, string, string?])[], entries: readonly (readonly [number, string, number])[] = []): void {
  const db = new DatabaseSync(fileOf(thread));
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)");
  db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, background INTEGER NOT NULL, record TEXT NOT NULL)");
  const task = db.prepare("INSERT INTO tasks (conversation_id, kind, status, background, record) VALUES (?, 'pi.generation', ?, 0, ?)");
  for (const [conversation, status, handle] of tasks) task.run(conversation, status, JSON.stringify(handle ? { state: { checkpoint: { phase: "poll", handle: { id: handle } } } } : {}));
  const entry = db.prepare("INSERT INTO entries (conversation_id, commit_seq, record) VALUES (?, 0, ?)");
  for (const [conversation, role, at] of entries) entry.run(conversation, JSON.stringify({ model: [{ role, timestamp: at }] }));
  db.close();
}

const job = (id: string, status: string, more: Partial<Job> = {}): Job => ({ id, name: id, status, thread: id, conversation: 1, createdAt: NOW - 24 * HOUR, ...more });

/** `pi-pool who` per tree: a reserved wait on `anthropic` for the trees in `reserved`, and for every tree the dry-run slot on openai-codex. */
function pool(reserved: readonly string[], asked: string[][]): Parameters<typeof jobsNow>[4] {
  const who = (tree: string) => ({ code: 0, err: "", out: JSON.stringify({ providers: {
    anthropic: { wait: reserved.includes(tree) ? { account: "7bec9951", slot_at: (NOW + HOUR) / 1000, reserved: true } : null },
    "openai-codex": { wait: { account: "e5365eda", slot_at: (NOW + 72 * HOUR) / 1000, reserved: false } },
  } }) });
  return (threads, now) => reservedTrees(threads, now, (async (trees: readonly { session: string | null }[]) => {
    asked.push(trees.map(tree => tree.session!.replace("pi-durable:", "")));
    return { at: NOW, queue: who(""), config: who(""), threads: new Map(trees.map(tree => [`${tree.session}|`, { who: who(tree.session!.replace("pi-durable:", "")), ls: {}, at: NOW }])) };
  }) as unknown as Parameters<typeof reservedTrees>[2]);
}

test("a duty counts as waiting for a model account only while its newest job waits now, and stored words that say so are listed apart", async () => {
  // The runner stopped this job while it waited, so its task ended and it holds only its brief (agent factory d3, job ffe51e09).
  threadFile("stopped", [[1, "terminal"]], [[1, "user", NOW - 23 * HOUR]]);
  // This job answered and is idle (agent factory d6, job c7141703).
  threadFile("answered", [[1, "terminal"]], [[1, "assistant", NOW - 23 * HOUR]]);
  // Its first turn sleeps on pi-pool's slot (gpt guy d2, job 7ef64088).
  threadFile("on-slot", [[1, "sleeping", "pi-pool-slot"]], [[1, "user", NOW - 24 * HOUR]]);
  // Its turn is in flight, and pi-pool holds its tree in a reserved wait.
  threadFile("parked", [[1, "running"]], [[1, "assistant", NOW - 2 * HOUR]]);
  // Its own turn ended, and the subagent under it is in flight while pi-pool holds the tree they share.
  threadFile("handed-on", [[1, "terminal"], [7, "running"]], [[1, "assistant", NOW - 5 * HOUR], [7, "assistant", NOW - 3 * HOUR]]);
  // Its turn is in flight on an account it has, and pi-pool prints only the dry-run slot every tree shows.
  threadFile("at-work", [[1, "running"]], [[1, "assistant", NOW - 0.5 * HOUR]]);
  // It got its account, wrote, and sleeps on a wake of its own while its duty is not met (fable auditor d6, job d5f42e26).
  threadFile("on-wake", [[1, "terminal"]], [[1, "assistant", NOW - 3.5 * HOUR]]);

  const all = [job("stopped", "idle"), job("answered", "idle"), job("on-slot", "sleeping"), job("parked", "working"), job("handed-on", "working"),
    job("handed-on:7", "working", { thread: "handed-on", conversation: 7, parent: { id: "handed-on" } }), job("at-work", "working"), job("on-wake", "sleeping")];
  const asked: string[][] = [];
  const jobs = await jobsNow([...all.map(each => each.thread), "on-the-mac"], all, fileOf, NOW, pool(["parked", "handed-on"], asked));
  assert.deepEqual(asked, [["parked", "handed-on", "at-work"]], "pi-pool is asked once, and only about the trees of turns in flight");
  assert.deepEqual(Object.fromEntries(jobs), {
    stopped: { waits: false, status: "idle", movedAt: NOW - 23 * HOUR },
    answered: { waits: false, status: "idle", movedAt: NOW - 23 * HOUR },
    "on-slot": { waits: true, status: "sleeping", movedAt: NOW - 24 * HOUR },
    parked: { waits: true, status: "working", movedAt: NOW - 2 * HOUR },
    "handed-on": { waits: true, status: "working", movedAt: NOW - 3 * HOUR },
    "at-work": { waits: false, status: "working", movedAt: NOW - 0.5 * HOUR },
    "on-wake": { waits: false, status: "sleeping", movedAt: NOW - 3.5 * HOUR },
  }, "the dry-run slot on openai-codex parks no tree, and a job whose thread file is on another box is not read");

  const at = NOW - HOUR;
  const row = (id: string, runs: DutyRow["runs"]): DutyRow => ({ duty: { id, name: `Duty ${id}`, status: "active", metrics: [{ key: "open", op: "<=", target: 0 }] }, paused: false, runs });
  const run = (verdict: string, words: string, name: string, more: Partial<NonNullable<DutyRow["runs"][number]["job"]>> = {}): DutyRow["runs"][number] =>
    ({ verdict, at, summary: `open ${verdict === "met" ? "0 (on target)" : "2 (target at most 0)"}${words}`, job: { id: name, name: `Duty ${name}`, ...more } });
  const out = dutySystemFaults([{
    agent: { id: "ag_x", name: "x" }, steps: [], jobs,
    duties: [
      row("d3", [{ ...run("met", "; stopped its job Duty stopped, which still waited for a model account, since nothing is due", "stopped"), after: { at, verdict: "met", summary: "all 1 on target" } }]),
      row("d6", [run("met", "; its job Duty answered is waiting for a model account since 07:39 KST, so this run started none", "answered"), { ...run("missed", "", "answered", { submission: 11, reported: true }), at: at - HOUR }]),
      row("d2", [run("met", "; its job Duty on-slot still waits for a model account and got this run's brief", "on-slot"), { ...run("met", "", "on-slot", { submission: 11 }), at: at - 24 * HOUR }]),
      // A wait the stored words do not name counts too: gpt guy's d1 at 07:10 KST on 11-29.
      row("d1", [run("missed", "", "parked", { submission: 11 })]),
      row("d5", [run("missed", "; its job Duty handed-on still works, so this run started none", "handed-on")]),
      row("d4", [run("missed", "; its job Duty at-work is waiting for a model account since 07:45 KST, so this run started none", "at-work")]),
      row("d8", [run("missed", "; its job Duty on-wake is waiting for a model account since 03:17 KST and got 1 new item of this run, so this run started none", "on-wake")]),
      row("d9", [run("met", "; its job Duty on-the-mac is waiting for a model account since 03:17 KST, so this run started none", "on-the-mac")]),
    ],
  }], NOW);
  const excerpts = (kind: string) => out.flagged.filter(flag => flag.kind === kind).map(flag => flag.excerpt);
  assert.deepEqual([out.metrics.duty_jobs_waiting_account, out.metrics.duty_account_waits_stale, out.metrics.duty_system_faults], [3, 5, 0]);
  assert.deepEqual(excerpts("job_waits_account"), [
    'x d2 "Duty d2": its job Duty on-slot waits for a model account, started 11-28 06:02 KST',
    'x d1 "Duty d1": its job Duty parked waits for a model account, started 11-29 06:02 KST',
    'x d5 "Duty d5": its job Duty handed-on waits for a model account, started 11-29 06:02 KST',
  ]);
  const stale = (duty: string, name: string, what: string) => `x ${duty} "Duty ${duty}": its job Duty ${name} waits for no model account now, though the run of 11-29 06:02 KST says it waited: ${what}`;
  assert.deepEqual(excerpts("job_wait_stale"), [
    stale("d3", "stopped", "the duty runner stopped it in that run, since nothing was due, and the duty reads met"),
    stale("d6", "answered", "the job answered, reads idle and last wrote 23 h ago, and the duty reads met"),
    stale("d4", "at-work", "the duty reads not met, and the job reads working and last wrote 0.5 h ago"),
    stale("d8", "on-wake", "the duty reads not met, and the job reads sleeping and last wrote 3.5 h ago"),
    stale("d9", "on-the-mac", "its thread file is not on this box, so nothing here says whether it still waits"),
  ]);
  assert.ok(out.flagged.filter(flag => /^job_wait/.test(flag.kind)).every(flag => !flag.handOff && flag.item === undefined), "both are readings: they start no job and put no agent off the pattern");
});

test("a pool that cannot be read fails the read, so no job reads as not waiting by mistake", async () => {
  threadFile("in-flight", [[1, "running"]]);
  const down: Parameters<typeof jobsNow>[4] = (threads, now) => reservedTrees(threads, now, async () => { throw new Error("pi-pool failed: stdout maxBuffer length exceeded"); });
  await assert.rejects(jobsNow(["in-flight"], [job("in-flight", "working")], fileOf, NOW, down), /pi-pool failed/);
  // With no turn in flight there is nothing to ask the pool, so its state does not matter.
  threadFile("ended", [[1, "terminal"]]);
  assert.deepEqual([...await jobsNow(["ended"], [job("ended", "idle")], fileOf, NOW, down)], [["ended", { waits: false, status: "idle" }]]);
});
