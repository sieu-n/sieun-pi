/**
 * Duty helper for agent factory's d13 "Core wiki holds no agent leftovers" (owner, #dev-api-portal p101, 12-05, mx9cf0s5, c283: "the core
 * wiki MUST be super clean no agent-artifacts ... audit the whole core wiki every day"). The core wiki is the pages under apps/, domains/,
 * projects/ and experiments/. A reader subagent judges each page by reading it and writes one row; this file never judges a page by its words.
 *
 * The ledger is `<dir>/audit/rows.json`, `{ at, pages, round, rows }`, one row per live core file with the newest verdict a reader gave it.
 * Each day's duty job runs `plan`, starts one reader subagent per chunk file, then runs `merge` (runbook: core-wiki.md beside this file).
 *
 *   node --import tsx scripts/duties/core-wiki.ts                 the lights, read from the ledger and the live page list
 *   node --import tsx scripts/duties/core-wiki.ts plan            writes today's round folder with its chunk files
 *   node --import tsx scripts/duties/core-wiki.ts merge <round>   folds the round's rows into the ledger and the leftovers file
 *
 * Options: --dir (default /home/sieun/work/c283-core-wiki), --server (default http://127.0.0.1:5184), --leftovers (the file each agent's
 * Area review reads, default /home/sieun/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json). Without OUTPUT_FILE the lights print.
 * The duty's definition is core-wiki.duty.json beside this file; a set sends it whole after a GET of the live duty.
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";

export const ROOTS = ["apps", "domains", "projects", "experiments"] as const;
/** A full pass reads every core page once in this many days: 1,151 files over 7 days is about 165 a day, 14 readers of 12 pages. */
export const FULL_PASS_DAYS = 7;
/** A round older than this is a missed day: the duty runs daily, so 36 h leaves 12 h for a late run. */
export const ROUND_MAX_AGE_H = 36;
/** A leftover listed for its writer this long ago and still in the core wiki counts as not tidied: one Area review a day, two chances. */
export const TIDY_DAYS = 2;
export const CHUNK_PAGES = 12;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type Verdict = "current" | "leftover";
export interface Row {
  path: string; title: string | null; writer: string; writer_raw: string | null; last_change: string | null;
  verdict: Verdict; kind: string; why: string; move_to: { where: string; path: string } | null; cause_hint: string | null;
  read_at: string; first_seen_leftover: string | null; told_at: string | null;
  /** The agent that moves the page or fixes its leftover part (`moverOf`), "" when no agent owns its folder. */
  mover: string;
  /** On a current page, the part a reader judged a leftover, such as a dated review or a job's change log, named by its heading; its owner cuts it in place. */
  leftover_part: string | null;
}
export interface Ledger { at: string; pages: number; round?: { at: string; dir: string; planned: number; read: number; missing: string[] }; rows: Row[] }
export interface LivePage { path: string; title: string | null; updated: number | undefined; stub: boolean }

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * Who moves a leftover: the writer when it is a sw factory agent; else the agent the round's reader named as the folder's owner from the
 * agents' briefs and homes (`mover` on its row), when that is a sw factory agent; else nobody (""), and agent factory's d13 job moves it.
 */
export function moverOf(writer: string, judged: string | undefined, agents: ReadonlySet<string>): string {
  if (agents.has(writer)) return writer;
  return judged && agents.has(judged) ? judged : "";
}

/** "api-portal (6fad56ba-...:283916)" is api-portal; a bare name such as "wiki-dream" stays; no author is unknown. */
export const writerSlug = (author: string | null | undefined): string => author?.trim().split(/\s+\(/)[0]?.trim() || "unknown";

/** The pages a reader sees: a moved page's redirect stub keeps old links working and is no page to judge. */
const seen = (live: readonly LivePage[]): LivePage[] => live.filter(page => !page.stub);

export interface Measured { lights: Light[]; metrics: Record<string, number>; n: Record<string, number>; flagged: { kind: string; item: string; excerpt: string }[]; info: Record<string, number | string> }

/**
 * The three lights. All three read "not measured" (amber, never green) when there is no ledger, when its round is over ROUND_MAX_AGE_H
 * old, or when the live page list could not be read, because a count from no fresh reading says nothing.
 */
export function coreLights(ledger: Ledger | undefined, live: readonly LivePage[] | undefined, now: number): Measured {
  const labels = ["leftovers in the core wiki", `leftovers listed for their writer over ${TIDY_DAYS} days ago, still there`, `core pages with no verdict newer than their last change and ${FULL_PASS_DAYS} days`];
  const age = ledger ? (now - ms(ledger.round?.at ?? ledger.at)) / HOUR : NaN;
  const why = !ledger ? "no round yet" : !live ? "the live page list did not load" : !(age <= ROUND_MAX_AGE_H) ? `newest round is ${Math.round(age)} h old` : "";
  if (why) {
    return { lights: labels.map(label => ({ label, value: `not measured, ${why}`, target: "at most 0", color: "amber" as const })), metrics: {}, n: {}, flagged: [], info: { not_measured: why } };
  }
  const pages = seen(live!);
  const livePaths = new Set(pages.map(page => page.path));
  const byPath = new Map(ledger!.rows.map(row => [row.path, row]));
  const leftovers = ledger!.rows.filter(row => row.verdict === "leftover" && livePaths.has(row.path));
  const old = leftovers.filter(row => now - ms(row.told_at) > TIDY_DAYS * DAY);
  const unread = pages.filter(page => {
    const row = byPath.get(page.path);
    const read = ms(row?.read_at);
    return !row || !(read >= (page.updated ?? 0)) || now - read > FULL_PASS_DAYS * DAY;
  });
  const metrics = { leftovers: leftovers.length, leftovers_not_tidied: old.length, pages_without_verdict: unread.length };
  const n = { leftovers: pages.length, leftovers_not_tidied: leftovers.length || pages.length, pages_without_verdict: pages.length };
  const byWriter = new Map<string, number>();
  const who = (row: Row): string => row.mover || "no owner";
  for (const row of leftovers) byWriter.set(who(row), (byWriter.get(who(row)) ?? 0) + 1);
  const writers = [...byWriter].sort((a, b) => b[1] - a[1]).map(([writer, count]) => `${writer} ${count}`).join(", ");
  const first = light(labels[0]!, metrics.leftovers, "<=", 0, "", n.leftovers);
  return {
    lights: [
      leftovers.length ? { ...first, value: `${leftovers.length}: ${writers}` } : first,
      light(labels[1]!, metrics.leftovers_not_tidied, "<=", 0, "", n.leftovers_not_tidied),
      light(labels[2]!, metrics.pages_without_verdict, "<=", 0, "", n.pages_without_verdict),
    ],
    metrics, n,
    flagged: [
      ...leftovers.map(row => ({ kind: "leftover", item: row.path, excerpt: `${row.mover || "no owner"}: ${row.kind}, ${row.why} Move to ${row.move_to?.where ?? "?"} ${row.move_to?.path ?? ""}`.trim() })),
      ...unread.slice(0, 50).map(page => ({ kind: "no_verdict", item: page.path, excerpt: byPath.has(page.path) ? "changed or older than the full pass since its last read" : "never read" })),
    ],
    info: { round_at: ledger!.round?.at ?? ledger!.at, round_age_h: Math.round(age * 10) / 10, live_pages: pages.length, stubs: live!.length - pages.length,
      pages_with_leftover_part: ledger!.rows.filter(row => row.verdict === "current" && row.leftover_part && livePaths.has(row.path)).length },
  };
}

/**
 * Today's read list: every live page with no row or changed since its row was read, then the pages read longest ago until the share of
 * one FULL_PASS_DAYS-th of the core wiki is filled, so the oldest verdict is at most FULL_PASS_DAYS old.
 */
export function planPaths(ledger: Ledger | undefined, live: readonly LivePage[]): string[] {
  const pages = seen(live);
  const byPath = new Map((ledger?.rows ?? []).map(row => [row.path, row]));
  const due = pages.filter(page => { const row = byPath.get(page.path); return !row || !(ms(row.read_at) >= (page.updated ?? 0)); }).map(page => page.path);
  const share = Math.ceil(pages.length / FULL_PASS_DAYS);
  const dueSet = new Set(due);
  const oldest = pages.filter(page => !dueSet.has(page.path)).sort((a, b) => ms(byPath.get(a.path)?.read_at) - ms(byPath.get(b.path)?.read_at) || a.path.localeCompare(b.path));
  return [...due, ...oldest.slice(0, Math.max(0, share - due.length)).map(page => page.path)].sort();
}

/** The folder unit of a path: apps/<app>, domains/<domain>, projects/<project> or experiments/<experiment>. */
export const unitOf = (path: string): string => { const parts = path.split("/"); return parts.length > 2 ? parts.slice(0, 2).join("/") : `${parts[0]}/(root)`; };
const isPage = (path: string): boolean => /\.(?:html|md)$/.test(path);

/** The chunks of a read list: one unit's pages in path order, at most CHUNK_PAGES pages a chunk; a data file joins its nearest page's chunk. */
export function chunkPaths(paths: readonly string[]): { unit: string; pages: string[]; data: string[] }[] {
  const chunks: { unit: string; pages: string[]; data: string[] }[] = [];
  for (const path of [...paths].filter(isPage).sort()) {
    const unit = unitOf(path), last = chunks.at(-1);
    if (last && last.unit === unit && last.pages.length < CHUNK_PAGES) last.pages.push(path);
    else chunks.push({ unit, pages: [path], data: [] });
  }
  const shared = (a: string, b: string): number => { const x = a.split("/"), y = b.split("/"); let i = 0; while (i < x.length - 1 && i < y.length - 1 && x[i] === y[i]) i += 1; return i; };
  for (const path of paths.filter(path => !isPage(path))) {
    let best = chunks.find(chunk => chunk.unit === unitOf(path)), score = -1;
    for (const chunk of chunks) for (const page of chunk.pages) { const s = shared(page, path); if (s > score) { score = s; best = chunk; } }
    if (best) best.data.push(path);
    else chunks.push({ unit: unitOf(path), pages: [], data: [path] });
  }
  return chunks;
}

export interface ReadRow { path: string; title?: string | null; writer?: string; verdict?: string; kind?: string; why?: string; move_to?: Row["move_to"]; cause_hint?: string | null; last_change?: string | null; writer_raw?: string | null; mover?: string; leftover_part?: string | null }

/**
 * The ledger after a round: each row a reader wrote replaces the old one, a row whose page left the core wiki (moved, archived, deleted)
 * drops out, and a leftover keeps the day it was first seen and first listed for its writer. `missing` names planned paths no reader wrote.
 */
export function mergeRound(old: Ledger | undefined, read: readonly ReadRow[], planned: readonly string[], live: readonly LivePage[], at: string, dir: string,
  agents: ReadonlySet<string> = new Set()): Ledger {
  const pages = seen(live);
  const livePaths = new Set(pages.map(page => page.path));
  const rows = new Map((old?.rows ?? []).map(row => [row.path, row]));
  const got = new Set<string>();
  for (const one of read) {
    if (!one?.path || (one.verdict !== "current" && one.verdict !== "leftover")) continue;
    got.add(one.path);
    const before = rows.get(one.path);
    const leftover = one.verdict === "leftover";
    const wasLeftover = before?.verdict === "leftover";
    const writer = writerSlug(one.writer_raw ?? one.writer ?? before?.writer_raw);
    rows.set(one.path, {
      path: one.path, title: one.title ?? before?.title ?? null,
      writer, writer_raw: one.writer_raw ?? one.writer ?? before?.writer_raw ?? null,
      last_change: one.last_change ?? before?.last_change ?? null, verdict: one.verdict, kind: one.kind ?? "", why: one.why ?? "",
      move_to: leftover ? one.move_to ?? null : null, cause_hint: leftover ? one.cause_hint ?? null : null, read_at: at,
      first_seen_leftover: leftover ? (wasLeftover ? before!.first_seen_leftover : at) : null,
      told_at: leftover ? (wasLeftover ? before!.told_at ?? at : at) : null,
      leftover_part: leftover ? null : one.leftover_part?.trim() || null,
      mover: leftover || one.leftover_part?.trim() ? moverOf(writer, one.mover, agents) : "",
    });
  }
  const kept = [...rows.values()].filter(row => livePaths.has(row.path)).sort((a, b) => a.path.localeCompare(b.path));
  return { at, pages: pages.length, round: { at, dir, planned: planned.length, read: got.size, missing: planned.filter(path => !got.has(path)) }, rows: kept };
}

/** Leftovers per writer and per mover, for the post to the owner and each agent's tidy. */
export const byAgent = (ledger: Ledger, key: "writer" | "mover"): Record<string, { leftovers: number; files: number }> => {
  const out: Record<string, { leftovers: number; files: number }> = {};
  for (const row of ledger.rows) { const one = (out[row[key]] ??= { leftovers: 0, files: 0 }); one.files += 1; if (row.verdict === "leftover") one.leftovers += 1; }
  return out;
};

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return JSON.parse((await res.text()).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " "));
}

/** Every file under the four core folders, with a stub mark from the page head of each page that names superseded_by. */
export async function livePages(server: string): Promise<LivePage[]> {
  const out: LivePage[] = [];
  for (const root of ROOTS) {
    const found = await getJson(`${server}/wiki/api/agent/find?glob=${root}/**`) as { results: { path: string; title?: string; updated?: string; superseded_by?: string | null }[] };
    for (const hit of found.results) {
      let stub = false;
      if (hit.superseded_by) {
        const head = (await (await fetch(`${server}/wiki/raw/${hit.path}`, { signal: AbortSignal.timeout(60_000) })).text()).slice(0, 2000).split("-->")[0] ?? "";
        stub = head.includes('"moved_to"');
      }
      out.push({ path: hit.path, title: hit.title ?? null, updated: hit.updated ? Date.parse(hit.updated) || undefined : undefined, stub });
    }
  }
  return out;
}

const readJson = <T>(file: string): T | undefined => { try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return undefined; } };
const writeAtomic = (file: string, data: unknown): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1) + "\n"); renameSync(`${file}.tmp`, file); };

/** The sw factory agents, from GET /api/agents, which answers a list; an archived agent runs no tidy. */
async function agentList(server: string): Promise<{ slug: string; name: string }[]> {
  const got = await getJson(`${server}/api/agents`) as { id: string; name?: string; archived?: boolean }[] | { agents?: { id: string; name?: string; archived?: boolean }[] };
  return (Array.isArray(got) ? got : got.agents ?? []).filter(agent => !agent.archived).map(agent => ({ slug: agent.id.replace(/^ag_/, ""), name: agent.name ?? "" }));
}

async function history(server: string, path: string): Promise<{ writer_raw: string | null; first_summary: string | null; last_change: string | null; revisions: number }> {
  try {
    const got = await getJson(`${server}/wiki/api/agent/history?path=${encodeURIComponent(path)}`) as { revisions?: { version: number; author?: string; ts?: string; summary?: string }[] };
    const revs = [...got.revisions ?? []].sort((a, b) => a.version - b.version);
    return { writer_raw: revs[0]?.author ?? null, first_summary: revs[0]?.summary?.slice(0, 200) ?? null, last_change: revs.at(-1)?.ts ?? null, revisions: revs.length };
  } catch {
    return { writer_raw: null, first_summary: null, last_change: null, revisions: 0 };
  }
}

if (isMain(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: "string" }, server: { type: "string" }, leftovers: { type: "string" } } });
  const dir = values.dir ?? "/home/sieun/work/c283-core-wiki";
  const server = values.server ?? "http://127.0.0.1:5184";
  const leftoversFile = values.leftovers ?? "/home/sieun/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json";
  const ledgerFile = join(dir, "audit", "rows.json");
  const ledger = readJson<Ledger>(ledgerFile);
  const [mode, roundArg] = positionals;
  if (mode === "plan") {
    const live = await livePages(server);
    const paths = planPaths(ledger, live);
    const agents = (await agentList(server)).map(agent => ({ ...agent, brief: `agents/${agent.slug}/brief.md` }));
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "");
    const round = join(dir, "rounds", stamp);
    const metaOf = new Map(live.map(page => [page.path, page]));
    const chunks = chunkPaths(paths);
    for (const [i, chunk] of chunks.entries()) {
      const id = String(i).padStart(3, "0");
      const rowOf = async (path: string) => ({ path, title: metaOf.get(path)?.title ?? null, ...(await history(server, path)) });
      writeAtomic(join(round, "chunks", `${id}.json`), { chunk: id, unit: chunk.unit, agents, pages: await Promise.all(chunk.pages.map(rowOf)), data_files: await Promise.all(chunk.data.map(rowOf)) });
    }
    writeAtomic(join(round, "plan.json"), { at: new Date().toISOString(), planned: paths, chunks: chunks.length });
    process.stdout.write(`${round}\n${chunks.length} chunks, ${paths.length} files\n`);
  } else if (mode === "merge") {
    if (!roundArg) { process.stderr.write("core-wiki: merge needs the round folder\n"); process.exit(2); }
    const plan = readJson<{ at: string; planned: string[] }>(join(roundArg, "plan.json"));
    if (!plan) { process.stderr.write(`core-wiki: no plan.json in ${roundArg}\n`); process.exit(2); }
    const rowsDir = join(roundArg, "rows");
    const read = readdirSync(rowsDir).filter(name => name.endsWith(".json")).flatMap(name => readJson<{ rows?: ReadRow[] }>(join(rowsDir, name))?.rows ?? []);
    const agents = new Set((await agentList(server)).map(agent => agent.slug));
    if (!agents.size) { process.stderr.write("core-wiki: the agent list came back empty\n"); process.exit(1); }
    const next = mergeRound(ledger, read, plan.planned, await livePages(server), new Date().toISOString(), roundArg, agents);
    writeAtomic(join(roundArg, "rows.json"), next);
    writeAtomic(ledgerFile, next);
    writeAtomic(join(dir, "audit", "by-agent.json"), { at: next.at, writers: byAgent(next, "writer"), movers: byAgent(next, "mover") });
    writeAtomic(leftoversFile, { at: next.at, rows: next.rows.filter(row => row.verdict === "leftover"), parts: next.rows.filter(row => row.verdict === "current" && row.leftover_part) });
    process.stdout.write(`${next.rows.length} rows, ${next.rows.filter(row => row.verdict === "leftover").length} leftovers, ${next.round!.missing.length} planned paths with no row\n`);
    if (next.round!.missing.length) process.stdout.write(`${next.round!.missing.join("\n")}\n`);
  } else {
    let live: LivePage[] | undefined;
    try { live = await livePages(server); } catch { live = undefined; }
    const json = JSON.stringify(coreLights(ledger, live, Date.now()), null, 1) + "\n";
    if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
    else process.stdout.write(json);
  }
}
