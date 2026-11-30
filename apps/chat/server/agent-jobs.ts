/**
 * An agent's Jobs list (`GET /api/agents/:id/jobs`), which its config answers the first screen of (web shared/agent-jobs.ts `jobsFirst`).
 *
 * A registered agent's jobs are its rows of `GET /api/jobs` (`Threads.jobsOf`), so the Jobs list, the profile card and the Agents card count
 * the same jobs; on 11-23 this list missed the jobs inside root job threads, and agent factory's tab showed 466 where /api/jobs had 529.
 * A job's own list is the conversations under it in its thread file, and the root jobs filed under it.
 */
import { createHash } from "node:crypto";
import type { AgentId, AgentJob, AgentJobList, AgentJobsFirst, AgentSummary } from "../web/src/lib/api/types.ts";
import { jobsFirst } from "../web/src/lib/api/shared/agent-jobs.ts";
import { CHECK_IN_DUTY_ID } from "../web/src/lib/api/shared/duty.ts";
import type { App } from "./app.ts";
import type { TreeNode } from "./host/types.ts";
import { conversationIdOf, parseConversationId } from "./threads.ts";

/** The duty a root job is a run of, by the job's id. */
export type DutyJobs = ReadonlyMap<string, { chat: string; id: string; name: string }>;

/** Which duty run of `chat` started each root job, from the run records' `job`. */
export function dutyJobsOf(app: App, chat: string | null): DutyJobs {
  const jobs = new Map<string, { chat: string; id: string; name: string }>();
  const file = chat ? app.boards.dutiesKept(chat) : undefined;
  if (!chat || !file) return jobs;
  for (const [dutyId, runs] of Object.entries(file.runs ?? {})) {
    // The check-in's runs sit beside the duties' under `checkin` (`Boards.checkInRun`), so its jobs read as duty jobs too.
    const name = dutyId === CHECK_IN_DUTY_ID ? "Check-in" : file.duties.find(d => d.id === dutyId)?.name ?? dutyId;
    for (const run of runs) if (run.job) jobs.set(run.job.id, { chat, id: dutyId, name });
  }
  return jobs;
}

/** A thread's tree by conversation, read once per list: agent factory's work thread held 945 of its 1,076 jobs on 11-29. */
function treesOf(app: App): (thread: string) => { nodes: TreeNode[]; byId: Map<number, TreeNode>; top: number } {
  const trees = new Map<string, { nodes: TreeNode[]; byId: Map<number, TreeNode>; top: number }>();
  return thread => {
    let tree = trees.get(thread);
    if (!tree) {
      const nodes = app.threads.tree(thread);
      const byId = new Map(nodes.map(node => [node.id, node]));
      trees.set(thread, tree = { nodes, byId, top: byId.get(1)?.depth ?? 0 });
    }
    return tree;
  };
}

/**
 * A row as the server works it out: with the job it runs under and how deep it sits, which give its `under`. The list sends neither.
 * No view reads them, and on 11-30 they were 368 KB of the 1.50 MB the 19 agents' lists came to, which the page keeps
 * (~/work/p466-mac-memory/p466-fix-kept-answers/audit/agent-jobs.md).
 */
type JobRow = AgentJob & { parent: AgentId | null; depth: number };

/** The rows of a registered agent: a root job thread under the agent or under the job it is filed under, and each job inside a thread at its depth there. */
function agentRows(app: App, agent: AgentSummary, jobs: readonly AgentSummary[], dutyJobs: DutyJobs): JobRow[] {
  const treeOf = treesOf(app);
  return jobs.map((job): JobRow => {
    const base = { id: job.id, name: job.name, status: job.status, createdAt: job.createdAt, archived: job.archived };
    if (job.conversation === 1) {
      const parent = job.parent?.id ?? agent.id;
      return { ...base, kind: dutyJobs.has(job.id) ? "duty" : "root job", parent, depth: parent === agent.id ? 1 : 2 };
    }
    const tree = treeOf(job.thread);
    const node = tree.byId.get(job.conversation);
    const depth = (node?.depth ?? tree.top + 1) - tree.top + (job.thread === agent.thread ? 0 : 1);
    return { ...base, kind: "job", parent: node?.parent ? conversationIdOf(job.thread, node.parent) : null, depth };
  });
}

/** A job's own rows: the conversations under it in its thread file, and the root job threads filed under it. */
function jobRows(app: App, agent: AgentSummary, dutyJobs: DutyJobs): JobRow[] {
  const { id, thread, conversation } = agent;
  const nodes = app.threads.tree(thread);
  const below = (conv: number): number[] => nodes.filter(n => n.parent === conv).flatMap(n => [n.id, ...below(n.id)]);
  const children = new Set(below(conversation));
  const own = nodes.find(n => n.id === conversation)?.depth ?? 0;
  const jobs: JobRow[] = nodes.filter(n => children.has(n.id)).map(n => ({
    id: conversationIdOf(thread, n.id), name: n.name, kind: "job" as const, status: app.threads.statusOfConversation(thread, n.id), createdAt: n.createdAt,
    parent: n.parent === null ? null : conversationIdOf(thread, n.parent), depth: n.depth - own, archived: app.threads.jobArchived(thread, n.id),
  }));
  for (const other of app.threads.threadsList()) {
    const meta = app.threads.meta(other.id);
    if (meta.kind !== "job" || (meta.parent !== id && meta.parent !== thread) || other.id === thread) continue;
    jobs.push({
      id: other.id, name: other.name || "Untitled", kind: dutyJobs.has(other.id) ? "duty" : "root job", status: app.threads.statusOfConversation(other.id, 1),
      createdAt: other.createdAt, parent: id, depth: 1, archived: other.archived,
    });
  }
  return jobs;
}

/**
 * An agent's jobs as its config and its list route read them, all from the same rows: the list with its tag, the list's first screen, each
 * job's name, and the threads that hold a job.
 */
export interface AgentSwarm { list: AgentJobList; first: AgentJobsFirst; names: ReadonlyMap<AgentId, string>; threads: readonly string[] }

/** The rows newest first, each below the first level with the name of the job it runs under, tagged by a hash of them all. */
function swarmOf(rows: JobRow[]): AgentSwarm {
  rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const names = new Map<AgentId, string>(rows.map(job => [job.id, job.name]));
  const jobs = rows.map(({ parent, depth, ...job }): AgentJob => {
    const under = depth > 1 && parent ? names.get(parent) : undefined;
    return under === undefined ? job : { ...job, under };
  });
  const list = { tag: createHash("sha1").update(JSON.stringify(jobs)).digest("hex").slice(0, 16), jobs };
  return { list, first: jobsFirst(list), names, threads: [...new Set(jobs.map(job => parseConversationId(job.id).thread))] };
}

/**
 * Each registered agent's last swarm, kept while `Threads.jobsOf` answers the same summaries and the same root jobs are duty runs. A thread's
 * summaries are built again when its row, its tree, a wake on it or an archive flag changes (threads.ts `agentsOf`), so the same objects
 * mean the same rows. Each read of agent factory's config built and hashed its 1,076 rows again, 10 of the read's 41 ms of CPU in a profile
 * at box load 840 on 11-29 (~/work/p383-config/summary.md).
 */
const swarms = new WeakMap<App, Map<AgentId, { thread: string; jobs: readonly AgentSummary[]; duty: string; swarm: AgentSwarm }>>();

/** The swarm of a registered agent, or of a job: the jobs under it. */
export function agentSwarm(app: App, agent: AgentSummary, dutyJobs: DutyJobs): AgentSwarm {
  if (app.threads.registered(agent.id)?.id !== agent.id) return swarmOf(jobRows(app, agent, dutyJobs));
  let kept = swarms.get(app);
  if (!kept) swarms.set(app, kept = new Map());
  const jobs = app.threads.jobsOf(agent.id);
  const duty = jobs.filter(job => job.conversation === 1 && dutyJobs.has(job.id)).map(job => job.id).join(" ");
  const last = kept.get(agent.id);
  if (last && last.thread === agent.thread && last.duty === duty && last.jobs.length === jobs.length && last.jobs.every((job, i) => job === jobs[i])) return last.swarm;
  const swarm = swarmOf(agentRows(app, agent, jobs, dutyJobs));
  kept.set(agent.id, { thread: agent.thread, jobs, duty, swarm });
  return swarm;
}
