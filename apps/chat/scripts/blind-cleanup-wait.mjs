/**
 * Stopgap for the pi-host freeze of 12-01 (board step p494). Remove it once the pi-host fix is installed.
 *
 * pi-host on us-metal02 froze for 13 minutes at 11:50Z on 12-01: a blind cleanup sent an abort to a job conversation 83 ms after the job
 * was spawned, while its kernel was still starting, and pi-host grew to 106 GB until earlyoom killed it at 12:03:46Z. Every blind script
 * calls `waitForJobs` before it archives its test agents or their rooms, so no archive lands on a job that is still starting.
 */

/** 60 s, because the freeze came from an abort 83 ms after a spawn while the job's kernel was starting. */
export const JOB_AGE_MS = 60_000;
/** 5 minutes in all, so a broken read or a run of new jobs never hangs a set. */
export const LIMIT_MS = 5 * 60_000;

const NOTE = "stopgap for the pi-host freeze of 12-01, p494";

/**
 * Waits until the newest job of these test agents is JOB_AGE_MS old, reading their work and comm threads' jobs again after each wait, since
 * a job can start meanwhile. It waits once for JOB_AGE_MS when the jobs cannot be read, and archives anyway after LIMIT_MS. No job, or a
 * newest job already JOB_AGE_MS old, waits 0 ms. Returns the milliseconds it waited.
 */
export async function waitForJobs(server, agentIds, options = {}) {
  const {
    jobAgeMs = JOB_AGE_MS, limitMs = LIMIT_MS, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)),
    log = line => console.error(line),
  } = options;
  const ids = new Set(agentIds.filter(Boolean));
  if (!ids.size) return 0;
  const start = now();
  const read = async path => {
    const response = await fetch(`${server}${path}`, { signal: AbortSignal.timeout(Math.max(1, limitMs - (now() - start))) });
    if (!response.ok) throw new Error(`GET ${path}: ${response.status}`);
    return response.json();
  };
  for (;;) {
    let newest = 0;
    try {
      const agents = (await read("/api/agents?test=1")).filter(agent => ids.has(agent.id));
      const threads = agents.flatMap(agent => [agent.thread, ...(agent.comm ?? []).map(comm => comm.thread)]).filter(Boolean);
      for (const thread of threads) {
        for (const job of await read(`/api/threads/${thread}/jobs`)) if (job.parent !== null && job.createdAt > newest) newest = job.createdAt;
      }
    } catch (error) {
      const hold = Math.min(jobAgeMs, Math.max(0, limitMs - (now() - start)));
      log(`cleanup wait: cannot read the test agents' jobs (${error?.message ?? error}), holding the archive ${Math.round(hold / 1000)} s once (${NOTE})`);
      await sleep(hold);
      return now() - start;
    }
    const left = newest + jobAgeMs - now();
    if (left <= 0) return now() - start;
    const spent = now() - start;
    if (spent + left > limitMs) {
      await sleep(Math.max(0, limitMs - spent));
      log(`cleanup wait: a job of the test agents is still under ${Math.round(jobAgeMs / 1000)} s old after ${Math.round(limitMs / 60_000)} min, archiving anyway (${NOTE})`);
      return now() - start;
    }
    log(`cleanup wait: the newest job of the test agents is ${Math.round((now() - newest) / 1000)} s old, holding the archive ${Math.ceil(left / 1000)} s (${NOTE})`);
    await sleep(left);
  }
}
