/**
 * The jobs a page reads one at a time because its hello left them out. The hello lists every run that is not idle and each idle job
 * changed in the last 72 h (server/hello-lists.ts `helloJobs`), about half the jobs on 12-04. A view that names an older job, such as
 * a job thread's header, a job's pane or a job-name link in a post, reads that job here, and draws it when the answer comes.
 */
import { SvelteMap } from "svelte/reactivity";
import type { AgentId, AgentSummary } from "./types.ts";

/** The server reads behind this store (client.ts `api.job`, `api.jobNames`, `api.jobsNamed`). */
export interface OlderJobReads {
  job(id: AgentId): Promise<AgentSummary | undefined>;
  jobNames(agent: AgentId): Promise<string[]>;
  jobsNamed(name: string, agent?: AgentId): Promise<AgentSummary[]>;
}

/** The owner, an agent (`ag_`), a DM (`dm_`), a channel (`ch_`) or a Solo room (`so_`): never a job, so no read goes out for it. */
const NOT_A_JOB = /^(?:(?:ag|dm|ch|so)_|owner$)/;

export class OlderJobs {
  /** Each job read by id, or null when the server lists no job with that id. */
  private readonly rows = new SvelteMap<string, AgentSummary | null>();
  /** Each agent's job names as the server listed them. */
  private readonly names = new SvelteMap<AgentId, readonly string[]>();
  private readonly pending = new Map<string, Promise<AgentSummary | undefined>>();
  private readonly askedNames = new Set<AgentId>();

  constructor(private readonly reads: OlderJobReads) {}

  /** The job `id` as the server listed it. The first ask reads it, so a view that drew nothing draws the job once the answer comes. */
  row(id: string): AgentSummary | undefined {
    if (!this.rows.has(id) && !NOT_A_JOB.test(id)) void this.load(id);
    return this.rows.get(id) ?? undefined;
  }

  /** Reads the job `id` once, for a caller that waits on it. */
  load(id: string): Promise<AgentSummary | undefined> {
    if (this.rows.has(id)) return Promise.resolve(this.rows.get(id) ?? undefined);
    let read = this.pending.get(id);
    if (!read) {
      read = this.reads.job(id as AgentId).then(
        (job) => {
          this.rows.set(id, job ?? null);
          return job;
        },
        () => undefined,
      ).finally(() => this.pending.delete(id));
      this.pending.set(id, read);
    }
    return read;
  }

  /** The newest job named `name`, read from the server: of `agent` when it has one, else of any agent. */
  async named(name: string, agent?: AgentId): Promise<AgentSummary | undefined> {
    const read = (of?: AgentId) => this.reads.jobsNamed(name, of).then((rows) => rows[0], () => undefined);
    const job = (agent && (await read(agent))) || (await read());
    if (job) this.rows.set(job.id, job);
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
    if (this.rows.has(id)) this.rows.delete(id);
  }
}
