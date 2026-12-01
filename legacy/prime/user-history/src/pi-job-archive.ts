import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { piConversations, piRootJobState } from "./pi-job.ts";

/**
 * Archives the pi-host job threads on this box that ended over a day ago, in each run of the orphan reaper (`scripts/orphan-reap.ts`).
 * A job thread is one a thread started with rlm.create_session or a duty or check-in started (`agent.ref` role `job`). Nothing archived
 * one at its end: on 11-30, 708 of the 849 unarchived job threads on us-metal02 had sat idle over 24 h, the oldest since 11-13, and every
 * list read of the chat server walked them. `components/session-archive` does the same for Prime's job sessions and reads no pi-host thread.
 *
 * A thread is picked when it is not archived, its role is `job`, no task in its file is left (`piRootJobState`), its newest entry is over
 * IDLE_MS old, the chat holds no board.wake for any conversation of it, and no open step of any board names it as its job or session
 * (`openStepOwners`): a step whose owner was archived would read as owned by a dead thread, and the stuck-step notice handles those. A work, comm or Solo thread is never picked. The archive goes
 * through the chat server's `PATCH /api/c/<thread>`, which has pi-host end the thread, its kernels, units and containers, and keeps the
 * chat's own row in step. An archived thread is unarchived the same way, and its entries stay.
 */

/** How long a job thread must have been idle: the 24 h of `components/session-archive` for a Prime job, which agent factory's work thread asked for here on 12-01. */
export const IDLE_MS = 24 * 3_600_000;

/**
 * How long the archive of one thread is given per session folder of it before the next thread's archive goes out. The chat answers the
 * PATCH at once and pi-host then ends each conversation that has a folder (`DurableRlm.endJob`) on its own: two runs of the footprint
 * helper, 0.25 s each on us-metal02 on 12-01, and up to 80 ms of pi-host's loop (~/work/pi-host-stalls/k-job-end/report.md, 11-23). The
 * 725 threads of the first run had 1,484 folders, so sent back to back they would have started about 3,000 helper runs at once and held
 * the loop of every agent's host for about 2 minutes.
 */
const JOB_END_MS = 500;

export interface JobThreadSource {
  /** The threads of this box's durable index that are not archived. */
  threads: () => { id: string; name: string; updatedAt: number }[];
  /** The session ids and job names the open steps of every board name; throws when the chat does not say, and the run then archives nothing. */
  openStepOwners: () => Promise<StepOwners>;
  /** `piRootJobState` of a thread: null unless it is a job thread. */
  state: (thread: string) => ReturnType<typeof piRootJobState>;
  conversations: (thread: string) => number[];
  /** Whether the chat holds a board.wake for the conversation; throws when the chat does not say. */
  waking: (thread: string, conversation: number) => Promise<boolean>;
  archive: (thread: string) => Promise<void>;
}

export interface StepOwners { sessions: ReadonlySet<string>; jobs: ReadonlySet<string> }
export interface EndedJobThread { id: string; endedAt: number }

interface Step { status?: string; job?: string; sessionId?: string; children?: Step[] }
/** The owners of a board's open steps (todo, doing or blocked), with the steps under each: `sessionId` may name a job inside a thread as `<thread>:<n>`, which counts as the thread. */
export function stepOwners(plans: readonly (readonly Step[])[]): StepOwners {
  const sessions = new Set<string>();
  const jobs = new Set<string>();
  const walk = (steps: readonly Step[]): void => {
    for (const step of steps) {
      if (step.status !== "done" && step.status !== "dropped") {
        if (step.sessionId) sessions.add(step.sessionId.slice(0, 36));
        if (step.job?.trim()) jobs.add(step.job.trim());
      }
      walk(step.children ?? []);
    }
  };
  for (const plan of plans) walk(plan);
  return { sessions, jobs };
}

/** The job threads to archive at `now`, oldest end first. A thread whose file or wakes do not read is left for a later run. */
export async function endedJobThreads(source: JobThreadSource, now: number, idleMs = IDLE_MS): Promise<EndedJobThread[]> {
  const ended: EndedJobThread[] = [];
  const owners = await source.openStepOwners();
  for (const row of source.threads()) {
    if (now - row.updatedAt < idleMs || owners.sessions.has(row.id) || owners.jobs.has(row.name.trim())) continue;
    try {
      const state = source.state(row.id);
      if (state?.state !== "ended" || now - state.at < idleMs) continue;
      let waking = false;
      for (const conversation of source.conversations(row.id)) if (await source.waking(row.id, conversation)) { waking = true; break; }
      if (!waking) ended.push({ id: row.id, endedAt: state.at });
    } catch { /* read again by the next run */ }
  }
  return ended.sort((a, b) => a.endedAt - b.endedAt);
}

/** Archives the ended job threads one after another, or only counts them with `dry`. A thread whose archive fails is named and left for the next run. */
export async function archiveEndedJobThreads(source: JobThreadSource, now: number, options: { dry?: boolean; idleMs?: number } = {}): Promise<{ ended: EndedJobThread[]; archived: string[]; failed: { id: string; why: string }[] }> {
  const ended = await endedJobThreads(source, now, options.idleMs);
  const archived: string[] = [];
  const failed: { id: string; why: string }[] = [];
  if (!options.dry) for (const { id } of ended) {
    try { await source.archive(id); archived.push(id); }
    catch (error) { failed.push({ id, why: error instanceof Error ? error.message : String(error) }); }
  }
  return { ended, archived, failed };
}

/** The real source: pi-host's durable index and thread files under `home`, and the new chat at `chatUrl` for the wakes and the archive. */
export function liveJobThreadSource(home = homedir(), chatUrl = process.env.PI_HOST_CHAT_URL || "http://127.0.0.1:5184"): JobThreadSource {
  const durable = join(home, ".prime", "agent", "pi-host", "durable");
  const file = (thread: string): string => join(durable, "threads", `${thread}.sqlite`);
  let folders: string[] | undefined;
  const call = async (path: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(`${chatUrl}${path}`, { ...init, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`the chat answered ${response.status} on ${path}: ${(await response.text()).slice(0, 200)}`);
    return response.json();
  };
  return {
    threads: () => {
      const index = join(durable, "index.sqlite");
      if (!existsSync(index)) return [];
      const db = new DatabaseSync(index, { readOnly: true });
      try { return (db.prepare("SELECT id, name, updated_at FROM threads WHERE archived = 0").all() as { id: string; name: string; updated_at: number }[]).map(row => ({ id: row.id, name: row.name, updatedAt: Number(row.updated_at) })); }
      finally { db.close(); }
    },
    openStepOwners: async () => {
      const boards = await call("/api/boards") as { chatId?: unknown }[];
      if (!Array.isArray(boards)) throw new Error("the chat's answer holds no board list");
      const plans: Step[][] = [];
      for (const { chatId } of boards) {
        if (typeof chatId !== "string") continue;
        const body = await call(`/api/${chatId.startsWith("ag_") ? "agents" : "threads"}/${encodeURIComponent(chatId)}/board`) as { board?: { plan?: Step[] } | null };
        plans.push(body.board?.plan ?? []);
      }
      return stepOwners(plans);
    },
    state: thread => piRootJobState(file(thread)),
    conversations: thread => piConversations(file(thread)),
    waking: async (thread, conversation) => {
      const body = await call(`/api/threads/${thread}/wakes?conversation=${conversation}`) as { wakes?: unknown };
      if (!Array.isArray(body?.wakes)) throw new Error("the chat's answer holds no wakes list");
      return body.wakes.length > 0;
    },
    archive: async thread => {
      await call(`/api/c/${thread}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived: true }) });
      const ends = (folders ??= readdirSync(join(durable, "session-artifacts"))).filter(name => name.startsWith(`${thread}-`)).length;
      await new Promise(done => setTimeout(done, ends * JOB_END_MS));
    },
  };
}
