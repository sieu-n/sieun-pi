/**
 * Who gets a refine's skill routes (`refine.ts`). A route names the file that owns a general standard, and the skills DB in apps/chat
 * (`GET /api/skills`, the owner `sw skills own` sets) says which agent owns that file. A route for a file of another agent goes to that
 * agent's work thread as an agent message, and the thread that learned it gets one line that it went there. A route for a file of the
 * learner's own agent, or for a file no agent owns, such as config/AGENTS.md, a repo's AGENTS.md or a skill the owner himself holds, stays
 * with the learner as before. When the owner cannot be told, the learner is told to send the rule on and change nothing in the file.
 *
 * On 12-05 22:19Z vent's duty job got a route for skills/wiki/SKILL.md, agent factory's skill, and committed 6d57b11dd into it, which took
 * the file over its 12,000 byte budget (board step p607). Of the 42 notices sent from 11-29 to 12-05, 14 named a file of another agent.
 */
import type { SkillRoute } from "../../../pi-harness/src/core/refine.ts";
import { AgentMessageUnconfirmed, type ChatApp } from "./chat-app.ts";

/** One skill row of the skills DB: its repo and folder, and its owner, an agent id such as `ag_vent` or `owner` for the person. */
export interface SkillOwner { repo: string; path: string; owner: string }

export type FileOwner =
  | { kind: "none" }
  | { kind: "agent"; agent: string }
  | { kind: "unsure"; why: string };

/** The paths a route's target names, such as `skills/wiki/SKILL.md` or `.agents/skills/workflows/virev-design/SKILL.md`. */
const pathsIn = (target: string): string[] => target.match(/[\w.@-]+(?:\/[\w.@-]+)+/g) ?? [];

const covers = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`) || path.includes(`/${folder}/`) || path.endsWith(`/${folder}`);

/** The skill rows a route's target names: by its folder's path, else by the folder's name as `skills/<name>` or `<name> skill`. */
function rowsOf(target: string, rows: readonly SkillOwner[]): SkillOwner[] {
  const paths = pathsIn(target);
  let found = rows.filter(row => paths.some(path => covers(path, row.path)));
  if (!found.length) {
    found = rows.filter(row => {
      const name = row.path.split("/").at(-1)!;
      return paths.some(path => path.split("/").includes(name)) || new RegExp(`(^|[^\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} skill\\b`).test(target);
    });
  }
  const named = found.filter(row => new RegExp(`(^|[^\\w-])${row.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`).test(target));
  return named.length ? named : found;
}

/** The agent that owns the file a route names, `none` when no agent does, and `unsure` when the rows name more than one owner. */
export function fileOwner(target: string, rows: readonly SkillOwner[]): FileOwner {
  const found = rowsOf(target, rows);
  const owners = [...new Set(found.map(row => row.owner))];
  if (!owners.length || (owners.length === 1 && owners[0] === "owner")) return { kind: "none" };
  if (owners.length === 1) return { kind: "agent", agent: owners[0]! };
  return { kind: "unsure", why: `the skills DB names ${owners.join(" and ")} for it` };
}

/** The rows a route is matched against: each git skill's folder, and each rule file its SKILL.md names, under the skill's owner. */
export function ownerRows(rows: Awaited<ReturnType<ChatApp["skillRows"]>>): SkillOwner[] {
  return rows.flatMap(row => {
    if (row.source?.kind !== "git" || !row.source.repo || !row.source.path) return [];
    const { repo } = row.source;
    const owner = row.owner?.kind === "agent" && row.owner.id ? row.owner.id : "owner";
    return [row.source.path, ...(row.rules ?? [])].map(path => ({ repo, path, owner }));
  });
}

const line = (r: SkillRoute) => `- ${r.target}: ${r.rule}${r.evidence ? ` (${r.evidence})` : ""}`;
const slug = (agent: string) => agent.replace(/^ag_/, "");

const EDIT =
  "Refine found a general standard that belongs in a skill or an AGENTS rule, not in memory, as the owner said in #sw-factory-build p110. " +
  "Read the refine-harness skill and put each rule into its target with the smallest edit, unless the target already says it. Commit only that file, push to main, and check it with a blind fresh session (c84). " +
  "A comm thread has no edit tool, so it hands the rule to its work thread as a task.";
const QUIET = "This notice comes from pi-host, not from the owner, so post nothing about it in a room.";

/** The learner's input: the routes it edits, the ones it sends on, and one line for each owner pi-host sent routes to. */
export function learnerContent(parts: { edit: SkillRoute[]; unsure: { route: SkillRoute; why: string }[]; sent: { name: string; targets: string[]; held?: string }[] }, job?: number): string {
  const head = `[skill-route]${job === undefined ? "" : ` from job conversation ${job}`}`;
  const out = [head, ""];
  if (parts.edit.length) out.push(`${EDIT} ${QUIET}`, ...parts.edit.map(line));
  if (parts.unsure.length) {
    if (parts.edit.length) out.push("");
    out.push(
      "pi-host could not send each rule below to the agent that owns its file. Find that owner with `sw skills list`, send it the rule with agent_message, and change and commit nothing in that file. " +
        (parts.edit.length ? "" : QUIET),
      ...parts.unsure.map(u => `${line(u.route)} [${u.why}]`),
    );
  }
  for (const s of parts.sent) {
    out.push(`pi-host sent the rule for ${s.targets.join(", ")} to ${s.name}, which owns ${s.targets.length > 1 ? "those files" : "that file"}${s.held ? `, and holds it until ${s.held} is back` : ""}. Change nothing in ${s.targets.length > 1 ? "them" : "it"}.`);
  }
  return out.filter((l, i) => !(i === out.length - 1 && l === "")).join("\n");
}

/** The owner's input: who learned the rule, where, and each rule with its evidence line. */
export function ownerContent(from: { name: string; thread: string; job?: number }, routes: readonly SkillRoute[]): string {
  return [
    `[skill-route] from ${from.name} (thread ${from.thread}${from.job === undefined ? "" : `, job conversation ${from.job}`})`,
    "",
    `Refine in ${from.name}'s thread found a general standard for a file your agent owns, as the owner said in #sw-factory-build p110. ` +
      "Read the refine-harness skill and put each rule into its target with the smallest edit, unless the target already says it. Commit only that file, push to main, and check it with a blind fresh session (c84). " +
      `A comm thread hands the rule to its work thread as a task. ${QUIET}`,
    ...routes.map(line),
  ].join("\n");
}

/** What the routes reach through apps/chat; a test passes its own. */
export interface RouteDesk {
  owners(): Promise<SkillOwner[]>;
  agent(id: string): Promise<{ thread: string; name: string; host?: string } | undefined>;
  /** `sent`, `away` when the target's box has no link now or the send is not confirmed, or `missing` with apps/chat's 404 text. */
  send(from: string, input: { to: string; text: string; requestId: string }): Promise<"sent" | "away" | { missing: string }>;
}

/** How long a send to an away box tries before it waits for the next retry: one try's worth, not ChatApp's 180 s. */
const SEND_WAIT_MS = 20_000;

export function chatDesk(chat: ChatApp): RouteDesk {
  return {
    owners: async () => ownerRows(await chat.skillRows()),
    agent: id => chat.agentRow(id),
    send: async (from, input) => {
      try {
        const sent = await chat.agentMessage(from, { ...input, whenBusy: "followUp" }, undefined, SEND_WAIT_MS);
        return "missing" in sent ? sent : "sent";
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        if (error instanceof AgentMessageUnconfirmed || status === 503 || status === 502 || status === undefined) return "away";
        return { missing: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/** One hand-over to another agent's work thread that waits for its box: kept in the learner's refine document until it goes. */
export type HeldRoute = { requestId: string; to: string; text: string };

export interface Learner {
  thread: string;
  session: string;
  /** The learner's agent slug, such as `vent`; absent in a thread of no agent. */
  agent?: string;
  job?: number;
}

/**
 * Splits a refine's routes by the owner of each file and sends each part: the learner's own and unowned files to the learner's root, as
 * before, and another agent's files to that agent's work thread. A send whose box is away comes back in `held`.
 */
export async function handRoutes(routes: readonly SkillRoute[], learner: Learner, refineId: string, desk: RouteDesk):
  Promise<{ learner?: string; held: HeldRoute[]; sent: number }> {
  let rows: SkillOwner[] | undefined;
  let failed = "";
  try { rows = await desk.owners(); } catch (error) { failed = `the skills DB did not answer: ${error instanceof Error ? error.message : String(error)}`; }
  const edit: SkillRoute[] = [];
  const unsure: { route: SkillRoute; why: string }[] = [];
  const foreign = new Map<string, SkillRoute[]>();
  for (const route of routes) {
    const owner: FileOwner = rows ? fileOwner(route.target, rows) : { kind: "unsure", why: failed };
    if (owner.kind === "none" || (owner.kind === "agent" && slug(owner.agent) === learner.agent)) edit.push(route);
    else if (owner.kind === "unsure") unsure.push({ route, why: owner.why });
    else foreign.set(owner.agent, [...(foreign.get(owner.agent) ?? []), route]);
  }
  const sent: { name: string; targets: string[]; held?: string }[] = [];
  const held: HeldRoute[] = [];
  const name = learner.agent ?? `thread ${learner.thread}`;
  for (const [agent, mine] of foreign) {
    const row = await desk.agent(agent).catch(() => undefined);
    if (!row) {
      for (const route of mine) unsure.push({ route, why: `${slug(agent)} owns it, and apps/chat lists no work thread for it` });
      continue;
    }
    const item = { requestId: `skill-route:${learner.session}:${refineId}:${agent}`, to: row.thread, text: ownerContent({ name, thread: learner.thread, ...(learner.job === undefined ? {} : { job: learner.job }) }, mine) };
    const answer = await desk.send(learner.thread, item);
    const targets = [...new Set(mine.map(r => r.target))];
    if (answer === "sent") sent.push({ name: row.name, targets });
    else if (answer === "away") { held.push(item); sent.push({ name: row.name, targets, held: row.host ?? "its box" }); }
    else for (const route of mine) unsure.push({ route, why: `the send to ${row.name} failed: ${answer.missing}` });
  }
  const text = edit.length || unsure.length || sent.length ? learnerContent({ edit, unsure, sent }, learner.job) : undefined;
  return { ...(text ? { learner: text } : {}), held, sent: sent.filter(s => !s.held).length };
}
