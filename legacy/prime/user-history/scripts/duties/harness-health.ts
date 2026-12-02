import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { loadSkillsFromDir } from "prime-agent";
import { CorrectionLedger, fixRefs, repeatsBetween, type ChatHistory } from "../../src/chat-corrections.ts";
import { chatHistory, fileChatHistory } from "../../src/owner-history.ts";
import { readAppended } from "./read-appended.ts";
import { firstFixLanded, fixRepos, gitCommitTime, harnessDirs, readHarnessFixes, sideLabel, splitLastEvents, splitMetrics, splitRepeats, type HarnessFixes } from "./repeat-split.ts";
import { grafanaOtel } from "../../src/usage/otel.ts";
import { measureCache, otelFailure, WINDOWS, type CacheMetric } from "./cache-ratio.ts";
import { measureBreaks } from "./cache-breaks.ts";
import { grafanaStore } from "../../src/usage/store.ts";
import { SMOKE_SESSION, smokeSkills, type SmokeEnv } from "./skill-smoke.ts";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { wikiContentDir } from "../../src/chat-wiki.ts";
import { peerReach, readTailscaleStatus, seenAgo } from "../../src/host-reach.ts";

/**
 * The Skills and harness duty's precheck (`node --import tsx scripts/duties/harness-health.ts`): outcomes, never sizes. The owner asked to "prune
 * bloated skills every day" and said word and line counts mean nothing to watch (10-10, c39), and asked that the hourly and daily cache read share
 * stay high (10-10, c41). The headline, skills_to_prune, counts the skills a daily prune should act on: each skill that fails its smoke check
 * (skill-smoke.ts) or that no agent read in 14 days, and each skill pair whose descriptions overlap and neither of which is already counted. The
 * output also keeps the three parts and the owner corrections given again in 7 days, though the duty judges those in Chat system. No model
 * call; the wiki database and the transcripts are read only, and the smoke's repo skill reads carry SMOKE_SESSION so they never count as a read.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
export const UNREAD_DAYS = 14;
export const REPEAT_DAYS = 7;
/** At 0.2 the 10-10 run caught claude-in-codex and codex-in-claude (0.26, merged); the 10-13 pair stack/python and frontend-implementation (0.20) was a false hit. */
export const OVERLAP_MIN = 0.2;
/** Pairs this close are listed for the job to judge, though only pairs at OVERLAP_MIN count in the metric. */
export const OVERLAP_LIST = 0.1;
const EXCERPT_MAX = 500;
export const AUTO_SNS = process.env.HARNESS_REPO || join(homedir(), "Documents/Github/auto-sns-agent");

/**
 * Where skills live. `views` is the path prefix the llm-wiki view events use for this root. `transcripts` marks a root whose skills agents also
 * read straight from disk, so a read is a Prime Agent tool call that names a file in the skill, runs `read-skill.mjs <id>` or calls its Python
 * module, or a `/skill:<name>` load (transcriptReads). A root with both counts the newer of the two. A root with neither has no read tracking.
 * `repo` is the repo whose `scripts/skills/read-skill.mjs` reads this root's skills; the smoke check runs it for each one.
 */
export interface SkillRoot { name: string; dir: string; views?: string; transcripts?: true; repo?: string }
export interface Skill {
  id: string; root: string; dir: string; description: string;
  /** The module name of a Python skill, which agents call as `<importName>.<function>(...)`. */
  importName?: string;
  /** The newest view event for any file in the skill, or null when it has read tracking and no view; undefined when it has no tracking. */
  lastRead?: string | null;
}
/** One llm-wiki view event: the file path and its time. */
export interface View { path: string; ts: string }
/** One skill's smoke check result. */
export interface SkillSmoke { skill: string; pass: boolean; detail?: string }
export interface HarnessDeps {
  roots: readonly SkillRoot[]; views: (since: string) => Promise<View[]>; dataDir: string; now: number;
  /** The cache read shares from prod otel (`measureCache`) and the break writes' share (`measureBreaks`) against the duty's targets. */
  cache: () => Promise<{ metrics: Record<string, number>; flagged: FlaggedSlice[]; lastEventAt?: Record<string, number> }>;
  /** A chat's owner words and `/refine` commands, for the repeats the owner gave (`repeatsBetween`). */
  history: (chat: string) => Promise<ChatHistory>;
  /** When a commit a correction's ref names landed (`splitRepeats`), undefined for one no repo knows. */
  commitTime: (hash: string) => Promise<number | undefined>;
  /** When each harness entry that names a correction in `metadata.corrections` was created or changed (`readHarnessFixes`). */
  harnessFixes: HarnessFixes;
  /** The Prime Agent transcript files that changed since the given time, for the reads of `transcripts` roots. */
  transcripts: (since: number) => Promise<string[]>;
  /** The pi-host index (HOST_INDEX) whose sw factory entries also count as reads of `transcripts` roots (hostReads). */
  hostIndex: string;
  /** When the skill directory's SKILL.md was added (`gitSkillAdded`), undefined when that cannot be read, which leaves the skill counted. */
  added: (dir: string) => Promise<number | undefined>;
  smoke: SmokeEnv;
}

/** The `description` in a SKILL.md's frontmatter: one line, quoted or not, or a folded `>` / `|` block. */
export function description(markdown: string): string {
  const front = /^---\n([\s\S]*?)\n---/.exec(markdown)?.[1] ?? "";
  const rows = front.split("\n");
  const at = rows.findIndex(row => /^description:/.test(row));
  if (at < 0) return "";
  const first = rows[at]!.slice("description:".length).trim();
  if (first && !/^[>|][-+]?$/.test(first)) return first.replace(/^(["'])([\s\S]*)\1$/, "$2");
  const block: string[] = [];
  for (const row of rows.slice(at + 1)) { if (!/^\s/.test(row)) break; block.push(row.trim()); }
  return block.join(" ").trim();
}

/** Every skill directory under a root: a directory with a SKILL.md, found through symlinks, not looked into further. */
async function skillDirs(dir: string, depth = 0): Promise<string[]> {
  if (depth > 4) return [];
  if (await stat(join(dir, "SKILL.md")).then(info => info.isFile(), () => false)) return [dir];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
    found.push(...await skillDirs(join(dir, entry.name), depth + 1));
  }
  return found;
}

/** Every skill under the roots, each real directory once (an installed symlink and its source are one skill), sorted by id. */
export async function readSkills(roots: readonly SkillRoot[]): Promise<Skill[]> {
  const seen = new Set<string>();
  const skills: Skill[] = [];
  for (const root of roots) {
    for (const dir of await skillDirs(root.dir)) {
      const real = await realpath(dir);
      if (seen.has(real)) continue;
      seen.add(real);
      const prime = loadSkillsFromDir({ dir, source: "path" }).skills[0];
      const importName = prime?.kind === "python" ? prime.python.importName : undefined;
      skills.push({ id: `${root.name}:${relative(root.dir, dir)}`, root: root.name, dir: real, description: description(await readFile(join(dir, "SKILL.md"), "utf8")),
        ...(importName ? { importName } : {}) });
    }
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

const STOP = new Set(("when use used using with from into that this these those your their them they what which while where only also each every any " +
  "for the and not are was but its it's all can has have had via per own one two more most than then such other any about after before over under " +
  "skill skills owns covers work working changing change changes adding add repo agent agents " +
  // auto-sns-agent's routing line ("Use when you plan, write, review or debug ..., and load it at plan time, before you read the code") shares
  // these words between skills of unrelated areas: on 11-30 they made stack/convex and stack/sveltekit 26% alike and apps/api-portal and stack/convex 20%.
  "you plan write build review debug load time read code anything").split(" "));
const tokens = (text: string): Set<string> => new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []).filter(word => !STOP.has(word)));

/** Pairs of skills whose descriptions share the most words (Jaccard over content words), most overlap first. */
export function overlaps(skills: readonly Skill[], min = OVERLAP_MIN): { a: string; b: string; score: number; shared: string[] }[] {
  const sets = skills.map(skill => ({ id: skill.id, words: tokens(skill.description) }));
  const pairs: { a: string; b: string; score: number; shared: string[] }[] = [];
  for (let i = 0; i < sets.length; i++) {
    for (let j = i + 1; j < sets.length; j++) {
      const a = sets[i]!, b = sets[j]!;
      if (!a.words.size || !b.words.size) continue;
      const shared = [...a.words].filter(word => b.words.has(word));
      const score = shared.length / (a.words.size + b.words.size - shared.length);
      if (score >= min) pairs.push({ a: a.id, b: b.id, score: Math.round(score * 100) / 100, shared });
    }
  }
  return pairs.sort((x, y) => y.score - x.score);
}

/** The `name:` line that opens a SKILL.md frontmatter, as a tool result shows the file. A diff or a table row of it does not match. */
const FRONTMATTER_NAME = /(?:^|\n)---\nname: *["']?([\w.:-]+)["']? *\n/g;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(strings) : isRecord(value) ? Object.values(value).flatMap(strings) : [];

/**
 * What the read scans keep between runs: the bytes of each transcript already read, the last pi-host index row read (`host`) and the newest
 * read of each skill.
 */
export interface ReadState { version: number; offsets: Record<string, number>; host: number; reads: Record<string, string> }
/** Bump when the read rules change, so the next run reads every transcript again. */
export const READS_VERSION = 3;
export const READS_FILE = "harness-skill-reads.json";
/** The sw factory (pi-host) search index on the chat box, which holds every entry of every sw factory thread and its jobs. */
export const HOST_INDEX = join(homedir(), ".prime/agent/pi-host/durable/index.sqlite");

/**
 * The read rules shared by Prime transcripts and the pi-host index, each writing the newest read of a skill into `state.reads`: a tool call
 * whose arguments name `skills/<name>/...` (a SKILL.md, a reference, a script), run `read-skill.mjs <id>` or call `<importName>.<function>(`, a
 * user message that loads `<skill name="<name>"` (Prime's `/skill:<name>`), and a tool result that shows the skill's SKILL.md frontmatter
 * (`---\nname: <name>`). Undefined when no root tracks transcript reads.
 */
function readRules(skills: readonly Skill[], roots: readonly SkillRoot[], state: ReadState) {
  const tracked = skills.filter(skill => roots.some(root => root.transcripts && root.name === skill.root));
  if (!tracked.length) return undefined;
  const byName = new Map(tracked.map(skill => [skill.id.slice(skill.root.length + 1), skill.id]));
  const byImport = new Map(tracked.filter(skill => skill.importName).map(skill => [skill.importName!, skill.id]));
  const names = [...byName.keys()].map(escape).join("|");
  const path = new RegExp(`skills/(${names})(?![\\w-])`, "g");
  const wrapper = new RegExp(`read-skill\\.mjs\\s+["']?(${names})(?![\\w-])`, "g");
  const call = byImport.size ? new RegExp(`(?<![\\w.])(${[...byImport.keys()].map(escape).join("|")})\\.\\w+\\(`, "g") : null;
  const read = (id: string | undefined, ts: string) => { if (id && ts > (state.reads[id] ?? "")) state.reads[id] = ts; };
  return {
    words: [...byName.keys(), ...byImport.keys()],
    imports: [...byImport.keys()],
    call(args: string, ts: string) {
      for (const match of args.matchAll(path)) read(byName.get(match[1]!), ts);
      for (const match of args.matchAll(wrapper)) read(byName.get(match[1]!), ts);
      if (call) for (const match of args.matchAll(call)) read(byImport.get(match[1]!), ts);
    },
    user(text: string, ts: string) { for (const match of text.matchAll(/<skill name="([^"]+)"/g)) read(byName.get(match[1]!), ts); },
    result(text: string, ts: string) { for (const match of text.matchAll(FRONTMATTER_NAME)) read(byName.get(match[1]!), ts); },
  };
}

/**
 * The reads of `transcripts` root skills in Prime Agent transcripts since `since`, as view events with the path `<skill id>/`, by the rules of
 * readRules. A path in a brief or a tool result is no read. The frontmatter rule catches a path the call builds from a list of names, such as
 * f'.../skills/{n}/SKILL.md', which is how er-truthset read principle-sequence-verifiable-units on 10-28 while d5 flagged it unread.
 * It reads each file from the offset `state` holds and moves the offsets and reads forward, because 14 days of transcripts were 8 GB on
 * 10-15 and a full read took 44 s, while a day's appended bytes are about a seventh of that. The returned views also carry the reads hostReads
 * put into `state` before it.
 */
export async function transcriptReads(files: readonly string[], skills: readonly Skill[], roots: readonly SkillRoot[], since: number, state: ReadState): Promise<View[]> {
  const rules = readRules(skills, roots, state);
  if (!rules) return [];
  const needles = ["skills/", "read-skill.mjs", "<skill name=", "\\nname: ", ...rules.imports.map(name => `${name}.`)].map(text => ({ text }));
  const offsets: Record<string, number> = {};
  for (const file of files) {
    const { offset } = await readAppended(file, state.offsets[file] ?? 0, needles, line => {
      const head = line.slice(0, 400);
      const result = head.includes('"role":"toolResult"');
      if (result ? !line.includes("\\nname: ") : !head.includes('"role":"assistant"') && !head.includes('"role":"user"')) return;
      let entry: unknown;
      try { entry = JSON.parse(line); } catch { return; }
      if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message) || typeof entry.timestamp !== "string") return;
      const at = Date.parse(entry.timestamp);
      if (!Number.isFinite(at) || at < since) return;
      const ts = new Date(at).toISOString();
      const { role, content } = entry.message;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (role === "assistant" && block.type === "toolCall") rules.call(strings(block.arguments).join("\n"), ts);
        else if (role === "user" && typeof block.text === "string") rules.user(block.text, ts);
        else if (role === "toolResult" && typeof block.text === "string") rules.result(block.text, ts);
      }
    });
    offsets[file] = offset;
  }
  state.offsets = offsets;
  const sinceIso = new Date(since).toISOString();
  for (const [id, ts] of Object.entries(state.reads)) if (ts < sinceIso) delete state.reads[id];
  return Object.entries(state.reads).map(([id, ts]) => ({ path: `${id}/`, ts }));
}

/** One tool call line of a pi-host `pi.assistant` entry, which the index writes as `<tool name> <JSON arguments>` on a line of its own. */
const HOST_CALL = /^[\w.-]+ \{.*\}$/gm;

/**
 * Puts the skill reads of sw factory threads and their jobs since `since` into `state.reads`, by the rules of readRules, from the pi-host index's
 * `entries` table: the tool call lines of `pi.assistant` entries, `pi.user` entries and `pi.tool-result` entries. It reads only the rows after
 * `state.host` and moves it to the newest row. Until 12-03 d5 read only Prime transcripts, so it flagged prime:principle-laziness-protocol as
 * unread since 11-18, while sw factory threads read its SKILL.md for real work on 11-20, 11-22, 11-23 and 11-25.
 */
export function hostReads(index: string, skills: readonly Skill[], roots: readonly SkillRoot[], since: number, state: ReadState): void {
  const rules = readRules(skills, roots, state);
  if (!rules) return;
  const db = new DatabaseSync(index, { readOnly: true });
  try {
    const match = rules.words.map(word => `"${word.replaceAll('"', "")}"`).join(" OR ");
    const rows = db.prepare(`SELECT rowid, kind, at, text FROM entries WHERE entries MATCH ? AND rowid > ? AND at >= ?
      AND kind IN ('pi.assistant', 'pi.user', 'pi.tool-result')`).iterate(match, state.host, since) as Iterable<{ rowid: number; kind: string; at: number; text: string }>;
    let last = state.host;
    for (const row of rows) {
      last = Math.max(last, Number(row.rowid));
      const ts = new Date(Number(row.at)).toISOString();
      if (row.kind === "pi.assistant") for (const line of row.text.match(HOST_CALL) ?? []) rules.call(line, ts);
      else if (row.kind === "pi.user") rules.user(row.text, ts);
      else rules.result(row.text, ts);
    }
    const top = db.prepare("SELECT max(rowid) AS top FROM entries").get() as { top: number | null };
    state.host = Math.max(last, Number(top.top ?? 0));
  } finally {
    db.close();
  }
}

/**
 * Sets each tracked skill's `lastRead` to the newest of its reads: for a `views` root the view events whose path is under the skill's directory
 * in that root, and for a `transcripts` root the transcript reads (transcriptReads). A skill in a root with neither keeps `lastRead` undefined.
 * The repo root has both, because only `read-skill.mjs` makes a view event, and on 11-13 d5 flagged repo/skill-creation unread while jobs ran
 * `rg` over its references/skill-map.md every day.
 */
export function markReads(skills: Skill[], roots: readonly SkillRoot[], views: readonly View[]): void {
  const newest = new Map<string, string>();
  for (const view of views) if (view.ts > (newest.get(view.path) ?? "")) newest.set(view.path, view.ts);
  for (const skill of skills) {
    const root = roots.find(candidate => candidate.name === skill.root);
    if (!root?.transcripts && !root?.views) continue;
    let last: string | null = root.transcripts ? newest.get(`${skill.id}/`) ?? null : null;
    const prefix = root.views ? `${root.views}${skill.id.slice(root.name.length + 1)}/` : null;
    if (prefix) for (const [path, ts] of newest) if (path.startsWith(prefix) && (!last || ts > last)) last = ts;
    skill.lastRead = last;
  }
}

/** When the newest commit that added `SKILL.md` in `dir` landed, from the git repo that holds the directory; undefined outside git or before a commit. */
export function gitSkillAdded(dir: string): Promise<number | undefined> {
  return new Promise(resolve => execFile("git", ["-C", dir, "log", "--diff-filter=A", "-1", "--format=%ct", "--", "SKILL.md"],
    (error, stdout) => { const seconds = Number(stdout.trim()); resolve(!error && seconds > 0 ? seconds * 1000 : undefined); }));
}

const readKinds = (root: SkillRoot | undefined) => [root?.views && "view event", root?.transcripts && "agent read in a Prime transcript or sw factory thread"].filter(Boolean).join(" or ");

export async function measureHarness(deps: HarnessDeps): Promise<PrecheckOutput & { skills: Skill[]; smoke: SkillSmoke[] }> {
  const skills = await readSkills(deps.roots);
  const sinceMs = deps.now - UNREAD_DAYS * DAY;
  const since = new Date(sinceMs).toISOString();
  let reads: View[] = [];
  let hostError: string | undefined;
  if (deps.roots.some(root => root.transcripts)) {
    const file = join(deps.dataDir, READS_FILE);
    const saved = await readFile(file, "utf8").then(text => JSON.parse(text) as ReadState, () => null);
    const state: ReadState = saved?.version === READS_VERSION ? { ...saved, host: saved.host ?? 0 } : { version: READS_VERSION, offsets: {}, host: 0, reads: {} };
    try {
      hostReads(deps.hostIndex, skills, deps.roots, sinceMs, state);
    } catch (error) {
      hostError = `no data: the sw factory reads in ${deps.hostIndex} could not be read, so unread_14d counts only Prime transcript reads: ${error instanceof Error ? error.message : String(error)}`;
    }
    reads = await transcriptReads(await deps.transcripts(sinceMs), skills, deps.roots, sinceMs, state);
    await writeFile(file, JSON.stringify(state) + "\n");
  }
  markReads(skills, deps.roots, [...await deps.views(since), ...reads]);
  const listed = overlaps(skills, OVERLAP_LIST);
  const pairs = listed.filter(pair => pair.score >= OVERLAP_MIN);
  // A skill added within the window has had less than UNREAD_DAYS to be read: on 11-20 d5 counted refine-harness, added 12 hours before the run.
  const neverRead = skills.filter(skill => skill.lastRead === null);
  const addedAt = await Promise.all(neverRead.map(skill => deps.added(skill.dir)));
  const isYoung = (at: number | undefined): at is number => at !== undefined && at > sinceMs;
  const young = neverRead.flatMap((skill, i) => { const at = addedAt[i]; return isYoung(at) ? [{ skill, at }] : []; });
  const unread = neverRead.filter((_, i) => !isYoung(addedAt[i]));
  const repeats = await splitRepeats(await repeatsBetween(await new CorrectionLedger(deps.dataDir).read(), deps.now - REPEAT_DAYS * DAY, deps.now, deps.history,
    entry => firstFixLanded(fixRefs(entry), Date.parse(entry.at), deps.now, deps.commitTime, deps.harnessFixes.get(entry.id))), deps.now, deps.commitTime, deps.harnessFixes);
  const smoke = await smokeSkills(skills, deps.roots, deps.smoke);
  const failures = smoke.filter(result => !result.pass);
  const flagged: FlaggedSlice[] = [
    ...failures.map(result => ({ kind: "skill_smoke_failures", excerpt: `${result.skill} failed its smoke check${result.detail ? `: ${result.detail}` : ""}` })),
    ...repeats.map(item => ({ chat: item.repeat.chat.id, at: item.said, kind: "repeat_corrections_7d",
      excerpt: `${sideLabel(item)}: ${item.entry.id} "${item.entry.rule}" (enforced by ${item.entry.enforcedBy}: ${item.entry.ref}) given again in ${item.repeat.chat.name || item.repeat.chat.id}: ${item.repeat.words}`.slice(0, EXCERPT_MAX) })),
    ...unread.map(skill => ({ kind: "unread_14d", excerpt: `${skill.id} (${skill.dir}) has no ${readKinds(deps.roots.find(root => root.name === skill.root))} since ${since.slice(0, 10)}` })),
    ...young.map(({ skill, at }) => ({ kind: "unread_young", excerpt: `${skill.id} has no read yet, but its SKILL.md was added ${new Date(at).toISOString().slice(0, 10)}, so unread_14d counts it from ${new Date(at + UNREAD_DAYS * DAY).toISOString().slice(0, 10)}` })),
    ...listed.slice(0, 8).map(pair => ({ kind: "overlap", excerpt: `${pair.a} and ${pair.b} share ${Math.round(pair.score * 100)}% of description words: ${pair.shared.slice(0, 12).join(", ")}` })),
  ];
  // A cache check that throws leaves both shares out, so the judge reads them as not measured, and the skill checks still report.
  const cache = await deps.cache().catch((error: unknown) => ({ metrics: {}, flagged: [otelFailure(Object.keys(WINDOWS) as CacheMetric[], error)] }));
  const untracked = skills.filter(skill => skill.lastRead === undefined).length;
  if (hostError) flagged.push({ kind: "unread_14d_host", excerpt: hostError.slice(0, EXCERPT_MAX) });
  if (untracked) flagged.push({ kind: "untracked", excerpt: `${untracked} skills have no read tracking (no llm-wiki view events for their root), so unread_14d leaves them out` });
  const prune = new Set([...failures.map(result => result.skill), ...unread.map(skill => skill.id)]);
  const skillsToPrune = prune.size + pairs.filter(pair => !prune.has(pair.a) && !prune.has(pair.b)).length;
  return {
    metrics: { skills_to_prune: skillsToPrune, skill_smoke_failures: failures.length, unread_14d: unread.length, overlapping_pairs: pairs.length, ...cache.metrics,
      repeat_corrections_7d: repeats.length, ...splitMetrics(repeats) },
    lastEventAt: { ...splitLastEvents(repeats, deps.now), ...("lastEventAt" in cache ? cache.lastEventAt : {}) },
    flagged: [...cache.flagged, ...flagged.slice(0, 40)],
    skills,
    smoke,
  };
}

/**
 * The files under `dir` that `accepts` takes. In session-artifacts it enters only `sub-*` folders below the first level: transcripts sit in
 * session folders and their RLM child chains (`primeRoots`), and agents keep millions of artifact files beside them.
 */
async function transcripts(dir: string, accepts: (path: string) => boolean, subOnly: boolean, depth = 0): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && (!subOnly || depth === 0 || entry.name.startsWith("sub-"))) found.push(...await transcripts(path, accepts, subOnly, depth + 1));
    else if (entry.isFile() && accepts(path)) found.push(path);
  }
  return found;
}

const jsonl = (path: string) => path.endsWith(".jsonl");
/**
 * Where Prime Agent transcripts sit: root sessions flat in sessions/, root sessions moved to sessions-archive/, and RLM children under
 * session-artifacts/<root id>/sub-<id>/[sub-<id>/...]<session>.jsonl (never rlm-subagents.jsonl).
 */
export function primeRoots(home: string): { root: string; accepts(path: string): boolean }[] {
  const prime = join(home, ".prime", "agent");
  const sessions = join(prime, "sessions"), artifacts = join(prime, "session-artifacts");
  return [
    { root: sessions, accepts: path => jsonl(path) && !relative(sessions, path).includes(sep) },
    { root: join(prime, "sessions-archive"), accepts: jsonl },
    { root: artifacts, accepts: path => {
      if (!jsonl(path)) return false;
      const parts = relative(artifacts, path).split(sep);
      return parts.length >= 3 && parts.slice(1, -1).every(part => part.startsWith("sub-")) && parts.at(-1) !== "rlm-subagents.jsonl";
    } },
  ];
}

/** Every Prime Agent transcript that changed since `since`. */
export async function primeTranscripts(home: string, since: number): Promise<string[]> {
  const found: string[] = [];
  for (const root of primeRoots(home)) {
    for (const path of await transcripts(root.root, root.accepts, basename(root.root) === "session-artifacts")) {
      const info = await stat(path).catch(() => null);
      if (info && info.mtimeMs >= since) found.push(path);
    }
  }
  return found;
}

const MAC = process.env.MAC_SSH_HOST || "mac";
/** The ssh read of one Mac chat. On 10-20 at 01:00Z frontend bro's 9.6 MB of owner and refine lines took 54 s plain and 3.5 s gzipped. */
const MAC_READ_S = 120;
/** The owner and `/refine` lines of a Mac session file, gzipped on the Mac, as one buffer; empty when the Mac has no such file. */
export function macSessionLines(chat: string): Promise<Buffer> {
  if (!/^[0-9a-f-]+$/.test(chat)) return Promise.reject(new Error(`not a session id: ${chat}`));
  const command = `f="$HOME/.prime/agent/sessions/${chat}.jsonl"; [ -f "$f" ] && grep -h -F -e '"role":"user"' -e '"session_slash_command"' "$f" | gzip -c; true`;
  return new Promise((resolve, reject) => execFile("timeout", [String(MAC_READ_S), "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", MAC, command],
    { encoding: "buffer", maxBuffer: 1024 * 1024 * 1024 }, (error, stdout, stderr) => error ? reject(new Error(`ssh ${MAC}: ${(stderr.toString() || error.message).trim().slice(0, 300)}`)) : resolve(stdout)));
}

/**
 * A chat's history for the repeat count: its session file in `dir`, or, when this box has no such file, the Mac's copy (`mac`), since chats
 * that never moved to the box live only there. On 10-19 9 of the 21 repeats in the window came from frontend bro and mac-management, which
 * live only on the Mac, and the box's precheck dropped them as words the owner never wrote. A failed Mac read goes into `errors` and reads as
 * no history.
 */
export function chatHistories(dir: string, mac: ((chat: string) => Promise<Buffer>) | null, errors: string[]): (chat: string) => Promise<ChatHistory> {
  return async chat => {
    const file = join(dir, `${chat}.jsonl`);
    if (!mac || await stat(file).then(() => true, () => false)) return fileChatHistory(file);
    try {
      const packed = await mac(chat);
      return chatHistory(packed.length ? gunzipSync(packed).toString("utf8").split("\n") : []);
    } catch (error) {
      errors.push(`${chat}: ${error instanceof Error ? error.message : String(error)}`);
      return { owner: [], refines: [] };
    }
  };
}

const VIEWS_SQL = "SELECT path, max(ts) AS ts FROM views WHERE ts >= ? AND (path LIKE '@code/.agents/skills/%' OR path LIKE '@code/.claude/skills-native/%') AND coalesce(session_id, '') != ? GROUP BY path";

/** The view events since `since` for files under .agents/skills or .claude/skills-native, from the wiki database, opened read only, without the smoke's reads. */
async function wikiViews(db: string, since: string): Promise<View[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(db, { readOnly: true });
  try {
    return database.prepare(VIEWS_SQL).all(since, SMOKE_SESSION) as unknown as View[];
  } finally { database.close(); }
}

/**
 * The same view events from the Mac's own wiki.db. The wiki answers a remote `POST /api/agent/activity` with 403 "skill activity ingestion is
 * local-only", so `read-skill.mjs` on the Mac records each view offline there: on 11-13 it held 327 views since 11-03, 3 of them of
 * stack/dataviz, which d5 flagged unread for 21 runs.
 */
export function macWikiViews(since: string): Promise<View[]> {
  if (!/^[\d-]+T[\d:.]+Z$/.test(since) || !/^[\w-]+$/.test(SMOKE_SESSION)) return Promise.reject(new Error(`bad view query input: ${since}`));
  const sql = VIEWS_SQL.replace("?", `'${since}'`).replace("?", `'${SMOKE_SESSION}'`);
  const command = `f="$HOME/.pi/wiki/content/.wiki/wiki.db"; [ -f "$f" ] && sqlite3 -readonly -separator ' ' "$f" "${sql}"; true`;
  return new Promise((resolve, reject) => execFile("timeout", [String(MAC_READ_S), "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", MAC, command],
    { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => error ? reject(new Error(`ssh ${MAC}: ${(stderr || error.message).trim().slice(0, 300)}`))
      : resolve(stdout.split("\n").filter(Boolean).map(row => { const [path, ts] = row.split(" "); return { path: path!, ts: ts! }; }))));
}

/** The two Mac reads of one run. */
export interface MacReads { session: (chat: string) => Promise<Buffer>; views: (since: string) => Promise<View[]> }

/**
 * The Mac reads behind one gate: each rejects at once with `offline` when Tailscale lists the Mac offline, and with the first failure once one
 * read failed. The remote commands end in `true`, so a failure is ssh or its timeout, and the next read would wait as long. On 2026-12-01 at
 * 19:35Z the Mac was offline, each of about 14 reads waited out ConnectTimeout=20 in a row, and d5's precheck took 303 s, over its 300 s limit.
 */
export function gatedMacReads(reads: MacReads, offline: string | undefined): MacReads {
  let closed = offline;
  const gate = <A, R>(read: (arg: A) => Promise<R>) => async (arg: A): Promise<R> => {
    if (closed) throw new Error(closed);
    try { return await read(arg); } catch (error) {
      closed ??= `not read, because an earlier Mac read this run failed: ${error instanceof Error ? error.message : String(error)}`;
      throw error;
    }
  };
  return { session: gate(reads.session), views: gate(reads.views) };
}

/** Why the Mac's reads are skipped: Tailscale lists it offline, with its last-seen time; undefined when it reads online or the state does not read. */
export async function macOffline(now: number): Promise<string | undefined> {
  const config = await new Promise<string>(resolve => execFile("ssh", ["-G", MAC], (error, stdout) => resolve(error ? "" : stdout)));
  const address = /^hostname (\S+)$/m.exec(config)?.[1];
  const status = address ? await readTailscaleStatus().catch(() => null) : null;
  if (!address || !status) return undefined;
  const reach = peerReach(status, address);
  return reach.online ? undefined : `the Mac (${address}) is offline on Tailscale, last seen ${reach.lastSeen ?? "at an unknown time"} (${seenAgo(now, reach.lastSeen)}), so no ssh was tried`;
}

/**
 * The no-data items for the Mac reads that failed or were skipped: one for the view events (`views: ` errors) and one for all chat reads, so a
 * Mac that is away gives two items, not one a chat.
 */
export function macNoData(errors: readonly string[]): FlaggedSlice[] {
  const view = errors.find(error => error.startsWith("views: "));
  const chats = errors.filter(error => !error.startsWith("views: "));
  return [
    ...view ? [{ kind: "unread_14d_mac", excerpt: `no data: the Mac's skill view events could not be read, so its read-skill.mjs reads are left out: ${view}`.slice(0, EXCERPT_MAX) }] : [],
    ...chats.length ? [{ kind: "repeat_corrections_mac", excerpt: `no data: ${chats.length} Mac chat ${chats.length === 1 ? "read" : "reads"} failed or ${chats.length === 1 ? "was" : "were"} skipped, so their repeats are left out: ${chats[0]}`.slice(0, EXCERPT_MAX) }] : [],
  ];
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("harness-health: OUTPUT_FILE is not set\n"); process.exit(2); }
  const roots: SkillRoot[] = [
    { name: "repo", dir: join(AUTO_SNS, ".agents/skills"), views: "@code/.agents/skills/", transcripts: true, repo: AUTO_SNS },
    { name: "native", dir: join(AUTO_SNS, ".claude/skills-native"), views: "@code/.claude/skills-native/", repo: AUTO_SNS },
    { name: "prime", dir: join(homedir(), ".prime/agent/skills"), transcripts: true },
  ];
  const db = join(wikiContentDir(), ".wiki/wiki.db");
  const dataDir = process.env.HARNESS_DATA_DIR || join(homedir(), ".prime/agent/browser-chat");
  // The cache targets live in the Skills and tools duty since Skills and harness merged into it on 10-16.
  const duty = JSON.parse(await readFile(join(import.meta.dirname, "skills-and-tools.duty.json"), "utf8")) as { metrics: { key: string; target: number }[] };
  // A share the duty lists as a reading, not a metric, has no target (the 1 h share since 12-02).
  const cacheTargets: Partial<Record<CacheMetric, number>> = Object.fromEntries(duty.metrics.filter(metric => metric.key in WINDOWS).map(metric => [metric.key, metric.target]));
  const breakTarget = duty.metrics.find(metric => metric.key === "cache_break_share_24h")!.target;
  const python = join(process.env.PRIME_AGENT_KERNEL_VENV || join(homedir(), ".prime/agent/kernel-venv"), "bin/python");
  const grafana = join(dataDir, "grafana-alerts.json");
  const cache = async () => {
    const [shares, breaks] = await Promise.all([measureCache(grafanaOtel(grafana), cacheTargets), measureBreaks(grafanaStore(grafana), breakTarget)]);
    return { metrics: { ...shares.metrics, ...breaks.metrics }, flagged: [...breaks.flagged, ...shares.flagged], ...breaks.lastEventAt ? { lastEventAt: breaks.lastEventAt } : {} };
  };
  const macErrors: string[] = [];
  const mac = process.platform === "darwin" ? null : gatedMacReads({ session: macSessionLines, views: macWikiViews }, await macOffline(Date.now()));
  const history = chatHistories(join(homedir(), ".prime/agent/sessions"), mac && mac.session, macErrors);
  const views = async (since: string) => [...await wikiViews(db, since), ...mac ? await mac.views(since).catch((error: unknown) => {
    macErrors.push(`views: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }) : []];
  const { skills, smoke, ...result } = await measureHarness({ roots, views, dataDir, now: Date.now(), cache,
    history, commitTime: gitCommitTime(fixRepos(AUTO_SNS)), harnessFixes: await readHarnessFixes(harnessDirs()), transcripts: since => primeTranscripts(homedir(), since), hostIndex: HOST_INDEX, added: gitSkillAdded, smoke: { python } });
  result.flagged = [...result.flagged ?? [], ...macNoData(macErrors)];
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
  if (process.env.DETAILS_FILE) await writeFile(process.env.DETAILS_FILE, JSON.stringify({ skills: skills.map(({ description: _, ...skill }) => skill), smoke }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
