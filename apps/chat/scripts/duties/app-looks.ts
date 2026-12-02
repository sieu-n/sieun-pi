/**
 * Duty helper of the designer agent's "Every app looks like Virev" (`ag_5180-designer`, shown name designer). The owner,
 * #1128-api-portal-v2-dev p48 (mx210zk0, 11-30): "for the MCP connection UI you made, it's absolute slop. have a look at Socialcrawl and
 * actual virev.ai @agent factory why does he suck so bad at design? should we have a common designer agent instead?", and on the board
 * (mx29u1ab) "5180 designer를 개조하자". The duty job looks at each app's main screens as he would. This helper gives it what a person would
 * open first: one screenshot per main screen, and three lights. No model call, no login, no write outside this box.
 *
 * The screens are in app-looks.screens.json beside this file: `reference` is virev.ai as demo.virev.ai serves it with no login, with the
 * style pages that draw every shared part, `apps` are the other Virev apps a box browser reaches with no login, and `notWalked` names the
 * apps it cannot reach and why. The walk opens each screen in the box Chrome (headful on Xvfb, c177) through the reader and the waits of
 * API portal's helper legacy/prime/user-history/scripts/duties/portal-sloppy-ui.ts (`EXTRACT`, `classify`, `visitCode`), which this helper
 * widens from one signed-in app to every app's signed-out screens.
 *
 * Three lights (c133: one headline and at most three more; the rest is in the output for the job):
 *   his UI notes of the last day not in the virev-design skill, the headline (`sortNotes`): his posts of the last 24 h in real rooms,
 *     outside the rooms of other code bases (`otherRepoRooms`), that are about a screen and that the skill does not hold. A post is about a screen when the kinds
 *     file of ask-reads.ts (~/work/ask-reads/kinds.json) labels it ui_build or ui_judge, or, with no label there, when it has one of
 *     DESIGN_WORDS. The skill holds a post when its files quote QUOTE_WORDS words of it in a row, when the notes file
 *     (~/work/designer/design-notes.json) lists the post under a note whose `match` words the skill holds, or when that file's
 *     `not_design` lists it with a reason. Target 0: the designer writes each note into the skill the same day.
 *   his UI notes of the last day that repeat a rule he already gave (`repeatsOf`): the same posts, those the notes file does not sort,
 *     that match a rule of app-looks.rules.json given before the post. Target 0: "make sure i'll not give the same feedback" (owner,
 *     10-12). A repeat is no unheld note: the skill holds its rule, and a screen broke it.
 *   control shapes virev.ai draws nowhere, outside virev.ai (`offShapes`): a shape is a corner radius, a height and a text size. It
 *     counts, per rendered screen of `apps`, each shape of a one-line button or link with a fill or a border that no control of the
 *     reference screens of the same run has. Target 0, his first check of p22: "buttons, container, .. components are off style, ugly".
 *     On 12-01 04:02 KST the reference drew 32 shapes over 201 controls, and 7 shapes were off them: 4 on the blog's home, 2 on the
 *     portal's landing, 1 on its pricing page and 0 on its 6 dashboard screens (~/work/p477-common-designer/brief/hand-run.md).
 *     A 0 from a run in which a screen was not read is amber and says how many. The app rail is left out (`SHAPES`): every app draws it
 *     from one file, @virev/ui/rail/AppRail.svelte, and demo.virev.ai's pinned copy of it was 11 commits behind on 11-30, so the portal's
 *     rail rows read as off shape. The same lag holds for any shared part changed after the demo's pin, which d1's third light dates.
 * A light with nothing behind it is amber "not measured" with a source_error item: the chat database or the skill did not read, the
 * database holds no real room or no post of his in 30 days (`wrongSource`), the corrections ledger did not read (the repeats light), no
 * screen rendered, or the reference drew no control. A true 0 over 0 posts stays green and says so in a no_owner_posts item, with his
 * newest post and the count of posts under his name in test rooms: on 12-01 the first live run read 0 and 0 green while chat.sqlite held
 * 111 owner posts of the window, every one a walk's post in a test room.
 *
 * In the output and no light:
 *   screen_not_rendered items (`notRendered`): the page answered 400 or more, also when the browser then drew it, as the dev portal's API
 *     explorer did after a 500 in the 11-30 20:12 KST run, landed on a sign-in page, or did not show the screen's `expect` words outside
 *     the app rail within WORDS_WAIT_MS of its load. A screen that shows its app's `signedOut` words is a needs_sign_in item.
 *   boxed_container items: portal-sloppy-ui's `off_style_card` spots on the app screens, for p144: "이 존나 멍청한 container ui 없애
 *     make it feel premium". Four hand runs of 11-30 found 0 on every screen, the reference included.
 *   design_rule_finding items (`strictFindings`): the failed tests of each rule's `searchTests`, run in apps/search of this box's checkout
 *     with DESIGN_RULES_STRICT=1, which makes the rules still in warn-only mode strict. On 11-30 the 9 files ran 96 tests in 10 s at a peak of 0.7 GB, with 0 failed. CI runs the same files without the switch as
 *     search#test:unit, and the virev-demo rule tests as virev-demo#test:unit, so this helper runs no test CI already fails a commit on.
 *   rule_not_in_skill items: a rule he repeated in the window whose `skill` phrase the virev-design skill does not hold.
 *   rule_counts: his UI notes per rule over the last RULE_COUNT_DAYS days, in every room read.
 *   captions per screen: the lines under a title or a field, for the job's slop text check. virev.ai's own Settings shows such lines.
 *
 * Output: `{ lights, n, metrics, flagged, shotsDir, screens, notes }` to OUTPUT_FILE, else stdout. The shots are in
 * ~/work/designer/looks/<KST day-time>/<app>-<screen>.png, and the newest KEPT_RUNS folders stay.
 * The duty's definition is app-looks.duty.json beside this file. From apps/chat, this sets it on the designer:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/app-looks.duty.json)}" http://127.0.0.1:5184/api/agents/ag_5180-designer/duties
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/app-looks.ts [--screens <file>] [--rules <file>] [--notes <file>] [--kinds <file>]
 *   [--skill <virev-design folder>] [--db <chat.sqlite>] [--ledger <corrections.json>] [--repo <auto-sns-agent checkout>] [--shots <dir>]
 *   [--no-walk] [--no-tests] [--now <ISO time>] [--agent <agent id>]
 * The duty runner passes the duty's agent in DUTY_AGENT (apps/chat server/duty-run.ts); `--agent` names it for a run by hand.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import { holds } from "./memory-ideal.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY_MS = 86_400_000;
const KST_MS = 9 * 3_600_000;
const kstTime = (at: number): string => new Date(at + KST_MS).toISOString().slice(5, 16).replace("T", " ");
/** A week of mornings to look back over. A hand run's folder on 11-30 held 25 shots in 3.0 to 3.8 MB. */
const KEPT_RUNS = 7;
/**
 * Words of a post the skill's files must hold in a row for the post to count as quoted. Of his 51 UI posts of 11-29 and 11-30 outside
 * #sw-factory-build, the 7 the skill quotes share runs of 8 to 18 words with it and the other 44 share at most 3.
 */
export const QUOTE_WORDS = 6;
/** The days of his notes the rule_counts item counts, so the job sees which rule he repeats most this month. */
const RULE_COUNT_DAYS = 30;

export interface Screen { name: string; path: string; expect: string }
export interface App { name: string; folder: string; base: string; signedOut?: string; screens: Screen[] }
export interface ScreensFile { reference: App; apps: App[]; notWalked: { app: string; folder: string; why: string }[] }
/** One button or link with a fill or a border: its drawn corner radius, height and text size in px (0 with no text), and how many lines of its own text its box fits. */
export interface Shape { text: string; radius: number; height: number; font: number; lines: number; cls: string }
export interface ScreenRead {
  app: string; screen: string; url: string; reference: boolean; status?: number; final?: string; title?: string;
  /** The first words the screen showed outside the app rail, and whether its `expect` words were among all of them. */
  head?: string; seen?: boolean; signedOut?: boolean;
  shapes: Shape[]; boxes: string[]; captions: string[]; shot?: string; error?: string;
}
export interface OwnerPost { room: string; roomName: string; id: string; at: number; text: string }
/** A rule he already gave: the ledger corrections and the skill phrase that hold it, and the patterns of his own words for it. */
export interface DesignRule { key: string; rule: string; corrections: string[]; skill: string | null; skillSince: string | null; match: string[]; unless?: string; searchTests?: string[] }
export interface Correction { id: string; at?: string; status?: string }
/** A note of the window that repeats rules given before it. */
export interface Repeat { post: OwnerPost; rules: string[] }
/** One failed test of a rule's strict run in apps/search. */
export interface Finding { file: string; test: string; first: string }
export interface Note { id: string; posts: string[]; words: string; rule: string; match: string[] }
export interface NotesFile { notes: Note[]; not_design: { post: string; why: string }[] }

/**
 * The notes file, checked where it is read. On 12-02 the designer's sorting job had rewritten it in its own form, with no `posts` or
 * `match`, and the run died on "Cannot read properties of undefined (reading 'includes')" with both note lights not measured.
 */
export function parseNotesFile(raw: unknown, file: string): NotesFile {
  const fail = (what: string): never => { throw new Error(`${file}: ${what}, in the form {"notes":[{"id","posts":["<room id>/<post id>"],"words","rule","match":["a|b"]}],"not_design":[{"post","why"}]}`); };
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");
  if (typeof raw !== "object" || raw === null) return fail("not a JSON object");
  const { notes = [], not_design: notDesign = [] } = raw as { notes?: unknown; not_design?: unknown };
  if (!Array.isArray(notes) || !Array.isArray(notDesign)) return fail("notes or not_design is not a list");
  notes.forEach((note: Partial<Note>, at) => {
    if (typeof note?.id !== "string" || !strings(note.posts) || !strings(note.match)) fail(`notes[${at}] lacks a string id, a posts list or a match list`);
  });
  notDesign.forEach((row: { post?: unknown; why?: unknown }, at) => {
    if (typeof row?.post !== "string" || typeof row.why !== "string") fail(`not_design[${at}] lacks a string post or why`);
  });
  return { notes: notes as Note[], not_design: notDesign as NotesFile["not_design"] };
}

// ── The screens ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Why a screen did not render, or null when it did. A page that asks for a sign-in is read apart (`needsSignIn`). */
export function notRendered(read: ScreenRead): string | null {
  if (read.error) return read.error;
  if (read.status !== undefined && read.status >= 400) return `the page answered HTTP ${read.status}`;
  if (read.final && /\/(sign-in|login)\b/.test(new URL(read.final).pathname)) return `it landed on ${new URL(read.final).pathname}`;
  if (read.signedOut) return null;
  if (!read.seen) return `it did not show its words in ${WORDS_WAIT_MS / 1000} s; it showed "${read.head ?? ""}"`;
  return null;
}
export const needsSignIn = (read: ScreenRead): boolean => !read.error && read.signedOut === true;
const rendered = (read: ScreenRead): boolean => notRendered(read) === null && !needsSignIn(read);

/** A control's shape as the eye reads it: a full round end, or its corner radius, with its height and text size. */
export const shapeKey = (shape: Shape): string => `${shape.radius * 2 >= shape.height ? "round" : `${shape.radius}px`} corners, ${shape.height}px tall, ${shape.font ? `${shape.font}px` : "no"} text`;
/** A control whose box fits under two lines of its own text. A tile or a list row that is a button grows with what it holds, so it has no one shape. */
export const oneLine = (shape: Shape): boolean => shape.lines < 2;

/** A shape one app screen draws and no reference screen does, with the controls that have it. */
export interface OffShape { app: string; screen: string; shape: string; controls: { text: string; cls: string }[]; shot?: string }

/** The shapes the reference screens draw, and per app screen each shape drawn in none of them. */
export function offShapes(reads: readonly ScreenRead[]): { reference: Set<string>; referenceControls: number; off: OffShape[] } {
  const reference = new Set<string>();
  let referenceControls = 0;
  for (const read of reads) if (read.reference && rendered(read)) for (const shape of read.shapes.filter(oneLine)) { reference.add(shapeKey(shape)); referenceControls++; }
  const off: OffShape[] = [];
  for (const read of reads.filter(one => !one.reference && rendered(one))) {
    const byShape = new Map<string, OffShape>();
    for (const shape of read.shapes.filter(one => oneLine(one) && !reference.has(shapeKey(one)))) {
      const key = shapeKey(shape);
      const row = byShape.get(key) ?? { app: read.app, screen: read.screen, shape: key, controls: [], ...read.shot ? { shot: read.shot } : {} };
      row.controls.push({ text: shape.text, cls: shape.cls });
      byShape.set(key, row);
    }
    off.push(...byShape.values());
  }
  return { reference, referenceControls, off };
}

// ── His notes ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Words of a post about how a screen looks, for the posts ask-reads.ts has not labelled yet. It finds candidates for the job to sort, so
 * it errs toward too many: over his 460 labelled posts of 11-15 to 11-30 it has 51 of the 93 UI asks and 20 of the 367 others.
 * "slop" and "page" are left out: they had 27 of the others and 7 of the UI asks.
 */
export const DESIGN_WORDS = new RegExp([
  "\\bui\\b", "\\bux\\b", "design", "layout", "sidebar", "top ?bar", "\\bbuttons?\\b", "container", "component", "\\bsections?\\b", "\\btabs?\\b", "\\bicons?\\b", "\\blogos?\\b",
  "headline", "copywriting", "\\bpills?\\b", "dropdown", "select(or)?\\b", "hover", "animation", "popup", "modal", "\\bcards?\\b", "\\bchart", "\\bfont", "colou?r",
  "ugly", "premium", "minimal", "bento", "\\bfat\\b", "round", "padding", "align", "디자인", "버튼", "화면", "예쁘", "못생", "\\bscreen", "\\bview\\b", "picker", "landing",
].join("|"), "i");

const plain = (text: string): string => text.toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();

/** The longest run of words of `text` that `skill` holds in a row. */
export function quotedRun(text: string, skill: string): number {
  const words = plain(text).split(" ").filter(Boolean), hay = plain(skill);
  let best = 0;
  for (let from = 0; from + best < words.length; from++) {
    for (let to = from + best + 1; to <= words.length && hay.includes(words.slice(from, to).join(" ")); to++) best = to - from;
  }
  return best;
}

/** An agent row of chat.sqlite as `otherRepoRooms` reads it: its id, its home checkout and its DM. */
export interface RoomAgent { id: string; home?: string; room?: string }
/** A room row of chat.sqlite as `otherRepoRooms` reads it: its id and its member agents. */
export interface MemberRoom { id: string; members?: { agent: string }[] }

/**
 * The rooms whose posts are about another code base than the duty agent's: rooms where agents work and none of them works in the duty
 * agent's repo. A room's agents are its members, and for a DM the agent whose DM it is. A repo is the last folder of an agent's home,
 * since one checkout sits at a Mac path and a box path. On 12-02 this left out #sw-factory-build, whose UI posts are about sw factory's
 * own client in sieun-pi, as the screens file's typed room had. An agent that is missing or has no home throws.
 */
export function otherRepoRooms(agents: readonly RoomAgent[], rooms: readonly MemberRoom[], agentId: string): string[] {
  const repoOf = (agent: RoomAgent | undefined): string | null => (agent?.home ? basename(agent.home.replace(/\/+$/, "")) : null);
  const own = repoOf(agents.find(agent => agent.id === agentId));
  if (!own) throw new Error(`no agent ${agentId} with a home in chat.sqlite, so the rooms of its repo are unknown`);
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  return rooms.filter(room => {
    const inRoom = [...(room.members ?? []).map(member => byId.get(member.agent)), ...agents.filter(agent => agent.room === room.id)].filter((agent): agent is RoomAgent => agent !== undefined);
    return inRoom.length > 0 && !inRoom.some(agent => repoOf(agent) === own);
  }).map(room => room.id);
}

/** The agents and rooms of chat.sqlite for `otherRepoRooms`. */
export function roomAgents(dbPath: string): { agents: RoomAgent[]; rooms: MemberRoom[] } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const bodies = (table: string) => (db.prepare(`SELECT id, body FROM ${table}`).all() as { id: string; body: string }[]).map(row => ({ ...JSON.parse(row.body) as Record<string, unknown>, id: row.id }));
    return { agents: bodies("agents_agents") as unknown as RoomAgent[], rooms: bodies("rooms_rooms") as unknown as MemberRoom[] };
  } finally {
    db.close();
  }
}

/** His posts of the window about a screen: by the kinds file's label where it has one, else by DESIGN_WORDS, and none in a room of `leftOut`. */
export function uiPosts(posts: readonly OwnerPost[], kinds: Readonly<Record<string, { kind?: string }>>, leftOut: readonly string[]): OwnerPost[] {
  return posts.filter(post => {
    if (leftOut.includes(post.room)) return false;
    const kind = kinds[`${post.room}:${post.id}`]?.kind;
    return kind ? kind === "ui_build" || kind === "ui_judge" : DESIGN_WORDS.test(post.text);
  });
}

/** How the skill holds a post, or null when it does not: quoted, under a listed note the skill holds, or listed as no design note. */
export function heldBy(post: OwnerPost, skill: string, notes: NotesFile): string | null {
  const key = `${post.room}/${post.id}`;
  const out = notes.not_design.find(row => row.post === key);
  if (out) return `not a design note: ${out.why}`;
  const note = notes.notes.find(row => row.posts.includes(key));
  if (note && holds(skill, note.match)) return `note ${note.id}`;
  return quotedRun(post.text, skill) >= QUOTE_WORDS ? "quoted" : null;
}

export function unheldNotes(posts: readonly OwnerPost[], skill: string, notes: NotesFile): OwnerPost[] {
  return posts.filter(post => heldBy(post, skill, notes) === null);
}

/** The rule keys a note asks for, read from his own lines only: lines quoting someone ("> ...") are dropped first. */
export function rulesIn(rules: readonly DesignRule[], text: string): string[] {
  const own = text.split("\n").filter(line => !line.trimStart().startsWith(">")).join("\n");
  return rules.filter(rule => !(rule.unless && new RegExp(rule.unless, "i").test(own)) && rule.match.some(pattern => new RegExp(pattern, "i").test(own))).map(rule => rule.key);
}

/**
 * When each rule was given, and whether the skill holds its phrase: the earliest of its ledger corrections in force and, while the skill
 * holds the phrase, the day the phrase was written. A rule with neither date is not given yet and has no entry.
 */
export function givenRules(rules: readonly DesignRule[], skill: string, corrections: readonly Correction[]): Map<string, { at: number; inSkill: boolean }> {
  const inForce = new Map(corrections.filter(entry => entry.status !== "retired").map(entry => [entry.id, Date.parse(entry.at ?? "")]));
  const given = new Map<string, { at: number; inSkill: boolean }>();
  for (const rule of rules) {
    const inSkill = !!rule.skill && skill.includes(rule.skill);
    const dates = rule.corrections.flatMap(id => (inForce.has(id) ? [inForce.get(id)!] : []));
    if (inSkill && rule.skillSince) dates.push(Date.parse(`${rule.skillSince}T00:00:00Z`));
    const at = Math.min(...dates.filter(Number.isFinite));
    if (Number.isFinite(at)) given.set(rule.key, { at, inSkill });
  }
  return given;
}

/** The posts that repeat a rule given before them. A post the notes file sorts, as a note of its own or as no design note, is no repeat. */
export function repeatsOf(posts: readonly OwnerPost[], rules: readonly DesignRule[], given: ReadonlyMap<string, { at: number }>, notes: NotesFile): Repeat[] {
  const sorted = new Set([...notes.not_design.map(row => row.post), ...notes.notes.flatMap(note => note.posts)]);
  return posts.filter(post => !sorted.has(`${post.room}/${post.id}`))
    .map(post => ({ post, rules: rulesIn(rules, post.text).filter(key => (given.get(key)?.at ?? Infinity) < post.at) }))
    .filter(repeat => repeat.rules.length > 0);
}

/** His UI notes of the window, sorted: those that repeat a rule he gave, and of the rest those the skill does not hold. */
export function sortNotes(ui: readonly OwnerPost[], skill: string, notes: NotesFile, rules: readonly DesignRule[], corrections: readonly Correction[]): { unheld: OwnerPost[]; repeats: Repeat[]; notInSkill: string[] } {
  const given = givenRules(rules, skill, corrections);
  const repeats = repeatsOf(ui, rules, given, notes);
  const repeated = new Set(repeats.map(repeat => repeat.post));
  const notInSkill = [...new Set(repeats.flatMap(repeat => repeat.rules))].filter(key => !given.get(key)!.inSkill);
  return { unheld: unheldNotes(ui.filter(post => !repeated.has(post)), skill, notes), repeats, notInSkill };
}

/** What one read of chat.sqlite gave: his posts in real rooms, how many real rooms there are, and his posts in test rooms, which walks write under his name. */
export interface PostsRead { posts: OwnerPost[]; realRooms: number; inTestRooms: OwnerPost[] }

/**
 * The owner's posts since `since`, read from chat.sqlite as area-review.ts reads it. A real room is no test and no archived room. A walk
 * posts as the owner in its own test room, so those posts are kept apart: on 12-01 the 24 h to 15:02 KST held 111 posts under his name,
 * all in test rooms, and 0 in a real room, where his newest post was 28 h old.
 */
export function ownerPosts(dbPath: string, since: number): PostsRead {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const out: PostsRead = { posts: [], realRooms: 0, inTestRooms: [] };
    const read = db.prepare("SELECT body FROM posts WHERE room = ?");
    for (const { id, body } of db.prepare("SELECT id, body FROM rooms_rooms").all() as { id: string; body: string }[]) {
      const room = JSON.parse(body) as { name?: string; kind?: string; test?: boolean; archived?: boolean };
      if (room.archived && !room.test) continue;
      if (!room.test) out.realRooms++;
      for (const row of read.iterate(id) as Iterable<{ body: string }>) {
        const post = JSON.parse(row.body) as { id?: string; author?: string; text?: string; at?: number; deletedAt?: number; testSend?: unknown };
        if (typeof post.at !== "number" || post.at < since || post.author !== "owner" || post.deletedAt !== undefined || !post.id) continue;
        const one = { room: id, roomName: room.name ? `#${room.name}` : id, id: post.id, at: post.at, text: post.text ?? "" };
        if (room.test || post.testSend) out.inTestRooms.push(one);
        else out.posts.push(one);
      }
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Why a read is not the live chat's rooms, or null when it is: it holds no real room, or no post of his in a real room in the last
 * RULE_COUNT_DAYS days. The live database held 566 such posts on 12-01, so 0 in 30 days is a wrong or empty file, never a quiet month.
 * Without this an empty database read as 0 notes, and both note lights were green over nothing.
 */
export function wrongSource(read: PostsRead, dbPath: string): string | null {
  if (!read.realRooms) return `${dbPath} holds no room that is not a test or archived room, so it is not the live chat's database`;
  if (!read.posts.length) return `${dbPath} holds no post of his in a real room in the last ${RULE_COUNT_DAYS} days (${read.realRooms} real rooms read), so it is not the live chat's database`;
  return null;
}

/** The skill's text as an agent loads it: SKILL.md and each references/*.md of the folder. */
export function skillText(dir: string): string {
  const refs = join(dir, "references");
  const files = [join(dir, "SKILL.md"), ...(existsSync(refs) ? readdirSync(refs).filter(name => name.endsWith(".md")).sort().map(name => join(refs, name)) : [])];
  return files.map(file => readFileSync(file, "utf8")).join("\n");
}

// ── The lights ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Looks {
  reads: readonly ScreenRead[];
  notes: {
    read: number; ui: OwnerPost[]; unheld: OwnerPost[]; repeats: Repeat[]; notInSkill: string[]; ruleCounts?: Record<string, number>;
    /** Why the repeats were not counted, when the corrections ledger, which dates most rules, did not read. */
    repeatsError?: string;
    /** His posts of the window in test rooms, and his newest post in a real room, so a count over 0 posts can be checked. */
    inTestRooms?: number; newest?: OwnerPost;
    /** A source with a stand-in that the lights still hold on, such as a missing kinds file. */
    warnings?: string[];
  } | { error: string };
  /** Why the walk read no screen, when the box browser did not start or stopped. */
  walkError?: string;
  /** The strict run of the rules' apps/search tests; absent when the run was left out. */
  ruleTests?: { ran: number; findings: Finding[] } | { error: string };
}
interface Flag { kind: string; at?: number; sig?: string; excerpt: string }

export function looksOutput(looks: Looks): { lights: Light[]; n: number; metrics: Record<string, number>; flagged: Flag[] } {
  const { reads, notes, ruleTests } = looks;
  const failed = reads.filter(read => notRendered(read) !== null);
  const locked = reads.filter(needsSignIn);
  const shapes = offShapes(reads);
  const appsRendered = reads.filter(read => !read.reference && rendered(read));
  const boxes = appsRendered.reduce((sum, read) => sum + read.boxes.length, 0);
  const referenceBoxes = reads.filter(read => read.reference && rendered(read)).reduce((sum, read) => sum + read.boxes.length, 0);
  // No reference control means no shape to compare with, so the count says nothing.
  const compared = shapes.referenceControls > 0 ? appsRendered.length : 0;
  const missed = failed.length + locked.length;
  const shapeLight = light("control shapes virev.ai draws nowhere, outside virev.ai", shapes.off.length, "<=", 0, "", compared);
  const lights: Light[] = [
    light("his UI notes of the last day not in the virev-design skill", "error" in notes ? undefined : notes.unheld.length, "<=", 0),
    light("his UI notes of the last day that repeat a rule he already gave", "error" in notes || notes.repeatsError ? undefined : notes.repeats.length, "<=", 0),
    shapeLight.color === "green" && missed ? { ...shapeLight, value: `0, with ${missed} screen${missed === 1 ? "" : "s"} not read`, color: "amber" } : shapeLight,
  ];
  const line = (post: OwnerPost): string => `${post.roomName} ${post.id}: ${post.text.replace(/\s+/g, " ").slice(0, 300)}`;
  const flagged: Flag[] = [
    ..."error" in notes ? [{ kind: "source_error", excerpt: `his posts were not read: ${notes.error}` }] : [
      ...notes.repeatsError ? [{ kind: "source_error", excerpt: `his repeated rules were not counted: ${notes.repeatsError}` }] : [],
      ...(notes.warnings ?? []).map((excerpt): Flag => ({ kind: "source_error", excerpt })),
      ...notes.read === 0 ? [{ kind: "no_owner_posts", excerpt: `He wrote no post in a real room in the 24 h window, so both note counts are 0 over 0 posts. ` +
        `${notes.newest ? `His newest post in a real room is ${notes.newest.roomName} ${notes.newest.id} of ${kstTime(notes.newest.at)} KST. ` : ""}` +
        `${notes.inTestRooms ?? 0} posts under his name in the window are in test rooms, which walks write.` }] : [],
      ...notes.unheld.map((post): Flag => ({ kind: "design_note", at: post.at, sig: `${post.room}/${post.id}`, excerpt: line(post) })),
      ...notes.repeats.map(({ post, rules }): Flag => ({ kind: "design_rule_repeat", at: post.at, sig: `${post.room}/${post.id}`, excerpt: `repeats ${rules.join(", ")}. ${line(post)}` })),
      ...notes.notInSkill.map((key): Flag => ({ kind: "rule_not_in_skill", sig: key, excerpt: `he repeated the rule ${key}, and the virev-design skill does not hold its phrase` })),
      ...notes.ruleCounts ? [{ kind: "rule_counts", excerpt: `his UI notes per rule, last ${RULE_COUNT_DAYS} days: ${Object.entries(notes.ruleCounts).map(([key, count]) => `${key} ${count}`).join(", ")}` }] : [],
    ],
    ...looks.walkError ? [{ kind: "source_error", excerpt: `the walk read no screen: ${looks.walkError}` }] : [],
    ...failed.map((read): Flag => ({ kind: "screen_not_rendered", sig: `${read.app}/${read.screen}`, excerpt: `${read.app}, ${read.screen} (${read.url}): ${notRendered(read)}` })),
    ...locked.map((read): Flag => ({ kind: "needs_sign_in", sig: `${read.app}/${read.screen}`, excerpt: `${read.app}, ${read.screen} (${read.url}) asks for a sign-in, so its screen was not read` })),
    ...shapes.off.map((row): Flag => ({
      kind: "off_shape", sig: `${row.app}/${row.screen}/${row.shape}`,
      excerpt: `${row.app}, ${row.screen}: ${row.controls.length} with ${row.shape}, such as "${row.controls[0]!.text}" (class "${row.controls[0]!.cls}")${row.shot ? `, shot ${row.shot}` : ""}`,
    })),
    ...appsRendered.flatMap(read => read.boxes.map((box): Flag => ({ kind: "boxed_container", sig: `${read.app}/${read.screen}/${box.slice(0, 40)}`, excerpt: `${read.app}, ${read.screen}: a bordered box around "${box}"${read.shot ? `, shot ${read.shot}` : ""}` }))),
    ...!ruleTests ? [] : "error" in ruleTests ? [{ kind: "source_error", excerpt: `the strict run of the design rule tests in apps/search gave no result: ${ruleTests.error}` }]
      : ruleTests.findings.map((finding): Flag => ({ kind: "design_rule_finding", sig: `${finding.file}/${finding.test}`, excerpt: `${finding.file}, ${finding.test}: ${finding.first}` })),
  ];
  return {
    lights, n: reads.length + ("error" in notes ? 0 : notes.read),
    metrics: {
      ..."error" in notes ? {} : {
        ui_notes_unheld: notes.unheld.length, ...notes.repeatsError ? {} : { ui_notes_repeated: notes.repeats.length }, ui_notes_24h: notes.ui.length, owner_posts_24h: notes.read,
        owner_posts_in_test_rooms_24h: notes.inTestRooms ?? 0, rules_not_in_skill: notes.notInSkill.length,
      },
      screens: reads.length, screens_not_rendered: failed.length, screens_need_sign_in: locked.length,
      reference_controls: shapes.referenceControls, reference_shapes: shapes.reference.size, off_shapes: shapes.off.length,
      off_shape_controls: shapes.off.reduce((sum, row) => sum + row.controls.length, 0),
      boxed_containers: boxes, reference_boxes: referenceBoxes,
      ...ruleTests && !("error" in ruleTests) ? { design_rule_tests_run: ruleTests.ran, design_rule_findings: ruleTests.findings.length } : {},
    },
    flagged,
  };
}

// ── The rules' tests ─────────────────────────────────────────────────────────────────────────────────────────────────

interface VitestReport { testResults?: { name?: string; assertionResults?: { fullName?: string; status?: string; failureMessages?: string[] }[] }[] }

/** The failed tests of a vitest JSON report over `tests`, or why it is no reading: a listed file with no result was not run. */
export function strictFindings(report: VitestReport, tests: readonly string[]): { ran: number; findings: Finding[] } | { error: string } {
  const files = report.testResults ?? [];
  const absent = tests.filter(test => !files.some(file => (file.name ?? "").endsWith(test)));
  if (absent.length) return { error: `vitest wrote no result for ${absent.join(", ")}` };
  const results = files.flatMap(file => (file.assertionResults ?? []).map(result => ({ file: (file.name ?? "").replace(/^.*\/apps\/search\//, "apps/search/"), result })));
  return {
    ran: results.length,
    findings: results.filter(({ result }) => result.status === "failed").map(({ file, result }) => ({ file, test: result.fullName ?? "", first: (result.failureMessages?.[0] ?? "").split("\n")[0]!.slice(0, 200) })),
  };
}

/** Runs each rule's `searchTests` in `repo`/apps/search with every warn-only rule strict. vitest exits 1 on a failed test, so only its report is read. */
export async function runStrictTests(rules: readonly DesignRule[], repo: string): Promise<{ ran: number; findings: Finding[] } | { error: string }> {
  const tests = [...new Set(rules.flatMap(rule => rule.searchTests ?? []))];
  const dir = mkdtempSync(join(tmpdir(), "app-looks-"));
  const report = join(dir, "report.json");
  try {
    await new Promise<void>(done => execFile("pnpm", ["exec", "vitest", "run", ...tests, "--reporter=json", `--outputFile=${report}`],
      { cwd: join(repo, "apps/search"), env: { ...process.env, DESIGN_RULES_STRICT: "1" }, maxBuffer: 64 * 1024 * 1024 }, () => done()));
    return strictFindings(JSON.parse(readFileSync(report, "utf8")) as VitestReport, tests);
  } catch (error) {
    return { error: errorText(error) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── The walk ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Runs in the page: every visible button and link with a fill or a border, outside the app rail and Clerk's and Scalar's own widgets. A
 * control with no text of its own, such as a switch, has no text size.
 */
export const SHAPES = `() => {
  const SKIP = '[data-testid="app-sidebar"], [data-rail], [class*="cl-"], .scalar-app, .scalar-api-reference, [aria-hidden="true"], .sr-only';
  const shown = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1 || r.right <= 0 || r.bottom + scrollY <= 0) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
  const alpha = (c) => { const m = /rgba?\\(([^)]+)\\)/.exec(c); if (!m) return c === 'transparent' ? 0 : 1; const p = m[1].split(/[,/ ]+/).filter(Boolean); return p.length > 3 ? parseFloat(p[3]) : 1; };
  const half = (n) => Math.round(n * 2) / 2;
  const out = [];
  for (const el of document.body.querySelectorAll('button, [role=button], a, input[type=submit], input[type=button]')) {
    if (el.closest(SKIP) || !shown(el)) continue;
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    const top = parseFloat(s.borderTopWidth) || 0;
    if (!(alpha(s.backgroundColor) > 0.04 || (top >= 1 && alpha(s.borderTopColor) > 0.04))) continue;
    const font = parseFloat(s.fontSize), line = s.lineHeight === 'normal' ? font * 1.2 : parseFloat(s.lineHeight);
    const inner = r.height - (parseFloat(s.paddingTop) || 0) - (parseFloat(s.paddingBottom) || 0) - top - (parseFloat(s.borderBottomWidth) || 0);
    out.push({ text: (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 80), radius: half(parseFloat(s.borderTopLeftRadius) || 0), height: Math.round(r.height), font: (el.innerText || '').trim() ? half(font) : 0, lines: Math.round(inner / line * 10) / 10, cls: String(el.className).slice(0, 120) });
  }
  return out;
}`;

/** Runs in the page: the text the screen shows outside the app rail. A page still loading shows its rail and a skeleton with no text. */
export const CONTENT = `() => { const rail = document.querySelector('[data-testid="app-sidebar"]'); const all = document.body.innerText; return rail && rail.innerText ? all.replace(rail.innerText, '') : all; }`;
const WORDS_SHOW = `(words) => (${CONTENT})().toLowerCase().replace(/\\s+/g, ' ').includes(words)`;
/**
 * How long a screen has to show its words after its load event. One screen's read is one box browser call, which ends at 110 s
 * (portal-sloppy-ui.ts), and the load may take 60 s and the network wait 15 s of it. In the 11-30 20:00 KST run, at a box load of 400, the
 * dev portal's dashboard pages still showed their loading skeleton 16.5 s after load.
 */
const WORDS_WAIT_MS = 30_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);
const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Opens every screen once, reads it and saves its screenshot under `shotsDir`. The waits are portal-sloppy-ui.ts `visitCode`'s. */
export async function walk(file: ScreensFile, shotsDir: string): Promise<ScreenRead[]> {
  const legacy = "../../../../legacy/prime/user-history/scripts/duties";
  const { BoxBrowser } = await import(`${legacy}/box-browser.ts`) as typeof import("../../../../legacy/prime/user-history/scripts/duties/box-browser.ts");
  const { EXTRACT, classify } = await import(`${legacy}/portal-sloppy-ui.ts`) as typeof import("../../../../legacy/prime/user-history/scripts/duties/portal-sloppy-ui.ts");
  mkdirSync(shotsDir, { recursive: true });
  const reads: ScreenRead[] = [];
  const browser = BoxBrowser.start();
  try {
    await browser.run(`globalThis.looksTab = await openTab(); console.log("{}")`, 60_000);
    for (const [app, reference] of [[file.reference, true], ...file.apps.map(one => [one, false] as const)] as [App, boolean][]) {
      for (const screen of app.screens) {
        const url = app.base + screen.path, shot = join(shotsDir, `${slug(app.name)}-${slug(screen.name)}.png`);
        const base = { app: app.name, screen: screen.name, url, reference };
        try {
          const raw = await browser.run(`
const p = globalThis.looksTab;
const response = await p.goto(${JSON.stringify(url)}, { waitUntil: "load", timeout: 60000 });
await p.waitForFunction(${WORDS_SHOW}, ${JSON.stringify(plain(screen.expect))}, { timeout: ${WORDS_WAIT_MS} }).catch(() => {});
await p.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
await sleep(1500);
const read = await p.evaluate(${EXTRACT});
const shapes = await p.evaluate(${SHAPES});
const words = await p.evaluate(${CONTENT});
await p.screenshot({ path: ${JSON.stringify(shot)} }).catch(() => {});
console.log(JSON.stringify({ status: response ? response.status() : undefined, final: p.url(), title: await p.title(), words, shapes, read }));`, 110_000);
          const page = JSON.parse(raw.trim().split("\n").at(-1)!) as { status?: number; final: string; title: string; words: string; shapes: Shape[]; read: Parameters<typeof classify>[0] };
          const spots = classify({ ...page.read, url: page.final }, screen.path, "empty");
          reads.push({
            ...base, status: page.status, final: page.final, title: page.title, head: plain(page.words).slice(0, 160), seen: plain(page.words).includes(plain(screen.expect)),
            signedOut: !!app.signedOut && plain(page.words).includes(plain(app.signedOut)), shapes: page.shapes,
            boxes: spots.filter(spot => spot.kind === "off_style_card").map(spot => spot.text), captions: spots.filter(spot => spot.kind === "explainer_caption").map(spot => spot.text),
            ...existsSync(shot) ? { shot } : {},
          });
        } catch (error) {
          reads.push({ ...base, shapes: [], boxes: [], captions: [], error: errorText(error) });
        }
      }
    }
  } finally {
    await browser.close();
  }
  return reads;
}

/** Deletes all but the newest KEPT_RUNS run folders of `dir`; their names sort by time. */
function prune(dir: string): void {
  const runs = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{6}-\d{4}$/.test(entry.name)).map(entry => entry.name).sort();
  for (const name of runs.slice(0, -KEPT_RUNS)) rmSync(join(dir, name), { recursive: true, force: true });
}

const readJson = <T>(file: string, empty: T): T => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : empty);

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    screens: { type: "string" }, rules: { type: "string" }, notes: { type: "string" }, kinds: { type: "string" }, skill: { type: "string" }, db: { type: "string" },
    ledger: { type: "string" }, repo: { type: "string" }, shots: { type: "string" }, "no-walk": { type: "boolean" }, "no-tests": { type: "boolean" }, now: { type: "string" },
    agent: { type: "string" },
  } });
  const now = values.now ? Date.parse(values.now) : Date.now();
  const file = JSON.parse(readFileSync(values.screens ?? join(HERE, "app-looks.screens.json"), "utf8")) as ScreensFile;
  const shotsRoot = values.shots ?? join(homedir(), "work/designer/looks");
  const shotsDir = join(shotsRoot, new Date(now + KST_MS).toISOString().slice(2, 16).replace(/[-:]/g, "").replace("T", "-"));
  const repo = values.repo ?? join(homedir(), "Documents/Github/auto-sns-agent");
  const { rules } = JSON.parse(readFileSync(values.rules ?? join(HERE, "app-looks.rules.json"), "utf8")) as { rules: DesignRule[] };
  // The tests share nothing with the walk, so they run beside it.
  const ruleTests = values["no-tests"] ? undefined : runStrictTests(rules, repo);
  let notes: Looks["notes"];
  try {
    const skill = skillText(values.skill ?? join(repo, ".agents/skills/workflows/virev-design"));
    const dbPath = values.db ?? join(process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"), "chat.sqlite");
    const inWindow = (post: OwnerPost): boolean => post.at <= now && post.at >= now - DAY_MS;
    const read = ownerPosts(dbPath, now - RULE_COUNT_DAYS * DAY_MS);
    const wrong = wrongSource(read, dbPath);
    if (wrong) throw new Error(wrong);
    const month = read.posts.filter(post => post.at <= now);
    const posts = month.filter(inWindow);
    // The ledger dates most rules, so without it a repeat of a rule only the ledger holds would not count: the repeats light is not measured.
    const ledgerFile = values.ledger ?? join(homedir(), ".prime/agent/browser-chat/corrections.json");
    const ledger = existsSync(ledgerFile) ? (JSON.parse(readFileSync(ledgerFile, "utf8")) as { corrections?: Correction[] }).corrections : undefined;
    const repeatsError = ledger?.length ? undefined : `the corrections ledger ${ledgerFile} ${ledger ? "holds no correction" : "is missing"}`;
    const corrections = ledger ?? [];
    const kindsFile = values.kinds ?? join(homedir(), "work/ask-reads/kinds.json");
    const kinds = readJson<{ kinds?: Record<string, { kind?: string }> }>(kindsFile, {}).kinds ?? {};
    const warnings = existsSync(kindsFile) ? [] : [`the kinds file ${kindsFile} is missing, so his UI posts were found by DESIGN_WORDS alone`];
    const notesFile = values.notes ?? join(homedir(), "work/designer/design-notes.json");
    const listed = parseNotesFile(readJson<unknown>(notesFile, {}), notesFile);
    const agentId = values.agent ?? process.env.DUTY_AGENT;
    if (!agentId) throw new Error("no agent: the duty runner sets DUTY_AGENT, and a run by hand passes --agent <agent id>");
    const { agents, rooms } = roomAgents(dbPath);
    const leftOut = otherRepoRooms(agents, rooms, agentId);
    const ui = uiPosts(posts, kinds, leftOut);
    const ruleCounts = Object.fromEntries(rules.map(rule => [rule.key, 0]));
    for (const post of uiPosts(month, kinds, leftOut)) for (const key of rulesIn(rules, post.text)) ruleCounts[key]!++;
    notes = {
      read: posts.length, ui, ...sortNotes(ui, skill, listed, rules, corrections), ruleCounts,
      ...repeatsError ? { repeatsError } : {}, inTestRooms: read.inTestRooms.filter(inWindow).length, ...month.length ? { newest: month.reduce((a, b) => (b.at > a.at ? b : a)) } : {}, warnings,
    };
  } catch (error) {
    notes = { error: errorText(error) };
  }
  // A box browser that does not start leaves the screens unread: the lights of the notes still hold, and the shape light is not measured.
  let walkError: string | undefined;
  const reads = values["no-walk"] ? [] : await walk(file, shotsDir).catch((error: unknown) => { walkError = errorText(error); return [] as ScreenRead[]; });
  if (!values["no-walk"]) prune(shotsRoot);
  const tested = await ruleTests;
  const output = looksOutput({ reads, notes, ...walkError ? { walkError } : {}, ...tested ? { ruleTests: tested } : {} });
  const json = JSON.stringify({
    ...output, shotsDir, notWalked: file.notWalked,
    screens: reads.map(read => { const { shapes, ...rest } = read; return { ...rest, controls: shapes.length, rendered: rendered(read) }; }),
    notes: "error" in notes ? notes : {
      read: notes.read, ui: notes.ui.map(post => `${post.room}/${post.id}`), unheld: notes.unheld.map(post => `${post.room}/${post.id}`),
      repeats: notes.repeats.map(({ post, rules: keys }) => ({ post: `${post.room}/${post.id}`, rules: keys })),
    },
  }, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
