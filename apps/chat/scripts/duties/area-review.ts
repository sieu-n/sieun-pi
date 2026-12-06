/**
 * Duty helper of the common duty "Area review", which every sw factory agent gets at create (server/common-duties.ts). The owner, c249,
 * #sw-factory-build p234 (11-26): "every day checks their area of responsiblity and proactively (as an actual person would) watch and
 * maintain dashboards, identify issues, act on issues, clean up (so product and codebase is always state-of-the-art) and self-improve:
 * llm-wiki, agent file update & stale 쳐내고, common user frustration point들 반복하지 않도록".
 *
 * The review itself is the duty job's work, and the output's `area_review` item says what it covers. The helper gives that job what a
 * person would read first:
 *   corrections_unsaved, the headline: the owner's corrections in force (corrections ledger) that are this agent's (`agentCorrections`:
 *     made in its threads, or in a chat its record's `takenOver` names), whose id the agent's own memory store names nowhere, so the same
 *     frustration can come back (target 0). Each one is flagged with its rule, and corrections_read counts the agent's corrections the run read.
 *   owner_posts_24h: the owner's posts of the last 24 h in the agent's DM, or naming the agent in its rooms, that the agent has not answered
 *     (`answeredBy`). Each of his posts is flagged with its text and its state, answered with the reply's post id or not, and
 *     owner_posts_answered_24h counts the answered ones.
 *   wiki_pages_touched_24h and memory_changed_24h: files in the agent's folder (its llm-wiki space agents/<slug>/) and memory entries
 *     changed in the last 24 h, so agent factory's d7 can read whether yesterday's review left work behind.
 *   memory_off_row: what the agent's store misses against its own memory row, <agents dir>/<slug>/memory-ideal.json, read with the same
 *     `gradeStore` agent factory's d3 "Agent memory" uses (memory-ideal.ts). Each miss is a `memory_off_row` item that says how to settle
 *     it, and the area_review item names the command the job runs after it changes memory. From 11-26 to 11-28 the review rewrote entries
 *     its row still expected in the old words, nothing told it, and d3 turned red at 07:31 KST on each of the three mornings.
 *   web_type_errors, spec_files_red and spec_files_flaked, for the agent whose record holds the platform role, agent factory on 12-02
 *     (`OWN_CHECKS`): what svelte-check of apps/chat/web counts
 *     on the live release, and how many spec files under test/ failed alone in the daily spec run, with a light of its own whose target
 *     names when the run it reads was made; the review starts the next run, which waits until 11:00Z (web-checks.ts `specRunReview`,
 *     `startSpecRun`). Nothing ran either check, and on 11-29 main had carried
 *     11 svelte-check errors and one failing spec file since 11-24. A count above 0 is one flagged item with the first lines, and a check
 *     that could not run leaves its key out, so it reads not measured, with one item that names the reason.
 *   test_files_red and pi_host_test_files_red, for agent factory only, each with a light of its own after the headline: the test files
 *     whose last run failed alone, red before the range included, from the test-reds.json the live chat app and pi-host releases wrote and
 *     each release journal, so a file stays red until a later release runs it green (web-checks.ts `liveTestsReview`). A light is amber while its file is missing or not done. test_files_flaked,
 *     pi_host_test_files_flaked and one item per file say what flaked on that release and in how many of the last releases; they move no
 *     light. Each item names its release.
 *   jobs_on_fable_24h, a light of its own after the headline, for an agent whose work thread runs another model than the job default
 *     (`agentThreadModel`, `jobDefaultModel`; on 12-02 agent factory and fable auditor): the agent's jobs, subagents, duty and check-in jobs whose
 *     first model call in the last 24 h ran on Fable, out of jobs_started_24h, from ClickHouse ai_usage.model_calls (job-models.ts). Until
 *     12-01 a job that named no model took its thread's model, and 221 of agent factory's 225 sessions on 11-30 were Fable jobs (p483).
 *     A store that does not answer leaves both keys out, so the light reads not measured, with one item that names the reason.
 *   kernel_starts_failed_24h and kernel_starts_slow_24h, for agent factory only: the Python kernel starts pi-host's log says failed, and the
 *     sessions whose start passed 30 s, in the last 24 h on this box (kernel-starts.ts). On 11-29 at least 6 sessions got no kernel and
 *     only two jobs' reports named it. A count above 0 is one flagged item with the first lines.
 *   public_files_with_private_emails, for agent factory only, with a light of its own: the files at sieun-pi's origin/main, a public GitHub
 *     repo, that hold a Claude pool login or one of the owner's addresses (public-emails.ts). Job p526 found 60 on 12-02, and the cleanup of
 *     12-03 took it to 0. A count above 0 is one flagged item that names the files.
 *   prime_429s_on_held_24h, for agent factory only, a metric with no light: the Prime 429s of the last 24 h on accounts pi-pool already held as
 *     limited more than 60 s earlier, from pi-pool's log on this box (pool-429s.ts). The target is 0; before p545 (12-03) such 429s were
 *     2,268 of 2,751 Prime 429s in 7 days.
 *   unjudged_commands_24h, for agent factory only, with a light of its own placed first among this role's: the commands of the last 24 h on
 *     this box and the Mac that ran with no auto-sns-agent repo rule judging them, because the repo guard did not load (unjudged-commands.ts).
 *     From 16:59Z on 12-04 every kernel git command ran so with only a stderr line to show it (p572). A count above 0 is one flagged item.
 *   skills_scans_refused, for agent factory only, with a light of its own placed first among this role's: 1 while the skills DB refused its
 *     last inventory as no whole scan (server/skills-db.ts `SkillsScanRefused`), with one red skills_scan_refused item (`skillsScanReview`).
 *   wiki_leftovers, for an agent that wrote, or owns the folder of, a core wiki page agent factory's d13 marks as a leftover (a one-off study, survey, answer or
 *     report in apps/, domains/, projects/ or experiments/): how many such pages still stand there, with one red wiki_tidy item for the
 *     job's brief, one wiki_leftover item per page, and the tidy's steps added to the area_review item (wiki-leftovers.ts). It moves no
 *     light (c133). An agent with no such page gets no key and no item. wiki_leftover_files counts the files it owns there that no current
 *     page names, with one wiki_leftover_files item per folder under the same red item. The owner, c283 (#dev-api-portal p101, mx9cf0s5, 12-05): "make
 *     sure each agent has a duty setup to tidy up (“dreaming”) their relevant wiki files".
 *     wiki_items_changed_since_read counts the items it hands with a note to read the page first, because their page changed after d13 read
 *     it, so the agent skips work that is already done (12-06: 21 of 21 parts handed to agent factory were cut before its review) and still
 *     gets a part a wiki-dream stamp left in place (12-06: vent's apps/vent/walkthrough.html).
 *     wiki_moved_causes counts the core pages the agent wrote that moved into an agent's folder since 12-04, by any job, and no earlier run
 *     asked about, each a red wiki_moved_cause item that asks only for the line in its brief, memory or skill that made it write there, and
 *     one such item for the files others wrote in folders it owns that it moved out.
 *
 * Usage: OUTPUT_FILE=<file> node <apps/chat>/scripts/duties/area-review.ts --agent <agent id> [--db <chat.sqlite> | --api] [--agents-dir <dir>]
 *   [--ledger <corrections.json>] [--ideal <ideal.json>] [--server http://127.0.0.1:5184] [--box <this box>]
 * With --api, or APPS_CHAT_READS=api as the chat server sets on a test agent's helper, it reads the chat through the server (area-input.ts).
 * An agent on another box (its `host`) has its folder read through the chat server's folder route (`remoteFolder`).
 * It runs with plain node (type stripping) and imports only node: modules and repo files by relative path, so its cwd can be the agent's own
 * project, where the duty job then works. Without OUTPUT_FILE the result prints to stdout.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isMain } from "./main-module.ts";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { apiAreaInput, AREA_READS_ENV, areaInput, type AgentRow, type AreaInput, type Post } from "./area-input.ts";
import { listMemory } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import { liveAppDir, MEMORY_KEEP } from "../../server/common-duties.ts";
import type { TakenOver } from "../../server/agent-store.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import type { AgentRole } from "../../web/src/lib/api/types.ts";
import { agentThreadModel, fableJobsReview, jobDefaultModel, readJobStarts, type JobStarts } from "./job-models.ts";
import { kernelStartReview, readKernelStarts } from "./kernel-starts.ts";
import { publicEmailReview, readPublicEmails } from "./public-emails.ts";
import { pool429Review, readPool429s } from "./pool-429s.ts";
import { readUnjudged, unjudgedReview } from "./unjudged-commands.ts";
import { light } from "./light.ts";
import { fileOnDisk, lastRunsFromEnv, type LeftoverFile, type LiveCore, leftoverReview, livePaths, movedBy, movedOutReview, readLeftoverFiles, readLeftovers, type LeftoverRow, type LeftoverPart, readLeftoverParts } from "./wiki-leftovers.ts";
import { DEFAULT_IDEAL, publicValuesOf, selfCheck, type SelfCheck } from "./memory-ideal.ts";
import { holders, type RoleAgent } from "./role-holder.ts";
import { liveTestsReview, readSpecRun, runWebChecks, specRunReview, startSpecRun, webCheckReview } from "./web-checks.ts";

const DAY_MS = 86_400_000;

interface Flag { kind: string; at?: number; sig?: string; excerpt: string; host?: string; answeredBy?: string | null }
interface LedgerChat { id?: string; name?: string }
interface Correction { id: string; status?: string; rule: string; at?: string; chat?: LedgerChat; repeats?: readonly { chat?: LedgerChat }[]; mergedFrom?: readonly { id: string }[] }
interface MemoryEntry { title?: string; content?: string; updated_at?: string }
export interface AreaReview { metrics: Record<string, number>; flagged: Flag[] }

/**
 * The corrections in force that are this agent's. The ledger names each by its chat's id and name, "<agent name> · <room>" for a comm thread.
 * One counts when its chat is one of the agent's threads (`threads`: work thread, comm threads and aliased jobs, whatever the agent was
 * called then), when its chat's name is the agent's name or a room form of it, or when the agent's record says it took the chat over
 * (`takenOver`): every correction of an ended chat, or the named ids of one that still lives. On 12-01 Crawler guy and the designer read 0,
 * since their 28 and 32 corrections sit under Crawler VP and frontend bro, the Prime chats they took over. A taken id the ledger merged into
 * another correction (`mergedFrom`) brings that one along: the merge of 12-01 06:31Z moved 12 of their ids into corrections of other chats.
 * The chat of each repeat counts as the record's own chat does. A merge keeps the folded record's chat only as a repeat of the kept one
 * (chat-corrections.ts `mergeCorrection`), so fable auditor's c269 sits in c154's repeats under "CI and RepoOps", and a repeat the owner
 * said in the agent's chat is its frustration as much.
 */
export function agentCorrections(ledger: readonly Correction[], agent: { name: string; threads?: readonly string[]; takenOver?: readonly TakenOver[] }): Correction[] {
  const prefix = `${agent.name} · `;
  const threads = new Set(agent.threads ?? []);
  const wholeChats = new Set((agent.takenOver ?? []).filter(one => !one.ids).map(one => one.chat));
  const takenIds = new Set((agent.takenOver ?? []).flatMap(one => one.ids ?? []));
  const ours = ({ id, name }: LedgerChat = {}): boolean =>
    (!!id && (threads.has(id) || wholeChats.has(id))) || (!!name && (name === agent.name || name.startsWith(prefix)));
  return ledger.filter(c => c.status !== "retired" && (ours(c.chat) || (c.repeats ?? []).some(repeat => ours(repeat.chat)) ||
    [c.id, ...(c.mergedFrom ?? []).map(m => m.id)].some(one => takenIds.has(one))));
}

/** The review's measure, from what the agent's store, folder and rooms hold, as of `now`. */
/**
 * The agent's post that answers an owner post: one that names it in `answers` (the turn's or its reply_to's owner post), else the agent's
 * first later post in the same thread. On 11-26 fable auditor's first Area review flagged 12 owner posts, and the agent had answered all 12.
 */
export function answeredBy(post: Post & { room: string }, posts: readonly (Post & { room: string })[], agent: string): string | undefined {
  const thread = post.threadRoot ?? post.id;
  const mine = posts.filter(p => p.room === post.room && p.author === agent && p.id).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  // A reply to a thread post sits in that thread; a reply to a top-level post sits in its thread or at the top level after it.
  const inThread = (p: Post): boolean => post.threadRoot ? p.threadRoot === thread : p.threadRoot === post.id || !p.threadRoot;
  return (mine.find(p => p.answers === post.id) ?? mine.find(p => (p.at ?? 0) > (post.at ?? 0) && inThread(p)))?.id;
}

/**
 * What the review job is told about its memory row: where the row is and the command that checks the store against it. `appDir` is the
 * apps/chat folder the command runs from, through the release's `current` link.
 */
export const memoryCheckLine = (rowFile: string, slug: string, appDir = liveAppDir()): string =>
  `Your memory row is ${rowFile}: the entries the memory check expects your store to hold, in the words it matches, and the questions a fresh session of you must answer. ` +
  `After you change memory, run \`node ${join(appDir, "scripts/duties/memory-ideal.ts")} --agent ${slug}\` and settle each line it prints before you end.`;

export function areaReview(input: {
  agent: AgentRow; corrections: readonly Correction[]; memory: Record<string, MemoryEntry>; posts: readonly (Post & { room: string })[];
  folderTimes: readonly { path: string; mtimeMs: number }[]; now: number;
  /** The agent's threads besides its work and comm threads, its aliased jobs, as chat.sqlite's agents_aliases holds them. */
  aliases?: readonly string[];
  /** The agent's store read against its own memory row, when its folder is on this box. */
  memoryRow?: SelfCheck;
}): AreaReview {
  const { agent, now } = input;
  const day = new Date(now).toISOString().slice(0, 10);
  const memoryText = Object.entries(input.memory).map(([id, e]) => `${id} ${e.title ?? ""} ${e.content ?? ""}`).join("\n");
  const threads = [agent.workThread, ...Object.values(agent.comm ?? {}), ...input.aliases ?? []].filter((t): t is string => !!t);
  const made = agentCorrections(input.corrections, { name: agent.name, threads, ...(agent.takenOver ? { takenOver: agent.takenOver } : {}) });
  const unsaved = made.filter(c => !new RegExp(`\\b${c.id}\\b`).test(memoryText));
  const ownerPosts = input.posts.filter(p => p.author === "owner" && !p.testSend && typeof p.at === "number" && now - p.at <= DAY_MS &&
    (p.room === agent.room || (p.mentions ?? []).includes(agent.id)));
  const answers = new Map(ownerPosts.map(p => [`${p.room}/${p.id}`, answeredBy(p, input.posts, agent.id)]));
  const unanswered = ownerPosts.filter(p => !answers.get(`${p.room}/${p.id}`));
  const row = input.memoryRow;
  const offRow = row?.state === "checked" ? row.lines : row?.state === "row_error" ? [`Your memory row does not read, so the memory check counts your store as off it: ${row.error}. Fix the file so it reads.`] : [];
  const flagged: Flag[] = [
    {
      kind: "area_review", sig: `${agent.id}:${day}`,
      excerpt: `The daily review of ${agent.name}'s area: watch its dashboards and live product, find issues and act on them, clean up product and code, ` +
        `and self-improve: update its llm-wiki pages, agent files and memory, prune stale entries, and keep the owner's corrections and frustrations below from repeating. ${MEMORY_KEEP}` +
        (row?.state === "checked" ? ` ${memoryCheckLine(row.rowFile, agent.slug)}` : ""),
    },
    ...offRow.map((line): Flag => ({ kind: "memory_off_row", sig: `${agent.id}:row:${line.slice(0, 80)}`, excerpt: line })),
    ...unsaved.map((c): Flag => ({ kind: "correction_unsaved", sig: c.id, ...(c.at ? { at: Date.parse(c.at) } : {}), excerpt: `${c.id}: ${c.rule}`.slice(0, 400) })),
    ...ownerPosts.map((p): Flag => {
      const reply = answers.get(`${p.room}/${p.id}`);
      return {
        kind: "owner_post", at: p.at, sig: `${p.room}/${p.id}`, answeredBy: reply ?? null,
        excerpt: `${p.room} ${p.id} (${reply ? `answered by ${agent.name} in ${reply}` : "not answered"}): ${(p.text ?? "").replace(/\s+/g, " ").slice(0, 300)}`,
      };
    }),
  ];
  return {
    metrics: {
      corrections_unsaved: unsaved.length,
      corrections_read: made.length,
      owner_posts_24h: unanswered.length,
      owner_posts_answered_24h: ownerPosts.length - unanswered.length,
      wiki_pages_touched_24h: input.folderTimes.filter(f => now - f.mtimeMs <= DAY_MS && /\.(html|md)$/.test(f.path)).length,
      memory_changed_24h: Object.values(input.memory).filter(e => e.updated_at && now - Date.parse(e.updated_at) <= DAY_MS).length,
      ...(row && row.state !== "no_row" ? { memory_off_row: offRow.length } : {}),
    },
    flagged,
  };
}

/** Every file under the agent's folder except its jobs' session pages, with its change time. */
function folderTimes(dir: string): { path: string; mtimeMs: number }[] {
  if (!existsSync(dir)) return [];
  const out: { path: string; mtimeMs: number }[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "jobs" && entry.name !== "harness") walk(path); }
      else if (entry.isFile()) out.push({ path, mtimeMs: statSync(path).mtimeMs });
    }
  };
  walk(dir);
  return out;
}

/** What the review reads from the agent's folder: its memory store and file times, or the box that did not answer. */
export type FolderRead = { memory: Record<string, MemoryEntry>; folderTimes: { path: string; mtimeMs: number }[] } | { away: string };

/** The folder on this box: the store and every file's change time. */
export function localFolder(dir: string): FolderRead {
  const harness = join(dir, "harness/harness_state.json");
  const memory: Record<string, MemoryEntry> = existsSync(harness) ? ((JSON.parse(readFileSync(harness, "utf8")) as { entries?: { memory?: Record<string, MemoryEntry> } }).entries?.memory ?? {}) : {};
  // Memory entries live in memory.sqlite beside the file (pi-harness memory-store.ts); the file holds only ones an older writer left.
  for (const entry of listMemory(join(dir, "harness"))) memory[entry.id] = entry;
  return { memory, folderTimes: folderTimes(dir) };
}

interface FolderAnswer {
  brief?: { path: string; modifiedAt: number | null }; workingMemory?: { path: string; modifiedAt: number | null };
  memory?: { entries?: { id: string; kind: string; title?: string; content?: string; updatedAt?: string }[] };
}

/**
 * The folder of an agent on another box, through the chat server's GET /api/agents/:id/folder, which reads that box's files through its
 * relay (server/agent-folder.ts `AgentFolders`). 5180 designer's folder is on the Mac, so the 11-26 review read metal's empty
 * ~/.pi/agent/agents/5180-designer and found no memory. The route gives the brief's and working memory's change times only, so those two
 * stand in for the folder's pages. A box that does not answer is away.
 */
export async function remoteFolder(server: string, agent: { id: string; host?: string }, get: typeof fetch = fetch): Promise<FolderRead> {
  const away = { away: agent.host ?? "its box" };
  let answer: FolderAnswer;
  try {
    // A box that hangs must not hold the review: each read of it stops after 30 s, and the output then says the box is away.
    const res = await get(`${server}/api/agents/${encodeURIComponent(agent.id)}/folder`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return away;
    answer = await res.json() as FolderAnswer;
    // The folder carries only the newest memory page; the memory route reads the whole store.
    const all = await get(`${server}/api/agents/${encodeURIComponent(agent.id)}/memory?limit=1000000`, { signal: AbortSignal.timeout(30_000) });
    const page = all.ok ? (await all.json()) as { entries?: unknown } : {};
    if (Array.isArray(page.entries)) {
      answer.memory = { entries: [...(answer.memory?.entries ?? []).filter(entry => entry.kind !== "memory"), ...(page.entries as NonNullable<NonNullable<FolderAnswer["memory"]>["entries"]>)] };
    }
  } catch {
    return away;
  }
  const memory = Object.fromEntries((answer.memory?.entries ?? []).filter(entry => entry.kind === "memory")
    .map(entry => [entry.id, { title: entry.title, content: entry.content, ...entry.updatedAt ? { updated_at: entry.updatedAt } : {} }]));
  const folderTimes = [answer.brief, answer.workingMemory].flatMap(file => file?.modifiedAt ? [{ path: file.path, mtimeMs: file.modifiedAt }] : []);
  return { memory, folderTimes };
}

/**
 * The review's one light, its headline: the owner's corrections the agent's memory names nowhere. It is amber only when its folder was not
 * read. An agent the ledger holds no correction of (`corrections_read` 0) reads 0, since none of its corrections can be missing: from 11-29
 * (p463) to 12-04 that case read not measured, and product analytics bot, knowledge manager, enrichment researcher and contact finder
 * showed an amber light in every run with nothing for them to fix (p569). `corrections_read` stays in the metrics beside it.
 */
const unsavedLight = (metrics: Readonly<Record<string, number>>): Light => light("corrections not in memory", metrics.corrections_unsaved, "<=", 0);

/**
 * The review with its folder read: the measure, with its light and `n`, the memory entries and folder files it read. When the agent's box
 * is away, the output leaves the folder counts out, so the light is amber, n is 0 and a `host_away` item names the box. From 11-26 to 11-28
 * 5180 designer's runs wrote 999999 for corrections_unsaved while the Mac slept, and each one read as that many corrections unsaved.
 */
export function reviewOf(input: Omit<Parameters<typeof areaReview>[0], "memory" | "folderTimes"> & { folder: FolderRead }): AreaReview & { n: number; lights: Light[] } {
  const { folder, ...rest } = input;
  if ("away" in folder) {
    const posts = areaReview({ ...rest, memory: {}, folderTimes: [] });
    const { owner_posts_24h, owner_posts_answered_24h } = posts.metrics;
    return {
      lights: [unsavedLight({})],
      metrics: { owner_posts_24h: owner_posts_24h!, owner_posts_answered_24h: owner_posts_answered_24h! }, n: 0,
      flagged: [
        ...posts.flagged.filter(flag => flag.kind === "owner_post"),
        { kind: "host_away", host: folder.away, sig: `${rest.agent.id}:host_away`, excerpt: `${rest.agent.name}'s box ${folder.away} did not answer, so its folder and memory were not read` },
      ],
    };
  }
  const review = areaReview({ ...rest, memory: folder.memory, folderTimes: folder.folderTimes });
  return { lights: [unsavedLight(review.metrics)], ...review, n: Object.keys(folder.memory).length + folder.folderTimes.length };
}

/** What the checks of one role add to the review of the agent that holds it. */
export type OwnChecks = Readonly<Partial<Record<AgentRole, (agentId: string) => Promise<AreaReview & { lights?: Light[] }>>>>;
/**
 * The checks only the review of the agent that holds a role reads, by the role on its record (`roles`, set with PUT /api/agents/:id/roles).
 * An agent's home cannot pick it: on 11-29 four live agents (agent factory, API portal, fable auditor and a probe) had the home
 * /home/sieun/src/sieun-pi. An agent with no such role gets no key and no item from here. When no live agent holds a role of this table,
 * every review says so in an item and on stderr (`unheldRoles`), since its checks then run for nobody.
 */
export const OWN_CHECKS: OwnChecks = {
  // The platform agent owns apps/chat, whose web client's type check and Playwright specs no release runs, and pi-host, whose failed kernel
  // starts no number counted.
  platform: async agentId => {
    const web = webCheckReview(agentId, await runWebChecks());
    // The last day's spec run is read before the next one starts, so the light reads amber while the run the last review started still runs.
    const lastRun = readSpecRun();
    const specs = specRunReview(agentId, lastRun, startSpecRun(lastRun));
    const kernels = kernelStartReview(agentId, readKernelStarts());
    const tests = liveTestsReview(agentId);
    const emails = publicEmailReview(agentId, readPublicEmails());
    // Prime 429s on accounts the pool held as limited (p545): pi-pool's log is on this box, where the platform agent's review runs.
    const pool429s = pool429Review(agentId, await readPool429s());
    // Commands no repo rule judged because the auto-sns-agent guard did not load (p572), on this box and the Mac. Its light comes first of
    // this role's, so among lights of one colour the card keeps it.
    const unjudged = unjudgedReview(agentId, await readUnjudged());
    // The skills DB's ingest refuses an inventory that is no whole scan (server/skills-db.ts `SkillsScanRefused`), and only this shows it.
    const skillsScan = skillsScanReview(agentId, readRefusedScan());
    return {
      metrics: { ...web.metrics, ...specs.metrics, ...kernels.metrics, ...tests.metrics, ...emails.metrics, ...pool429s.metrics, ...unjudged.metrics, ...skillsScan.metrics },
      flagged: [...web.flagged, ...specs.flagged, ...kernels.flagged, ...tests.flagged, ...emails.flagged, ...pool429s.flagged, ...unjudged.flagged, ...skillsScan.flagged],
      lights: [...skillsScan.lights, ...unjudged.lights, ...specs.lights, ...tests.lights, ...emails.lights],
    };
  },
};

/** The inventory the skills DB last refused as no whole scan, from meta's `scanRefused` row in chat.sqlite; null when it took the last one. */
export type RefusedScan = { generatedAt: string | null; at: string; gaps: string[] };

export function readRefusedScan(db = join(process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"), "chat.sqlite")): RefusedScan | null | Error {
  try {
    const open = new DatabaseSync(db, { readOnly: true });
    try {
      const row = open.prepare("SELECT value FROM meta WHERE key = 'scanRefused'").get() as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as RefusedScan) : null;
    } finally {
      open.close();
    }
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * skills_scans_refused, for the platform agent only, with a light placed first among this role's: 1 while the skills DB's last ingest refused
 * the inventory as no whole scan, with one red skills_scan_refused item that names the file and its gaps. On 12-06 a test server's scan in a
 * job's environment read none of metal's Prime transcripts, and the DB took the file and dropped 18 skills' use. A DB that does not read
 * leaves the key out, so the light reads not measured, with one item that names the reason.
 */
export function skillsScanReview(agentId: string, refused: RefusedScan | null | Error): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  if (refused instanceof Error) {
    return { metrics: {}, lights: [light("skills scans refused", undefined, "<=", 0)], flagged: [{ kind: "source_error", sig: `${agentId}:skills_scan`, excerpt: `the skills DB's meta did not read: ${refused.message.slice(0, 200)}` }] };
  }
  const n = refused ? 1 : 0;
  const flagged: Flag[] = refused
    ? [{ kind: "skills_scan_refused", at: Date.parse(refused.at), sig: `${agentId}:skills_scan:${refused.generatedAt}`, excerpt: `The skills DB refused the scan of ${refused.generatedAt ?? "an unknown time"} at ${refused.at} and kept its last rows: ${refused.gaps.join("; ").slice(0, 600)}. Find what started that scan and run sw skills scan once it is fixed.` }]
    : [];
  return { metrics: { skills_scans_refused: n }, flagged, lights: [light("skills scans refused", n, "<=", 0)] };
}

/**
 * The whole review of one agent, as the script runs it: reads the agent and its rooms' posts from chat.sqlite, its folder on its own box
 * and the corrections ledger, then runs the agent's own checks (`OWN_CHECKS`). Importing the file runs nothing (`isMain`), so another
 * helper or a test can call this.
 */
export async function runAreaReview(options: { agent: string; db?: string; api?: boolean; agentsDir?: string; ledger?: string; ideal?: string; server?: string; box?: string; now?: number; ownChecks?: OwnChecks;
  /** The agent's jobs of the last 24 h by its name in the model call store; a test passes its own. */
  jobStarts?: (agentName: string, now: number) => Promise<JobStarts>;
  /** The model the agent's work thread runs, or undefined when unknown; a test passes its own. */
  agentModel?: (agentId: string) => Promise<string | undefined>;
  /** d13's leftover rows and the core pages that stand now; a test passes its own. */
  leftovers?: { rows: () => LeftoverRow[]; live: (server: string, since?: number) => Promise<LiveCore | undefined>; files?: () => LeftoverFile[]; fileStands?: (path: string) => boolean; parts?: () => LeftoverPart[];
    moved?: (server: string, rows: readonly LeftoverRow[], handedNow?: ReadonlySet<string>) => ReturnType<typeof movedOutReview> } }): Promise<AreaReview & { n: number; lights: Light[] }> {
  const now = options.now ?? Date.now();
  // A test agent's review, in its fence, reads the chat through its API and opens no chat.sqlite (area-input.ts).
  const api = options.api ?? process.env[AREA_READS_ENV] === "api";
  const server = (api ? process.env.PI_HOST_CHAT_URL : undefined) ?? options.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const { input, records } = api ? { input: await apiAreaInput(server, options.agent), records: undefined } : sqliteInput(options.db, options.agent, now);
  const { agent, aliases, posts } = input;
  // An agent on another box keeps its folder there; the chat server's box is APPS_CHAT_BOX or the hostname, as server/config.ts reads it.
  const box = options.box ?? process.env.APPS_CHAT_BOX ?? hostname();
  const agentsDir = options.agentsDir ?? join(homedir(), ".pi/agent/agents");
  const remote = !!agent.host && agent.host !== box;
  const folder = remote ? await remoteFolder(server, agent) : localFolder(join(agentsDir, agent.slug));
  // The row and the store of an agent on another box sit in its folder there, so only an agent on this box is read against its row.
  const memoryRow = remote ? undefined : selfCheck(agentsDir, agent.slug, publicValuesOf(options.ideal ?? DEFAULT_IDEAL()));
  const ledgerPath = options.ledger ?? join(homedir(), ".prime/agent/browser-chat/corrections.json");
  const corrections = existsSync(ledgerPath) ? ((JSON.parse(readFileSync(ledgerPath, "utf8")) as { corrections?: Correction[] }).corrections ?? []) : [];
  const folderReview = reviewOf({ agent, corrections, posts, folder, now, aliases, ...(memoryRow ? { memoryRow } : {}) });
  // A thread on the job default runs its jobs on that model whether they name one or not, so only another thread model gets the light.
  const threadModel = await (options.agentModel ?? (id => agentThreadModel(server, id)))(agent.id);
  const jobs = threadModel === jobDefaultModel() ? { lights: [], metrics: {}, flagged: [] } : fableJobsReview(agent.id, await (options.jobStarts ?? readJobStarts)(agent.name, now));
  const wiki = await wikiLeftovers(agent, server, options.leftovers);
  const flagged = folderReview.flagged.map(flag => flag.kind === "area_review" && wiki.tidyLines ? { ...flag, excerpt: flag.excerpt + wiki.tidyLines } : flag);
  const review = { ...folderReview, lights: [...folderReview.lights, ...jobs.lights], metrics: { ...folderReview.metrics, ...jobs.metrics, ...wiki.metrics },
    flagged: [...flagged, ...wiki.flagged, ...jobs.flagged] };
  const checks = options.ownChecks ?? OWN_CHECKS;
  // Which roles no live agent holds reads every agent's record, which a review through the API does not see.
  let out = { ...review, flagged: [...review.flagged, ...records ? unheldRoles(agent.id, records, checks) : []] };
  for (const role of agent.roles ?? []) {
    const own = await checks[role]?.(agent.id);
    if (own) out = { ...out, lights: [...out.lights, ...own.lights ?? []], metrics: { ...out.metrics, ...own.metrics }, flagged: [...out.flagged, ...own.flagged] };
  }
  return { ...out, lights: cardLights(out.lights) };
}

/**
 * The agent's part of d13's leftover rows (wiki-leftovers.ts `leftoverReview`). The wiki's page list is read only for an agent with a row,
 * and its changes feed for every agent (`movedOutReview`). A rows file that does not parse leaves the count out, with one item that names the error.
 */
async function wikiLeftovers(agent: { id: string; slug: string }, server: string,
  source: { rows: () => LeftoverRow[]; live: (at: string, since?: number) => Promise<LiveCore | undefined>; files?: () => LeftoverFile[]; fileStands?: (path: string) => boolean; parts?: () => LeftoverPart[];
    moved?: (at: string, rows: readonly LeftoverRow[], handedNow?: ReadonlySet<string>) => ReturnType<typeof movedOutReview> } =
    { rows: () => readLeftovers(), live: (at: string, since?: number) => livePaths(at, fetch, since), files: () => readLeftoverFiles(), fileStands: fileOnDisk(), parts: () => readLeftoverParts(),
      moved: (at, all, handedNow) => movedOutReview(agent, at, all, Date.now(), { lastRuns: lastRunsFromEnv(), handedNow, read: file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } } }) }):
  Promise<ReturnType<typeof leftoverReview>> {
  let all: LeftoverRow[];
  let rows: LeftoverRow[];
  let files: LeftoverFile[];
  let parts: LeftoverPart[];
  try {
    all = source.rows();
    rows = all.filter(row => movedBy(row, agent));
    files = source.files?.() ?? [];
    parts = (source.parts?.() ?? []).filter(part => [agent.slug, agent.id].includes(part.mover ?? ""));
  } catch (error) {
    return { metrics: {}, tidyLines: "", flagged: [{ kind: "source_error", sig: `${agent.id}:wiki_leftovers`, excerpt: `agent factory's wiki leftover rows did not read: ${String(error).slice(0, 200)}` }] };
  }
  // Page change times reach back to the oldest read or told time among the agent's rows, so an edit after the read counts even when it left
  // the page's front matter `updated` as it was (wiki-leftovers.ts `revisedSince`).
  const times = [...rows, ...parts].flatMap(one => [one.read_at, "told_at" in one ? one.told_at : null]).map(at => (at ? Date.parse(at) : NaN)).filter(Number.isFinite);
  const since = times.length ? Math.min(...times) : undefined;
  const review = leftoverReview(agent, rows, rows.length || parts.length ? await source.live(server, since) : undefined, files, source.fileStands, parts);
  // A moved file's writer comes from d13's file row too: on 12-06 the first revision knowledge manager's review read for a moved svg was
  // its own move. A page this run hands as a wiki_leftover already ends with the cause step, so the moved items leave it out.
  const handedNow = new Set(review.flagged.filter(flag => flag.kind === "wiki_leftover").map(flag => flag.sig.slice(flag.sig.indexOf(":leftover:") + ":leftover:".length)));
  const fileRows = files.map((file): LeftoverRow => ({ path: file.path, writer: file.writer ?? "unknown", ...file.mover ? { mover: file.mover } : {} }));
  const moved = await source.moved?.(server, [...all, ...fileRows], handedNow) ?? { metrics: {}, flagged: [] };
  return { ...review, metrics: { ...review.metrics, ...moved.metrics }, flagged: [...review.flagged, ...moved.flagged] };
}

/** The agent's input and every agent's record from chat.sqlite, opened read-only and closed in the same call. */
function sqliteInput(db: string | undefined, agentId: string, now: number): { input: AreaInput; records: RoleAgent[] } {
  const dbPath = db ?? join(process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"), "chat.sqlite");
  const open = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const body = <T>(row: unknown): T => JSON.parse((row as { body: string }).body) as T;
    const aliasTable = open.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents_aliases'").get();
    const read = open.prepare("SELECT body FROM posts WHERE room = ? ORDER BY ord DESC LIMIT ?");
    const input = areaInput({
      agent: id => { const row = open.prepare("SELECT body FROM agents_agents WHERE id = ?").get(id); return row ? body<AgentRow>(row) : undefined; },
      aliases: id => aliasTable ? (open.prepare("SELECT thread FROM agents_aliases WHERE agent = ?").all(id) as { thread: string }[]).map(row => row.thread) : [],
      posts: (room, limit) => read.all(room, limit).map(row => body<Post>(row)),
    }, agentId, now);
    if (!input) throw new Error(`no agent ${agentId} in ${dbPath}`);
    return { input, records: open.prepare("SELECT body FROM agents_agents").all().map(row => body<RoleAgent>(row)) };
  } finally {
    open.close();
  }
}

/** How many lights a duty card shows after its headline (owner rules c133, c75: one headline and at most 3 supporting lights). */
export const SUPPORTING_LIGHTS = 3;
const COLOR_RANK: Readonly<Record<Light["color"], number>> = { red: 0, amber: 1, green: 2 };

/**
 * The card's lights: the headline first, then the SUPPORTING_LIGHTS worst of the rest, red before amber before green and in their order
 * within a colour. Every number a dropped light showed stays in the review's metrics and flagged items. On 12-03 agent factory's card
 * showed 5 lights.
 */
export function cardLights(lights: readonly Light[]): Light[] {
  const [headline, ...rest] = lights;
  if (!headline) return [];
  const worst = rest.map((one, at) => ({ one, at })).sort((a, b) => COLOR_RANK[a.one.color] - COLOR_RANK[b.one.color] || a.at - b.at);
  return [headline, ...worst.slice(0, SUPPORTING_LIGHTS).map(({ one }) => one)];
}

/**
 * One item per role of `checks` that no live agent's record holds, each also written to stderr, since that role's checks then run in no
 * agent's review. The item says the owner sets the role, so a review job does not take it for its own agent.
 */
export function unheldRoles(agentId: string, records: readonly RoleAgent[], checks: OwnChecks): Flag[] {
  return (Object.keys(checks) as AgentRole[]).filter(role => !holders(records, role).length).map(role => {
    const excerpt = `no live agent holds the ${role} role, so no Area review runs its checks; the owner sets it with PUT /api/agents/:id/roles, and a review job does not set it on its own agent`;
    process.stderr.write(`area-review: ${excerpt}\n`);
    return { kind: "source_error", sig: `${agentId}:role_unheld:${role}`, excerpt };
  });
}

// The chat server runs this through the current symlink, and node resolves the main module to the release folder, so `isMain` compares real
// paths: on 11-26 every agent's first Area review run wrote nothing and failed with "no valid JSON in OUTPUT_FILE".
if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    agent: { type: "string" }, db: { type: "string" }, api: { type: "boolean" }, "agents-dir": { type: "string" }, ledger: { type: "string" }, ideal: { type: "string" }, server: { type: "string" }, box: { type: "string" },
  } });
  if (!values.agent) throw new Error("--agent <agent id> names the agent whose area this reviews");
  const result = await runAreaReview({ agent: values.agent, db: values.db, ...values.api ? { api: true } : {}, agentsDir: values["agents-dir"], ledger: values.ledger, ideal: values.ideal, server: values.server, box: values.box });
  const json = JSON.stringify(result, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
