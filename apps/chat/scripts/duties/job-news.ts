/**
 * Duty helper: whether the job of a duty's last run had news for the owner (dm_iris-ember-892 p1, 12-02: "can you give the "Box restarts"
 * duty a helper with a light that shows whether its last run's job had something to report to me?"). Any duty can use it.
 *
 * The last run is the newest run in LAST_RUNS_FILE. The server writes that file before it starts the new run, so it is the run before this
 * one. Without LAST_RUNS_FILE the helper reads the duty's runs from GET /api/agents/<agent>/duties and takes the newest.
 *
 * How the light is measured: a duty job has news when it made a send_message call that the server passes on to the agent's work thread as
 * a `[duty-report]` input (boards.ts `relaySends`). The helper reads the job's root conversation from GET /api/c/<job>/items, whose turns
 * list their send_message texts in `sent` (timeline.ts `sentMessages`, which `relaySends` reads too), keeps the finished turns from the
 * run's time on, and counts the texts that pass `relayed` (duty-run.ts). The run's `job.reported` flag is no answer: the server sets it
 * once the job ended and its sends were passed on, also when the job sent nothing.
 *
 * Light "Last run had news for you", the headline:
 *   green, "no", when the job ended and sent nothing to pass on.
 *   amber, "yes, N messages", when it sent N.
 *   amber, "unknown" with the reason, when there is no run, the run has no job, the job still works or sleeps, or it could not be read.
 *   red, "its job failed", when the job's thread reads failed, since a failed job may have had news it never sent.
 *
 * Usage: OUTPUT_FILE=<file> [LAST_RUNS_FILE=<file>] node <apps/chat>/scripts/duties/job-news.ts --agent <agent id> --duty <duty id>
 *   [--server http://127.0.0.1:5184]
 * The server defaults to APPS_CHAT_URL, else http://127.0.0.1:5184. Without OUTPUT_FILE the result prints to stdout.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { relayed } from "../../server/duty-run.ts";
import type { DutyRow, DutyRun, Light } from "../../web/src/lib/api/shared/duty.ts";
import { isMain } from "./main-module.ts";

export const LABEL = "Last run had news for you";
const TARGET = "green when its job sent nothing to pass on";

/** A turn of the job's timeline as GET /api/c/<job>/items gives it. */
export interface TurnItem { kind: string; at?: number; live?: boolean; sent?: string[] }

/** What the helper read about the last run's job, or why it could not. */
export type JobRead =
  | { kind: "no-run" }
  | { kind: "no-job"; at: number }
  | { kind: "unread"; at: number; job: string; reason: string }
  | { kind: "read"; at: number; job: string; status: string; sends: string[] };

/** The send_message texts of the finished turns from `since` on that the server passes on, oldest first. */
export const newsOf = (items: readonly TurnItem[], since: number): string[] =>
  items.flatMap(item => item.kind === "turn" && !item.live && (item.at ?? 0) >= since ? item.sent ?? [] : []).filter(relayed);

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export function newsLight(read: JobRead): Light {
  const amber = (value: string): Light => ({ label: LABEL, value, target: TARGET, color: "amber" });
  switch (read.kind) {
    case "no-run": return amber("unknown, the duty has no run yet");
    case "no-job": return amber("unknown, the last run started no job");
    case "unread": return amber(`unknown, ${read.reason}`);
    case "read":
      if (read.status === "failed") return { label: LABEL, value: "its job failed", target: TARGET, color: "red" };
      if (read.status !== "idle") return amber(`unknown, its job is ${read.status}`);
      return read.sends.length ? amber(`yes, ${plural(read.sends.length, "message")}`) : { label: LABEL, value: "no", target: TARGET, color: "green" };
  }
}

async function get<T>(server: string, path: string): Promise<T> {
  const res = await fetch(`${server}${path}`);
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
  return await res.json() as T;
}

/** Every item of a conversation, read page by page from the newest back. */
async function allItems(server: string, id: string): Promise<TurnItem[]> {
  const items: TurnItem[] = [];
  for (let before: string | undefined; ;) {
    const page = await get<{ items: TurnItem[]; older?: string }>(server, `/api/c/${id}/items?limit=200${before ? `&before=${encodeURIComponent(before)}` : ""}`);
    items.unshift(...page.items);
    if (!page.older || !page.items.length) return items;
    before = page.older;
  }
}

export async function readJob(server: string, run: DutyRun | undefined): Promise<JobRead> {
  if (!run) return { kind: "no-run" };
  if (!run.job) return { kind: "no-job", at: run.at };
  const job = run.job.id;
  try {
    const [header, items] = await Promise.all([get<{ summary?: { status?: string } }>(server, `/api/c/${job}`), allItems(server, job)]);
    return { kind: "read", at: run.at, job, status: header.summary?.status ?? "unknown", sends: newsOf(items, run.at) };
  } catch (error) {
    return { kind: "unread", at: run.at, job, reason: `its job was not read: ${error instanceof Error ? error.message : String(error)}` };
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { agent: { type: "string" }, duty: { type: "string" }, server: { type: "string" } } });
  if (!values.agent || !values.duty) {
    process.stderr.write("usage: node job-news.ts --agent <agent id> --duty <duty id> [--server <url>]\n");
    process.exit(2);
  }
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const file = process.env.LAST_RUNS_FILE;
  const runs: DutyRun[] = file && existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8") || "[]")
    : (await get<{ duties: DutyRow[] }>(server, `/api/agents/${values.agent}/duties`)).duties.find(row => row.duty.id === values.duty)?.runs ?? [];
  const read = await readJob(server, runs[0]);
  const output = JSON.stringify({ lights: [newsLight(read)], agent: values.agent, duty: values.duty, lastRun: read }, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, output);
  else process.stdout.write(`${output}\n`);
}
