// p481 (11-30): the fixture server p466dd-fix0.service, which a job of the pi-host thread 72ba1ed2 started, ran 15 h after its job, because the
// orphan reaper judged a unit by its thread, and a thread lives for weeks. A unit now names its jobs, and the reaper reads their state.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { parseJobTag, piJobState, piRootJobState } from "../src/pi-job.ts";

const THREAD = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";

/** A thread file with the tables pi-durable keeps, as far as `piJobState` reads them. */
function threadFile(dir: string): { file: string; job: (id: number, parent: number, doc: object, ownerTask?: number) => void; task: (id: number, conversation: number, kind: string, status: string, input?: object) => void; entry: (conversation: number, at: number) => void } {
  const file = join(dir, `${THREAD}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER, record TEXT NOT NULL);
    CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, family INTEGER NOT NULL, key_value TEXT NOT NULL, scope_kind TEXT NOT NULL, owner_id INTEGER NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER, record TEXT NOT NULL);
    CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (document_id, seq));
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, abort_requested INTEGER NOT NULL, background INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL);`);
  db.close();
  const write = (sql: string, ...values: (string | number | null)[]) => { const open = new DatabaseSync(file); try { open.prepare(sql).run(...values); } finally { open.close(); } };
  let next = 1;
  return {
    file,
    job: (id, parent, doc, ownerTask) => {
      write("INSERT INTO conversations VALUES (?, ?, ?, '{}')", id, parent, ownerTask ?? null);
      write(`INSERT INTO documents VALUES (?, '"rlm.child"', 0, '""', 'conversation', ?, 0, NULL, '{}')`, id * 10, id);
      write("INSERT INTO document_revisions VALUES (?, 1, 'base', 1, ?)", id * 10, JSON.stringify({ status: "running", endedAt: 0, createdAt: 1_000, deleted: false, ...doc }));
    },
    task: (id, conversation, kind, status, input = {}) => write("INSERT INTO tasks VALUES (?, ?, ?, ?, 0, 0, ?)", id, conversation, JSON.stringify(kind), status, JSON.stringify({ id, input })),
    entry: (conversation, at) => write("INSERT INTO entries VALUES (?, ?, NULL, 0, ?)", next++, conversation, JSON.stringify({ model: [{ role: "assistant", timestamp: at }] })),
  };
}

test("a job tag names its thread and the jobs from the one under the root down to the unit's own", () => {
  assert.deepEqual(parseJobTag(`${THREAD}:12/40`), { thread: THREAD, jobs: [12, 40] });
  assert.deepEqual(parseJobTag(`${THREAD}:418088`), { thread: THREAD, jobs: [418088] });
  for (const tag of [null, "", THREAD, `${THREAD}:`, `${THREAD}:12/`, `${THREAD}:a`, `${THREAD}@us-metal02`]) assert.equal(parseJobTag(tag), null, String(tag));
});

test("a job works while a task of its conversation or a delivery to it is not over, whatever its document says", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-"));
  try {
    const { file, job, task, entry } = threadFile(dir);
    // 12 was reported done at 5,000 and works on, as three jobs did on 11-30 after a wake read timed out at a pi-host start.
    job(12, 1, { status: "done", endedAt: 5_000 }, 100);
    task(100, 1, "rlm.deliver", "terminal", { parent: 1 });
    task(101, 12, "pi.generation", "running");
    assert.deepEqual(piJobState(file, [12], false), { state: "live", why: "job 12 has a pi.generation task that is not over" });
    // 13 ended its turn with a board.wake out: only the delivery that spawned it holds it.
    job(13, 1, {}, 110);
    task(110, 1, "rlm.deliver", "sleeping", { parent: 1 });
    assert.deepEqual(piJobState(file, [13], false), { state: "live", why: "job 13 has a rlm.deliver task that is not over" });
    // 14 is held by a message its parent sent it later.
    job(14, 1, { status: "done", endedAt: 6_000 }, 120);
    task(120, 1, "rlm.deliver", "terminal", { parent: 1 });
    task(121, 1, "rlm.deliver", "waiting", { parent: 1, child: 14 });
    assert.deepEqual(piJobState(file, [14], false), { state: "live", why: "job 14 has a rlm.deliver task that is not over" });
    // 15 finished: its end is the later of its report and its newest entry.
    job(15, 1, { status: "done", endedAt: 7_000 }, 130);
    task(130, 1, "rlm.deliver", "terminal", { parent: 1 });
    entry(15, 6_500);
    assert.deepEqual(piJobState(file, [15], false), { state: "ended", at: 7_000, why: "job 15 has no task left" });
    entry(15, 9_000);
    assert.deepEqual(piJobState(file, [15], false), { state: "ended", at: 9_000, why: "job 15 has no task left" });
    // 16 still says running, and its delivery is gone.
    job(16, 1, { status: "running" }, 140);
    entry(16, 8_000);
    assert.deepEqual(piJobState(file, [16], false), { state: "ended", at: 8_000, why: "job 16 has no task left" });
    assert.equal(piJobState(file, [99], false), null, "a job with no record");
    assert.equal(piJobState(join(dir, "none.sqlite"), [12], false), null);
    assert.equal(piJobState(file, [], false), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a unit ends with a job above its own, a unit that outlives its job only then or when the job is removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-"));
  try {
    const { file, job, task, entry } = threadFile(dir);
    job(20, 1, {}, 200);
    task(200, 1, "rlm.deliver", "waiting", { parent: 1 });
    job(21, 20, { status: "done", endedAt: 4_000 }, 210);
    task(210, 20, "rlm.deliver", "terminal", { parent: 20 });
    task(211, 20, "pi.generation", "running");
    assert.deepEqual(piJobState(file, [20, 21], false), { state: "ended", at: 4_000, why: "job 21 has no task left" });
    assert.deepEqual(piJobState(file, [20, 21], true), { state: "live", why: "it was started to outlive job 21, which is not removed, and every job above it works" });
    // 30 finished with its child 31; a unit of 31 that outlived 31 ends with 30.
    job(30, 1, { status: "done", endedAt: 8_000 }, 300);
    job(31, 30, { status: "done", endedAt: 7_000 }, 310);
    entry(30, 8_500);
    assert.deepEqual(piJobState(file, [30, 31], true), { state: "ended", at: 8_500, why: "job 30 above it has no task left" });
    assert.deepEqual(piJobState(file, [30], true), { state: "live", why: "it was started to outlive job 30, which is not removed, and every job above it works" });
    // A removed job ends every unit under it, the ones that outlive their job too, at the removal.
    job(40, 1, { status: "cancelled", endedAt: 9_000, deleted: true }, 400);
    job(41, 40, {}, 410);
    task(411, 41, "pi.generation", "running");
    assert.deepEqual(piJobState(file, [40, 41], true), { state: "ended", at: 9_000, why: "job 40 was removed" });
    assert.deepEqual(piJobState(file, [40], true), { state: "ended", at: 9_000, why: "job 40 was removed" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a thread that is a job works while any task in it is not over, and a work thread is never read as one", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-job-"));
  try {
    const { file, job, task, entry } = threadFile(dir);
    const write = (sql: string, ...values: (string | number)[]) => { const db = new DatabaseSync(file); try { db.prepare(sql).run(...values); } finally { db.close(); } };
    const ref = (role: string) => {
      write("DELETE FROM documents WHERE id = 5");
      write("DELETE FROM document_revisions WHERE document_id = 5");
      write(`INSERT INTO documents VALUES (5, '"chat.doc"', 0, '"agent.ref"', 'conversation', 1, 0, NULL, '{}')`);
      write("INSERT INTO document_revisions VALUES (5, 1, 'base', 1, ?)", JSON.stringify({ value: { agent: "ag_agent-factory", role } }));
    };
    assert.equal(piRootJobState(file), null, "a thread with no agent.ref");
    ref("work");
    assert.equal(piRootJobState(file), null);
    ref("job");
    entry(1, 3_000);
    assert.deepEqual(piRootJobState(file), { state: "ended", at: 3_000, why: "the job thread has no task left" });
    job(7, 1, {}, 70);
    task(71, 7, "pi.generation", "sleeping");
    assert.deepEqual(piRootJobState(file), { state: "live", why: "its conversation 7 has a pi.generation task that is not over" });
    assert.equal(piRootJobState(join(dir, "none.sqlite")), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
