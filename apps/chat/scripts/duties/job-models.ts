/**
 * The agent's jobs that started on Fable in the last 24 h, for every agent's Area review (area-review.ts), from the one store of model
 * calls, ClickHouse `ai_usage.model_calls` (server/usage-store.ts). A job is any session of the agent other than its work and comm threads'
 * own conversations: rlm.spawn jobs, subagents, duty jobs and check-in jobs. A job counts on the model of its first call, so a job moved
 * to Opus after it started on Fable still counts.
 *
 * Until pi-host 80aa95c4a and apps/chat 0403f4e2c (live 12-01 09:21Z), a job that named no model took its starting thread's model, so an
 * agent the owner put on Fable 5.2 ran every job on Fable: 221 of agent factory's 225 sessions on 11-30 were Fable jobs, $4,156 at list
 * price. Jobs now start on the host's job default, Opus 5.5 high (c31), and this light keeps that true (p483). The store has no field for
 * whether the spawn named a model, so a spawn that names Fable counts too.
 *
 * Usage: node <apps/chat>/scripts/duties/job-models.ts --agent-name "agent factory"
 * It prints the count and every Fable job behind it. It runs with plain node (type stripping), as area-review.ts does.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { parseUsageStoreConfig, storeReader, type Columns, type StoreReader } from "../../server/usage-store.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";

const DAY_MS = 86_400_000;
/** How far back a job's first call is looked for, so a job that began before the window does not read as new in it. */
const LOOKBACK_MS = 7 * DAY_MS;
export const FABLE_JOBS_LABEL = "jobs started on Fable, 24 h";
const QUOTED = 10;

/** One job of the window: its thread, conversation, the model of its first call and when that call was. */
export interface JobStart { thread: string; name: string; session: string; model: string; at: number }
export type JobStarts = { jobs: JobStart[] } | { notMeasured: string };
interface Flag { kind: string; sig: string; excerpt: string }

const sqlString = (text: string): string => `'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
const at = (ms: number): string => `fromUnixTimestamp64Milli(toInt64(${Math.floor(ms)}), 'UTC')`;

/** The query: each job of `agent` (its name in the store) whose first call came in the 24 h before `now`. */
export function jobStartsSql(agent: string, now: number, table = "ai_usage.model_calls"): string {
  return `SELECT thread, any(thread_name) AS name, session, argMin(model, call_at) AS model, toUnixTimestamp64Milli(min(call_at)) AS at
FROM ${table} FINAL
WHERE agent = ${sqlString(agent)} AND call_at >= ${at(now - LOOKBACK_MS)} AND call_at < ${at(now)}
  AND NOT (session = '1' AND (thread_name = agent OR startsWith(thread_name, concat(agent, ' · '))))
GROUP BY thread, session
HAVING min(call_at) >= ${at(now - DAY_MS)}
ORDER BY at`;
}

/** The store's columns as jobs; an answer without the columns is a read that did not measure. */
export function parseJobStarts(columns: Columns): JobStarts {
  const { thread, name, session, model, at } = columns;
  if (![thread, name, session, model, at].every(Array.isArray)) return { notMeasured: `the store answered without the columns thread, name, session, model and at: ${Object.keys(columns).join(", ") || "none"}` };
  return { jobs: thread!.map((one, i) => ({ thread: String(one), name: String(name![i]), session: String(session![i]), model: String(model![i]), at: Number(at![i]) })) };
}

/** The live store, as the chat server's unit names it (APPS_CHAT_USAGE_STORE), else the file that unit names. */
export function liveStore(file = process.env.APPS_CHAT_USAGE_STORE ?? join(homedir(), ".config/sieun-pi/usage-store.json")): StoreReader | string {
  if (!existsSync(file)) return `the usage store config ${file} is not on this box`;
  try {
    return storeReader(parseUsageStoreConfig(JSON.parse(readFileSync(file, "utf8"))));
  } catch (error) {
    return `the usage store config ${file} does not read: ${(error as Error).message}`;
  }
}

/** Reads the agent's jobs of the window. A store that is missing or does not answer gives a reason and no count. */
export async function readJobStarts(agent: string, now = Date.now(), store: StoreReader | string = liveStore()): Promise<JobStarts> {
  if (typeof store === "string") return { notMeasured: store };
  try {
    return parseJobStarts(await store.query(jobStartsSql(agent, now)));
  } catch (error) {
    return { notMeasured: `the model call store did not answer: ${(error as Error).message.slice(0, 300)}` };
  }
}

/**
 * What the jobs add to an Area review: `jobs_on_fable_24h` and `jobs_started_24h`, a light with target 0 over the jobs started, and one
 * item that names the Fable jobs when there are any. A read that did not measure leaves both keys out, so the light is amber, never 0.
 */
export function fableJobsReview(agentId: string, starts: JobStarts): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  if ("notMeasured" in starts) {
    return {
      metrics: {}, lights: [light(FABLE_JOBS_LABEL, undefined, "<=", 0)],
      flagged: [{ kind: "source_error", sig: `${agentId}:jobs_on_fable:not_measured`, excerpt: `jobs_on_fable_24h was not measured: ${starts.notMeasured}` }],
    };
  }
  const fable = starts.jobs.filter(job => /fable/i.test(job.model));
  const named = fable.slice(0, QUOTED).map(job => `${job.name} ${job.thread}:${job.session} (${job.model}, ${new Date(job.at).toISOString()})`).join("; ");
  return {
    metrics: { jobs_on_fable_24h: fable.length, jobs_started_24h: starts.jobs.length },
    lights: [light(FABLE_JOBS_LABEL, fable.length, "<=", 0, "", starts.jobs.length)],
    flagged: fable.length ? [{
      kind: "jobs_on_fable", sig: `${agentId}:jobs_on_fable:${fable[0]!.thread}:${fable[0]!.session}`,
      excerpt: `${fable.length} of ${starts.jobs.length} jobs of the last 24 h started on Fable; a job that names no model should start on Opus 5.5 (c31, p483): ${named}${fable.length > QUOTED ? `, and ${fable.length - QUOTED} more` : ""}`,
    }] : [],
  };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { "agent-name": { type: "string" } } });
  if (!values["agent-name"]) throw new Error("--agent-name <name> names the agent as the model call store does, such as \"agent factory\"");
  const starts = await readJobStarts(values["agent-name"]);
  process.stdout.write(`${JSON.stringify(fableJobsReview(values["agent-name"], starts), null, 1)}\n`);
}
