/**
 * The jobs and job conversations a page reads one at a time because its hello left them out. The hello lists every run that is not idle
 * and each idle job changed in the last 72 h (server/hello-lists.ts `helloJobs`), about half the jobs on 12-04, and the same job rows of
 * the conversation list (`helloConversations`), 6,366 of 13,786 rows on 12-05. A view that names an older job, such as a job thread's
 * header, a job's pane, a job-name link in a post, the page title or Cmd K's "Search in" row, reads it here, and draws it when the answer
 * comes.
 */
import { SvelteMap } from "svelte/reactivity";
import type { AgentId, AgentSummary } from "./types.ts";

/** The server reads behind these stores (client.ts `api.job`, `api.jobNames`, `api.jobsNamed`, `api.conversation`). */
export interface OlderJobReads {
  job(id: AgentId): Promise<AgentSummary | undefined>;
  jobNames(agent: AgentId): Promise<string[]>;
  jobsNamed(name: string, agent?: AgentId): Promise<AgentSummary[]>;
}

/** The owner, an agent (`ag_`), a DM (`dm_`), a channel (`ch_`) or a Solo room (`so_`): never a job, so no read goes out for it. */
const NOT_A_JOB = /^(?:(?:ag|dm|ch|so)_|owner$)/;

/** Rows read by id from the server, each once, for ids the live list does not hold. */
export class OlderRows<T> {
  /** Each row read by id, or null when the server lists none with that id. */
  private readonly rows = new SvelteMap<string, T | null>();
  private readonly pending = new Map<string, Promise<T | undefined>>();

  constructor(private readonly read: (id: string) => Promise<T | undefined>) {}

  /** The row `id` as the server listed it. The first ask reads it, so a view that drew nothing draws the row once the answer comes. */
  row(id: string): T | undefined {
    if (!this.rows.has(id) && !NOT_A_JOB.test(id)) void this.load(id);
    return this.rows.get(id) ?? undefined;
  }

  /** Reads the row `id` once, for a caller that waits on it. */
  load(id: string): Promise<T | undefined> {
    if (this.rows.has(id)) return Promise.resolve(this.rows.get(id) ?? undefined);
    let read = this.pending.get(id);
    if (!read) {
      read = this.read(id).then(
        (row) => {
          this.rows.set(id, row ?? null);
          return row;
        },
        () => undefined,
      ).finally(() => this.pending.delete(id));
      this.pending.set(id, read);
    }
    return read;
  }

  set(id: string, row: T): void {
    this.rows.set(id, row);
  }

  /** An event names `id`: the live list holds what is new, so a later ask reads the server again. */
  forget(id: string): void {
    if (this.rows.has(id)) this.rows.delete(id);
  }
}

export class OlderJobs {
  private readonly jobs: OlderRows<AgentSummary>;
  /** Each agent's job names as the server listed them. */
  private readonly names = new SvelteMap<AgentId, readonly string[]>();
  private readonly askedNames = new Set<AgentId>();

  constructor(private readonly reads: OlderJobReads) {
    this.jobs = new OlderRows((id) => reads.job(id as AgentId));
  }

  /** The job `id` as the server listed it. The first ask reads it, so a view that drew nothing draws the job once the answer comes. */
  row(id: string): AgentSummary | undefined {
    return this.jobs.row(id);
  }

  /** Reads the job `id` once, for a caller that waits on it. */
  load(id: string): Promise<AgentSummary | undefined> {
    return this.jobs.load(id);
  }

  /** The newest job named `name`, read from the server: of `agent` when it has one, else of any agent. */
  async named(name: string, agent?: AgentId): Promise<AgentSummary | undefined> {
    const read = (of?: AgentId) => this.reads.jobsNamed(name, of).then((rows) => rows[0], () => undefined);
    const job = (agent && (await read(agent))) || (await read());
    if (job) this.jobs.set(job.id, job);
    return job;
  }

  /** The names of every job of `agent` that is not archived, once read; the first ask reads them. */
  namesOf(agent: AgentId): readonly string[] | undefined {
    if (!this.askedNames.has(agent)) {
      this.askedNames.add(agent);
      void this.reads.jobNames(agent).then(
        (names) => this.names.set(agent, names),
        () => this.askedNames.delete(agent),
      );
    }
    return this.names.get(agent);
  }

  /** A `job` or `job_removed` event names `id`: the live list holds what is new, so a later ask reads the server again. */
  forget(id: string): void {
    this.jobs.forget(id);
  }
}
