/**
 * An agent's Jobs list, the same on the server and in the page. The agent's config carries the list's first screen (`AgentJobsFirst`: each
 * filter's count and the rows the list opens on), and `GET /api/agents/:id/jobs` carries every row (`AgentJobList`). Both name the `tag`
 * of the whole list, so the page reads the rows again only when the tag its config names differs from the tag of the rows it keeps.
 *
 * Until 11-29 the config carried every row. Agent factory had 1,076 jobs then, which made its config 290 KB of JSON and 46 KB with br, 230 KB
 * of it these rows, and at the owner's 200 ms round trip that answer took 2 or more round trips: on 11-28 his 9 reads of it took 492 to
 * 3,016 ms, 746 at the median, while 15 of his 30 reads of other agents' configs took 248 to 330 ms (requests/2026-11-28.jsonl,
 * ~/work/p383-config/summary.md).
 */
import type { AgentJob, AgentJobList, AgentJobsFirst } from "../types.ts";

/** A long list shows this many rows and then a Show all control (owner rule c123), so the first screen of the Jobs list holds as many. */
export const ROWS_SHOWN = 10;

/** The Jobs list's filters: Active runs, waits or is paused by an away box, Finished ended and stays until archived, Archived the owner put away. */
export type JobFilter = "active" | "finished" | "archived";
type FilteredJob = Pick<AgentJob, "name" | "status" | "archived">;

export function jobFilterOfJob(job: FilteredJob): JobFilter {
  if (job.archived) return "archived";
  return job.status === "idle" || job.status === "failed" ? "finished" : "active";
}

const matches = (job: FilteredJob, query: string): boolean => job.name.toLowerCase().includes(query.trim().toLowerCase());

/** How many jobs each filter holds among those whose name matches the search. */
export function jobFilterCounts(jobs: readonly FilteredJob[], query: string): Record<JobFilter, number> {
  const counts: Record<JobFilter, number> = { active: 0, finished: 0, archived: 0 };
  for (const job of jobs) if (matches(job, query)) counts[jobFilterOfJob(job)]++;
  return counts;
}

/** The filter the URL names, or Active while a job runs and Finished when none does. */
export function jobFilterOf(param: string | undefined, counts: Record<JobFilter, number>): JobFilter {
  if (param === "active" || param === "finished" || param === "archived") return param;
  return counts.active ? "active" : "finished";
}

export function jobsShown<T extends FilteredJob>(jobs: readonly T[], filter: JobFilter, query: string): T[] {
  return jobs.filter((job) => jobFilterOfJob(job) === filter && matches(job, query));
}

/** The first screen of a list: its counts and the first rows of the filter it opens on, newest first as the list orders them. */
export function jobsFirst(list: AgentJobList): AgentJobsFirst {
  const counts = jobFilterCounts(list.jobs, "");
  return { tag: list.tag, counts, shown: jobsShown(list.jobs, jobFilterOf(undefined, counts), "").slice(0, ROWS_SHOWN) };
}

/**
 * What the Jobs list draws for a filter and a search. `rows` holds the view's rows and `total` counts them; `rows` is null while the view
 * needs rows the page does not hold yet, and `counts` is null while a search's counts need them.
 */
export type JobsView =
  | { filter: JobFilter; counts: Record<JobFilter, number>; rows: readonly AgentJob[]; total: number }
  | { filter: JobFilter; counts: Record<JobFilter, number> | null; rows: null };

/**
 * The view from every row once the page holds them (`all`), and until then from the config's first screen: the filter the list opens on
 * shows its first `ROWS_SHOWN` rows with the whole list's counts, and another filter or a search waits for the rows.
 */
export function jobsView(first: AgentJobsFirst, all: readonly AgentJob[] | null, param: string | undefined, query: string): JobsView {
  if (all) {
    const filter = jobFilterOf(param, jobFilterCounts(all, ""));
    const rows = jobsShown(all, filter, query);
    return { filter, counts: jobFilterCounts(all, query), rows, total: rows.length };
  }
  const filter = jobFilterOf(param, first.counts);
  if (query.trim()) return { filter, counts: null, rows: null };
  if (filter !== jobFilterOf(undefined, first.counts)) return { filter, counts: first.counts, rows: null };
  return { filter, counts: first.counts, rows: first.shown, total: first.counts[filter] };
}
