/**
 * A light of agent factory's duty d11: the model spend of test agents whose maker is unknown over the last 24 h, in list-price dollars,
 * target 0. A test agent's calls count under the agent whose job made it (`madeBy`, server/caller-thread.ts), and a call with no known
 * maker counts under nobody. From 12-01 to 12-04 the calls of 774 test agents, $1,460, read as agents of their own until p570 fixed it.
 *
 * It reads ClickHouse `ai_usage.model_calls`, pi-host rows with a `test_agent` and an empty `agent`. While prod lacks the `test_agent`
 * column it reads this box's pi-host usage table instead, and asks the chat server which of those threads are test agents with no maker
 * (`POST /api/usage/agents`). Test agents run only on us-metal02. A read that fails leaves `no_maker_spend` out, so the light is amber.
 *
 * Usage: OUTPUT_FILE=<file> node scripts/duties/no-maker-spend.ts [--merge]
 * With --merge it adds its metric and rows to the JSON object OUTPUT_FILE already holds, so d11 runs it after fence-places.ts with no light
 * of its own (`output`):
 *   node scripts/duties/lights.mjs 'fence_places<=0' -- sh -c 'node --import tsx scripts/duties/fence-places.ts && node scripts/duties/no-maker-spend.ts --merge'
 */
// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../utils/http1-fetch/http1-fetch.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Columns, StoreReader } from "../../server/usage-store.ts";
import { liveStore } from "./job-models.ts";
import { isMain } from "./main-module.ts";

const DAY_MS = 86_400_000;
const CHAT = process.env.CHAT_URL ?? "http://127.0.0.1:5184";
const INDEX = join(homedir(), ".prime/agent/pi-host/durable/index.sqlite");

/** One test agent with no known maker and what its calls cost in the window. */
export interface Unmade { name: string; usd: number; calls: number }
/** `ran`: the test agents with calls in the window, made by anyone; with none the number is not measured, never 0. */
export type NoMaker = { source: "prod" | "local"; usd: number; ran: number; agents: Unmade[] } | { notMeasured: string };

const at = (ms: number): string => `fromUnixTimestamp64Milli(toInt64(${Math.floor(ms)}), 'UTC')`;

export function prodSql(now: number, table = "ai_usage.model_calls"): string {
  return `SELECT test_agent AS name, agent = '' AS unmade, toFloat64(sum(cost_usd)) AS usd, count() AS calls FROM ${table} FINAL
WHERE client = 'pi-host' AND test_agent != '' AND call_at >= ${at(now - DAY_MS)} AND call_at < ${at(now)}
GROUP BY test_agent, unmade ORDER BY usd DESC`;
}

/** The store's answer: how many test agents ran, and those with no maker; an answer without the columns is a read that did not measure. */
export function parseProd(columns: Columns): { ran: number; agents: Unmade[] } | undefined {
  const { name, unmade, usd, calls } = columns;
  if (![name, unmade, usd, calls].every(Array.isArray)) return undefined;
  const agents = name!.flatMap((one, i) => Number(unmade![i]) ? [{ name: String(one), usd: Number(usd![i]), calls: Number(calls![i]) }] : []);
  return { ran: new Set(name!.map(String)).size, agents };
}

/** The test agents among `costs` (thread -> usd and calls) that the chat names in `tests` and gives no maker in `agents`. */
export function unmadeOf(costs: ReadonlyMap<string, { usd: number; calls: number }>, answer: { agents: Record<string, string>; tests?: Record<string, string> }): Unmade[] {
  const byName = new Map<string, Unmade>();
  for (const [thread, cost] of costs) {
    const name = answer.tests?.[thread];
    if (!name || answer.agents[thread]) continue;
    const row = byName.get(name) ?? { name, usd: 0, calls: 0 };
    row.usd += cost.usd;
    row.calls += cost.calls;
    byName.set(name, row);
  }
  return [...byName.values()].sort((a, b) => b.usd - a.usd);
}

/** This box's pi-host calls of the window by thread, read once and closed. */
function localCosts(now: number, index = INDEX): Map<string, { usd: number; calls: number }> {
  const db = new DatabaseSync(index, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT thread, sum(cost_input + cost_output + cost_cache_read + cost_cache_write) AS usd, count(*) AS calls
      FROM usage WHERE at >= ? AND at < ? GROUP BY thread`).all(now - DAY_MS, now) as { thread: string; usd: number; calls: number }[];
    return new Map(rows.map(row => [row.thread, { usd: row.usd, calls: row.calls }]));
  } finally {
    db.close();
  }
}

async function readLocal(now: number): Promise<NoMaker> {
  const costs = localCosts(now);
  const res = await fetch(`${CHAT}/api/usage/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threads: [...costs.keys()] }), signal: AbortSignal.timeout(60_000) });
  if (!res.ok) return { notMeasured: `POST /api/usage/agents answered ${res.status}` };
  const answer = await res.json() as { agents: Record<string, string>; tests?: Record<string, string> };
  if (!answer.tests) return { notMeasured: "POST /api/usage/agents names no test agents; the live chat predates sieun-pi 6754aa522" };
  const agents = unmadeOf(costs, answer);
  const ran = new Set([...costs.keys()].flatMap(thread => answer.tests?.[thread] ? [answer.tests[thread]] : [])).size;
  return { source: "local", usd: agents.reduce((sum, row) => sum + row.usd, 0), ran, agents };
}

/** The prod read, or this box's while prod has no `test_agent` column. */
export async function readNoMaker(now = Date.now(), store: StoreReader | string = liveStore()): Promise<NoMaker> {
  try {
    if (typeof store === "string") throw new Error(store);
    const read = parseProd(await store.query(prodSql(now)));
    if (!read) return { notMeasured: "the store answered without the columns name, unmade, usd and calls" };
    return { source: "prod", usd: read.agents.reduce((sum, row) => sum + row.usd, 0), ...read };
  } catch (error) {
    const why = (error as Error).message;
    if (!/test_agent/.test(why)) return { notMeasured: `the model call store did not answer: ${why.slice(0, 300)}` };
    try {
      return await readLocal(now);
    } catch (local) {
      return { notMeasured: `prod has no test_agent column yet and the local read failed: ${(local as Error).message.slice(0, 300)}` };
    }
  }
}

/**
 * What d11's card gets: no light of its own, since a card has one headline and at most 3 lights (c133) and `fence_places` counts places,
 * not dollars. `no_maker_spend` sits in the metrics and the run's file, and a red row shows on the card when it is above 0 or was not read.
 * A day on which no test agent ran leaves the number out, so it reads as not measured, never as 0.
 */
export function output(read: NoMaker): { metrics: Record<string, number>; flagged: { kind: string; color: "red"; excerpt: string }[]; source?: string; ran?: number; agents?: Unmade[]; notMeasured?: string } {
  if ("notMeasured" in read) return { metrics: {}, notMeasured: read.notMeasured, flagged: [{ kind: "no maker not measured", color: "red", excerpt: `no_maker_spend was not measured: ${read.notMeasured}.` }] };
  if (!read.ran) return { metrics: {}, source: read.source, ran: 0, notMeasured: "no test agent ran in the last 24 h", flagged: [] };
  const usd = Math.round(read.usd * 100) / 100;
  return {
    metrics: { no_maker_spend: usd }, source: read.source, ran: read.ran, agents: read.agents,
    flagged: read.agents.length ? [{
      kind: "no maker", color: "red",
      excerpt: `${read.agents.length} of ${read.ran} test agents that ran in 24 h have no known maker and spent $${usd} (${read.source}): ${read.agents.slice(0, 10).map(row => `${row.name} $${row.usd.toFixed(2)}`).join(", ")}`,
    }] : [],
  };
}

/** `mine` added to the helper output `before`: its metrics, its rows after the earlier ones, and its own fields under `no_maker`. */
export function merged(before: Record<string, unknown>, mine: ReturnType<typeof output>): Record<string, unknown> {
  const { metrics, flagged, ...rest } = mine;
  return {
    ...before, metrics: { ...(before.metrics as Record<string, number> | undefined), ...metrics },
    flagged: [...((before.flagged as unknown[] | undefined) ?? []), ...flagged], no_maker: rest,
  };
}

if (isMain(import.meta.url)) {
  const mine = output(await readNoMaker());
  const file = process.env.OUTPUT_FILE;
  const before = process.argv.includes("--merge") && file ? (() => { try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return undefined; } })() : undefined;
  const json = `${JSON.stringify(before ? merged(before, mine) : mine, null, 1)}\n`;
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(json);
}
