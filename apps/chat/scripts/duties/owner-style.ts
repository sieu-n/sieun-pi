/**
 * Duty helper: owner style reaches every agent (owner's words, #sw-factory-build, 11-20: p97 "이런거 말할떄는 가장 흥미로운거 하나는 제대로
 * 설명해야지^^", then p107 under it "at a meta level will these messages be conveyed to you and be fixed ?").
 * A correction of how agents write or behave holds for every agent, so it must reach the shared text every agent loads: the sw-factory skill
 * (skills/sw-factory/SKILL.md with its references/*.md) and the comm role text pi-host renders (packages/pi-host/src/durable/agent-profile.ts). One agent's memory
 * reaches only that agent. `~/work/owner-style/notes.json` lists each style note with the owner's words, the posts it came from, the words
 * the shared text must hold and the blind check that shows a fresh agent follows it; `not_style` lists owner posts that looked like style
 * feedback and are not.
 *
 * Metrics:
 *   style_posts_not_shared, the headline: his style posts of the last day that the shared text does not hold yet. It counts the listed
 *     notes of the last day whose words neither the live skill nor the live role text holds, and the candidate posts of the last day that
 *     neither list names (`unsorted_candidates`). It is a count, since a share of the last day's notes read 100% on a day with no note.
 *   blind_follow_pct: of the notes of the last 7 days with a blind set, the share whose blind run passes; each run is a fresh `test: true`
 *     agent in a fresh channel (apps/chat/scripts/blind-replies.mjs --set <set> --no-reaction), archived after. An ask that got no post and
 *     no reaction before its wait ran out got no model answer (`unanswered`), so it is not measured: a note passes when every answered ask
 *     of its set passes, a note whose set got no answer at all is left out of the share, `blind_notes_unmeasured` and
 *     `blind_asks_unmeasured` count what was left out, and when no set got an answer the metric keeps the value of the newest run in
 *     LAST_RUNS_FILE that measured one (`blind_carried_at`). An answered ask that breaks a rule still fails its note. A set whose runner
 *     broke (a missing module, a spawn error, no summary) measured no reply either: its notes are left out of the share the same way,
 *     `blind_notes_errored` counts them and a `blind_error` item names the error. A check that reads wording by a word list can fail a
 *     right reply, so blind-replies.mjs sends each such fail to a reader (natural-checks.mjs `confirmFails`) and the fail counts only when
 *     the reader says the reply breaks the rule. `blind_checks_cleared` counts the fails the reader passed, and a `blind_cleared` item per
 *     set quotes each one, so what the reader let through is read by a person and never hidden in the share.
 *   notes_not_shared: the listed notes the shared text does not hold, of `notes_all`, so a later edit that drops one shows.
 *   unsorted_candidates: owner posts of the last day in real rooms that read like style feedback and that neither list names.
 *
 * The notes of his p75 (#sw-factory-build, 11-20: "시작하면서 눈까리 붙였으면 끝났을 떄 떼야지 / 체크도 남발하지 마 제발 the final outcome should
 * ALWAYS act like a Slack thread") use the set "reactions", which runs blind-reactions.mjs: in a channel and a DM, 👀 goes on while the work
 * runs and comes off at its end, no ✅ is left, and each reply sits in its post's thread. Each room is one ask line. The set is daily, so it
 * reruns every day as a standing check rather than only in its note's first 7 days.
 *
 * The output's `n` is the count of style notes the run checked against the shared text: every listed note plus each unsorted candidate.
 *
 * A candidate is an owner post in a room that is not a test or archived room, whose text matches STYLE_WORDS. A note's `match` words use
 * agent-memory.ts `holds`: all of them, each form "a|b" taking either.
 *
 * The blind sets run one at a time, each ask waiting up to 20 min for a reply: on 11-23 four answered sets took 16 min in all and the
 * natural set 28 min, and on 11-26 the promise set's one research ask took 60 min of a 120 min run.
 * The duty's definition is owner-style.duty.json beside this file: its name, text and helper line. From apps/chat, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/owner-style.duty.json)}" http://127.0.0.1:5184/api/agents/ag_agent-factory/duties
 * A run on the live rooms adds one light from ask-reads.ts beside this file (`readsLight`): his asks of the last day whose answering sessions
 * made every read their kind names, of the asks checked (c260). `--no-reads` leaves it out.
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/owner-style.ts [--no-blind] [--no-reads] [--notes <file>] [--skill <file>] [--profile <file>]
 *   [--data-dir <dir>] [--server http://127.0.0.1:5184] [--runs <dir>]
 * Defaults: ~/work/owner-style/notes.json, ~/.prime/agent/skills/sw-factory/SKILL.md (what agents load, read with its references/*.md), the live pi-host release's
 * agent-profile.ts, APPS_CHAT_DATA_DIR else ~/.pi/agent/chat, APPS_CHAT_URL else http://127.0.0.1:5184, ~/work/owner-style/runs.
 */
import { spawn } from "node:child_process";
import { isMain } from "./main-module.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { lastMeasured } from "./agent-memory.ts";
import { READS_LABEL, SCREEN_KIND, type ScreenRow } from "./ask-reads.ts";
import { carriedLight, light } from "./light.ts";
import { holds } from "./memory-ideal.ts";
import { roleHolder, type RoleAgent } from "./role-holder.ts";
import { AgentStore } from "../../server/agent-store.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";

const DAY_MS = 86_400_000;
/** How far back a note's blind check reruns each day; 7 days of notes was 4 sets on 11-20. */
const BLIND_DAYS = 7;

export interface Note {
  id: string;
  /** The owner's posts it came from, as `<room>/<post>`. */
  posts: string[];
  at: string;
  words: string;
  rule: string;
  /** Words the skill holds for it, and words the rendered role text holds for it. */
  skill?: string[];
  role?: string[];
  /**
   * The blind set that checks it, or the reason it has none. The set "reactions" runs blind-reactions.mjs, every other set blind-replies.mjs.
   * A `daily` set reruns every day, not only in the note's first 7 days, for a standing ask such as his p75 on reactions.
   */
  blind?: { set: string; daily?: boolean } | { none: string };
  /** The job that owns its text, when another job does. */
  owner?: string;
}
export interface NotesFile { notes: Note[]; not_style?: { post: string; why: string }[] }
export interface Post { room: string; id: string; at: number; text: string }

/**
 * Words of the owner's posts that correct how agents write, from his 11-20 posts in #sw-factory-build (p62, p75, p97, p101, p104, p106) and
 * #dev-search-general (p14). It finds candidates for a person to sort, so it errs toward too many.
 */
export const STYLE_WORDS = new RegExp([
  "답변", "말할\\s*[때떄]", "설명(해|하)", "대답", "이런거", "슬롭", "\\bslop", "\\bshape\\b", "\\bformat", "\\btone\\b", "\\bbullet", "check ?mark", "체크",
  "\\bemoji", "이모지", "눈까리", "\\btable\\b", "\\bheadings?\\b", "\\bbold\\b", "\\bverbose\\b", "too long", "too short", "\\bwordy\\b",
  "like (a )?slack", "is slack", "not chat", "when (you )?(reply|answer|list|explain|post)", "response",
].join("|"), "i");

/** The owner's posts in real rooms since `since`: rooms that are not test or archived. */
export function ownerPosts(dataDir: string, since: number): Post[] {
  const store = new AgentStore(dataDir);
  const posts: Post[] = [];
  for (const room of store.rooms.rooms) {
    if (room.test || room.archived) continue;
    for (const post of store.postsOf(room.id)) {
      if (post.author !== "owner" || (post.at ?? 0) < since || post.deletedAt !== undefined) continue;
      posts.push({ room: room.id, id: post.id, at: post.at, text: post.text ?? "" });
    }
  }
  return posts;
}

/** The skill's text as agents load it: its SKILL.md and each references/*.md beside it, where the rules on how agents write are kept. */
export function skillText(skillFile: string): string {
  const refs = join(dirname(skillFile), "references");
  const files = existsSync(refs) ? readdirSync(refs).filter(name => name.endsWith(".md")).sort().map(name => join(refs, name)) : [];
  return [skillFile, ...files].map(file => readFileSync(file, "utf8")).join("\n");
}

/** Whether the shared text holds a note: the skill holds its skill words, or the role text its role words. */
export function shared(note: Note, skill: string, role: string): { skill: boolean; role: boolean } {
  return { skill: !!note.skill?.length && holds(skill, note.skill), role: !!note.role?.length && holds(role, note.role) };
}

/**
 * The role text every comm and work thread gets from the live pi-host release, for an ordinary agent and for `platform`, the agent whose
 * record holds the platform role (GET /api/agents `roles`, read by `platformOf`), in a DM and a channel.
 */
export async function roleText(profile: string, platform: Platform): Promise<string> {
  type Text<R> = (ref: R, platform: Platform) => string;
  const mod = await import(profile) as { commInstructions: Text<{ agent: string; room: string; work: string }>; workInstructions: Text<{ agent: string; comm: string }> };
  return [
    mod.commInstructions({ agent: "ag_style-check", room: "dm_style-check", work: "w" }, platform),
    mod.commInstructions({ agent: "ag_style-check", room: "ch_1a2b3c4d", work: "w" }, platform),
    mod.commInstructions({ agent: platform.id, room: "ch_1a2b3c4d", work: "w" }, platform),
    mod.workInstructions({ agent: platform.id, comm: "c" }, platform),
  ].join("\n");
}

export interface Platform { id: string; name: string }
/** The agent the chat server's GET /api/agents gives the platform role, by its id and name, or the error line that says why none is known. */
export async function platformOf(server: string): Promise<Platform> {
  const response = await fetch(new URL("/api/agents", server));
  if (!response.ok) throw new Error(`GET ${server}/api/agents answered ${response.status}, so the platform agent is not known`);
  const { id, name } = roleHolder(await response.json() as RoleAgent[], "platform");
  return { id, name };
}

const pct = (part: number, whole: number): number => (whole ? Math.round((1000 * part) / whole) / 10 : 100);

/**
 * The duty's lights from its metrics: his style posts of the last day the shared text does not hold yet (the headline), the share of
 * blind sets a fresh agent passes, and the listed notes the text no longer holds, amber when `notes`, the notes listed, is 0. The blind
 * light is amber when no set was measured: with the share an earlier run read (`blind_carried_at`), else as not measured.
 */
export function styleLights(metrics: Readonly<Record<string, number>>, notes: number): Light[] {
  const blind = light("blind replies follow his style notes", metrics.blind_follow_pct, ">=", 100, "%");
  return [
    light("his style posts of the last day not in the shared text", metrics.style_posts_not_shared, "<=", 0),
    metrics.blind_carried_at === undefined ? blind : carriedLight(blind, metrics.blind_carried_at),
    light("listed style notes the shared text lost", metrics.notes_not_shared, "<=", 0, "", notes),
  ];
}

/** One ask of a blind-replies.mjs --out file. */
export interface AskLine { ask?: string; expect?: string; replies?: string[]; pass?: boolean; unanswered?: boolean; unmeasured?: boolean; unread?: string[]; read?: { check: string; by: string; verdict?: string; says?: string; unread?: boolean }[] }
/**
 * Whether a blind ask got no model answer before its wait ran out, which is no reply that breaks a rule: on 11-23 at 06:45 KST four sets
 * ended with no reply after about 1,200 s an ask while 3 of 42 accounts took new work and up to 82 sessions waited, and the run stored
 * 5 of 10 notes as not followed. A file from before the `unanswered` field shows it as an ask that wanted a reply and has none.
 */
export const unansweredAsk = (line: AskLine): boolean => line.unanswered ?? (line.expect !== "reaction" && !line.replies?.length);
/**
 * The asks answered and passed over the asks that got an answer, the number that got none, and the number whose only fails are checks
 * the reader could not read (`unmeasured: true`, blind-replies.mjs), which count on neither side.
 */
export function askCount(lines: readonly AskLine[]): { of: number; passed: number; unmeasured: number; unread: number } {
  const answered = lines.filter(line => !unansweredAsk(line));
  const measured = answered.filter(line => !line.unmeasured);
  return { of: measured.length, passed: measured.filter(line => line.pass).length, unmeasured: lines.length - answered.length, unread: answered.length - measured.length };
}
/** The ask lines of a --out file; its last line is the run's summary, which names no ask. */
export function askLines(text: string): AskLine[] {
  return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as AskLine).filter(line => line.ask !== undefined);
}

/**
 * The word-list fails of a set's asks that the reader passed, one line each with the check, the ask and the reader's last line. From 11-20
 * to 11-29 a word list failed a right reply in 9 of 49 stored failed asks, and d4 read red for it on 11-26 and 11-29; the fail no longer
 * counts, and this is where it still shows.
 */
export function clearedChecks(lines: readonly AskLine[]): string[] {
  return lines.flatMap(line => (line.read ?? []).filter(item => item.verdict === "follows")
    .map(item => `"${item.check}" on "${(line.ask ?? "").replace(/\s+/g, " ").slice(0, 50)}": ${(item.says ?? "").slice(0, 120)}`));
}

/** One note's blind run as a run's detail file stores it under `blind`; a row from before `unmeasured` holds only its --out file's counts. */
export interface BlindRow { note?: string; set?: string; out?: string; passed?: number; of?: number; unmeasured?: number; unread?: number; cleared?: number; error?: string }
/**
 * The notes whose set got an answer and the ones that pass, the notes whose set got none, the notes whose runner broke, and the asks
 * left unmeasured over each set once. A note passes when every answered ask of its set passes. A run that broke read no reply, so its
 * notes are not measured and never failed: on 11-23 at 16:40 KST a chat release pruned the release folder a measure ran from, the natural
 * set ended MODULE_NOT_FOUND, and its 5 notes read as not followed, 4 of 10. `asks` reads a row's --out file, which recounts a row from
 * before the `unmeasured` field.
 */
export function blindCount(rows: readonly BlindRow[], asks: (out: string) => AskLine[] | undefined = () => undefined): { measured: number; passed: number; unmeasured: number; errored: number; asksUnmeasured: number } {
  const count = { measured: 0, passed: 0, unmeasured: 0, errored: 0, asksUnmeasured: 0 };
  const sets = new Set<string>();
  for (const row of rows) {
    if (row.error) {
      count.errored++;
      continue;
    }
    const lines = row.unmeasured === undefined && row.out ? asks(row.out) : undefined;
    const { of = 0, passed = 0, unmeasured = 0, unread = 0 } = lines ? askCount(lines) : row;
    const key = row.out ?? row.set ?? row.note ?? "";
    if (!sets.has(key)) count.asksUnmeasured += unmeasured + unread;
    sets.add(key);
    if (!of && (unmeasured || unread)) count.unmeasured++;
    else {
      count.measured++;
      if (of > 0 && passed === of) count.passed++;
    }
  }
  return count;
}

/** The line of a broken run's stderr that names the error, such as "Error: Cannot find module ...", or its last line. */
export function errorLine(stderr: string): string {
  const lines = stderr.split("\n").map(line => line.trim()).filter(Boolean);
  return (lines.find(line => /^\w*Error\b/.test(line)) ?? lines.find(line => /\bcode: '/.test(line)) ?? lines.at(-1) ?? "").slice(0, 240);
}

/** The blind set that runs blind-reactions.mjs, whose --out file holds one ask line per room. */
export const REACTIONS_SET = "reactions";

/** The script and args of one blind run of `set`. */
export function blindCommand(scripts: string, set: string, out: string, server: string): string[] {
  return set === REACTIONS_SET
    ? [join(scripts, "blind-reactions.mjs"), "--out", out, "--server", server]
    : [join(scripts, "blind-replies.mjs"), "--set", set, "--no-reaction", "--out", out, "--server", server];
}

/**
 * The headline light of `ask-reads.ts` beside this file: his asks of the last day whose answering sessions made every read their kind
 * names (owner's words, #1128-api-portal-v2-dev p67, 11-30, c260: "HAVE A CLEAR DEFININTION OF WHICH SKILLS, WHICH TOOL CALLS (like history
 * read) should be read for each query, and check whether that actually happens."). The helper runs as its own process and keeps its
 * tables per kind, agent and read in its own run file. An ask of an unsure kind is left out of the share, and a run that wrote no light
 * reads as not measured, with the reason.
 */
export function readsLight(scripts: string, out: string, server: string): Promise<{ light: Light; words: string; missing: number; screen: ScreenRow[] }> {
  return new Promise(done => {
    const none = (why: string): void => done({ light: light(READS_LABEL, undefined, ">=", 100, "%"), words: `his asks' reads were not measured: ${why}`, missing: 0, screen: [] });
    const child = spawn(process.execPath, ["--import", "tsx", join(scripts, "duties/ask-reads.ts"), "--server", server], { env: { ...process.env, OUTPUT_FILE: out }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", chunk => { err = (err + String(chunk)).slice(-4000); });
    child.on("error", error => none(`the helper did not start: ${error.message}`.slice(0, 240)));
    child.on("close", () => {
      if (!existsSync(out)) return none(errorLine(err) || "ask-reads.ts wrote no output");
      const { lights, metrics, flagged = [] } = JSON.parse(readFileSync(out, "utf8")) as { lights: Light[]; metrics: Record<string, number>; flagged?: ScreenRow[] };
      const checked = metrics.asks_checked ?? 0;
      const missing = metrics.asks_missing_reads ?? 0;
      const jobs = metrics.screen_jobs;
      const screenWords = jobs === undefined ? "jobs that wrote a screen file not measured" : `${metrics.screen_jobs_reads_missing ?? 0} of ${jobs} jobs that wrote a screen file had a read missing or not shown before the first write, with ${metrics.screen_jobs_left_out ?? 0} left out that wrote only server or test files or ran in a root job no thread of the agent started`;
      done({ light: lights[0]!, missing, screen: flagged.filter(row => row.kind === SCREEN_KIND), words: `${checked - missing} of ${checked} asks of the last day got every read their kind names, with ${metrics.asks_unsure ?? 0} of an unsure kind and ${metrics.asks_unmeasured ?? 0} not measured left out; ${screenWords}` });
    });
  });
}

/** Whether a note's blind set reruns in a run at `now`: a daily set always, any other in the note's first 7 days. */
export function blindDueAt(note: Note, now: number): boolean {
  return !!note.blind && "set" in note.blind && (!!note.blind.daily || Date.parse(note.at) >= now - BLIND_DAYS * DAY_MS);
}

/** One blind run of a set; answers the count of its ask lines, or an error when the run wrote none. */
function blindRun(scripts: string, set: string, out: string, server: string): Promise<{ pass: boolean; passed?: number; of?: number; unmeasured?: number; unread?: number; cleared?: string[]; room?: string; agent?: string; error?: string }> {
  return new Promise(done => {
    const child = spawn(process.execPath, blindCommand(scripts, set, out, server), { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", chunk => { err = (err + String(chunk)).slice(-4000); });
    child.on("error", error => done({ pass: false, error: `the runner did not start: ${error.message}`.slice(0, 240) }));
    child.on("close", () => {
      const text = existsSync(out) ? readFileSync(out, "utf8") : "";
      const last = text.trim().split("\n").at(-1);
      const summary = last ? JSON.parse(last) as { room?: string; agent?: string; ask?: string } : undefined;
      if (!summary || summary.ask !== undefined) return done({ pass: false, error: errorLine(err) || "the run wrote no summary" });
      const lines = askLines(text);
      const count = askCount(lines);
      done({ pass: count.of > 0 && count.passed === count.of, ...count, cleared: clearedChecks(lines), room: summary.room, agent: summary.agent });
    });
  });
}

/** Archives a blind run's test agent through its thread, so the daily runs leave no open agent. */
async function archiveAgent(server: string, id: string): Promise<void> {
  const agents = await fetch(`${server}/api/agents?test=1`).then(r => r.json()) as { id: string; thread: string }[];
  const thread = agents.find(agent => agent.id === id)?.thread;
  if (thread) await fetch(`${server}/api/c/${thread}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ archived: true }) });
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    notes: { type: "string" }, skill: { type: "string" }, profile: { type: "string" }, "data-dir": { type: "string" }, server: { type: "string" },
    runs: { type: "string" }, "no-blind": { type: "boolean" }, "no-reads": { type: "boolean" },
  } });
  const notesFile = resolve(values.notes ?? join(homedir(), "work/owner-style/notes.json"));
  const skillFile = resolve(values.skill ?? join(homedir(), ".prime/agent/skills/sw-factory/SKILL.md"));
  const profile = resolve(values.profile ?? join(homedir(), ".local/share/pi-host/current/packages/pi-host/src/durable/agent-profile.ts"));
  const dataDir = resolve(values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"));
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const now = Date.now();
  /** To the second plus the pid, since the duty's run and a hand run started in one minute on 11-20 wrote into one folder. */
  const stamp = `${new Date(now).toISOString().slice(0, 19).replace(/[-T:]/g, "")}-${process.pid}`;
  const runs = resolve(values.runs ?? join(homedir(), "work/owner-style/runs"), stamp);

  const file = JSON.parse(readFileSync(notesFile, "utf8")) as NotesFile;
  const skill = skillText(skillFile);
  const role = await roleText(profile, await platformOf(server));
  const flagged: { kind: string; excerpt: string; sig: string; color?: string; light?: string; file?: string }[] = [];

  const named = new Set([...file.notes.flatMap(note => note.posts), ...(file.not_style ?? []).map(item => item.post)]);
  const candidates = ownerPosts(dataDir, now - DAY_MS).filter(post => STYLE_WORDS.test(post.text));
  const unsorted = candidates.filter(post => !named.has(`${post.room}/${post.id}`));
  for (const post of unsorted) {
    flagged.push({ kind: "unsorted_candidate", excerpt: `${post.room}/${post.id} ${new Date(post.at).toISOString().slice(5, 16)}: ${post.text.replace(/\s+/g, " ").slice(0, 200)}`, sig: `cand:${post.room}/${post.id}` });
  }

  const rows = file.notes.map(note => ({ note, held: shared(note, skill, role), recent: Date.parse(note.at) >= now - DAY_MS }));
  for (const { note, held } of rows) {
    if (held.skill || held.role) continue;
    flagged.push({ kind: "not_shared", excerpt: `${note.id} (${note.posts.join(", ")}${note.owner ? `, text owned by ${note.owner}` : ""}): ${note.rule.slice(0, 160)}`, sig: `shared:${note.id}` });
  }
  const recent = rows.filter(row => row.recent);
  const recentShared = recent.filter(row => row.held.skill || row.held.role).length;

  const blindRows: BlindRow[] = [];
  const blindDue = file.notes.filter(note => blindDueAt(note, now));
  if (!values["no-blind"] && blindDue.length) {
    mkdirSync(runs, { recursive: true });
    const scripts = join(dirname(fileURLToPath(import.meta.url)), "..");
    // One run per set, one set at a time: on 11-22 the 8 notes' runs started together beside 4 hand runs, about 24 test sessions joined a
    // pool queue of 57, and no test agent got a turn for 3.6 h, so every run failed with no reply.
    const results = new Map<string, Awaited<ReturnType<typeof blindRun>> & { out: string }>();
    for (const note of blindDue) {
      const set = (note.blind as { set: string }).set;
      if (!results.has(set)) {
        const out = join(runs, `${set}.jsonl`);
        const result = await blindRun(scripts, set, out, server);
        if (result.agent) await archiveAgent(server, result.agent).catch(() => undefined);
        results.set(set, { ...result, out });
        if (result.cleared?.length) flagged.push({ kind: "blind_cleared", excerpt: `--set ${set}: the reader passed ${result.cleared.length} word-list fail${result.cleared.length === 1 ? "" : "s"}, which count as no miss; read each against his words: ${result.cleared.join("; ")}; ${out}`, sig: `blindread:${set}` });
      }
      const { out, cleared, ...result } = results.get(set)!;
      blindRows.push({ note: note.id, set, out, ...result, ...(cleared?.length ? { cleared: cleared.length } : {}) });
      const none = [
        result.unmeasured ? `${result.unmeasured} ask${result.unmeasured === 1 ? "" : "s"} got no model answer in time` : "",
        result.unread ? `${result.unread} ask${result.unread === 1 ? "" : "s"} failed only checks the reader could not read` : "",
      ].filter(Boolean).join(" and ");
      const leftAsks = (result.unmeasured ?? 0) + (result.unread ?? 0);
      const noneWords = none ? `${none}, which ${leftAsks === 1 ? "is" : "are"} not measured` : "";
      if (result.error) flagged.push({ kind: "blind_error", excerpt: `${note.id} --set ${set}: the runner broke, so the note is not measured: ${result.error}; fix the runner and run the set again; ${out}`, sig: `blinderr:${note.id}` });
      else if (!result.of && leftAsks) flagged.push({ kind: "blind_unmeasured", excerpt: `${note.id} --set ${set}: ${noneWords}; run the set again when a test agent answers within minutes; ${out}`, sig: `blindnone:${note.id}` });
      else if (!result.pass) flagged.push({ kind: "blind_failed", excerpt: `${note.id} --set ${set}: ${result.passed} of ${result.of} asks pass${none ? `, and ${noneWords}` : ""}; replies in ${out}`, sig: `blind:${note.id}` });
      else if (none) flagged.push({ kind: "blind_unmeasured", excerpt: `${note.id} --set ${set}: ${result.passed} of ${result.of} asks pass, and ${noneWords}; ${out}`, sig: `blindnone:${note.id}` });
    }
  }
  const outAsks = (out: string): AskLine[] | undefined => {
    try { return askLines(readFileSync(out, "utf8")); } catch { return undefined; }
  };
  const blind = blindCount(blindRows);
  const left = blind.unmeasured + blind.errored;
  const lastRuns = !blind.measured && left && process.env.LAST_RUNS_FILE && existsSync(process.env.LAST_RUNS_FILE)
    ? JSON.parse(readFileSync(process.env.LAST_RUNS_FILE, "utf8") || "[]") as { at: number; detail?: string }[] : [];
  const carried = lastMeasured(lastRuns, file => JSON.parse(readFileSync(file, "utf8")), detail => {
    const count = blindCount((detail as { blind?: BlindRow[] } | null)?.blind ?? [], outAsks);
    return { part: count.passed, whole: count.measured };
  });

  const sharedAll = rows.filter(row => row.held.skill || row.held.role).length;
  const metrics: Record<string, number> = {
    style_posts_not_shared: recent.length - recentShared + unsorted.length,
    notes_not_shared: rows.length - sharedAll,
    unsorted_candidates: unsorted.length,
    notes_last_day: recent.length,
    notes_all: rows.length,
    candidates_last_day: candidates.length,
  };
  if (!values["no-blind"]) {
    if (blind.measured) metrics.blind_follow_pct = pct(blind.passed, blind.measured);
    else if (carried) {
      metrics.blind_follow_pct = carried.pct;
      metrics.blind_carried_at = carried.at;
    }
    metrics.blind_runs = blindDue.length;
    metrics.blind_notes_unmeasured = blind.unmeasured;
    metrics.blind_notes_errored = blind.errored;
    metrics.blind_asks_unmeasured = blind.asksUnmeasured;
    metrics.blind_checks_cleared = [...new Map(blindRows.map(row => [row.set, row.cleared ?? 0])).values()].reduce((sum, n) => sum + n, 0);
  }
  const notes = (n: number): string => `${n} note${n === 1 ? "" : "s"}`;
  const leftWords = [blind.unmeasured ? `the sets of ${notes(blind.unmeasured)} got no answer in time from the test agent or the reader` : "", blind.errored ? `the runner broke for ${notes(blind.errored)}` : ""].filter(Boolean).join(" and ");
  const blindWords = blind.measured || !left
    ? `${blind.passed} of ${blind.measured} blind runs pass${left ? `, and ${leftWords}, which ${left === 1 ? "is" : "are"} not measured` : ""}`
    : `blind follow not measured, since ${leftWords}` +
      (carried ? `, so blind_follow_pct keeps the ${carried.pct}% measured at ${new Date(carried.at).toISOString().slice(0, 16)}Z` : ", and no earlier run measured it");
  // A data dir of its own, such as a test's, has no sessions to read, so only a run on the live rooms checks his asks' reads.
  const liveRooms = !values["data-dir"] && !process.env.APPS_CHAT_DATA_DIR;
  const readsOut = join(runs, "ask-reads.json");
  if (liveRooms && !values["no-reads"]) mkdirSync(runs, { recursive: true });
  const reads = liveRooms && !values["no-reads"] ? await readsLight(join(dirname(fileURLToPath(import.meta.url)), ".."), readsOut, server) : undefined;
  if (reads?.missing) flagged.push({ kind: "asks_missing_reads", excerpt: `${reads.words}; each miss with its room, post, agent and the missing read is in ${readsOut}, and the kinds and their reads are in scripts/duties/ask-reads.md`, sig: "reads:missing" });
  // One row per agent whose job wrote a screen file before a read showed its text, under the reads light; each job is in the run file's screenJobs (p610).
  for (const row of reads?.screen ?? []) flagged.push({ kind: row.kind, excerpt: row.excerpt, sig: row.sig, color: row.color, light: row.light, ...(row.file ? { file: row.file } : {}) });
  const output = {
    lights: [...styleLights(metrics, rows.length), ...(reads ? [reads.light] : [])],
    n: rows.length + unsorted.length,
    metrics,
    flagged: [{ kind: "summary", excerpt: `${recentShared} of ${recent.length + unsorted.length} style notes of the last day are in the shared text (${unsorted.length} unsorted); ` +
      `${sharedAll} of ${rows.length} notes in all; ` +
      `${values["no-blind"] ? "no blind run" : blindWords}${reads ? `; ${reads.words}` : ""}`, sig: "summary" }, ...flagged],
    notesFile, skillFile, profile,
    notes: rows.map(({ note, held, recent }) => ({ id: note.id, posts: note.posts, recent, skill: held.skill, role: held.role, ...(note.owner ? { owner: note.owner } : {}) })),
    blind: blindRows,
  };
  const json = JSON.stringify(output, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
