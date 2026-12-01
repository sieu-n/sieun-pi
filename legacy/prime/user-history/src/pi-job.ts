import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Whether the pi-host job that started a transient unit has ended, read from the thread's own file, for the d2 orphan reaper
 * (`orphan-reaper.ts`). A pi-host thread lives for weeks, so a unit judged by its thread alone was never reaped: on 11-30 the fixture server
 * p466dd-fix0.service, which a job of agent factory's work thread 72ba1ed2 started at 20:04Z on 11-29, still listened on 127.0.0.1:5741 with
 * no connection 15 h later, long after its job. pi-host stops a job's units itself when the job finishes or is removed (pi-host
 * `thread-units.ts`), so this read is for what that stop missed: a unit of a job that ended before that stop existed, a stop that failed,
 * or a job whose run failed or was cancelled and that nobody sent on.
 *
 * A unit carries the job tag `LC_PRIME_JOB=<thread id>:<job>/<job>/<conversation>` (pi-host `owner-tag.ts`), the jobs it was started in from
 * the one under the root down to the conversation itself, and `UNIT_OUTLIVES_JOB=<why>` when its starter meant it to run on after the job
 * finished.
 */

const JOB_TAG = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d+(?:\/\d+)*)$/;

/** The thread and the job chain a job tag names, or null for anything else. */
export function parseJobTag(tag: string | null | undefined): { thread: string; jobs: number[] } | null {
  const found = JOB_TAG.exec(tag ?? "");
  return found ? { thread: found[1]!, jobs: found[2]!.split("/").map(Number) } : null;
}

export type PiJobState = { state: "live"; why: string } | { state: "ended"; at: number; why: string };

/**
 * The state of a pi-host thread that is itself a job, one a thread started with rlm.create_session or a duty or check-in started, which its
 * `agent.ref` document marks with role `job` (pi-host `agent-profile.ts`). Null for a work, comm or Solo thread, which is the owner's chat
 * and lives until it is archived, and for a file that is missing. Nothing archives a job thread at its end: on 11-30 the job thread
 * c3ee453c 'release hand-over wait' finished at 10:58Z, and `node /tmp/upg-test.mjs child` in its kernel's scope listened on every address
 * for 15.7 h, and 708 of the 849 job threads on us-metal02 had sat idle over 24 h, unarchived. Such a thread works while any task in its
 * file is not over, a subagent's or a delivery's too, and has ended at its newest entry otherwise.
 */
export function piRootJobState(file: string): PiJobState | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const ref = db.prepare(`SELECT r.content FROM documents d JOIN document_revisions r ON r.document_id = d.id
      WHERE d.kind = '"chat.doc"' AND d.key_value = '"agent.ref"' AND d.scope_kind = 'conversation' AND d.owner_id = 1 ORDER BY r.seq DESC LIMIT 1`).get() as { content: string } | undefined;
    const role = ref ? (JSON.parse(ref.content) as { value?: { role?: unknown } }).value?.role : undefined;
    if (role !== "job") return null;
    const task = db.prepare(`SELECT kind, conversation_id AS conversation FROM tasks WHERE status IN ('pending', 'running', 'waiting', 'sleeping', 'completing') LIMIT 1`).get() as { kind: string; conversation: number } | undefined;
    if (task) return { state: "live", why: `its conversation ${task.conversation} has a ${JSON.parse(task.kind) as string} task that is not over` };
    const newest = db.prepare(`SELECT max(json_extract(record, '$.model[0].timestamp')) AS at FROM (SELECT record FROM entries ORDER BY id DESC LIMIT 8)`).get() as { at: number | null } | undefined;
    return { state: "ended", at: Number(newest?.at) || 0, why: "the job thread has no task left" };
  } finally { db.close(); }
}

interface ChildDoc { status?: string; endedAt?: number; createdAt?: number; deleted?: boolean; name?: string }

/**
 * The state of the unit's job chain in the thread file `file` (pi-host `children.ts`), or null when the file or a job's record is missing.
 * 1. A removed job anywhere in the chain (`rlm.delete_subagent`, `deleted` in its `rlm.child` document) ends the unit, at the removal.
 * 2. A job still works while a task of its conversation is not over, or a delivery to it is: the `rlm.deliver` task that spawned it or
 *    carries a message to it holds it while a `bash()` handle, a subagent or a `board.wake` of it is out. The `status` of its document is
 *    not read for this, because it says `done` for a job that worked on after a false report (three jobs on 11-30 from 10:52Z) and
 *    `running` for a job whose delivery was lost.
 * 3. A job above the unit's own that no longer works ends the unit. The unit's own job does too, unless the unit carries
 *    UNIT_OUTLIVES_JOB (`outlives`). The end is the later of the job's reported end and its newest entry, so a job that the owner sent on
 *    after its report counts from its last work.
 */
export function piJobState(file: string, jobs: readonly number[], outlives: boolean): PiJobState | null {
  if (!jobs.length || !existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const doc = db.prepare(`SELECT r.content FROM documents d JOIN document_revisions r ON r.document_id = d.id
      WHERE d.kind = '"rlm.child"' AND d.scope_kind = 'conversation' AND d.owner_id = ? ORDER BY r.seq DESC LIMIT 1`);
    // Three reads that each use an index (the conversation's tasks, the task that owns it, the tasks not over), since one OR of them walked
    // every task of the file, and agent factory's work thread file was 1.4 GB on 11-30.
    const LIVE = "('pending', 'running', 'waiting', 'sleeping', 'completing')";
    const working = db.prepare(`SELECT kind FROM (
      SELECT kind FROM (SELECT kind, status FROM tasks WHERE conversation_id = ?1 ORDER BY id DESC LIMIT 64) WHERE status != 'terminal'
      UNION ALL SELECT kind FROM tasks WHERE id = (SELECT owner_task_id FROM conversations WHERE id = ?1) AND status != 'terminal'
      UNION ALL SELECT kind FROM tasks WHERE status IN ${LIVE} AND kind = '"rlm.deliver"' AND json_extract(record, '$.input.child') = ?1) LIMIT 1`);
    const newest = db.prepare(`SELECT max(json_extract(record, '$.model[0].timestamp')) AS at FROM (SELECT record FROM entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 8)`);
    const docs: ChildDoc[] = [];
    for (const job of jobs) {
      const row = doc.get(job) as { content: string } | undefined;
      if (!row) return null;
      docs.push(JSON.parse(row.content) as ChildDoc);
    }
    const removed = docs.findIndex(each => each.deleted);
    if (removed >= 0) return { state: "ended", at: Number(docs[removed]!.endedAt) || 0, why: `job ${jobs[removed]} was removed` };
    const own = jobs.length - 1;
    const task = (job: number): string | undefined => { const row = working.get(job) as { kind: string } | undefined; return row && JSON.parse(row.kind) as string; };
    const ownTask = outlives ? undefined : task(jobs[own]!);
    if (ownTask) return { state: "live", why: `job ${jobs[own]} has a ${ownTask} task that is not over` };
    for (const [at, job] of jobs.entries()) {
      if (at === own ? outlives : task(job)) continue;
      const last = Number((newest.get(job) as { at: number | null } | undefined)?.at) || 0;
      const ended = Math.max(Number(docs[at]!.endedAt) || 0, last, Number(docs[at]!.createdAt) || 0);
      return { state: "ended", at: ended, why: at === own ? `job ${job} has no task left` : `job ${job} above it has no task left` };
    }
    return { state: "live", why: outlives ? `it was started to outlive job ${jobs[own]}, which is not removed, and every job above it works` : "its jobs work" };
  } finally { db.close(); }
}

/** The conversation ids of a thread file, the root's first; none when the file is missing. */
export function piConversations(file: string): number[] {
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try { return (db.prepare("SELECT id FROM conversations ORDER BY id").all() as { id: number }[]).map(row => Number(row.id)); }
  finally { db.close(); }
}
