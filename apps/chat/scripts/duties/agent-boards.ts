/**
 * Duty helper of agent factory's duty "Agents keep their duties" (agent-duties.duty.json, d7): every sw factory agent keeps its board
 * moving and its duties kept, by the owner's c249 (#sw-factory-build p234, msg mwwklmfk, 11-26: "AND AT A META LEVEL, @agent factory
 * your duty is to make sure all agents are working like this as intended"). It reads seven things:
 *
 * 1. Agents not keeping their duties (`agentPattern`), the headline, by c249 and his ask in
 *    #dev-api-portal p27 (msg mwwk9n6k: "make sure all other agents are well behaved in terms of keeping their responsibilities"; p25:
 *    "think of duty as copy pasting this prompt every day"). An agent with an area keeps a 3-hourly board push, its check-in, and a daily
 *    "Area review" duty, keeps no duty paused or overdue, and has a live duty over each area and each standing ask he gave it. A duty is
 *    live when it is not paused, has a run and still runs. A duty that never ran and is not overdue is new (`newDuty`): it is listed apart
 *    and uncovers nobody. The areas file (AREAS_FILE, default ~/work/agent-duties/areas.json, `--areas <file>`) lists the areas he gave each
 *    agent with the duty that watches each. A post of his the `ONGOING` words match is a candidate ask, and the sorted-asks file (ASKS_FILE,
 *    default ~/work/agent-duties/asks.json, `--asks <file>`) decides it: `standing` gives an ask to one agent, `one_time` drops a post, and
 *    a post in neither list is listed as `ask_unsorted` for d7's job to sort (`SortedAsks`). An agent with no brief, no area and no ask has
 *    no area and is left out: on 11-26 feature probe had no brief, steps, jobs or owner post, and said it owns nothing. A board push is
 *    late when the check-in has no run in 2 of its intervals, counted from the later of its last run and the time its plan got an open
 *    step (`planOpenSince`), and empty when the board holds stuck steps and has not changed in 24 h. An agent is off the pattern too when
 *    its working-memory.md is over 12 h older than its board's last change (`WORKING_MEMORY_LAG_MS`), because its comm threads answer
 *    "what are you working on" from that file. The role text asks for a rewrite only after a turn that changed something, so a turn that
 *    only took a relay or a duty note starts no clock: on 12-06 that rule flagged mcp, knowledge manager and enrichment researcher, whose
 *    files matched their boards. An agent is off it too while a light of its duties went quiet
 *    (duty-health.ts `quietLights`): it read a number in the last 7 days and reads not measured in its 2 newest runs, and the item names the
 *    commits to the duty's helper since its last number (p569: six lights went quiet on 12-03 and 12-04 and no light of d7 changed).
 *    An agent is off it too while a core wiki leftover its Area review handed it still stands a review later (wiki-leftovers.ts
 *    `leftoversKept`), by the owner's c283 (#dev-api-portal p101, mx9cf0s5): "make sure each agent has a duty setup to tidy up (“dreaming”)
 *    their relevant wiki files".
 *    An agent is off it too while its own Clerk test member, `<agent>+clerk_test@konti.bot`, has no virevKept flag or was deleted after a
 *    run saw it kept (test-members.ts `testMembers`, read from Clerk through local Vent, p603); an unread Clerk says not measured.
 * 2. Open steps nobody moves or holds for the owner (`agentBoards`), by his rule in #sw-factory-build p205 (11-24, msg mwtu5kfz: "all
 *    board items should be either user-bottlenecked or actively being worked on"). It reads each agent's `GET /api/agents/:id/steps`,
 *    which counts by the same rule as the check-in (server/check-in-job.ts `checkInPrecheck`): a step is moved while its own job is at
 *    work, a subagent of it works or it sleeps on a board.wake, and held while an open For you todo links it or it waits on the owner's
 *    go. On 11-24, by that rule, 7 of 44 open steps had neither a live owner nor an open For you todo (~/work/duty-and-nudge/part3-lazy.md).
 * 3. Duties the duty system did not keep (duty-health.ts `dutiesNotKept`): a helper that failed, or a run its job left unanswered when the next was due.
 * 4. Lights that turned red again (duty-health.ts `redAgain`), settled by the sorted-returns file (RETURNS_FILE, default
 *    ~/work/agent-duties/returns.json, `--returns <file>`).
 * 5. Past problems a helper would still miss (duty-health.ts `blindChecks`), from the past-problems file (PAST_FILE, default
 *    ~/work/agent-duties/past-problems.json, `--past <file>`).
 * 6. Agents whose jobs build outside their home (agent-homes.ts `agentHomes`), from the commits their jobs made in 24 h.
 * 7. Open goals short of their target that no live job owns (`agentBoards`), from the same `GET /api/agents/:id/steps`.
 * Under light 2 it also counts the asks an agent withdrew that still wait on the owner (`OwnerTodo.withdrawn`, chat-board.ts `withdraws`), one
 * `ask_withdrawn` item each with the agent's why.
 *
 * A card shows four lights (c133), so `lights` holds the headline and the three worst of the other six, red before amber before green
 * (`cardLights`), and `more` holds the other three for the duty's job.
 *
 * Its output also lists each agent's red and amber duties (duty-health.ts `dutyColors`) and the wiki clutter of the owner's p237 (msg
 * mwwksq7v, `wikiClutter`), read from the wiki config's content root and agents mount, with the standing agents of `--standing` (default
 * STANDING_AGENTS_FILE, `standingAgents`) counted as live. STATE_FILE keeps when each item was first listed,
 * so an item says since when it stands (`listedSince`).
 *
 * Usage: OUTPUT_FILE=<file> [STATE_FILE=<file>] node --import tsx scripts/duties/agent-boards.ts [--server http://127.0.0.1:5184]
 *   [--areas <file>] [--asks <file>] [--past <file>] [--returns <file>] [--wiki <file>] [--standing <file>] [--data-dir <dir>]
 * The output is `{ lights, more, counts, flagged }`, the first light the headline. Without OUTPUT_FILE it prints to stdout.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { CARD_LIGHTS, gapMs, type DutyRow, type Light } from "../../web/src/lib/api/shared/duty.ts";
import { agentHomes, homeReads, INDEX_FILE } from "./agent-homes.ts";
import { blindChecks, dutiesNotKept, dutyColors, helperCommits, kst, lastCalls, quietLights, readPastProblems, readReturns, redAgain, replay, type Reading } from "./duty-health.ts";
import { light } from "./light.ts";
import { leftoversKept } from "./wiki-leftovers.ts";
import { isMain } from "./main-module.ts";
import { realAgents } from "./real-agents.ts";
import { readTestUsers, testMembers } from "./test-members.ts";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";

interface Agent { id: string; name: string; archived?: boolean; test?: boolean; hostState?: string; thread?: string; home?: string }
interface Step { id: string; text: string; status: string; job?: string; waitFor?: string; waitUntil?: string }
interface Steps { open: number; stuck: Step[]; gaps: { id: string; text: string }[] }
/** One entry of the areas file: the areas the owner made an agent responsible for, each with the duty that watches it, if any. */
export interface AgentAreas { agent: string; areas: { area: string; source?: string; duty?: string | null }[] }

const DAY_MS = 86_400_000;

/** A paused duty; it watches nothing. */
export function pausedDuty(row: DutyRow): boolean {
  return row.duty.status === "paused";
}

/**
 * A duty whose runs stopped: not paused, and its next run (`nextAt`, one schedule gap after its last run, or after its creation when it
 * never ran) is more than one more gap past, so nothing ran for over 2 of its gaps.
 */
export function overdueDuty(row: DutyRow, now: number): boolean {
  return !pausedDuty(row) && typeof row.nextAt === "number" && now - row.nextAt > gapMs(row.duty.schedule);
}

/** A duty watches its area only while it is not paused, has a run and still runs. */
export function liveDuty(row: DutyRow, now = Date.now()): boolean {
  return !pausedDuty(row) && row.runs.length > 0 && !overdueDuty(row, now);
}

/**
 * A duty too new to have run: not paused, with no run, and not overdue, so its first run is still ahead or under one gap late. It is new,
 * not dead, and turns overdue like any other duty. At 06:15 KST on 11-29 d7 read enrichment researcher, made at 22:07 KST on 11-28, as
 * uncovered for "no live duty (d1 never ran)", 56 min before the first run of its seeded Area review at 07:11 KST.
 */
export function newDuty(row: DutyRow, now: number): boolean {
  return !pausedDuty(row) && row.runs.length === 0 && !overdueDuty(row, now);
}

/**
 * The agents that keep no live duty over their responsibilities: an agent with no live duty, and each area of the areas file whose duty is
 * missing or not live. Each uncovered agent gets one `uncovered_agent` flag that names it and its uncovered areas, so the duty job can tell it.
 * A new duty (`newDuty`) uncovers nobody: an agent whose duties are all live or new is not short of a live duty, and an area that names a
 * new duty is watched. Each agent with a new duty gets one `duty_new` item and counts in agents_new_duties, so the output says what it left out.
 * Each paused duty and each overdue duty is an item of its own (duties_paused, duties_overdue).
 */
export function dutyCoverage(agents: readonly { agent: Agent; duties: readonly DutyRow[]; brief?: string; asks?: readonly Ask[] }[], areas: readonly AgentAreas[] = [], now = Date.now()): { counts: Record<string, number>; flagged: Flag[] } {
  const flagged: Flag[] = [];
  let uncoveredAgents = 0;
  let uncoveredAreas = 0;
  let noArea = 0;
  let paused = 0;
  let overdue = 0;
  let newAgents = 0;
  for (const { agent, duties, brief, asks = [] } of agents) {
    for (const row of duties) {
      if (pausedDuty(row)) {
        paused += 1;
        flagged.push({ kind: "duty_paused", sig: `${agent.id}/${row.duty.id}/paused`, item: agent.id, excerpt: `${agent.name} ${row.duty.id} "${row.duty.name}" is paused` });
      } else if (overdueDuty(row, now)) {
        overdue += 1;
        const last = row.runs[0]?.at;
        const since = last ? `no run for ${Math.round((now - last) / 3_600_000)} h` : "no run since it was made";
        flagged.push({ kind: "duty_overdue", sig: `${agent.id}/${row.duty.id}/overdue`, item: agent.id, excerpt: `${agent.name} ${row.duty.id} "${row.duty.name}" has ${since}, due ${Math.round((now - row.nextAt!) / 3_600_000)} h ago` });
      }
    }
    const live = duties.filter(row => liveDuty(row, now));
    // An area whose source is "none found" is the file's placeholder for an agent no owner post gave an area, not an ask of his.
    const given = areas.filter(entry => entry.agent === agent.id || entry.agent === agent.name).flatMap(entry => entry.areas).filter(area => area.source?.trim().toLowerCase() !== "none found");
    // No brief, no area in the file and no ongoing ask of the owner means no area, whatever duties another job gave it: on 11-26 d7's own
    // duty job gave feature probe an Area review and a 180 min check-in, and feature probe then read as covered.
    if (given.length === 0 && !brief?.trim() && asks.length === 0) {
      noArea += 1;
      flagged.push({ kind: "no_area", sig: `${agent.id}/no-area`, item: agent.id, excerpt: `${agent.name} (${agent.id}) has no brief and no area from the owner, so it owns nothing to watch` });
      continue;
    }
    const fresh = duties.filter(row => newDuty(row, now));
    if (fresh.length) {
      newAgents += 1;
      const first = fresh.map(row => `${row.duty.id} "${row.duty.name}"${typeof row.nextAt === "number" ? ` (first run due ${kst(row.nextAt)} KST)` : ""}`);
      flagged.push({ kind: "duty_new", sig: `${agent.id}/duties/new`, excerpt: `${agent.name} (${agent.id}): ${first.join(", ")} never ran and ${fresh.length === 1 ? "is" : "are"} not overdue, so ${fresh.length === 1 ? "it is" : "they are"} new and left out of the uncovered count` });
    }
    const watched = [...live, ...fresh];
    const missed = given.filter(area => !area.duty || !watched.some(row => row.duty.id === area.duty || row.duty.name === area.duty));
    uncoveredAreas += missed.length;
    const noLive = live.length === 0 && (duties.length === 0 || fresh.length < duties.length);
    if (!noLive && missed.length === 0) continue;
    uncoveredAgents += 1;
    const notLive = duties.filter(row => !liveDuty(row, now)).map(row => `${row.duty.id} ${pausedDuty(row) ? "paused" : overdueDuty(row, now) ? "overdue" : "new"}`);
    const why = [
      ...noLive ? [duties.length === 0 ? "no duty" : `no live duty (${notLive.join(", ")})`] : [],
      ...missed.map(area => `area "${area.area.slice(0, 100)}"${area.source ? ` (${area.source})` : ""} ${area.duty ? `has duty ${area.duty}, not live` : "has no duty"}`),
    ];
    flagged.push({ kind: "uncovered_agent", sig: `${agent.id}/duties`, item: agent.id, excerpt: `${agent.name} (${agent.id}): ${why.join("; ")}` });
  }
  return { counts: { agents_uncovered: uncoveredAgents, areas_uncovered: uncoveredAreas, agents_without_area: noArea, duties_paused: paused, duties_overdue: overdue, agents_new_duties: newAgents }, flagged };
}

/** The daily area review every agent keeps by the owner's c249 (#sw-factory-build p234, msg mwwklmfk); duty-rule seeds it by this name. */
export const AREA_REVIEW = "Area review";
/** c249's board push runs every 3 hours: the agent's check-in at 180 min or less. */
export const PUSH_MAX_MS = 180 * 60_000;

/** An agent's check-in: `everyMs` is its interval now (daily while its plan is empty), `planEveryMs` the interval it keeps for a plan. */
export interface PushRead { everyMs: number; planEveryMs?: number; paused: boolean; lastAt: number | null; runs?: { at: number }[] }
export interface AgentRead {
  agent: Agent; duties: readonly DutyRow[]; brief?: string; checkIn?: PushRead; stuck?: number; boardAt?: number | null;
  /** Since when the plan has surely held an open step (`planOpenSince`), null with none; the check-in's shorter interval counts from here. */
  planOpenAt?: number | null;
  /** The owner's posts to the agent since its brief that may ask for ongoing care (`asksTo`): candidates until the sorted-asks file decides them. */
  asks?: readonly Ask[];
  /** Per paused duty id, the sentence of the agent's board or the duty's text that gives the pause's reason (`pauseReason`). */
  pauseReasons?: Readonly<Record<string, string>>;
  /** When its working-memory.md was last written, from GET /folder; null when the file is missing. */
  workingAt?: number | null;
  /** The core wiki leftovers its Area review handed it a review ago that still stand (wiki-leftovers.ts `leftoversKept`). */
  wikiKept?: readonly string[];
}
/** An owner post to an agent: `ref` is "#room pN", `ids` the Prime message ids its inputs carried, which an agent quotes as "msg <id>". */
export interface Ask { ref: string; ids: readonly string[]; at: number; text: string }

/**
 * Words of an owner post that ask for ongoing care rather than one task (fable auditor's 11-26 audit; the owner's p25 "keep watching").
 * A bare "keep" or "monitor" read 18 asks on 11-26, among them "keep it this way" and "cosmetics monitor 가 200$/m", so each word needs
 * the verb form around it. A time word that only names a duty or the review asks for nothing: on 11-28 "ideal shape for daily duties?"
 * (#sw-factory-build p250, a design question) read as an ask. It still counts when the post approves the duty ("weekly duty sound good",
 * p245) or asks to set one up ("make this a daily duty").
 */
const EVERY = "(daily|every ?day|each day|every morning|every week|weekly)";
export const ONGOING = new RegExp([
  "\\bkeep (watching|monitoring|checking|tracking|advising|reviewing|an eye)\\b",
  `\\b${EVERY}\\b(?! (dut(y|ies)|reviews?)\\b)`, `(?<!\\b(the|your|their|its) )\\b${EVERY} reviews?\\b`,
  `\\b${EVERY} duty (sounds?|looks?|seems?|would be|works) (good|great|fine|ok|okay)\\b`, `\\b(add|make|set ?up|create|start|need|want)\\b[^.?!\\n]{0,24}\\ba ${EVERY} duty\\b`,
  "\\b(watch|monitor|review|track)(ing)? (this|it|that|the|them|our|all|every|each|for|over)\\b", "\\b(should|must) always\\b|\\balways be\\b",
  "계속 ?(확인|관찰|감시|모니터|봐|지켜)", "매일", "관찰", "감시", "항상",
].join("|"), "i");
export const ongoingAsk = (text: string): boolean => ONGOING.test(text);

/** One sorted owner post: `ref` is "#room pN" as the helper prints it, `msg` one of its Prime message ids, which still matches after a room is renamed. */
export interface SortedAsk { ref: string; msg?: string; why?: string }
/**
 * The sorted-asks file, ~/work/agent-duties/asks.json. The `ONGOING` words cannot tell "make this chart daily" from "check this daily": on
 * 11-28 they read #sw-factory-build p250, a design question, and #1124-cost-management p33, a one-time chart change, as ongoing asks, and p33
 * put its room's three members off the pattern. So a match is a candidate, and d7's duty job reads each post and sorts it here, as d4's job
 * sorts style notes in ~/work/owner-style/notes.json. `standing` holds the asks for ongoing care, each with the one agent it is for (id or
 * name); `one_time` holds the posts that only read like one.
 */
export interface SortedAsks { standing: readonly (SortedAsk & { agent: string })[]; one_time: readonly SortedAsk[] }
export const NO_SORTED_ASKS: SortedAsks = { standing: [], one_time: [] };
/** The entry that names the ask, by its ref or by one of its message ids. */
export const sortedAs = <E extends SortedAsk>(ask: Ask, entries: readonly E[]): E | undefined =>
  entries.find(entry => entry.ref === ask.ref || (entry.msg !== undefined && ask.ids.includes(entry.msg)));

/** The sorted-asks file, or empty lists when it is absent. Any other shape throws, so a bad write never reads as sorted. */
export function readAsks(file: string): SortedAsks {
  if (!existsSync(file)) return NO_SORTED_ASKS;
  const data = JSON.parse(readFileSync(file, "utf8")) as { standing?: unknown; one_time?: unknown } | null;
  const entries = (list: unknown, agent: boolean): boolean => Array.isArray(list) && list.every((entry: Partial<SortedAsk & { agent: unknown }> | null) =>
    typeof entry?.ref === "string" && (entry.msg === undefined || typeof entry.msg === "string") && (!agent || typeof entry.agent === "string"));
  if (!data || !entries(data.standing, true) || !entries(data.one_time, false)) throw new Error(`${file} is not {standing: [{ref, msg, agent, why}], one_time: [{ref, msg, why}]}`);
  return data as SortedAsks;
}

const squash = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Whether a duty names the ask: its message id, its "#room pN" ref or its first 40 characters, in the duty's name or text. */
export function askHeld(ask: Ask, duties: readonly DutyRow[]): boolean {
  return askHolder(ask, duties) !== undefined;
}

/** The first duty that names the ask, as `askHeld` reads it. */
export function askHolder<R extends DutyRow>(ask: Ask, duties: readonly R[]): R | undefined {
  const [room, post] = ask.ref.replace(/^#/, "").split(" ");
  const ref = new RegExp(`${room!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\W+${post}\\b`, "i");
  const quote = squash(ask.text).slice(0, 40);
  return duties.find(row => {
    const text = `${row.duty.name}\n${row.duty.text}`;
    return ask.ids.some(id => text.includes(id)) || ref.test(text) || (quote.length >= 20 && squash(text).includes(quote));
  });
}

/** A pause reason that names a condition a run can recheck, such as "until the paid proxy is back". */
export const PAUSE_CONDITION = /\b(until|till|while|once|when|after|unless)\b|까지/i;
/**
 * A pause to recheck: one older than a day whose reason names a condition, since the condition may hold by now (Crawler guy's d6, d8 and
 * d9 stayed paused about 45 h after the paid proxy came back, fable auditor 11-26), else one older than 7 days.
 */
export function stalePause(pause: { since: number; reason?: string }, now: number): boolean {
  return now - pause.since > (pause.reason && PAUSE_CONDITION.test(pause.reason) ? DAY_MS : 7 * DAY_MS);
}

/**
 * How far an agent's working-memory.md may fall behind its work thread's newest finished turn. Set from
 * ~/work/p467-prompt-slop/for-agents/working-memory-age.md (12-01 09:36Z): 6 of 16 agents were 7 to 22.2 h behind, and their comm threads
 * answered "what are you working on" from the old file.
 */
export const WORKING_MEMORY_LAG_MS = 12 * 3_600_000;

/** The kinds of item that put an agent off the pattern of c249. */
const OFF_PATTERN_KINDS = new Set(["uncovered_agent", "duty_paused", "duty_overdue", "common_missing", "common_late", "empty_run", "ask_unheld", "pause_stale", "working_memory_stale", "light_quiet", "wiki_untidied", "test_member_lost"]);

/** The commits to a duty's helper since a time (duty-health.ts `helperCommits`), null when they cannot be read. */
export type CommitsSince = (agent: Agent, row: DutyRow, since: number) => { script: string; commits: readonly string[] } | null;

/**
 * Agent factory's meta check of c249: every live agent with an area keeps a 3-hourly board push (its check-in) and a daily "Area review"
 * duty, the board push runs on time and moves the board, no duty is paused or overdue, and a live duty covers each area and each standing
 * ask it was given (`dutyCoverage`). A board push is empty when the board has stuck steps and has not changed in 24 h. The light counts the
 * agents with one or more such items, and each item names its agent, so d7's job reads who is off and why.
 */
export function agentPattern(agents: readonly AgentRead[], areas: readonly AgentAreas[] = [], now = Date.now(), sorted: SortedAsks = NO_SORTED_ASKS, commitsSince: CommitsSince = () => null, extra: readonly Flag[] = []): Reading {
  const named = (entry: { agent: string }, agent: Agent): boolean => entry.agent === agent.id || entry.agent === agent.name;
  // An agent's standing asks: the posts the sorted file gives it, and a post in neither list that one of its own duties already names.
  const standing = (read: AgentRead): Ask[] => (read.asks ?? []).filter(ask => {
    const entry = sortedAs(ask, sorted.standing);
    return entry ? named(entry, read.agent) : !sortedAs(ask, sorted.one_time) && askHeld(ask, read.duties);
  });
  const coverage = dutyCoverage(agents.map(read => ({ ...read, asks: standing(read) })), areas, now);
  const flagged = [...coverage.flagged, ...extra];
  const noArea = new Set(coverage.flagged.filter(flag => flag.kind === "no_area").map(flag => flag.item));
  let missing = 0;
  let late = 0;
  let empty = 0;
  let unheld = 0;
  const unsorted = new Map<string, { ask: Ask; reached: string[] }>();
  let stale = 0;
  let behind = 0;
  let quiet = 0;
  let untidied = 0;
  const everyDuty = agents.flatMap(({ agent, duties }) => duties.map(row => ({ ...row, agent })));
  for (const { agent, duties, checkIn, stuck = 0, boardAt, planOpenAt, asks = [], pauseReasons = {}, workingAt, wikiKept = [] } of agents) {
    const flag = (kind: string, key: string, excerpt: string) => flagged.push({ kind, sig: `${agent.id}/${key}`, item: agent.id, excerpt: `${agent.name}: ${excerpt}` });
    if (wikiKept.length) {
      untidied += 1;
      flag("wiki_untidied", "wiki-leftovers", `its Area review left ${wikiKept.length} core wiki ${wikiKept.length === 1 ? "leftover" : "leftovers"} in place a review after it got ${wikiKept.length === 1 ? "it" : "them"}: ` +
        `${wikiKept.slice(0, 4).join(", ")}${wikiKept.length > 4 ? ` and ${wikiKept.length - 4} more` : ""}; read its review job for why and fix that cause`);
    }
    // A missing file is not stale: the comm thread's prompt then carries no working memory to answer from.
    if (agent.hostState !== "away" && typeof workingAt === "number" && typeof boardAt === "number" && boardAt - workingAt > WORKING_MEMORY_LAG_MS) {
      behind += 1;
      flagged.push({ kind: "working_memory_stale", sig: `${agent.id}/working-memory`, item: agent.id,
        excerpt: `${agent.name}'s working memory was written ${((boardAt - workingAt) / 3_600_000).toFixed(1)} h before its board's last change; message its work thread to rewrite the file from its board` });
    }
    for (const ask of asks) {
      // A one-time post is dropped, and a standing ask counts only for the agent the sorted file names, not for every member of its room.
      const entry = sortedAs(ask, sorted.standing);
      if (entry ? !named(entry, agent) : sortedAs(ask, sorted.one_time) !== undefined) continue;
      if (askHeld(ask, duties)) continue;
      // An ask another agent's live duty holds is held: on 11-26 product analytics bot's d3 "API portal usage" quoted #api-portal-outreach p1,
      // which d7 had given to VP of GTM and API portal as members of that room.
      const other = askHolder(ask, everyDuty.filter(entry => entry.agent.id !== agent.id && liveDuty(entry, now)));
      if (other) {
        flag("ask_held_elsewhere", `ask/${ask.ref}`, `the owner's ongoing ask ${ask.ref} is held by ${other.agent.name}'s ${other.duty.id} "${other.duty.name}"`);
        continue;
      }
      if (!entry) {
        // In neither list and named by no duty: a candidate for d7's job to sort, which puts no agent off the pattern.
        unsorted.set(ask.ref, { ask, reached: [...unsorted.get(ask.ref)?.reached ?? [], agent.name] });
        continue;
      }
      unheld += 1;
      flag("ask_unheld", `ask/${ask.ref}`, `the owner's ongoing ask ${ask.ref}${ask.ids[0] ? ` (msg ${ask.ids.at(-1)})` : ""}, "${squash(ask.text).slice(0, 140)}", is named by no duty`);
    }
    if (noArea.has(agent.id)) continue;
    for (const row of duties) {
      // A pause began at the duty's last change.
      const pause = { since: row.duty.updatedAt, ...(pauseReasons[row.duty.id] ? { reason: pauseReasons[row.duty.id]! } : {}) };
      if (!pausedDuty(row) || !stalePause(pause, now)) continue;
      stale += 1;
      flag("pause_stale", `${row.duty.id}/pause`, `${row.duty.id} "${row.duty.name}" has been paused ${Math.round((now - pause.since) / 3_600_000)} h${pause.reason ? ` for "${pause.reason.slice(0, 120)}"; check whether that still holds` : " with no reason on record; recheck it"}`);
    }
    for (const row of duties) {
      for (const each of quietLights(row, now)) {
        quiet += 1;
        const read = commitsSince(agent, row, each.lastAt);
        const commits = !read ? "its helper's commits could not be read"
          : read.commits.length ? `commits to ${read.script} since: ${read.commits.slice(0, 4).join(", ")}${read.commits.length > 4 ? ` and ${read.commits.length - 4} more` : ""}`
          : `no commit to ${read.script} since`;
        flag("light_quiet", `${row.duty.id}/quiet/${each.label}`, `${row.duty.id} "${row.duty.name}": the light "${each.label}" last read ${each.lastValue}${each.lastLabel === each.label ? "" : ` as "${each.lastLabel}"`} at ${kst(each.lastAt)} KST and reads "${each.value}" in its 2 newest runs; ${commits}`);
      }
    }
    if (checkIn) {
      const pushMs = checkIn.planEveryMs ?? checkIn.everyMs;
      if (checkIn.paused || pushMs > PUSH_MAX_MS) {
        missing += 1;
        flag("common_missing", "push", checkIn.paused ? "its check-in, the 3-hourly board push, is paused" : `its check-in, the board push, runs every ${Math.round(pushMs / 60_000)} min, not every 180 min or less`);
      } else {
        const newest = checkIn.runs?.[0]?.at ?? checkIn.lastAt;
        if (newest === null || now - Math.max(newest, planOpenAt ?? 0) > 2 * checkIn.everyMs) {
          late += 1;
          flag("common_late", "push/late", newest === null ? "its check-in has never run" : `its check-in last ran ${Math.round((now - newest) / 3_600_000)} h ago on a ${Math.round(checkIn.everyMs / 60_000)} min interval`);
        }
        if (stuck > 0 && (boardAt === null || boardAt === undefined || now - boardAt > DAY_MS)) {
          empty += 1;
          flag("empty_run", "push/empty", `its board push left ${stuck} stuck steps and the board has not changed in 24 h`);
        }
      }
      // A paused, overdue or new Area review is listed as duty_paused, duty_overdue or duty_new.
      if (!duties.some(row => row.duty.name.trim().toLowerCase() === AREA_REVIEW.toLowerCase())) {
        missing += 1;
        flag("common_missing", "review", `it has no daily "${AREA_REVIEW}" duty`);
      }
    }
  }
  for (const [ref, { ask, reached }] of unsorted) {
    flagged.push({ kind: "ask_unsorted", sig: `ask-unsorted/${ref}`,
      excerpt: `the owner's post ${ref}${ask.ids[0] ? ` (msg ${ask.ids.at(-1)})` : ""} may ask for ongoing care and the sorted-asks file names it in neither list; it reached ${reached.join(", ")}: "${squash(ask.text).slice(0, 300)}"` });
  }
  const off = new Set(flagged.filter(flag => OFF_PATTERN_KINDS.has(flag.kind)).map(flag => flag.item)).size;
  return {
    light: light("agents not keeping their duties", off, "<=", 0, "", agents.length),
    counts: {
      agents_off_pattern: off, common_duties_missing: missing, common_duties_late: late, empty_runs: empty, ...coverage.counts,
      asks_unheld: unheld, asks_unsorted: unsorted.size, pauses_stale: stale, working_memory_stale: behind, lights_quiet: quiet, wiki_untidied: untidied,
    },
    flagged,
  };
}

/**
 * Since when each item stands. `seen` holds, per sig, when a run first listed it, and an item first listed a day or more ago says so in
 * its text. The returned `seen` keeps only the sigs still listed, so an item that left and comes back starts again.
 */
export function listedSince(flagged: readonly Flag[], seen: Readonly<Record<string, number>>, now: number): { flagged: Flag[]; seen: Record<string, number> } {
  const next: Record<string, number> = {};
  return {
    flagged: flagged.map(flag => {
      const since = next[flag.sig] = seen[flag.sig] ?? now;
      return now - since >= DAY_MS ? { ...flag, since, excerpt: `${flag.excerpt} (listed since ${kst(since)} KST)` } : flag;
    }),
    seen: next,
  };
}

/** A path segment that carries a date or a session, job or run stamp, such as `queue-waits-2026-10-15.html` or `d7-261126-052811`. */
export const DATED = /20\d\d-\d\d-\d\d|^20\d\d[-_]?\d\d[-_]?\d\d|\d{6}[-_]\d{4,6}|(?:session|job|run)[-_]?\d{3,}/i;
/** The folder under the wiki's agents/ mount that shows the shape of a brief (its README's `TEMPLATE/brief.md`); it is no agent and no clutter. */
export const TEMPLATE_FOLDER = "TEMPLATE";
/** The standing agents' manifest as install.sh copies it beside the wake.sh that reads it (sieun-pi components/standing-agents). */
export const STANDING_AGENTS_FILE = join(homedir(), ".prime/agent/standing-agents/standing-agents.json");

/**
 * The names of the Prime standing agents, such as harness-keeper, read from the manifest wake.sh wakes them from. A standing agent keeps its
 * folder under agents/ and is not in GET /api/agents, so its folder is no clutter. A manifest that does not read throws, so a lost file never
 * turns a standing agent's folder into an orphan nor hides a real one.
 */
export function standingAgents(file: string): string[] {
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { agents?: unknown };
  const names = Array.isArray(manifest.agents) ? manifest.agents.map(entry => (entry as { name?: unknown } | null)?.name) : null;
  if (!names || names.some(name => typeof name !== "string" || !name)) throw new Error(`${file} holds no "agents" list of named standing agents`);
  return names as string[];
}
/** A moved page's redirect stub (apps/wiki movePage): the page left, and the tree shows no row for it. */
const REDIRECT_STUB = /^<!--wiki\s*\{[^\n]*"moved_to"\s*:/;
/** The curated wiki folders read for dated pages; experiments/ is left out, because its folders start with a date by design. */
export const CURATED_FOLDERS = ["apps", "domains", "projects"] as const;

/**
 * Wiki clutter by the owner's #sw-factory-build p237 (msg mwwksq7v, 11-26): "agents folder full of slop clean up". It counts the folders
 * under agents/ that belong to no live agent (test, deleted and throwaway blind agents), and the dated one-off pages in the curated folders
 * that no curated page links to. A dated unit is a page path cut after its first dated segment, so a dated folder counts once; it is linked
 * when a page that is not itself dated and lies outside the unit names the unit's last segment, as an href or a wiki: link does.
 */
export function wikiClutter(agentFolders: readonly string[], liveSlugs: ReadonlySet<string>, pages: readonly { path: string; text: string }[]): { counts: Record<string, number>; flagged: Flag[] } {
  const flagged: Flag[] = [];
  const orphans = agentFolders.filter(name => !name.startsWith(".") && name !== TEMPLATE_FOLDER && !liveSlugs.has(name)).sort();
  for (const name of orphans) flagged.push({ kind: "orphan_agent_folder", sig: `agents/${name}`, item: `agents/${name}`, excerpt: `agents/${name}/ belongs to no live agent` });
  const unitOf = (path: string): string | null => {
    const parts = path.split("/");
    const at = parts.findIndex((part, index) => index > 0 && DATED.test(part));
    return at < 0 ? null : parts.slice(0, at + 1).join("/");
  };
  const units = new Map<string, string[]>();
  for (const page of pages) {
    const unit = unitOf(page.path);
    if (unit && !REDIRECT_STUB.test(page.text)) units.set(unit, [...units.get(unit) ?? [], page.path]);
  }
  const curated = pages.filter(page => !unitOf(page.path));
  let dated = 0;
  for (const [unit, inside] of [...units].sort(([a], [b]) => a.localeCompare(b))) {
    const name = unit.split("/").at(-1)!.replace(/\.(html|md)$/, "");
    const named = new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
    if (curated.some(page => named.test(page.text))) continue;
    dated += 1;
    flagged.push({ kind: "dated_page", sig: unit, item: unit, excerpt: `${unit}${inside.length > 1 ? ` (${inside.length} pages)` : ""} is a dated one-off page that no curated page links to` });
  }
  return { counts: { wiki_clutter: orphans.length + dated, orphan_agent_folders: orphans.length, dated_pages: dated }, flagged };
}

/** The wiki on this box from ~/.config/sieun-pi/wiki.json: its agents/ folders and the curated pages (html and md) under `CURATED_FOLDERS`. */
export function readWiki(configFile: string): { agentFolders: string[]; pages: { path: string; text: string }[] } {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as { contentRoot: string; mounts?: { agents?: string } };
  const agentsDir = config.mounts?.agents ?? join(config.contentRoot, "agents");
  const agentFolders = readdirSync(agentsDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  const pages: { path: string; text: string }[] = [];
  for (const folder of CURATED_FOLDERS) {
    const dir = join(config.contentRoot, folder);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(html|md)$/.test(entry.name)) continue;
      const file = join(entry.parentPath, entry.name);
      pages.push({ path: relative(config.contentRoot, file), text: readFileSync(file, "utf8") });
    }
  }
  pages.push(...["index.html", "index.md"].filter(name => existsSync(join(config.contentRoot, name))).map(name => ({ path: name, text: readFileSync(join(config.contentRoot, name), "utf8") })));
  return { agentFolders, pages };
}

/**
 * The areas file, or none when it is absent. It is a list of `{agent, areas}`, or an object keyed by agent id or name whose value holds
 * `areas` and `missing` lists of `{area, source, duty?}` (the duty gaps job's 11-26 file); keys that start with "_" are notes. Any other
 * shape throws, so a typo never reads as covered.
 */
export function readAreas(file: string): AgentAreas[] {
  if (!existsSync(file)) return [];
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  const entries: unknown[] = Array.isArray(data) ? data : data && typeof data === "object"
    ? Object.entries(data).filter(([key]) => !key.startsWith("_")).map(([agent, value]) => {
      const { areas, missing } = (value ?? {}) as { areas?: unknown; missing?: unknown };
      if (!Array.isArray(areas) && !Array.isArray(missing)) return null;
      return { agent, areas: [...Array.isArray(areas) ? areas : [], ...Array.isArray(missing) ? missing : []] };
    })
    : [];
  const valid = (entry: unknown): entry is AgentAreas => typeof (entry as AgentAreas)?.agent === "string" && Array.isArray((entry as AgentAreas).areas)
    && (entry as AgentAreas).areas.every(area => typeof area?.area === "string");
  if ((!Array.isArray(data) && (!data || typeof data !== "object")) || !entries.every(valid)) {
    throw new Error(`${file} is not a list of {agent, areas: [{area, source, duty}]} or an object of agent: {areas, missing}`);
  }
  return entries as AgentAreas[];
}

/** One item a helper lists for its job: what it is, a key that stays the same from run to run, the agent or path it is about, and the line to read. */
export interface Flag { kind: string; sig: string; item?: string; excerpt: string; since?: number }

/**
 * The agents' boards as their steps read: a light for the open steps nobody moves or holds for the owner and one for the open goals short
 * of their target that no live job owns, each amber when no agent was read.
 */
export function agentBoards(agents: readonly { agent: Agent; steps: Steps; withdrawn?: readonly WithdrawnAsk[] }[]): { stuck: Light; gaps: Light; counts: Record<string, number>; flagged: Flag[] } {
  const flagged: Flag[] = [];
  let open = 0;
  let stuck = 0;
  let gaps = 0;
  let asksWithdrawn = 0;
  for (const { agent, steps, withdrawn = [] } of agents) {
    for (const ask of withdrawn) {
      asksWithdrawn += 1;
      flagged.push({ kind: "ask_withdrawn", sig: `${agent.id}/${ask.id}/withdrawn`, item: ask.id,
        excerpt: `${agent.name} withdrew ${ask.id} "${(ask.text ?? "").slice(0, 120)}" at ${kst(Date.parse(ask.withdrawn.at))} KST, and it still waits on the owner: "${ask.withdrawn.why.slice(0, 200)}"` });
    }
    open += steps.open;
    stuck += steps.stuck.length;
    gaps += steps.gaps.length;
    for (const step of steps.stuck) {
      const why = [step.job ? `job ${step.job} not at work` : "no job", ...step.waitFor ? [`waits for "${step.waitFor}"`] : [], ...step.waitUntil ? [`waits until ${step.waitUntil}`] : []];
      flagged.push({ kind: "stuck_step", sig: `${agent.id}/${step.id}`, item: step.id, excerpt: `${agent.name} ${step.id} "${step.text.slice(0, 120)}" ${step.status}: ${why.join(", ")}` });
    }
    for (const goal of steps.gaps) flagged.push({ kind: "goal_gap", sig: `${agent.id}/${goal.id}`, item: goal.id, excerpt: `${agent.name} ${goal.id} "${goal.text.slice(0, 120)}" is short of its target and no live job owns it` });
  }
  return {
    stuck: light("open steps nobody moves or holds for the owner", stuck, "<=", 0, "", agents.length),
    gaps: light("open goals short of their target with no live job", gaps, "<=", 0, "", agents.length),
    counts: { open_steps_all: open, stuck_steps_all: stuck, goal_gaps_all: gaps, asks_withdrawn_open: asksWithdrawn },
    flagged,
  };
}

const COLOR_RANK = { red: 0, amber: 1, green: 2 } as const;
/** The first light, the headline, then the others with red before amber before green, in the order given among lights of one colour. */
export const headlineThenWorst = ([headline, ...others]: readonly Light[]): Light[] =>
  [...headline ? [headline] : [], ...others.toSorted((a, b) => COLOR_RANK[a.color] - COLOR_RANK[b.color])];

/**
 * The lights of a run from all its readings: the headline and the worst of the others, as many as a card shows (shared/duty.ts
 * `CARD_LIGHTS`, c133), and the readings that are left as `more`, which the duty's job reads in the output file.
 */
export function cardLights(readings: readonly Light[]): { lights: Light[]; more: Light[] } {
  const sorted = headlineThenWorst(readings);
  return { lights: sorted.slice(0, CARD_LIGHTS), more: sorted.slice(CARD_LIGHTS) };
}

/** An agent's board as GET /board returns it, the fields `planOpenSince` and `pauseReason` read. */
interface BoardStep { id?: string; text?: string; note?: string; status?: string; updatedAt?: string; children?: BoardStep[] }
interface BoardRead { updatedAt?: string; plan?: BoardStep[]; todos?: { id?: string; text?: string; note?: string; done?: boolean; withdrawn?: { why: string; at: string } }[] }
/** An open ask an agent withdrew (`OwnerTodo.withdrawn`): it stays on For you with the why until the owner answers or dismisses it. */
type WithdrawnAsk = { id: string; text?: string; withdrawn: { why: string; at: string } };
/** The board's open asks its agent withdrew. */
const withdrawnAsks = (board: BoardRead | undefined): WithdrawnAsk[] =>
  (board?.todos ?? []).flatMap(todo => todo.id && todo.withdrawn && !todo.done ? [{ id: todo.id, text: todo.text, withdrawn: todo.withdrawn }] : []);

/** The step statuses that keep a plan open (server/check-in-job.ts `planHasOpenStep`). */
const OPEN_STEP = new Set(["todo", "doing", "blocked"]);
/**
 * Since when the plan has surely held an open step: the oldest `updatedAt` among its open steps, 0 when one carries none, null with no open
 * step. The server runs the check-in daily while the plan has no open step and at its set interval from the moment one opens
 * (server/check-in-job.ts `planEveryMs`), so a check-in is late only when no run came in that interval's allowance after the later of its
 * last run and this time. On 11-28 at 19:55:30 KST fable auditor's plan got its first open step 13 h after its daily check-in; d7 read the
 * check-in 18 s before the server's next tick ran it and flagged "last ran 13 h ago on a 180 min interval".
 */
export function planOpenSince(board: BoardRead | undefined): number | null {
  let since: number | null = null;
  const walk = (steps: NonNullable<BoardRead["plan"]> = []) => {
    for (const step of steps) {
      if (OPEN_STEP.has(step.status ?? "")) since = Math.min(since ?? Infinity, (step.updatedAt && Date.parse(step.updatedAt)) || 0);
      walk(step.children as typeof steps | undefined);
    }
  };
  walk(board?.plan);
  return since;
}

/** A JSON file, or undefined when it is absent or not JSON. */
function readJson<T = unknown>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return undefined; }
}

/** The first sentence of the agent's board or the duty's text that names the pause and the duty, by its id or name. */
export function pauseReason(row: DutyRow, board: BoardRead | undefined): string | undefined {
  const texts: string[] = [];
  const walk = (steps: readonly { text?: string; note?: string; children?: unknown[] }[] = []) => {
    for (const step of steps) {
      texts.push(step.text ?? "", step.note ?? "");
      walk(step.children as typeof steps | undefined);
    }
  };
  walk(board?.plan);
  for (const todo of board?.todos ?? []) texts.push(todo.text ?? "", todo.note ?? "");
  texts.push(row.duty.text);
  const id = new RegExp(`\\b${row.duty.id}\\b`);
  for (const sentence of texts.flatMap(text => text.split(/(?<=[.!?])\s+/))) {
    if (/paus/i.test(sentence) && (id.test(sentence) || sentence.includes(row.duty.name))) return sentence.trim();
  }
  return undefined;
}

/**
 * The owner's posts to an agent since `since` that may ask for ongoing care: his DM posts and the group posts that tag it, or reach it
 * untagged as a member, whose words match `ONGOING`. A post one of the `given` entries names, the standing asks the sorted file gives this
 * agent, counts in any real room whatever its words, tags and members: the agent an ask is for may sit outside the room it was posted in.
 */
export function asksTo(store: { rooms: { rooms: readonly unknown[] }; postsOf(room: string): readonly unknown[] }, agent: Agent, since: number, given: readonly SortedAsk[] = []): Ask[] {
  const asks: Ask[] = [];
  for (const room of store.rooms.rooms as { id: string; kind: string; agent?: string; name?: string; test?: true; archived: boolean; members?: { agent: string; wakeOn: string }[] }[]) {
    if (room.test || room.archived) continue;
    const dm = room.kind === "dm";
    const member = dm ? room.agent === agent.id : room.members?.some(entry => entry.agent === agent.id) ?? false;
    if (!member && !given.length) continue;
    for (const post of store.postsOf(room.id) as { id: string; author: string; text?: string; at: number; deletedAt?: number; mentions?: string[]; inputs?: { at: number }[] }[]) {
      if (post.author !== "owner" || post.deletedAt !== undefined || post.at <= since) continue;
      const ask: Ask = { ref: `${dm ? room.id : `#${room.name ?? room.id}`} ${post.id}`, ids: (post.inputs ?? []).map(input => input.at.toString(36)), at: post.at, text: post.text ?? "" };
      if (!sortedAs(ask, given)) {
        if (!member || !ongoingAsk(ask.text)) continue;
        const tagged = (post.mentions ?? []).filter(id => id !== "owner");
        if (!dm && tagged.length && !tagged.includes(agent.id)) continue;
      }
      asks.push(ask);
    }
  }
  return asks;
}

async function get<T>(server: string, path: string): Promise<T> {
  const res = await fetch(`${server}${path}`);
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
  return await res.json() as T;
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { server: { type: "string" }, areas: { type: "string" }, asks: { type: "string" }, past: { type: "string" }, returns: { type: "string" }, wiki: { type: "string" }, standing: { type: "string" }, "data-dir": { type: "string" } } });
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const areasFile = values.areas ?? process.env.AREAS_FILE ?? join(homedir(), "work/agent-duties/areas.json");
  const asksFile = values.asks ?? process.env.ASKS_FILE ?? join(homedir(), "work/agent-duties/asks.json");
  const pastFile = values.past ?? process.env.PAST_FILE ?? join(homedir(), "work/agent-duties/past-problems.json");
  const returnsFile = values.returns ?? process.env.RETURNS_FILE ?? join(homedir(), "work/agent-duties/returns.json");
  const agents = realAgents(await get<Agent[]>(server, "/api/agents")).filter(agent => agent.hostState !== "away");
  const json = JSON.stringify(await (async () => {
    const now = Date.now();
    const dataDir = values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat");
    const { AgentStore } = await import("../../server/agent-store.ts");
    const store = new AgentStore(dataDir);
    const sorted = readAsks(asksFile);
    // A standing ask given to a name no agent has, an archived one included, would count for nobody: stop, so a typo never reads as held.
    const known = new Set((await get<Agent[]>(server, "/api/agents?archived=1")).flatMap(agent => [agent.id, agent.name]));
    const stray = sorted.standing.filter(entry => !known.has(entry.agent));
    if (stray.length) throw new Error(`${asksFile} gives ${stray.map(entry => `${entry.ref} to "${entry.agent}"`).join(", ")}, which names no agent: use an id or name from GET /api/agents`);
    const reads = await Promise.all(agents.map(async (agent): Promise<AgentRead & { steps: Steps; withdrawn: WithdrawnAsk[] }> => {
      const [board, duties, folder, checkIn, steps] = await Promise.all([
        get<{ board?: BoardRead }>(server, `/api/agents/${agent.id}/board`).then(answer => answer.board),
        get<{ duties: DutyRow[] }>(server, `/api/agents/${agent.id}/duties`).then(answer => answer.duties),
        // A folder on a box that is away answers 503 (5180 designer's Mac at 06:33 KST 11-26, right after a chat release): read it as unknown.
        get<{ brief?: { text?: string; modifiedAt?: number | null }; workingMemory?: { exists?: boolean; modifiedAt?: number | null } }>(server, `/api/agents/${agent.id}/folder`).catch(() => null),
        get<PushRead>(server, `/api/agents/${agent.id}/check-in`),
        get<Steps>(server, `/api/agents/${agent.id}/steps`),
      ]);
      return {
        agent, duties, checkIn, steps, withdrawn: withdrawnAsks(board), stuck: steps.stuck.length,
        wikiKept: leftoversKept(duties.find(row => row.duty.name.trim().toLowerCase() === AREA_REVIEW.toLowerCase())?.runs ?? [], file => readJson(file)), workingAt: folder?.workingMemory?.exists ? folder.workingMemory.modifiedAt ?? null : null, boardAt: board?.updatedAt ? Date.parse(board.updatedAt) : null, planOpenAt: planOpenSince(board),
        pauseReasons: Object.fromEntries(duties.filter(pausedDuty).flatMap(row => { const reason = pauseReason(row, board); return reason ? [[row.duty.id, reason]] : []; })),
        // An unread folder leaves its brief unknown: the agent keeps its area and its asks wait for a run that reads the brief.
        ...folder ? { brief: folder.brief?.text ?? "", asks: asksTo(store, agent, folder.brief?.text?.trim() ? folder.brief.modifiedAt ?? 0 : 0, sorted.standing.filter(entry => entry.agent === agent.id || entry.agent === agent.name)) } : { brief: "(its folder did not answer)", asks: [] },
      };
    }));
    const stateFile = process.env.STATE_FILE;
    const state = (stateFile ? readJson<{ seen?: Record<string, number>; testMembers?: Record<string, string> }>(stateFile) : undefined) ?? {};
    let unread = "";
    const users = await readTestUsers().catch((error: unknown) => { unread = error instanceof Error ? error.message : String(error); return null; });
    const members = testMembers(agents, users, state.testMembers ?? {}, unread);
    const pattern = agentPattern(reads, readAreas(areasFile), now, sorted, (agent, row, since) => agent.home && row.duty.helper ? helperCommits(row.duty.helper, agent.home, since) : null, members.flagged);
    const boards = agentBoards(reads);
    // Every agent that is not archived keeps its folder, an away one too; GET /api/agents lists no test agent.
    const live = realAgents(await get<Agent[]>(server, "/api/agents"));
    // A test agent at work now, such as d3's memory-recall agents during its run, is no leftover; one idle for a day is.
    const working = (await get<(Agent & { updatedAt?: number })[]>(server, "/api/agents?test=1")).filter(agent => agent.test && !agent.archived && now - (agent.updatedAt ?? 0) < DAY_MS);
    const slugs = new Set(await Promise.all([...live, ...working].map(async agent => basename((await get<{ dir?: string }>(server, `/api/agents/${agent.id}/folder`).catch(() => null))?.dir ?? agent.id.replace(/^ag_/, "")))));
    const wiki = readWiki(values.wiki ?? process.env.WIKI_CONFIG ?? join(homedir(), ".config/sieun-pi/wiki.json"));
    const clutter = wikiClutter(wiki.agentFolders, new Set([...slugs, ...standingAgents(values.standing ?? STANDING_AGENTS_FILE)]), wiki.pages);
    const past = readPastProblems(pastFile);
    const strayPast = past.filter(problem => !known.has(problem.agent));
    if (strayPast.length) throw new Error(`${pastFile} names ${strayPast.map(problem => `"${problem.agent}" (${problem.id})`).join(", ")}, which is no agent: use an id or name from GET /api/agents`);
    const blind = blindChecks(await Promise.all(past.map(async problem => ({ ...problem, replayed: await replay(problem.replay, dirname(pastFile)) }))), agents);
    const again = redAgain(reads, readReturns(returnsFile), now);
    const calls = lastCalls(INDEX_FILE, reads.flatMap(read => read.duties.flatMap(row => row.runs.flatMap(run => run.job ? [run.job.id] : []))));
    const kept = dutiesNotKept(reads, now, job => calls ? calls.get(job) ?? null : undefined);
    const colors = dutyColors(reads);
    const homes = agentHomes(await homeReads({ server, agents, now }));
    const listed = listedSince([...pattern.flagged, ...boards.flagged, ...kept.flagged, ...again.flagged, ...blind.flagged, ...homes.flagged, ...clutter.flagged], state.seen ?? {}, now);
    if (stateFile) writeFileSync(stateFile, JSON.stringify({ seen: listed.seen, testMembers: members.remember }));
    return {
      ...cardLights([pattern.light, boards.stuck, kept.light, again.light, blind.light, homes.light, boards.gaps]),
      counts: { agents: agents.length, ...pattern.counts, ...members.counts, ...boards.counts, ...kept.counts, ...again.counts, ...blind.counts, ...homes.counts, ...colors.counts, ...clutter.counts },
      flagged: [...listed.flagged, ...colors.flagged],
      areasFile: existsSync(areasFile) ? areasFile : null, asksFile: existsSync(asksFile) ? asksFile : null, pastFile: existsSync(pastFile) ? pastFile : null, returnsFile: existsSync(returnsFile) ? returnsFile : null,
    };
  })(), null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else console.log(json);
}
