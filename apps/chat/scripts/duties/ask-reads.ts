/**
 * Duty helper: did the sessions that answered the owner's asks make the reads their kind of ask names (owner's words,
 * #1128-api-portal-v2-dev p67, 11-30, c260: "HAVE A CLEAR DEFININTION OF WHICH SKILLS, WHICH TOOL CALLS (like history read) should be read
 * for each query, and check whether that actually happens."). The definition is `ask-reads.md` beside this file: one block per kind of ask with a
 * `Before the answer` line, and a Marks section with the words a transcript shows for each read. This file holds no second copy of the
 * kinds, the reads or the mark words. Three things are built in: a skill name (a call that reads the skill's files and gets over 1,000
 * characters back), a tool name (a call of that tool) and the mark whose Marks line starts with "built in" (an image came back in a tool
 * result, or with `built in, a tool result shows "<text>"` a result held that text). A Marks word that joins words with " & " counts only when the call holds every one of them, such as a skill path and a write. A
 * backticked name with a `/`, a `.` or a port and no Marks line is an address, which counts in any call that is no message, no job brief
 * and no post. A port alone, such as `:5184`, counts only where a page is opened: with a path after it that is no `/api/`, or in a call that
 * drives a browser. Any other name has no mark: the helper prints it and exits 1.
 *
 * What it counts, for each of his posts of the window that a real agent got (`asksOf` of open-asks.ts) and each agent the post names, or
 * each agent it reached when it names none:
 *   1. The kind, from one model call per post, kept in `KINDS_FILE`. A row with `hand: true` is a person's and no run overwrites it. A
 *      verdict with a second kind and no hand row is `unsure` and stays out of the headline.
 *   2. The sessions that worked on it: the comm thread turn the post's delivery started, the pieces of the work thread that turn's
 *      messages started, the jobs spawned there whose brief holds the post's message id or names the post and its room, their children,
 *      the pieces their reports started, and the pieces that posted or edited the agent's reply. A job spawned elsewhere in the work
 *      thread whose brief holds the id is linked when it started before the last edit of the agent's reply. So is a root job thread of
 *      the agent on this box whose brief or a message to it holds the id, also when its comm thread runs on another box. A job that is
 *      linked only by its place is a candidate and is not counted.
 *   3. Each `;` part of the kind's `Before the answer` line is done when a call before the agent's last post or edit in the ask's
 *      thread has the mark of one of its names. A `Not firm yet` part is checked and shown and stays out of the headline.
 *   4. Each section with a `When` line, of any kind: every linked thread or job whose call shows the `When` mark makes each part of its
 *      `Before the first such call` line itself, in an entry before its first such call. Such a part is firm.
 * `asks_all_reads_pct` is the asks with every part done, of the asks checked. An ask is not checked when its kind names nothing firm, when a
 * thread file is on another box, when the agent posted nothing and handed nothing on, or when the work was handed on and no answer is
 * posted yet. Each miss is a candidate: the agent or a person reads the session before calling it a miss.
 *
 * Usage, from apps/chat: OUTPUT_FILE=<file> node --import tsx scripts/duties/ask-reads.ts [--hours 24 | --days 14] [--age-hours 0]
 *   [--now <ISO time>] [--rooms <room id,...>] [--definition <file>] [--kinds <file>] [--run-file <file>] [--data-dir <dir>]
 *   [--threads-dir <dir>] [--server <url>] [--judge-ms <ms>] [--parallel <n>] [--json] [--ui-rule <svelte.md>] [--journal <dir>] [--no-shots]
 * The tables for a person print to stdout and the `{n, metrics, lights, flagged}` JSON goes to OUTPUT_FILE. Without OUTPUT_FILE, `--json`
 * prints the JSON to stdout and nothing else. `--run-file` gets every ask and agent pair with its links and parts.
 *   --seed <B-labels.json>   loads hand-read kinds into the kinds file and exits
 *   --agents-table           prints the table a rule 13 of config/AGENTS.md would hold and exits. No such rule is there today: a row goes
 *                            in on the day a blind run shows it moves a read.
 *   --page-rows              prints the definition for the wiki page as JSON, `{rows, rightSources}`, and exits
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, matchesGlob, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AgentStore, type AgentRecord, type RoomPost } from "../../server/agent-store.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import { ASK_AGE_MS, asksOf, type Ask, type AskJudge } from "./open-asks.ts";
import { ASK_JUDGE_MS, ASK_PARALLEL, serverAskJudge } from "./relay-posts.ts";

export const DEFINITION_FILE = join(dirname(fileURLToPath(import.meta.url)), "ask-reads.md");
export const KINDS_FILE = join(homedir(), "work/ask-reads/kinds.json");
const RUNS_DIR = join(homedir(), "work/ask-reads/runs");
/** The flagged kind of one agent's jobs that wrote a screen file with a read of the UI reading list missing or not shown first (p610). */
export const SCREEN_KIND = "screen_write_before_reads";
/** The label of the headline light, which duty d4's helper `owner-style.ts` shows on its card. */
export const READS_LABEL = "his asks with every named read made before the answer";
const SHOTS_DIR = join(homedir(), "work/p444-shots-opened");
const LIVE_DATA_DIR = join(homedir(), ".pi/agent/chat");

// ---------- the definition

/** `markupOnly`: the part starts "for a markup change, " and is owed only by a pair whose sessions changed markup (`changesMarkup`). */
export interface Part { text: string; tokens: string[]; markupOnly?: true }
export interface Kind {
  key: string; name: string; paragraph: string; posts: string[];
  before: string | null; notFirm: string | null; from: string | null; inRule13: boolean;
  parts: Part[]; notFirmParts: Part[];
}
/**
 * A read every kind of ask needs once a linked thread or job makes a call: a section with a `When` line, such as the wiki skill before
 * the first page write (c283). Each thread or job whose call shows the trigger's mark makes the parts itself, before its first such call.
 */
export interface When { name: string; trigger: Part; parts: Part[]; from: string | null }
/** A Marks line: its words, "built in" for an image in a tool result, or the text a tool result must show. */
export type MarkLine = string[] | "built in" | { shows: string };
export interface Definition { kinds: Kind[]; marks: Map<string, MarkLine>; rightSources: string[]; whens: When[] }
export type Mark =
  | { how: "image" }
  | { how: "shows"; text: string }
  | { how: "skill"; skill: string }
  | { how: "tool"; tool: string }
  | { how: "address"; text: string }
  | { how: "port"; text: string; browser: string[] }
  | { how: "words"; words: string[] };

const tokensOf = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map(m => m[1]!);

const MARKUP_ONLY = "for a markup change, ";

const partsOf = (line: string | null): Part[] =>
  (line ?? "").split(";").map(text => text.trim().replace(/\.$/, "")).filter(Boolean)
    .map(text => ({ text, tokens: tokensOf(text), ...(text.startsWith(MARKUP_ONLY) ? { markupOnly: true as const } : {}) }));

const RIGHT_SOURCES = "Where the right number lives";

/**
 * The kinds in file order, the Marks section and the bullets of the section on where the right number lives. A kind is a heading
 * `## key: Name` whose key is lower case letters and underscores. Any other heading is no kind, and nothing in its text is checked.
 */
export function parseDefinition(text: string): Definition {
  const kinds: Kind[] = [];
  const marks = new Map<string, MarkLine>();
  let rightSources: string[] = [];
  const whens: When[] = [];
  for (const block of text.split(/^## /m).slice(1)) {
    const [heading = "", ...lines] = block.split("\n");
    if (heading.trim() === RIGHT_SOURCES) rightSources = lines.filter(line => line.startsWith("- ")).map(line => line.slice(2).trim());
    if (heading.trim() === "Marks") {
      for (const line of lines) {
        const row = /^- `([^`]+)`: (.*)$/.exec(line);
        if (!row) continue;
        // A word keeps its trailing space: "select " and "ssh " are in the file to keep "selected" and "sshd" out.
        const shows = /^built in, a tool result shows "([^"]+)"/.exec(row[2]!)?.[1];
        marks.set(row[1]!, shows ? { shows } : row[2]!.startsWith("built in") ? "built in" : row[2]!.split(",").map(word => word.replace(/^\s+/, "")).filter(word => word.trim()));
      }
      continue;
    }
    const labelled = (label: string): string | null => lines.find(line => line.startsWith(`${label}: `))?.slice(label.length + 2).trim() ?? null;
    const when = partsOf(labelled("When"))[0];
    if (when) {
      whens.push({ name: heading.trim(), trigger: when, parts: partsOf(labelled("Before the first such call")), from: labelled("From") });
      continue;
    }
    const head = /^([a-z_]+): (.+)$/.exec(heading.trim());
    if (!head) continue;
    const before = labelled("Before the answer");
    const notFirm = labelled("Not firm yet");
    kinds.push({
      key: head[1]!, name: head[2]!,
      paragraph: lines.find(line => line.trim() && !line.startsWith("- ") && !/^(Before the answer|Not firm yet|From): /.test(line))?.trim() ?? "",
      posts: lines.filter(line => line.startsWith("- ")).map(line => line.slice(2).trim()),
      before, notFirm, from: labelled("From"), inRule13: !lines.some(line => line.trim() === "Not in rule 13 yet."),
      parts: partsOf(before), notFirmParts: partsOf(notFirm),
    });
  }
  return { kinds, marks, rightSources, whens };
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The Marks line whose words say a call drives a browser. A port alone, such as `:5184`, counts by it. */
const BROWSER_MARK = "open the page in a browser";

/**
 * What a name in a part counts by, or null when nothing can check it. A name with a Marks line counts by that line. The file writes a
 * skill as "the skill `name`". A port alone is a colon and digits. An address holds a `/`, a `.` or a port. A tool is named as every chat
 * tool is, in lower case with an underscore.
 */
export function markOf(def: Definition, part: Part, token: string): Mark | null {
  const listed = def.marks.get(token);
  if (listed === "built in") return { how: "image" };
  if (Array.isArray(listed)) return { how: "words", words: listed };
  if (listed) return { how: "shows", text: listed.shows };
  if (new RegExp(`\\bskill \`${escaped(token)}\``).test(part.text)) return { how: "skill", skill: token };
  if (/^:\d+$/.test(token)) { const browser = def.marks.get(BROWSER_MARK); return { how: "port", text: token, browser: Array.isArray(browser) ? browser : [] }; }
  if (/[/.]|:\d/.test(token)) return { how: "address", text: token };
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(token)) return { how: "tool", tool: token };
  return null;
}

/** Every name of every part with nothing to check it by, as "kind: name". */
export function unmarked(def: Definition): string[] {
  return [
    ...def.kinds.map(kind => ({ label: kind.key, parts: [...kind.parts, ...kind.notFirmParts] })),
    ...def.whens.map(when => ({ label: when.name, parts: [when.trigger, ...when.parts] })),
  ].flatMap(({ label, parts }) => parts.flatMap(part => part.tokens.filter(token => !markOf(def, part, token)).map(token => `${label}: \`${token}\``)));
}

const marksOf = (def: Definition, how: "skill" | "address"): string[] =>
  [...new Set([...def.kinds.flatMap(kind => [...kind.parts, ...kind.notFirmParts]), ...def.whens.flatMap(when => when.parts)]
    .flatMap(part => part.tokens.filter(token => markOf(def, part, token)?.how === how)))];

/**
 * The table for a rule 13 of config/AGENTS.md, which that file does not hold today: one row per kind in file order, with the `;` parts
 * of its `Before the answer` line that hold a name that is no skill, since a skill's description says when to read it. A name with a
 * Marks line prints as plain words, and a tool or an address keeps its backticks. A kind with the line "Not in rule 13 yet." or with no
 * such part has no row.
 */
export function agentsTable(def: Definition): string[] {
  const rows = def.kinds.flatMap(kind => {
    if (!kind.inRule13) return [];
    // A skill's description says when to read it, and a text a tool result shows is no read the agent makes.
    const parts = kind.parts.filter(part => part.tokens.some(token => !["skill", "shows"].includes(markOf(def, part, token)?.how ?? "")));
    if (!parts.length) return [];
    const cell = parts.map(part => part.text.replace(/`([^`]+)`/g, (whole, token: string) => (def.marks.has(token) ? token : whole))).join("; ");
    return [`| ${kind.name} | ${cell.replaceAll("|", "\\|")}. |`];
  });
  return ["| His ask | Before the answer |", "|---|---|", ...rows];
}

export const pageRows = (def: Definition): { rows: object[]; whens: object[]; rightSources: string[] } => ({
  rows: def.kinds.map(({ key, name, paragraph, posts, before, notFirm, from }) => ({ key, name, paragraph, posts, before, notFirm, from })),
  whens: def.whens.map(({ name, trigger, parts, from }) => ({ name, when: trigger.text, before: parts.map(part => part.text).join("; "), from })),
  rightSources: def.rightSources,
});

// ---------- one tool call and its marks

export type ThreadKind = "comm" | "work" | "job";
/** One tool call of a transcript: `text` is its code, its command or its arguments as JSON, and `result` is kept only where a rule reads it. */
export interface Call {
  id: string; name: string; text: string; resultChars: number; images: number; ts: number; entry: number; resultTs?: number; result?: string; printed?: string[];
  /** The skills whose read-skill.mjs read the result opens and never ends (`cutSkills`), so the model saw only part of them. */
  cut?: string[];
  /** The skills whose read-skill.mjs end line the result holds (`endedSkills`). */
  ended?: string[];
  /** The texts of `ThreadFile.shownTexts` that the call's result holds. */
  shows?: string[];
  /** The `.claude/rules` files pi-host showed on the call's result (`shownRules`), each with the globs that loaded it. */
  rules?: ShownRule[];
  /** The folders a `swap-in.mjs start` in the call made copies in (`swapDirs`). */
  swapDirs?: string[];
  /** The repo paths a `swap-in.mjs start` in the call copied, each `<repo path> copied|new -> <copy>` line it printed. */
  swapFiles?: string[];
}

/**
 * The line the app repo's `scripts/skills/read-skill.mjs` printed from 12-03 before a general skill it printed after the repo skill:
 * virev-design brought frontend-design and frontend-implementation brought modern-web-guidance (p548). Reads since the ui-reads short
 * print (12-06) name the general skill's own read instead, which `endedSkills` credits, so only transcripts from before hold this line.
 */
const PRINTED_LINE = /^--- read-skill also prints \S*?\/skills\/([\w-]+)\/SKILL\.md\b/gm;

/** The general skills a call's result holds whole after read-skill.mjs printed them, by the line it puts before each. */
export function printedSkills(result: string): string[] {
  return [...result.matchAll(PRINTED_LINE)].map(match => match[1]!);
}

/**
 * The first line of a read-skill.mjs read since the app repo's ui-reads change (12-06): it names the line the read ends with and, for
 * two skills, the general skill it prints second. On 12-05, 7 of the 8 API portal jobs that made the UI reads showed the model a cut
 * read or none (API portal's ui-reads-count page), and a read-skill run in the command alone counted as a read.
 */
const HEAD_LINE = /^\[read-skill\] .*?(?:then ~\/\.prime\/agent\/skills\/([\w-]+)\/SKILL\.md from line [\d,]+, )?up to the line "\[read-skill\] end of (\S+?)"\./gm;

/** The last line of a whole read-skill.mjs read, `[read-skill] end of <path>, all N characters.`, for a repo skill or a general one. */
const END_LINE = /^\[read-skill\] end of (\S+?), all [\d,]+ characters\.$/gm;

/**
 * The skills whose read-skill.mjs end line a call's result holds, so the model saw each to its end. Since the ui-reads short print (12-06)
 * a virev-design read ends with the command `read-skill.mjs frontend-design`, and the general skill counts on its own read, such as
 * `.../frontend-design/SKILL.md, all 9,363 characters.`, also when the call names it only through a variable.
 */
export function endedSkills(result: string): string[] {
  return [...result.matchAll(END_LINE)].flatMap(([, path]) => /([\w-]+)\/SKILL\.md$/.exec(path!)?.[1] ?? []);
}

/** The skills a call's result opens with read-skill.mjs's head line and never ends with its `[read-skill] end of <path>, all N characters.` line. */
export function cutSkills(result: string): string[] {
  const cut: string[] = [];
  for (const [, general, path] of result.matchAll(HEAD_LINE)) {
    if (result.includes(`\n[read-skill] end of ${path}, all `)) continue;
    const skill = /([\w-]+)\/SKILL\.md$/.exec(path!)?.[1];
    if (skill) cut.push(skill);
    if (general) cut.push(general);
  }
  return cut;
}

const POST_TOOLS: ReadonlySet<string> = new Set(["tell_owner", "send_message", "edit_message"]);
const SENDS = /agent_message\.send\(|rlm\.spawn\(|rlm\.create_session\(/;
const RUNS_TEXT = /(?:bash|run|sh|execute|executescript|query|check_output|system|popen)\(\s*[A-Za-z]{0,2}$/;

/** A call's code without its triple-quoted texts, unless a shell or query call runs the text: a brief, a message or a page names skills and addresses the call never opens. */
export function withoutTexts(code: string): string {
  return code.replace(/('{3}|"{3})[\s\S]*?\1/g, (whole, _quote: string, at: number) => (RUNS_TEXT.test(code.slice(Math.max(0, at - 24), at)) ? whole : "''"));
}

const STRING = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/y;

/** A call's code without the texts it sends: the triple-quoted texts, and every string inside the brackets of a send or a spawn. */
export function withoutSent(code: string): string {
  const text = withoutTexts(code);
  let out = "";
  let at = 0;
  for (const send of text.matchAll(new RegExp(SENDS, "g"))) {
    const open = send.index + send[0].length;
    if (open < at) continue;
    out += text.slice(at, open);
    let depth = 1;
    for (at = open; at < text.length && depth > 0; ) {
      STRING.lastIndex = at;
      const string = STRING.exec(text);
      if (string) { out += "''"; at += string[0].length; continue; }
      if (text[at] === "(") depth++;
      if (text[at] === ")") depth--;
      out += text[at++];
    }
  }
  return out + text.slice(at);
}

/** Whether the call is a post or a job brief: its text is for a reader, so an address or a skill name in it is no open. */
const isText = (call: Call): boolean => POST_TOOLS.has(call.name) || call.name === "subagent";

/** What the word marks read of a call: its tool name and its code, with the texts it sends left out. */
export function haystack(call: Call): string {
  if (isText(call)) return call.name;
  return `${call.name} ${withoutSent(call.text)}`;
}

const RUN_BREAK = /[\s'"`<>()[\],]+/;
const pagePaths = (others: readonly string[]): string[] => others.filter(other => other.startsWith("/") || other.startsWith("#"));

/**
 * Whether an address is in the text. A host or a port does not count in a run that also holds a page path of the definition: `virev.ai` in
 * a `/dev/design` URL and `:5184` in a `#/ui` URL are the style page, no real screen.
 */
function holdsAddress(text: string, address: string, others: readonly string[]): boolean {
  const paths = address.startsWith("/") || address.startsWith("#") ? [] : pagePaths(others).filter(other => other !== address);
  return text.split(RUN_BREAK).some(run => run.includes(address) && !paths.some(path => run.includes(path)));
}

/**
 * Whether the text opens a page on the port. Every job calls the port's API, so a run with `/api/` after the port is no page. A run with
 * a path after the port is one. A run that ends at the port, such as a base URL kept in a variable, is one only in a call that drives a
 * browser.
 */
function holdsPage(text: string, port: string, drivesBrowser: boolean, others: readonly string[]): boolean {
  const paths = pagePaths(others);
  return text.split(RUN_BREAK).some(run => {
    const at = run.indexOf(port);
    if (at < 0 || /\d/.test(run[at + port.length] ?? "") || paths.some(path => run.includes(path))) return false;
    const rest = run.slice(at + port.length);
    if (rest.includes("/api/") || rest.endsWith("/api")) return false;
    return rest.replace(/^\/+$/, "") ? true : drivesBrowser;
  });
}

/** The shortest SKILL.md of the seven skills the definition named on 11-30 is 8,090 characters (virev-design), and a path error or a redirect to a file returns under 300. */
export const SKILL_RESULT_CHARS = 1000;

const LOOP = /\bfor\s+(\w+)\s+in\s+([^;\n]*?)\s*;\s*do\b([^\n]*?)\bdone\b/g;

/**
 * Whether a shell loop reads the skill with read-skill.mjs, as in `for s in workflows/frontend-implementation stack/sveltekit; do node
 * scripts/skills/read-skill.mjs $s; done`. The app repo's UI reading list hands builders that form, and on 12-01 the job of #1128 p187 read
 * frontend-implementation that way and was counted as a miss.
 */
function loopReads(text: string, skill: string): boolean {
  const token = new RegExp(`^(?:[\\w.-]+/)*${escaped(skill)}$`);
  return [...text.matchAll(LOOP)].some(([, variable, list, body]) =>
    new RegExp(`read-skill(?:\\.mjs)?["']?\\s+["']?\\$\\{?${variable}\\b`).test(body!) &&
    list!.split(/\s+/).some(item => token.test(item.replace(/^["']|["']$/g, ""))));
}

/** Whether the call shows the mark. `addresses` is every address of the definition, for `holdsAddress`. */
export function callMatches(mark: Mark, call: Call, addresses: readonly string[] = []): boolean {
  switch (mark.how) {
    case "image": return call.images > 0;
    case "shows": return call.shows?.includes(mark.text) === true;
    case "tool": return call.name === mark.tool;
    case "skill": {
      if (isText(call) || call.resultChars <= SKILL_RESULT_CHARS || call.cut?.includes(mark.skill)) return false;
      if (call.printed?.includes(mark.skill) || call.ended?.includes(mark.skill)) return true;
      const text = withoutSent(call.text);
      const name = `(?<![\\w-])${escaped(mark.skill)}`;
      return new RegExp(`${name}/(?:SKILL\\.md|references/|playbooks/)|read-skill(?:\\.mjs)?["']?\\s+["']?(?:[\\w.-]+/)*${name}(?![\\w-])`).test(text) || loopReads(text, mark.skill);
    }
    case "address": return !isText(call) && holdsAddress(withoutSent(call.text), mark.text, addresses);
    case "port": {
      if (isText(call)) return false;
      const text = withoutSent(call.text);
      const hay = `${call.name} ${text}`.toLowerCase();
      return holdsPage(text, mark.text, mark.browser.some(word => hay.includes(word.toLowerCase())), addresses);
    }
    case "words": {
      const hay = haystack(call).toLowerCase();
      const holds = (word: string): boolean => (word.startsWith("tool:") ? call.name === word.slice(5).trim() : hay.includes(word.toLowerCase()));
      return mark.words.some(word => word.split(" & ").every(holds));
    }
  }
}

/** A Svelte component or a stylesheet, such as `PortalGate.svelte` or `app.css`, and no rune module such as `intro-close.svelte.ts`. */
const UI_FILE = String.raw`\.(?:svelte(?![.\w])|css\b)`;
/** A path written in quotes: an import such as `'./intro-close.svelte'` or `'$lib/X.svelte'` starts with `.`, `$` or `@` and is no file the call writes. */
const UI_PATH = new RegExp(String.raw`['"](?![.$@])[^'"\s]*${UI_FILE}['"]`);
/** A write whose target is a variable or names a component or a stylesheet: Python's open(..., "w"), writeFileSync, the edit skill, or a shell line. */
const UI_WRITE = new RegExp([
  String.raw`\bopen\(\s*(?:[A-Za-z_]\w*|[^,)\n]*${UI_FILE}[^,)\n]*)\s*,\s*['"][wa]`,
  String.raw`writeFile(?:Sync)?\(\s*(?:[A-Za-z_]\w*\s*,|[^,)\n]*${UI_FILE})`,
  String.raw`\bedit\(\s*path\s*=\s*(?:[A-Za-z_]\w*|[^,)\n]*${UI_FILE})`,
  String.raw`\.write_text\(`,
  String.raw`(?:sed -i|\btee\b|>)[^\n|;&]*${UI_FILE}`,
].join("|"));
const NO_NAME_BEFORE = String.raw`(?:(?<![\w$.)\]])|(?<=\\[nt]))`;
/** An element tag other than a script block, a component tag with an attribute, and a class or style attribute. A bare wrapper such as `<PortalGate>` draws nothing of its own. */
const MARKUP = [new RegExp(`${NO_NAME_BEFORE}<(?!script\\b)[a-z][\\w-]*(?=[\\s/>\\\\])`), new RegExp(`${NO_NAME_BEFORE}<[A-Z][\\w.]*\\s+[^>\\s/]`), /\b(?:class|style)(?:=|:[\w-])/];
/** What shows a component write is script: its script tag, a rune, or a JavaScript import. A change of words alone shows none, and counts as markup. */
const SCRIPT = /<script\b|\$(?:props|derived|state|effect)\b|\bimport\s+[\w{*][^;\n]*?\bfrom\s+['"]/;

const stringsOf = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value.flatMap(stringsOf) : value && typeof value === "object" ? Object.values(value).flatMap(stringsOf) : [];

/**
 * Whether a call that writes a component or a stylesheet changes what a person sees, or undefined when it writes neither. It is false only
 * for a component write with no markup in it and script in it, such as the job of #1128 p379 on 12-04, which wrote three .svelte files with
 * script lines and bare wrappers while the designer drew the close button (p548). A stylesheet write is true.
 */
export function changesMarkup(call: Call): boolean | undefined {
  if (isText(call)) return undefined;
  let texts: string[];
  if (call.name === "write" || call.name === "edit") {
    let args: { path?: unknown };
    try { args = JSON.parse(call.text) as { path?: unknown }; } catch { return undefined; }
    if (typeof args.path !== "string" || !new RegExp(`${UI_FILE}$`).test(args.path)) return undefined;
    if (args.path.endsWith(".css")) return true;
    texts = stringsOf(args);
  } else {
    const code = withoutSent(call.text);
    if (!UI_PATH.test(code) || !UI_WRITE.test(code)) return undefined;
    if (/\.css\b/.test(code)) return true;
    texts = [call.text];
  }
  return texts.some(text => MARKUP.some(markup => markup.test(text))) || !texts.some(text => SCRIPT.test(text));
}

// ---------- one pi-host thread file

interface Sub { request: string | undefined; entry: number; answer: number | undefined }
interface Input { entry: number; ts: number; from: string; text: string }
interface Kid { conv: number; spawnAt: number | null; started: number | null; name: string | null; brief: string | null }
interface Edit { entry: number; ts: number; room: string; post: string }

interface Message { role?: string; content?: unknown; timestamp?: number; toolCallId?: string; sections?: Record<string, unknown> }

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map(part => ((part as { type?: string; text?: string }).type === "text" ? (part as { text?: string }).text ?? "" : "")).join("\n") : "";

// measured: on 12-06 a hand run read "database is locked" from a thread file pi-host was writing, and the whole screen file count read not measured.
const LOCK_WAIT_MS = 5_000;

/** One thread's sqlite file, read-only. Conversation 1 is the thread, and a job is another conversation of its work thread's file. */
export class ThreadFile {
  private static readonly open = new Map<string, ThreadFile | undefined>();
  /** The texts a Marks line asks a tool result to show (`shownTexts` of the definition), looked for in every result as it is read. */
  static shownTexts: readonly string[] = [];
  private readonly db: DatabaseSync;
  private readonly subsBy = new Map<number, Sub[]>();
  private readonly kidsBy = new Map<number, Kid[]>();
  private readonly callsBy = new Map<string, Call[]>();
  private readonly sectionsBy = new Map<number, { entry: number; skills?: string | null; repo?: string | null }[]>();
  private readonly editsBy = new Map<number, Edit[]>();
  private readonly entryBy = new Map<number, number | undefined>();
  private readonly briefBy = new Map<number, string>();
  private inputsAll?: Input[];
  private ids?: number[];

  static at(dir: string, id: string): ThreadFile | undefined {
    const file = join(dir, `${id}.sqlite`);
    if (!ThreadFile.open.has(file)) ThreadFile.open.set(file, existsSync(file) ? new ThreadFile(id, file) : undefined);
    return ThreadFile.open.get(file);
  }

  private static readonly spans = new Map<string, { first: number; last: number } | undefined>();
  /**
   * The times of conversation 1's first and newest entries, read on a handle that is closed again, so a look over an agent's root job
   * threads opens for good only those that worked after an ask. An entry with no time reads as no bound.
   */
  static span(dir: string, id: string): { first: number; last: number } | undefined {
    const file = join(dir, `${id}.sqlite`);
    if (!ThreadFile.spans.has(file)) {
      let span: { first: number; last: number } | undefined;
      if (existsSync(file)) {
        const db = new DatabaseSync(file, { readOnly: true, timeout: LOCK_WAIT_MS });
        const at = (end: "min" | "max"): number | null =>
          (db.prepare(`SELECT json_extract(record, '$.model[0].timestamp') AS ts FROM entries WHERE id = (SELECT ${end}(id) FROM entries WHERE conversation_id = 1)`).get() as { ts: number | null } | undefined)?.ts ?? null;
        try { span = { first: at("min") ?? -Infinity, last: at("max") ?? Infinity }; } finally { db.close(); }
      }
      ThreadFile.spans.set(file, span);
    }
    return ThreadFile.spans.get(file);
  }

  private constructor(readonly id: string, file: string) {
    this.db = new DatabaseSync(file, { readOnly: true, timeout: LOCK_WAIT_MS });
  }

  /** The inputs that were placed in a conversation, by entry. `answer` is the last entry of the turn that took the input. */
  subs(conv = 1): Sub[] {
    let subs = this.subsBy.get(conv);
    if (!subs) {
      subs = (this.db.prepare("SELECT record FROM submissions WHERE conversation_id = ?").all(conv) as { record: string }[])
        .map(row => JSON.parse(row.record) as { requestId?: string; entry?: number; answer?: number })
        .flatMap(row => (typeof row.entry === "number" ? [{ request: row.requestId, entry: row.entry, answer: row.answer }] : []))
        .sort((a, b) => a.entry - b.entry);
      this.subsBy.set(conv, subs);
    }
    return subs;
  }

  submission(id: number): { conv: number; request: string | undefined; entry: number | undefined; answer: number | undefined } | undefined {
    const row = this.db.prepare("SELECT conversation_id AS conv, record FROM submissions WHERE id = ?").get(id) as { conv: number; record: string } | undefined;
    if (!row) return undefined;
    const record = JSON.parse(row.record) as { requestId?: string; entry?: number; answer?: number };
    return { conv: row.conv, request: record.requestId, entry: record.entry, answer: record.answer };
  }

  private lastEntry(conv: number): number {
    return (this.db.prepare("SELECT max(id) AS id FROM entries WHERE conversation_id = ?").get(conv) as { id: number | null }).id ?? 0;
  }

  /**
   * The part of a turn that the input at or before `entry` started: from that input's entry to the entry before the next input (`hi`), with
   * the turn's last entry (`turnHi`). An input that arrives while the thread works is placed inside the running turn and shares its answer.
   */
  piece(entry: number, conv = 1): { lo: number; hi: number; turnHi: number } | undefined {
    const subs = this.subs(conv);
    const at = subs.findLastIndex(sub => sub.entry <= entry);
    if (at < 0) return undefined;
    const turnHi = subs[at]!.answer ?? this.lastEntry(conv);
    const next = subs[at + 1]?.entry;
    return { lo: subs[at]!.entry, hi: next !== undefined ? Math.min(turnHi, next - 1) : turnHi, turnHi };
  }

  /** The messages another thread or a job sent into conversation 1. pi-host writes `kind` first in such an entry (536 of 536 read on 11-30). */
  inputs(): Input[] {
    this.inputsAll ??= (this.db.prepare(
      "SELECT id, json_extract(record, '$.data.from') AS sender, json_extract(record, '$.model[0].timestamp') AS ts, json_extract(record, '$.model[0].content[0].text') AS text " +
      "FROM entries WHERE conversation_id = 1 AND instr(substr(record, 1, 40), '\"kind\":\"agent.message\"') > 0 ORDER BY id",
    ).all() as { id: number; sender: string | null; ts: number | null; text: string | null }[]).map(row => ({ entry: row.id, ts: row.ts ?? 0, from: row.sender ?? "", text: row.text ?? "" }));
    return this.inputsAll;
  }

  /** The first message this thread sent into a job's conversation after the entry `after`: where a steer sent at `after` arrived. */
  arrival(conv: number, after: number): number | undefined {
    return (this.db.prepare(
      "SELECT min(id) AS id FROM entries WHERE conversation_id = ? AND id > ? AND instr(substr(record, 1, 40), '\"kind\":\"agent.message\"') > 0 AND json_extract(record, '$.data.from') = ?",
    ).get(conv, after, this.id) as { id: number | null }).id ?? undefined;
  }

  /** The first entry of conversation 1 at or after a time, by a binary search over its entries, whose ids rise with time. */
  entryAt(ts: number): number | undefined {
    if (this.entryBy.has(ts)) return this.entryBy.get(ts);
    this.ids ??= (this.db.prepare("SELECT id FROM entries WHERE conversation_id = 1 ORDER BY id").all() as { id: number }[]).map(row => row.id);
    const at = this.db.prepare("SELECT json_extract(record, '$.model[0].timestamp') AS ts FROM entries WHERE id = ?");
    let lo = 0;
    let hi = this.ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (((at.get(this.ids[mid]!) as { ts: number | null }).ts ?? 0) < ts) lo = mid + 1;
      else hi = mid;
    }
    this.entryBy.set(ts, this.ids[lo]);
    return this.ids[lo];
  }

  /** The tool calls of entries `lo..hi` of a conversation, each with its result, which may sit in an entry up to `resultsTo`. */
  calls(conv: number, lo?: number, hi?: number, resultsTo = hi): Call[] {
    const key = `${conv}:${lo}:${hi}`;
    let calls = this.callsBy.get(key);
    if (calls) return calls;
    calls = [];
    const byId = new Map<string, Call>();
    const sql = `SELECT id, record FROM entries WHERE conversation_id = ?${lo !== undefined ? " AND id >= ?" : ""}${resultsTo !== undefined ? " AND id <= ?" : ""} ORDER BY id`;
    const params = [conv, ...(lo !== undefined ? [lo] : []), ...(resultsTo !== undefined ? [resultsTo] : [])];
    for (const row of this.db.prepare(sql).iterate(...params) as Iterable<{ id: number; record: string }>) {
      for (const message of (JSON.parse(row.record) as { model?: Message[] }).model ?? []) {
        if (message.role === "assistant" && Array.isArray(message.content) && (hi === undefined || row.id <= hi)) {
          for (const part of message.content as { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }[]) {
            if (part.type !== "toolCall" || !part.id || !part.name) continue;
            const args = part.arguments ?? {};
            const text = typeof args.code === "string" ? args.code : typeof args.command === "string" ? args.command : JSON.stringify(args);
            const call: Call = { id: part.id, name: part.name, text, resultChars: 0, images: 0, ts: message.timestamp ?? 0, entry: row.id };
            calls.push(call);
            byId.set(part.id, call);
          }
        } else if (message.role === "toolResult" && message.toolCallId) {
          const call = byId.get(message.toolCallId);
          if (!call) continue;
          const result = textOf(message.content);
          call.resultChars = result.length;
          call.resultTs = message.timestamp;
          const printed = printedSkills(result);
          if (printed.length) call.printed = printed;
          const cut = cutSkills(result);
          if (cut.length) call.cut = cut;
          const ended = endedSkills(result);
          if (ended.length) call.ended = ended;
          const shows = ThreadFile.shownTexts.filter(text => result.includes(text));
          if (shows.length) call.shows = shows;
          const rules = shownRules(result);
          if (rules.length) call.rules = rules;
          const swaps = call.text.includes("swap-in") ? swapDirs(result) : [];
          if (swaps.length) call.swapDirs = swaps;
          const swapped = swaps.length ? [...result.matchAll(/^(\S+) (?:copied|new) -> \/\S+$/gm)].map(match => match[1]!) : [];
          if (swapped.length) call.swapFiles = swapped;
          call.images = Array.isArray(message.content) ? message.content.filter(part => (part as { type?: string }).type === "image").length : 0;
          if (call.name === "edit_message" || SENDS.test(call.text)) call.result = result;
        }
      }
    }
    this.callsBy.set(key, calls);
    return calls;
  }

  /** The conversations `conv` spawned. The owner task of an rlm.spawn job holds its name and brief, and its id marks where in the parent it was spawned, since entries and tasks share one id counter. */
  kids(conv: number): Kid[] {
    let kids = this.kidsBy.get(conv);
    if (!kids) {
      kids = (this.db.prepare("SELECT c.id AS conv, c.owner_task_id AS task, t.record AS record FROM conversations c LEFT JOIN tasks t ON t.id = c.owner_task_id WHERE c.owner_conversation_id = ? ORDER BY c.id")
        .all(conv) as { conv: number; task: number | null; record: string | null }[]).map(row => {
        const task = (row.record ? JSON.parse(row.record) : {}) as { startedAt?: number; input?: { assistant?: number; name?: string; content?: unknown } };
        return {
          conv: row.conv, spawnAt: task.input?.assistant ?? row.task, started: task.startedAt ?? null,
          name: task.input?.name ?? null, brief: typeof task.input?.content === "string" ? task.input.content : null,
        };
      });
      this.kidsBy.set(conv, kids);
    }
    return kids;
  }

  /** A job's brief: the text its owner task holds, or for an older job its first user message. */
  brief(kid: Kid): string {
    if (kid.brief !== null) return kid.brief;
    let brief = this.briefBy.get(kid.conv);
    if (brief === undefined) {
      const rows = this.db.prepare("SELECT record FROM entries WHERE conversation_id = ? ORDER BY id LIMIT 3").all(kid.conv) as { record: string }[];
      brief = textOf(rows.flatMap(row => (JSON.parse(row.record) as { model?: Message[] }).model ?? []).find(message => message.role === "user")?.content);
      this.briefBy.set(kid.conv, brief);
    }
    return brief;
  }

  /** The conversations with an entry from `from` on whose record holds one of the needles. */
  convsHolding(needles: readonly string[], from: number): number[] {
    if (!needles.length) return [];
    return (this.db.prepare(`SELECT DISTINCT conversation_id AS conv FROM entries WHERE id >= ? AND (${needles.map(() => "instr(record, ?) > 0").join(" OR ")})`)
      .all(from, ...needles) as { conv: number }[]).map(row => row.conv);
  }

  /** The tool results of entries `lo` to before `hi` of a conversation, by tool call id. */
  results(conv: number, lo: number | undefined, hi: number): Map<string, string> {
    const out = new Map<string, string>();
    const rows = this.db.prepare(`SELECT record FROM entries WHERE conversation_id = ? AND id >= ? AND id < ? AND instr(record, '"toolResult"') > 0 ORDER BY id`).iterate(conv, lo ?? 0, hi) as Iterable<{ record: string }>;
    for (const row of rows) {
      for (const message of (JSON.parse(row.record) as { model?: Message[] }).model ?? []) if (message.role === "toolResult" && message.toolCallId) out.set(message.toolCallId, textOf(message.content));
    }
    return out;
  }

  /** Who started the thread: the `from` and `via` of conversation 1's first input, an agent message, or none for a thread made with a plain first input. */
  starter(): { from?: string; via?: string } {
    const row = this.db.prepare("SELECT json_extract(record, '$.data.from') AS sender, json_extract(record, '$.data.via') AS via FROM entries WHERE conversation_id = 1 ORDER BY id LIMIT 1").get() as { sender: string | null; via: string | null } | undefined;
    return { ...(row?.sender ? { from: row.sender } : {}), ...(row?.via ? { via: row.via } : {}) };
  }

  /** The name a job was spawned with, from its owner task. */
  jobName(conv: number): string | undefined {
    const row = this.db.prepare("SELECT t.record AS record FROM conversations c JOIN tasks t ON t.id = c.owner_task_id WHERE c.id = ?").get(conv) as { record: string } | undefined;
    const name = row ? (JSON.parse(row.record) as { input?: { name?: unknown } }).input?.name : undefined;
    return typeof name === "string" ? name : undefined;
  }

  /** The edit_message calls of conversation 1 that were applied, from the entry `since` on, with the post each changed. */
  edits(since: number): Edit[] {
    const known = this.editsBy.get(since);
    if (known) return known;
    const pending = new Map<string, { entry: number; ts: number }>();
    const edits: Edit[] = [];
    this.editsBy.set(since, edits);
    const rows = this.db.prepare("SELECT id, record FROM entries WHERE conversation_id = 1 AND id >= ? AND instr(record, 'edit_message') > 0 ORDER BY id").iterate(since) as Iterable<{ id: number; record: string }>;
    for (const row of rows) {
      for (const message of (JSON.parse(row.record) as { model?: Message[] }).model ?? []) {
        if (message.role === "assistant" && Array.isArray(message.content)) {
          for (const part of message.content as { type?: string; id?: string; name?: string }[]) if (part.type === "toolCall" && part.name === "edit_message" && part.id) pending.set(part.id, { entry: row.id, ts: message.timestamp ?? 0 });
        } else if (message.role === "toolResult" && message.toolCallId && pending.has(message.toolCallId)) {
          const done = /^Edited (p\d+) in ([\w-]+)/.exec(textOf(message.content));
          if (done) edits.push({ ...pending.get(message.toolCallId)!, post: done[1]!, room: done[2]! });
        }
      }
    }
    return edits;
  }

  /**
   * The skill names in the conversation's stored prompt as it stood at the entry `upTo`: its `skills` and `repo-skills` sections, each as
   * the newest system entry before that left it. A system entry starts with its message, whose role comes first, and names only the
   * sections that changed, with null for one that was removed.
   */
  skillList(conv: number, upTo = Infinity): string[] | undefined {
    let changes = this.sectionsBy.get(conv);
    if (!changes) {
      const text = (key: string): string => `json_extract(record, '$.model[0].sections.${key}') AS "${key}", json_type(record, '$.model[0].sections.${key}') AS "${key}Type"`;
      changes = (this.db.prepare(`SELECT id, ${text("skills")}, ${text("repo-skills")} FROM entries WHERE conversation_id = ? AND instr(substr(record, 1, 60), '"role":"system"') > 0 ORDER BY id`)
        .all(conv) as Record<string, string | number | null>[]).map(row => ({
        entry: row.id as number,
        ...(row.skillsType ? { skills: row.skills as string | null } : {}),
        ...(row["repo-skillsType"] ? { repo: row["repo-skills"] as string | null } : {}),
      }));
      this.sectionsBy.set(conv, changes);
    }
    let skills: string | null | undefined;
    let repo: string | null | undefined;
    for (const change of changes) {
      if (change.entry > upTo && skills !== undefined) break;
      if ("skills" in change) skills = change.skills;
      if ("repo" in change) repo = change.repo;
    }
    return typeof skills === "string" ? [...`${skills}\n${repo ?? ""}`.matchAll(/<name>(.*?)<\/name>/g)].map(m => m[1]!) : undefined;
  }
}

// ---------- the link from one ask and one agent to its sessions

export interface Piece { thread: ThreadFile; kind: "comm" | "work"; conv: number; lo: number; hi: number; turnHi: number; how: string }
/** `from` is set for a running job a steer linked: its calls from that entry on are the ask's, and earlier ones belong to the ask it was started for. */
export interface Job { thread: ThreadFile; conv: number; name: string; how: string; from?: number }
export interface Link {
  state: "linked" | "not_on_box" | "not_delivered";
  note?: string;
  pieces: Piece[]; jobs: Job[];
  /** Jobs linked only by where they were spawned: listed, never counted. */
  candidates: { conv: number; name: string; how: string }[];
  handedOn: boolean;
}

/** The id agents quote for his post, such as mx210zk0: base 36 of the time its input entered the agent's comm thread (`RoomPost.inputs`). */
export const messageId = (post: RoomPost, thread: string): string | undefined => post.inputs?.find(input => input.thread === thread)?.at.toString(36);

const runsOf = (text: string): string[] => {
  const body = text.startsWith("[agent-message") && text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : text;
  return (body.match(/[^'"\\\n{}`]{30,}/g) ?? []).map(run => run.trim().slice(0, 30)).filter(run => run.length === 30).slice(0, 3);
};

/** A send with no id and no matching words takes the first arrival up to 60 s after its result: the 185 sends that printed an id arrived 0.3 s after it at the median. */
const FORWARD_LAG_MS = 60_000;

/**
 * The work thread entries that hold a message the comm turn sent. Exact when the send's result prints its `agentmsg_<id>`, which the work
 * thread keeps as the input's request id. Else one of the next six arrivals from this comm thread whose opening words are in the send's
 * code: on 11-30 that picked the same arrival as the id for 176 of the 185 sends that printed one. Else the first arrival within
 * FORWARD_LAG_MS. A later arrival from the comm thread that holds the ask's message id, up to the reply's last edit, is a second forward.
 */
function forwards(comm: Piece, work: ThreadFile, msg: string | undefined, replyEnd: number | undefined): { entry: number | undefined; how: string }[] {
  const arrivals = work.inputs().filter(input => input.from === comm.thread.id);
  const byRequest = new Map(work.subs().map(sub => [sub.request, sub.entry]));
  const used = new Set<number>();
  const found: { entry: number | undefined; how: string }[] = [];
  for (const call of comm.thread.calls(comm.conv, comm.lo, comm.hi)) {
    if (call.name !== "ipython" || !call.text.includes("agent_message.send")) continue;
    const ids = [...(call.result ?? "").matchAll(/agentmsg_[0-9a-f-]{36}/g)].map(m => byRequest.get(`agentmsg:${m[0]}`)).filter(entry => entry !== undefined);
    if (ids.length) {
      for (const entry of ids) { used.add(entry); found.push({ entry, how: "the send's message id" }); }
      continue;
    }
    const later = arrivals.filter(input => !used.has(input.entry) && input.ts >= call.ts);
    let hit = later.slice(0, 6).find(input => runsOf(input.text).some(run => call.text.includes(run)));
    let how = "the message's words in the send's code";
    if (!hit && later[0] && later[0].ts <= (call.resultTs ?? call.ts) + FORWARD_LAG_MS && !(call.result ?? "").includes("Traceback")) {
      hit = later[0];
      how = "the first arrival after the send";
    }
    if (hit) used.add(hit.entry);
    found.push({ entry: hit?.entry, how: hit ? how : "no arrival found" });
  }
  if (msg && replyEnd !== undefined) {
    for (const input of arrivals) if (!used.has(input.entry) && input.ts <= replyEnd && input.text.includes(msg)) found.push({ entry: input.entry, how: "a later message that holds the ask's message id" });
  }
  return found;
}

/**
 * How a job the work thread spawned belongs to the ask. Its brief holds the ask's message id, or names the post and the room and was
 * spawned in the piece's turn. A job spawned in the piece whose brief does neither is a candidate: read by hand on 11-30, 0 of 3 such
 * jobs with no post named and about 1 of 8 with another post named were the ask's.
 */
function jobLink(kid: Kid, brief: string, piece: Piece, ask: Ask, msg: string | undefined): string | undefined {
  if (kid.spawnAt === null || kid.spawnAt < piece.lo || kid.spawnAt > piece.turnHi) return undefined;
  if (msg && brief.includes(msg)) return "its brief holds the ask's message id";
  const named = new RegExp(`\\b${ask.post.id}\\b`).test(brief) && (brief.includes(ask.room) || brief.includes(ask.roomName.replace(/^#/, "")));
  if (named) return "its brief names the post and the room";
  return kid.spawnAt <= piece.hi ? "candidate: spawned in the piece, its brief names neither" : undefined;
}

/**
 * The names of running jobs a linked work turn steered with the ask: an `agent_message.send` to a child in a call whose code holds the ask's
 * message id, or names the post and the room. On 12-01 API portal's work thread added #1128 p188, p196, p202 and p204 to jobs already on the
 * same page this way, and the check, which linked only jobs whose brief named the ask, counted all four as asks with no reads.
 * `sentAt` gets the entry of the first such send to each name.
 */
export function steered(calls: readonly Call[], ask: Pick<Ask, "room" | "roomName"> & { post: { id: string } }, msg: string | undefined, until: number, sentAt?: Map<string, number>): string[] {
  const names: string[] = [];
  for (const call of calls) {
    if (call.name !== "ipython" || call.ts > until || !call.text.includes("agent_message.send(")) continue;
    const named = (msg !== undefined && call.text.includes(msg)) ||
      (new RegExp(`\\b${ask.post.id}\\b`).test(call.text) && (call.text.includes(ask.room) || call.text.includes(ask.roomName.replace(/^#/, ""))));
    if (!named) continue;
    for (const send of call.text.split("agent_message.send(").slice(1)) {
      if (!/receiver_role\s*=\s*["']child["']/.test(send)) continue;
      const name = /receiver_name\s*=\s*["']([^"']+)["']/.exec(send)?.[1];
      if (name && !names.includes(name)) { names.push(name); if (!sentAt?.has(name)) sentAt?.set(name, call.entry); }
    }
  }
  return names;
}

/**
 * The agent's root job threads on this box (`AgentStore.aliasedTo`, less its work and comm threads) whose brief, or a message that reached
 * conversation 1 after his post, holds the ask's message id, each with its subagents. On 12-05 the designer, whose comm and work threads
 * run on the Mac, steered its us-metal02 job 7022d101 with #1128 p401's id mx9bt4cq, and no link reached that job (p548).
 */
export function rootJobs(store: AgentStore, threadsDir: string, ask: Ask, agent: AgentRecord, msg: string | undefined, until: number): Job[] {
  if (!msg) return [];
  const found: Job[] = [];
  for (const id of store.aliasedTo(agent.id)) {
    if (id === agent.workThread || store.commOwner(id)) continue;
    const span = ThreadFile.span(threadsDir, id);
    if (!span || span.last < ask.post.at || span.first > until) continue;
    const thread = ThreadFile.at(threadsDir, id)!;
    const how = thread.brief({ conv: 1, spawnAt: null, started: null, name: null, brief: null }).includes(msg) ? "its brief holds the ask's message id"
      : thread.inputs().some(input => input.ts >= ask.post.at && input.ts <= until && input.text.includes(msg)) ? "a message to it holds the ask's message id" : undefined;
    if (!how) continue;
    const name = `job ${id.slice(0, 8)}`;
    const children = (conv: number): Kid[] => thread.kids(conv).flatMap(kid => [kid, ...children(kid.conv)]);
    found.push({ thread, conv: 1, name, how }, ...children(1).map(kid => ({ thread, conv: kid.conv, name: kid.name ?? `job ${kid.conv}`, how: `a child of the linked job ${name}` })));
  }
  return found;
}

/** Whether a post is in the ask's thread: a DM is one thread, and a channel thread is its root, its replies and any post that names his as the one it answers. */
const inThread = (ask: Ask, post: RoomPost): boolean =>
  post.room === ask.room && (ask.room.startsWith("dm_") || post.answers === ask.post.id || (post.threadRoot ?? post.id) === (ask.post.threadRoot ?? ask.post.id));

/** Every piece and job that worked on the ask for one agent. `windowStart` is the run's oldest time: the work thread's edits are read from there on. */
export function linkAsk(store: AgentStore, threadsDir: string, ask: Ask, agent: AgentRecord, windowStart: number): Link {
  const link: Link = { state: "linked", pieces: [], jobs: [], candidates: [], handedOn: false };
  const delivery = (ask.post.deliveries ?? (ask.post.delivery ? [ask.post.delivery] : [])).find(d => d.target === agent.id && d.state === "delivered" && !d.testSend);
  if (!delivery?.thread || delivery.submission === undefined) return { ...link, state: "not_delivered", note: "the post has no delivery to a comm thread of this agent" };
  // This agent's posts that name his post as the one they answer. The time of their last edit bounds the links that are made by the
  // message id alone, since a brief or a message of a later week can quote the id of a post of his as a rule (rule 9 of config/AGENTS.md
  // quotes mwto3ob0). With no such post yet, only the jobs spawned in a linked piece and the root jobs that got the id are linked.
  const replies = store.postsOf(ask.room).filter(post => post.author === agent.id && post.answers === ask.post.id && post.deletedAt === undefined);
  const replyEnd = replies.length ? Math.max(...replies.map(reply => reply.editedAt ?? reply.at)) : undefined;
  const until = replyEnd ?? Infinity;
  const commThread = ThreadFile.at(threadsDir, delivery.thread);
  if (!commThread) {
    const roots = rootJobs(store, threadsDir, ask, agent, messageId(ask.post, delivery.thread), until);
    if (!roots.length) return { ...link, state: "not_on_box", note: `the comm thread ${delivery.thread} is not on this box` };
    return { ...link, jobs: roots, handedOn: true, note: `the comm thread ${delivery.thread} is not on this box, so only the agent's root jobs here are linked` };
  }
  const placed = commThread.submission(delivery.submission);
  if (!placed || placed.request !== delivery.requestId || placed.entry === undefined) return { ...link, state: "not_delivered", note: "the delivery's input was never placed in the comm thread" };
  const commPiece = commThread.piece(placed.entry, placed.conv);
  if (!commPiece) return { ...link, state: "not_delivered", note: "the delivery's input has no turn" };
  const comm: Piece = { thread: commThread, kind: "comm", conv: placed.conv, lo: placed.entry, hi: commPiece.turnHi, turnHi: commPiece.turnHi, how: "the post's delivery" };
  const msg = messageId(ask.post, delivery.thread);
  const seen = new Set<string>();
  const jobs = new Map<number, Job>();
  const candidates = new Map<number, { conv: number; name: string; how: string }>();
  const work = ThreadFile.at(threadsDir, agent.workThread);

  const add = (piece: Piece | undefined): void => {
    if (!piece || seen.has(`${piece.thread.id}:${piece.lo}`)) return;
    seen.add(`${piece.thread.id}:${piece.lo}`);
    link.pieces.push(piece);
    if (piece.kind !== "work" || !work) return;
    for (const kid of work.kids(1)) {
      if (kid.spawnAt === null || kid.spawnAt < piece.lo || kid.spawnAt > piece.turnHi || (kid.started ?? 0) > until) continue;
      const how = jobLink(kid, work.brief(kid), piece, ask, msg);
      if (!how) continue;
      const row = { thread: work, conv: kid.conv, name: kid.name ?? `job ${kid.conv}`, how };
      if (how.startsWith("candidate")) candidates.set(kid.conv, row);
      else if (!jobs.has(kid.conv)) jobs.set(kid.conv, row);
    }
    // A steered job worked on an earlier ask until the steer arrived, so only its calls from then on count (p548: the p363 job's reads counted for p376).
    const sentAt = new Map<string, number>();
    for (const name of steered(work.calls(1, piece.lo, piece.turnHi), ask, msg, until, sentAt)) {
      const kid = work.kids(1).filter(one => one.name === name && one.spawnAt !== null && one.spawnAt <= piece.turnHi).at(-1);
      const sent = sentAt.get(name)!;
      if (kid && !jobs.has(kid.conv)) jobs.set(kid.conv, { thread: work, conv: kid.conv, name, how: "a steer message to it holds the ask's message id", from: work.arrival(kid.conv, sent) ?? sent });
    }
  };
  const workPiece = (entry: number, how: string): Piece | undefined => {
    const piece = work?.piece(entry);
    return work && piece ? { thread: work, kind: "work", conv: 1, ...piece, how } : undefined;
  };

  add(comm);
  link.handedOn = commThread.calls(comm.conv, comm.lo, comm.hi).some(call => call.name === "ipython" && call.text.includes("agent_message.send"));
  if (link.handedOn && !work) return { ...link, state: "not_on_box", note: `the work thread ${agent.workThread} is not on this box` };
  if (work) {
    for (const forward of forwards(comm, work, msg, replyEnd)) if (forward.entry !== undefined) add(workPiece(forward.entry, `a message from the comm turn, by ${forward.how}`));
    if (msg && replyEnd !== undefined) for (const kid of work.kids(1)) {
      if (kid.started !== null && kid.started >= ask.post.at && kid.started <= replyEnd && kid.brief?.includes(msg) && !jobs.has(kid.conv)) jobs.set(kid.conv, { thread: work, conv: kid.conv, name: kid.name ?? `job ${kid.conv}`, how: "its brief holds the ask's message id" });
    }
    for (let size = -1; size !== jobs.size;) {
      size = jobs.size;
      const senders = new Set([...jobs.keys()].map(conv => `${work.id}:${conv}`));
      for (const input of work.inputs()) if (senders.has(input.from) && input.ts <= until) add(workPiece(input.entry, "a linked job's report"));
    }
  }
  for (const reply of replies) {
    const source = reply.source;
    const thread = source && source.conversation === 1 ? (source.thread === agent.workThread ? work : source.thread === commThread.id ? commThread : undefined) : undefined;
    const piece = thread && source ? thread.piece(source.entry) : undefined;
    if (thread && piece) add({ thread, kind: thread === work ? "work" : "comm", conv: 1, ...piece, how: `it posted the reply ${reply.id}` });
  }
  const mine = new Set(replies.map(reply => reply.id));
  for (const thread of [commThread, ...(work ? [work] : [])]) {
    const since = thread === commThread ? comm.hi + 1 : thread.entryAt(windowStart);
    if (since === undefined) continue;
    for (const edit of thread.edits(thread === commThread ? 0 : since)) {
      if (edit.room !== ask.room || !mine.has(edit.post) || edit.entry < since) continue;
      const piece = thread.piece(edit.entry);
      if (piece) add({ thread, kind: thread === work ? "work" : "comm", conv: 1, ...piece, how: `it edited the reply ${edit.post}` });
    }
  }
  if (work) {
    const children = (conv: number): Kid[] => work.kids(conv).flatMap(kid => [kid, ...children(kid.conv)]);
    for (const job of [...jobs.values()]) for (const kid of children(job.conv)) if (!jobs.has(kid.conv)) jobs.set(kid.conv, { thread: work, conv: kid.conv, name: kid.name ?? `job ${kid.conv}`, how: `a child of the linked job ${job.name}`, from: job.from });
  }
  link.jobs = [...jobs.values(), ...rootJobs(store, threadsDir, ask, agent, msg, until)];
  link.candidates = [...candidates.values()].filter(row => !jobs.has(row.conv)).map(({ conv, name, how }) => ({ conv, name, how }));
  return link;
}

// ---------- the check of one ask and one agent

export interface PartResult {
  part: string; firm: boolean; done: boolean; by: ThreadKind[]; with?: string;
  /** For a part of a `When` section: its name, and each thread or job that made the trigger call, by "<thread>:<conversation>", with whether it made the read before its first such call. */
  when?: string; writers?: { who: string; kind: ThreadKind; read: boolean }[];
  /** A part for a markup change in a pair whose sessions wrote components and changed no markup: shown, and not firm. */
  noMarkup?: true;
}
export type PairState = "checked" | "answer_pending" | "stood_by" | "not_measured";
export interface PairResult {
  agent: string; agentName: string; state: PairState; note?: string;
  answerAt?: number; threads: { thread: string; kind: ThreadKind; conversation: number; entries?: [number, number]; name?: string; how: string }[];
  candidates: Link["candidates"]; parts: PartResult[]; allDone: boolean; missing: string[];
  /** Skills of the definition that a linked conversation's stored prompt does not list, by "<thread>:<conversation>". */
  skillGaps: { thread: string; conversation: number; kind: ThreadKind; missing: string[] }[];
  /** The linked conversations whose stored skill list was read, as "<thread>:<conversation>". */
  skillLists: string[];
  /** For a ui_build ask, each linked job: whether its brief carries the `REAL_SCREEN` call and whether it ran it before the answer. */
  realScreen?: { job: string; brief: boolean; ran: boolean }[];
  /** For a ui_build ask, the rule files a linked thread or job got after an earlier write they match (`lateRules`). */
  lateRules?: LateRule[];
}

/**
 * The app repo's step 1 of virev-design (auto-sns-agent scripts/skills/real-screen.mjs): it prints the real Virev screen of a kind and its
 * rules file. Step p504 put it on its own command line in that repo's AGENTS.md UI reading list on 12-02, and 4 of 6 fresh UI briefs then
 * carried it, against 0 of 9 before. A brief that names it and a job that runs it are counted apart, since a sentence asking for the step
 * moved 0 of 3 briefs three times.
 */
export const REAL_SCREEN = "real-screen.mjs";

/** The time of each post the pieces made in the ask's thread: a tell_owner or send_message call whose post sits there, and an applied edit of a post there. */
function postTimes(store: AgentStore, ask: Ask, link: Link): { piece: Piece; ts: number }[] {
  const posts = new Map(store.postsOf(ask.room).map(post => [post.id, post]));
  const byRequest = new Map(store.postsOf(ask.room).map(post => [post.requestId, post]));
  const times: { piece: Piece; ts: number }[] = [];
  for (const piece of link.pieces) {
    for (const call of piece.thread.calls(piece.conv, piece.lo, piece.hi, piece.turnHi)) {
      if (call.name === "edit_message") {
        const done = /^Edited (p\d+) in ([\w-]+)/.exec(call.result ?? "");
        const post = done && done[2] === ask.room ? posts.get(done[1]!) : undefined;
        if (post && inThread(ask, post)) times.push({ piece, ts: call.ts });
      } else if (call.name === "tell_owner" || call.name === "send_message") {
        const post = byRequest.get(`m:${piece.thread.id}:${call.id}`);
        if (post && inThread(ask, post)) times.push({ piece, ts: call.ts });
      }
    }
  }
  return times;
}

/** One linked call, with the thread kind and the "<thread>:<conversation>" that made it. */
export interface CallRow { call: Call; kind: ThreadKind; who: string }

/**
 * The parts of the definition's `When` sections for one ask: for each section whose mark a call shows, one firm part per read, done when
 * every thread or job that made such a call made the read itself in an earlier entry. Calls of one message run side by side, so a read in
 * the entry of the first such call does not count.
 */
export function whenParts(def: Definition, calls: readonly CallRow[], addresses: readonly string[] = []): PartResult[] {
  const marksIn = (part: Part): Mark[] => part.tokens.flatMap(token => markOf(def, part, token) ?? []);
  return def.whens.flatMap(when => {
    const trigger = marksIn(when.trigger);
    const firstAt = new Map<string, { entry: number; kind: ThreadKind }>();
    for (const row of calls) {
      if ((firstAt.get(row.who)?.entry ?? Infinity) > row.call.entry && trigger.some(mark => callMatches(mark, row.call, addresses))) firstAt.set(row.who, { entry: row.call.entry, kind: row.kind });
    }
    if (!firstAt.size) return [];
    return when.parts.map(part => {
      const marks = marksIn(part);
      const writers = [...firstAt].map(([who, first]) => ({
        who, kind: first.kind, read: calls.some(row => row.who === who && row.call.entry < first.entry && marks.some(mark => callMatches(mark, row.call, addresses))),
      }));
      return {
        part: `${part.text} before the first ${when.trigger.text}`, firm: true, done: writers.every(writer => writer.read),
        by: [...new Set(writers.filter(writer => writer.read).map(writer => writer.kind))], when: when.name, writers,
      };
    });
  });
}

/** A `.claude/rules` file shown on a call's result, as claude-rules' `render` writes it, with the globs its `paths:` holds. */
export interface ShownRule { file: string; globs: string[] }
const RULE_SHOWN = /Contents of (\S+\/\.claude\/rules\/\S+\.md) \(rule from \.claude\/rules, loaded because this session touched a file matching (.*?)(?:; the file changed[^)]*)?\)\. Follow it:/g;

/** The scoped rule files a tool result shows. An unscoped file has no globs and is left out. */
export function shownRules(result: string): ShownRule[] {
  return [...result.matchAll(RULE_SHOWN)].map(match => ({ file: match[1]!, globs: match[2]!.split(", ") }));
}

/** The copy folders of the lines `<repo path> copied|new -> <copy>` that the app repo's `swap-in.mjs start` prints, one per file it notes in `.swap-in.json`. */
export function swapDirs(result: string): string[] {
  const dirs = [...result.matchAll(/^(\S+) (?:copied|new) -> (\/\S+)$/gm)].flatMap(([, path, copy]) => (copy!.endsWith(`/${path}`) ? [copy!.slice(0, -path!.length - 1)] : []));
  return [...new Set(dirs)];
}

/** A written file as a path of the repo at `root`: a file under a swap-in copy folder is the repo file it will replace. Null outside both. */
export function repoPathOf(path: string, root: string, swaps: readonly string[]): string | null {
  for (const dir of [...swaps, root]) if (path.startsWith(`${dir}/`)) return relative(dir, path);
  return null;
}

/** The files a write or edit tool call names. A cell or a shell command that writes is not read, so a first write it made is missed and no late rule is made up. */
const writtenFiles = (call: Call): string[] => {
  if (call.name !== "write" && call.name !== "edit") return [];
  try {
    const args = JSON.parse(call.text) as { path?: unknown; file_path?: unknown };
    return [args.path, args.file_path].filter((path): path is string => typeof path === "string");
  } catch {
    return [];
  }
};

/** A rule file pi-host showed a thread or job after an earlier call of it wrote a file the rule's globs match. */
export interface LateRule { who: string; kind: ThreadKind; rule: string; shownAt: number; write: { entry: number; path: string } }

/**
 * The rule files each thread or job got late. pi-host shows a scoped rule on the result of the first call that writes a matching file in
 * the repo (`scoped-rules.ts`), so a write to a swap-in copy under ~/scratch brings none: on 12-04 job 311527 of API portal wrote
 * intro-close.svelte.ts in its swap folder at entry 312453, and svelte.md came on the `swap-in.mjs apply` result at 312504. Here a copy
 * counts as its repo path, and a rule is late when its first show comes on a later call than the first write it matches.
 */
export function lateRules(calls: readonly CallRow[]): LateRule[] {
  const late: LateRule[] = [];
  for (const who of new Set(calls.map(row => row.who))) {
    const mine = calls.filter(row => row.who === who).sort((a, b) => a.call.entry - b.call.entry);
    const swaps = mine.flatMap(row => row.call.swapDirs ?? []);
    const writes = mine.flatMap(row => writtenFiles(row.call).map(path => ({ entry: row.call.entry, path })));
    const seen = new Set<string>();
    for (const row of mine) for (const rule of row.call.rules ?? []) {
      if (seen.has(rule.file)) continue;
      seen.add(rule.file);
      const root = rule.file.slice(0, rule.file.indexOf("/.claude/rules/"));
      const first = writes.map(write => ({ entry: write.entry, path: repoPathOf(write.path, root, swaps) }))
        .find(write => write.entry < row.call.entry && write.path !== null && rule.globs.some(glob => matchesGlob(write.path!, glob)));
      if (first) late.push({ who, kind: row.kind, rule: rule.file, shownAt: row.call.entry, write: { entry: first.entry, path: first.path! } });
    }
  }
  return late;
}

/** What one agent's sessions did for one ask, checked against the kind's parts. */
export function checkPair(store: AgentStore, def: Definition, kind: Kind, ask: Ask, agent: AgentRecord, link: Link, now: number): PairResult {
  const base = { agent: agent.id, agentName: agent.name, candidates: link.candidates, parts: [], allDone: false, missing: [], skillGaps: [], skillLists: [] } satisfies Partial<PairResult>;
  if (link.state !== "linked") return { ...base, state: "not_measured", note: link.note, threads: [] };
  const threads: PairResult["threads"] = [
    ...link.pieces.map(piece => ({ thread: piece.thread.id, kind: piece.kind as ThreadKind, conversation: piece.conv, entries: [piece.lo, piece.hi] as [number, number], how: piece.how })),
    ...link.jobs.map(job => ({ thread: job.thread.id, kind: "job" as const, conversation: job.conv, name: job.name, how: job.how })),
  ];
  const posted = postTimes(store, ask, link);
  const answerAt = posted.length ? Math.max(...posted.map(row => row.ts)) : undefined;
  const beyondFirstTurn = posted.some(row => row.piece !== link.pieces[0]);
  // Of his asks that got an answer, 98.1% had it within ASK_AGE_MS (open-asks.ts), so a younger ask the comm turn handed on, with no post
  // since that turn, still waits for its answer. An older one is read with the comm turn's post as the answer.
  const waits = link.handedOn && !beyondFirstTurn && now - ask.post.at < ASK_AGE_MS;
  const state: PairState = !posted.length && !link.handedOn ? "stood_by" : waits ? "answer_pending" : "checked";
  const end = state === "checked" && answerAt !== undefined ? answerAt : Infinity;
  const calls: CallRow[] = [
    ...link.pieces.flatMap(piece => piece.thread.calls(piece.conv, piece.lo, piece.hi, piece.turnHi).map(call => ({ call, kind: piece.kind as ThreadKind, who: `${piece.thread.id}:${piece.conv}` }))),
    ...link.jobs.flatMap(job => job.thread.calls(job.conv, job.from).map(call => ({ call, kind: "job" as const, who: `${job.thread.id}:${job.conv}` }))),
  ].filter(row => row.call.ts <= end);
  const addresses = marksOf(def, "address");
  // A part for a markup change is owed only when a linked session changed markup: a pair whose component writes are all script lines leaves it to the session that drew the change.
  const writes = calls.flatMap(row => changesMarkup(row.call) ?? []);
  const noMarkup = writes.length > 0 && !writes.includes(true);
  const parts: PartResult[] = [...kind.parts.map(part => ({ part, firm: true })), ...kind.notFirmParts.map(part => ({ part, firm: false }))].map(({ part, firm }) => {
    const by = new Set<ThreadKind>();
    let first: string | undefined;
    for (const token of part.tokens) {
      const mark = markOf(def, part, token);
      if (!mark) continue;
      for (const row of calls) if (callMatches(mark, row.call, addresses)) { by.add(row.kind); first ??= token; }
    }
    const notOwed = noMarkup && part.markupOnly === true;
    return { part: part.text, firm: firm && !notOwed, done: by.size > 0, by: [...by], ...(first ? { with: first } : {}), ...(notOwed ? { noMarkup: true as const } : {}) };
  });
  parts.push(...whenParts(def, calls, addresses));
  const missing = parts.filter(part => part.firm && !part.done).map(part => part.part);
  const skills = marksOf(def, "skill");
  // A comm thread's list holds 8 skills by design (packages/pi-host/src/durable/skill-lists.ts, d01425e1c): it hands build work to the work
  // thread, so only work threads and jobs are checked.
  const lists = [
    ...link.pieces.map(piece => ({ thread: piece.thread, conversation: piece.conv, kind: piece.kind as ThreadKind, upTo: piece.hi })),
    ...link.jobs.map(job => ({ thread: job.thread, conversation: job.conv, kind: "job" as const, upTo: Infinity })),
  ].filter((row, at, all) => row.kind !== "comm" && all.findLastIndex(other => other.thread === row.thread && other.conversation === row.conversation) === at)
    .flatMap(row => { const listed = row.thread.skillList(row.conversation, row.upTo); return listed ? [{ ...row, listed }] : []; });
  const skillGaps = lists.map(row => ({ thread: row.thread.id, conversation: row.conversation, kind: row.kind, missing: skills.filter(skill => !row.listed.includes(skill)) })).filter(row => row.missing.length);
  const realScreen = kind.key === "ui_build" ? link.jobs.map(job => ({
    job: job.name,
    brief: job.thread.brief({ conv: job.conv, spawnAt: null, started: null, name: null, brief: null }).includes(REAL_SCREEN),
    ran: job.thread.calls(job.conv, job.from).some(call => call.ts <= end && haystack(call).includes(REAL_SCREEN)),
  })) : undefined;
  return { ...base, state, ...(answerAt !== undefined ? { answerAt } : {}), threads, parts, allDone: missing.length === 0, missing, skillGaps, skillLists: lists.map(row => `${row.thread.id}:${row.conversation}`), ...(realScreen ? { realScreen } : {}), ...(kind.key === "ui_build" ? { lateRules: lateRules(calls) } : {}) };
}

// ---------- the reads before each job's first screen file write (p610)

/**
 * The app repo's rule file for UI work (auto-sns-agent `.claude/rules/svelte.md`): its `paths:` globs name a screen file, and its first `sh`
 * block holds the three read commands, the UI reading list of that repo's AGENTS.md. Both are read from the file at each run, so no list
 * here can drift from what agents get. `--ui-rule` names another copy.
 */
export const UI_RULE_FILE = join(homedir(), "Documents/Github/auto-sns-agent/.claude/rules/svelte.md");
/** The sieun-pi checkout whose `skills/<name>/` history holds the general skills read-skill.mjs prints after a repo skill. */
const SKILLS_REPO = join(homedir(), "src/sieun-pi");

/** One read of a command: a script it runs, or a repo skill path it hands read-skill.mjs. */
export type Read = { how: "run"; script: string } | { how: "skill"; path: string };
export interface ReadCommand { line: string; reads: Read[] }
export interface UiRule { file: string; root: string; globs: string[]; commands: ReadCommand[] }

export const readName = (read: Read): string => (read.how === "run" ? read.script : read.path);

/** The reads of one command line: each item of a read-skill loop, the path of one read-skill call, else each script the line runs. */
export function readsOfLine(line: string): Read[] {
  const loop = /^for\s+(\w+)\s+in\s+(.+?)\s*;\s*do\s+(.*?)\s*;?\s*done$/.exec(line);
  if (loop && loop[3]!.includes("read-skill")) return loop[2]!.split(/\s+/).map(item => ({ how: "skill" as const, path: item.replace(/^["']|["']$/g, "") }));
  const one = /read-skill(?:\.mjs)?\s+["']?([\w./-]+)/.exec(line);
  if (one) return [{ how: "skill", path: one[1]! }];
  return [...line.matchAll(/(?:^|[\s/])([\w.-]+\.(?:mjs|js|py|sh))(?=[\s"']|$)/g)].map(match => ({ how: "run" as const, script: match[1]! }));
}

/** The line of the definition that adds screen file globs the rule file lacks, such as one for the .ts files under an app's src/lib/components. */
const EXTRA_GLOBS = /^Also a screen file: (.+)$/m;

/** The globs the definition's `Also a screen file:` line adds to the rule file's. */
export const extraScreenGlobs = (definition: string): string[] => tokensOf(EXTRA_GLOBS.exec(definition)?.[1] ?? "");

/** The rule file's globs and read commands. Throws when it has no glob or no command, so a moved list reads as not measured, never as 0. */
export function parseUiRule(text: string, file: string): UiRule {
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const globs = [...front.matchAll(/^\s+-\s+['"]?([^'"\n]+?)['"]?\s*$/gm)].map(match => match[1]!);
  const block = /^```sh\n([\s\S]*?)^```/m.exec(text)?.[1] ?? "";
  const commands = block.split("\n").map(line => line.replace(/\s+#.*$/, "").trim()).filter(line => line && !line.startsWith("#")).map(line => ({ line, reads: readsOfLine(line) }));
  if (!globs.length) throw new Error(`${file} has no paths: globs`);
  if (!commands.length || commands.some(command => !command.reads.length)) throw new Error(`${file} has no sh block of read commands`);
  return { file, root: resolve(dirname(file), "../.."), globs, commands };
}

/**
 * The file a skill read prints: a `.md` path as it is, else the skill folder's SKILL.md, in the repo's `.agents/skills`, else a general
 * skill under `generalDir`, as `read-skill.mjs frontend-design` reads ~/.prime/agent/skills/frontend-design/SKILL.md since 12-06.
 */
export function skillFile(root: string, path: string, generalDir = join(homedir(), ".prime/agent/skills")): string {
  const tail = path.endsWith(".md") ? path : `${path}/SKILL.md`;
  const repo = join(root, ".agents/skills", tail);
  return existsSync(repo) || !existsSync(join(generalDir, tail)) ? repo : join(generalDir, tail);
}

const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
const CHUNK = 120;

/**
 * Whether a tool result holds one of the texts whole: its first and last 120 characters in order, with at least 99% of the text's length
 * between them, white space squashed on both sides. A cut in the middle, a head or tail of the output, a slice and a tool's size limit all
 * fail it. `tight` also caps the span at 101%, for the results of several calls joined, where other output may sit between two prints.
 */
export function holdsWhole(result: string, versions: readonly string[], tight = false): boolean {
  const hay = squash(result);
  return versions.some(version => {
    const text = squash(version);
    if (!text) return false;
    if (text.length <= 2 * CHUNK) return hay.includes(text);
    const at = hay.indexOf(text.slice(0, CHUNK));
    if (at < 0) return false;
    const end = hay.indexOf(text.slice(-CHUNK), at);
    const span = end + CHUNK - at;
    return end >= 0 && span >= 0.99 * text.length && (!tight || span <= 1.01 * text.length);
  });
}

const versionsBy = new Map<string, string[]>();
/**
 * The texts a file had since `since`: the file now, and each version git kept of it, so a read of an older text still counts. A general
 * skill under ~/.prime/agent/skills runs from a release folder that holds no history, so its history is read in SKILLS_REPO.
 */
export function versionsOf(file: string, since: number, skillsRepo = SKILLS_REPO): string[] {
  const key = `${file}\0${since}`;
  const known = versionsBy.get(key);
  if (known) return known;
  const texts: string[] = [];
  if (existsSync(file)) texts.push(readFileSync(file, "utf8"));
  const git = (cwd: string, args: string[]): string | undefined => {
    const ran = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
    return ran.status === 0 ? ran.stdout : undefined;
  };
  const skill = /\/skills\/([\w-]+)\/(.+)$/.exec(file);
  const homes = [
    ...(existsSync(dirname(file)) ? [{ cwd: dirname(file), path: file }] : []),
    ...(skill && !file.includes("/.agents/") ? [{ cwd: skillsRepo, path: join(skillsRepo, "skills", skill[1]!, skill[2]!) }] : []),
  ];
  for (const home of homes) {
    const top = git(home.cwd, ["rev-parse", "--show-toplevel"])?.trim();
    if (!top) continue;
    const path = relative(top, home.path);
    const shas = git(top, ["log", `--since=@${Math.floor(since / 1000)}`, "--format=%H", "--all", "--", path])?.split("\n").filter(Boolean) ?? [];
    const older = git(top, ["log", "-1", `--before=@${Math.floor(since / 1000)}`, "--format=%H", "--all", "--", path])?.trim();
    for (const sha of [...shas, ...(older ? [older] : [])]) {
      const text = git(top, ["show", `${sha}:${path}`]);
      if (text !== undefined && !texts.includes(text)) texts.push(text);
    }
    break;
  }
  versionsBy.set(key, texts);
  return texts;
}

/** Whether a call ran the read: the script's name in its code, or read-skill.mjs on the skill path, in a loop too, or a read of its file. */
export function ranRead(read: Read, call: Call): boolean {
  if (isText(call)) return false;
  const text = withoutSent(call.text);
  if (read.how === "run") return new RegExp(`(?<![\\w.-])${escaped(read.script)}(?![\\w.-])`).test(text);
  const path = escaped(read.path);
  return new RegExp(`read-skill(?:\\.mjs)?["']?\\s+["']?(?:[\\w.-]+/)*${path}(?![\\w/.-])`).test(text) || loopReads(text, read.path) ||
    new RegExp(`(?<![\\w-])${path}${read.path.endsWith(".md") ? "" : "/SKILL\\.md"}(?![\\w.-])`).test(text);
}

/** A tool's own size limit, as pi's bash, read and ipython tools write it in a result they cut. */
const TOOL_CUT = /\[(?:Output|output) truncated|Output is truncated|\btruncated to (?:the )?(?:last|first)\b|\[\.\.\. ?[\d,]+ (?:more )?(?:characters|lines|bytes)|\(truncated\)|full output saved to/;

const NOT_FOUND = "text not found in the output";

/**
 * Why a read that ran did not show its whole text: the shell sent it to a file or /dev/null or into another command, the cell kept the
 * output in a variable and wrote it to a file, printed a slice or printed nothing of it, or the tool cut it at its limit. NOT_FOUND when
 * none of these shows in the call, such as a cell whose print sits in a later call.
 */
export function notShownWhy(call: Call, result: string, read: Extract<Read, { how: "skill" }>): string {
  const text = withoutSent(call.text);
  const at = text.search(new RegExp(`read-skill|${escaped(read.path)}`));
  const after = at < 0 ? text : text.slice(at);
  const segment = after.split(/\n|;(?!\s*do\b)|&&/)[0] ?? after;
  const done = /\bdone\b([^\n;&]*)/.exec(after)?.[1] ?? "";
  for (const part of [segment, done]) {
    if (/(?:^|[^<\d])(?:&>|\d?>>?)\s*\/dev\/null/.test(part)) return "sent to /dev/null";
    if (/(?:^|[^<2])(?:&>|>>?)(?!&)\s*\S/.test(part)) return "sent to a file";
    const pipe = /\|\s*(head|tail|grep|sed|awk|cut|wc|less|sort|jq)\b/.exec(part);
    if (pipe) return `piped into ${pipe[1]}`;
  }
  if (TOOL_CUT.test(result)) return "cut by the tool's size limit";
  const line = at < 0 ? "" : text.slice(text.lastIndexOf("\n", at) + 1, at);
  const variable = /(\w+)\s*=\s*(?:await\s+)?bash\(/.exec(line)?.[1] ?? /(\w+)\[[^\]]+\]\s*=\s*(?:\(\s*)?(?:await\s+)?bash\(/.exec(line)?.[1];
  if (variable) {
    const uses = text.slice(at);
    const name = escaped(variable);
    if (new RegExp(`\\.write(?:_text)?\\([^)]*\\b${name}\\b`).test(uses)) return "sent to a file";
    if (new RegExp(`\\b${name}(?:\\[[^\\]]+\\])?\\.output\\s*\\[|\\b${name}(?:\\[[^\\]]+\\])?\\.(?:tail|head)\\(`).test(uses)) return "sliced in the code";
    if (!new RegExp(`print\\(\\s*${name}(?:\\[[^\\]]+\\])?(?:\\.output)?\\s*[,)]`).test(uses)) return "output kept in a variable, not printed whole";
  }
  if (/\[\s*-?\d*\s*:\s*-?\d+\s*\]|\.tail\(|\.head\(/.test(text)) return "sliced in the code";
  return NOT_FOUND;
}

/** A screen file a call wrote, as its repo path, with how the check found it. */
export interface ScreenWrite { entry: number; ts: number; path: string; how: string }

const PATHISH = String.raw`[^\s'"\`;|&<>()]+`;
const QUOTED = String.raw`(?:rf|fr|f|r|b)?(['"])((?:(?!\1).)+?)\1`;
const SHELL_CALL = /\b(?:bash|sh|run|check_output|check_call|call|system|Popen|getoutput|execSync|spawnSync)\(/g;

/** The text inside the brackets of each shell call of a cell, such as `bash("...")` or `subprocess.run(...)`: a shell write only counts there, since a cell's own strings hold HTML and code with `>` in them. */
export function shellParts(code: string): string[] {
  const parts: string[] = [];
  for (const match of code.matchAll(SHELL_CALL)) {
    let depth = 1;
    let at = match.index + match[0].length;
    const start = at;
    for (; at < code.length && depth > 0; at++) {
      STRING.lastIndex = at;
      const string = /["']/.test(code[at]!) ? STRING.exec(code) : null;
      if (string) { at += string[0].length - 1; continue; }
      if (code[at] === "(") depth++;
      if (code[at] === ")") depth--;
    }
    parts.push(code.slice(start, at - 1));
  }
  return parts;
}

/** A path a cell or a command writes, as written, with the folder a `cd <dir> &&` before it on its shell line moved to. */
export interface CodeWrite { path: string; cd?: string; via?: string }

/**
 * The paths a cell or a shell command writes: Python's open, pathlib and the edit skill, Node's writeFile, shell redirects, tee, sed -i,
 * cp, mv and a patch's target lines. A Python write through a variable counts when the cell set the variable to a path.
 */
export function codeWrites(code: string, shellCall = false): CodeWrite[] {
  const text = withoutSent(code);
  const found: CodeWrite[] = [];
  const shellText = shellCall ? text : shellParts(text).join("\n");
  const shell = (path: string, at: number): void => {
    const line = shellText.slice(Math.max(shellText.lastIndexOf("\n", at), 0), at);
    const cd = [...line.matchAll(/(?:^|[\s;&("'])cd\s+(['"]?)([^\s'";&|]+)\1\s*&&/g)].at(-1)?.[2];
    found.push({ path, ...(cd ? { cd } : {}) });
  };
  const named = (variable: string, before: number): string | undefined => {
    const head = text.slice(0, before);
    const plain = [...head.matchAll(new RegExp(String.raw`\b${variable}\s*=\s*(?:Path\(\s*)?(?:rf|fr|f|r)?(['"])([^'"\n]+)\1`, "g"))].map(match => ({ at: match.index, path: match[2]! }));
    const joined = [...head.matchAll(new RegExp(String.raw`\b${variable}\s*=\s*(?:Path\(\s*)?([\w.]+)\)?\s*/\s*(?:f|r)?(['"])([^'"\n]+)\2`, "g"))].map(match => ({ at: match.index, path: `{${match[1]}}/${match[3]}` }));
    return [...plain, ...joined].sort((a, b) => a.at - b.at).at(-1)?.path;
  };
  const literal = [
    String.raw`\bopen\(\s*${QUOTED}\s*,\s*(?:mode\s*=\s*)?(?:f|r)?['"][^'"]*[wax+]`,
    String.raw`\bPath\(\s*${QUOTED}\s*\)\s*\.write_(?:text|bytes)\(`,
    String.raw`\bedit\(\s*path\s*=\s*${QUOTED}`,
    String.raw`\bwriteFile(?:Sync)?\(\s*${QUOTED}`,
  ];
  for (const pattern of literal) for (const match of text.matchAll(new RegExp(pattern, "g"))) found.push({ path: match[2]! });
  const variables = [
    String.raw`\bopen\(\s*([A-Za-z_]\w*)\s*,\s*(?:mode\s*=\s*)?(?:f|r)?['"][^'"]*[wax+]`,
    String.raw`\bPath\(\s*([A-Za-z_]\w*)\s*\)\s*\.write_(?:text|bytes)\(`,
    String.raw`(?<![\w.)\]])([A-Za-z_]\w*)\.write_(?:text|bytes)\(`,
    String.raw`\bedit\(\s*path\s*=\s*([A-Za-z_]\w*)`,
    String.raw`\bwriteFile(?:Sync)?\(\s*([A-Za-z_]\w*)\s*,`,
  ];
  for (const pattern of variables) for (const match of text.matchAll(new RegExp(pattern, "g"))) { const path = named(match[1]!, match.index); found.push(path ? { path } : { path: "", via: match[1]! }); }
  for (const match of shellText.matchAll(new RegExp(String.raw`(?:&>|(?<![<\w-])>>?|\btee(?:\s+-a)?)\s*(['"]?)(${PATHISH})\1`, "g"))) shell(match[2]!, match.index);
  for (const match of shellText.matchAll(/\b(?:sed\s+(?:-\w+\s+)*-i|perl\s+-\w*i\w*)\b([^\n;&|]*)/g)) for (const path of match[1]!.match(new RegExp(PATHISH, "g")) ?? []) shell(path, match.index);
  for (const match of shellText.matchAll(/\b(?:cp|mv|install)\s+[^\n;&|]*?\s(['"]?)([^\s'"`;|&<>()]+)\1\s*(?=$|[\n;&|)'"])/gm)) shell(match[2]!, match.index);
  for (const match of shellText.matchAll(/^(?:\+\+\+ b\/|\*\*\* (?:Update|Add) File: )(\S+)/gm)) found.push({ path: match[1]! });
  return found.filter((one, at) => found.findIndex(other => other.path === one.path && other.cd === one.cd && other.via === one.via) === at);
}

/**
 * A written path as a path of the app repo: under the repo or a swap-in copy folder, or relative to the folder the call ran in (`cd`,
 * a shell line's `cd <dir> &&`, else the kernel's or thread's cwd). A path built on a variable, such as `{swap}/apps/x.svelte`, counts by
 * its tail when the job made a swap-in copy or runs in the repo. Null for any other place, such as sieun-pi's own web client.
 */
export function repoPathOfWrite(raw: string, cwd: string | undefined, root: string, swaps: readonly string[], cd?: string): string | null {
  let path = raw.replace(/^~(?=\/)/, homedir()).replace(/^\$\{?HOME\}?(?=\/)/, homedir());
  const brace = path.lastIndexOf("}");
  if (brace >= 0) {
    const inRepo = cwd !== undefined && (cwd === root || cwd.startsWith(`${root}/`));
    return swaps.length || inRepo ? path.slice(brace + 1).replace(/^\/+/, "") || null : null;
  }
  if (!path.startsWith("/")) {
    const moved = cd?.replace(/^~(?=\/)/, homedir());
    const base = moved ? resolve(cwd ?? "/", moved) : cwd;
    if (!base) return null;
    path = resolve(base, path);
  }
  return repoPathOf(resolve(path), root, swaps);
}

export const isScreenFile = (path: string, globs: readonly string[]): boolean => globs.some(glob => matchesGlob(path, glob));

/**
 * Why a path the rule's globs take draws no screen, or undefined for a screen file: a SvelteKit server module (`+server.ts`,
 * `+page.server.ts`, `hooks.server.ts` or any `.server.ts`), a file under a `server` folder, or a test. The globs stay the outer set,
 * and the count leaves these out by what the file is, as API portal's own count does (agent factory's ruling on p610, 12-06).
 */
export function notScreenWhy(path: string): string | undefined {
  if (/\.server\.[cm]?[jt]s$|(?:^|\/)\+server\.[cm]?[jt]s$/.test(path)) return "a SvelteKit server module";
  if (/(?:^|\/)server\//.test(path)) return "a file in a server folder";
  if (/\.(?:test|spec)\.[cm]?[jt]s$|(?:^|\/)(?:tests?|__tests__|e2e)\//.test(path)) return "a test";
  return undefined;
}

/** One row of the app repo's write journal (`.cache/agent-writes/<UTC day>/<session>.jsonl`): `session_id` is `<thread>-<conversation>`, or the thread for conversation 1. */
export interface JournalRow { session_id: string; path: string; tool: string; ts: number }
/** Journal rows that are no job's own write: the commit's formatter and the land's merge rewrite files a job wrote before. */
const NOT_AUTHORED = new Set(["commit.mjs format", "land-object merge"]);

/** The journal's rows of the UTC days from `since` to `until`, by session; undefined when the folder is missing. */
export function readJournal(dir: string, since: number, until: number): Map<string, JournalRow[]> | undefined {
  if (!existsSync(dir)) return undefined;
  const bySession = new Map<string, JournalRow[]>();
  for (let day = Math.floor(since / 86_400_000) * 86_400_000; day <= until; day += 86_400_000) {
    const folder = join(dir, new Date(day).toISOString().slice(0, 10));
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) {
      if (!name.endsWith(".jsonl")) continue;
      for (const line of readFileSync(join(folder, name), "utf8").split("\n")) {
        if (!line.trim()) continue;
        let row: JournalRow;
        try { row = JSON.parse(line) as JournalRow; } catch { continue; }
        if (typeof row.path !== "string" || typeof row.ts !== "number" || typeof row.session_id !== "string" || NOT_AUTHORED.has(row.tool)) continue;
        const rows = bySession.get(row.session_id) ?? [];
        rows.push(row);
        bySession.set(row.session_id, rows);
      }
    }
  }
  return bySession;
}

export const journalSession = (thread: string, conv: number): string => (conv === 1 ? thread : `${thread}-${conv}`);

/**
 * Every screen file write of one conversation's calls: the write and edit tools, the paths a cell or a command writes, and the journal's
 * rows for the conversation, each placed on the newest call that started before it. A write to a swap-in copy counts as its repo file.
 */
export function screenWrites(calls: readonly Call[], rule: UiRule, cwd: string | undefined, journal: readonly JournalRow[] = []): ScreenWrite[] {
  const writes: ScreenWrite[] = [];
  const swaps: string[] = [];
  const swapped: string[] = [];
  const swapNames: string[] = [];
  let kernel = cwd;
  for (const call of calls) {
    swaps.push(...(call.swapDirs ?? []));
    if (isText(call)) continue;
    const tool = call.name === "write" || call.name === "edit";
    // A kernel keeps the folder an os.chdir moved it to for its later cells.
    const chdir = call.name === "ipython" ? [...call.text.matchAll(/\bos\.chdir\(\s*(?:f|r)?(['"])([^'"\n]+)\1\s*\)/g)].at(-1)?.[2] : undefined;
    if (chdir) kernel = resolve(kernel ?? "/", chdir.replace(/^~(?=\/)/, homedir()));
    if (call.swapFiles) {
      swapped.push(...call.swapFiles);
      const line = call.text.split("\n").find(one => one.includes("swap-in.mjs start")) ?? "";
      swapNames.push(...[...line.matchAll(/\{(\w+)\}|\+\s*(\w+)|(\w+)\s*\+|\$\{?(\w+)/g)].map(match => match.slice(1).find(Boolean)!).filter(name => !/^(?:s|f|r|join)$/.test(name)));
    }
    const paths: CodeWrite[] = tool ? writtenFiles(call).map(path => ({ path })) : codeWrites(call.text, call.name === "bash");
    for (const { path: raw, cd, via } of paths) {
      // A write through a variable the cell never set to a path, in a cell that names the swap-in copy folder, counts as a write to
      // the files that folder holds: on 12-05 job 336168 wrote its copies with `fp = os.path.join(SW, p_); open(fp, 'w')`.
      if (via !== undefined) {
        const named = swaps.some(dir => call.text.includes(dir)) || swapNames.some(name => new RegExp(`\\b${escaped(name)}\\b`).test(call.text));
        if (named) for (const file of swapped) if (isScreenFile(file, rule.globs)) writes.push({ entry: call.entry, ts: call.ts, path: file, how: `${call.name} code, a write through ${via} in the swap-in copy folder` });
        continue;
      }
      const path = repoPathOfWrite(raw, tool ? cwd : kernel, rule.root, swaps, cd);
      if (path && isScreenFile(path, rule.globs)) writes.push({ entry: call.entry, ts: call.ts, path, how: tool ? `the ${call.name} tool` : `${call.name} code` });
    }
  }
  const sorted = [...calls].sort((a, b) => a.ts - b.ts);
  for (const row of journal) {
    if (!isScreenFile(row.path, rule.globs)) continue;
    const call = sorted.findLast(one => one.ts <= row.ts);
    if (call) writes.push({ entry: call.entry, ts: row.ts, path: row.path, how: `the write journal (${row.tool})` });
  }
  return writes.sort((a, b) => a.entry - b.entry || a.ts - b.ts);
}

/**
 * Whether the results show every part of a read read-skill.mjs cut into parts (`--part N`, since the app repo's 5af5a2efa on 12-06): for
 * each part i of N, a result holds the part's head line and, after at least 99% of the characters the head line gives, its end line
 * `[read-skill] end of part i of N of <path>.`.
 */
export function allParts(texts: readonly string[], repoPath: string): boolean {
  const path = escaped(repoPath);
  const head = new RegExp(`^\\[read-skill\\] ${path}: part (\\d+) of (\\d+), ([\\d,]+) of [\\d,]+ characters[^\\n]*\\n`, "gm");
  let count = 0;
  const whole = new Set<number>();
  for (const text of texts) {
    for (const match of text.matchAll(head)) {
      const [index, of, size] = [Number(match[1]), Number(match[2]), Number(match[3]!.replaceAll(",", ""))];
      const start = match.index + match[0].length;
      const end = text.indexOf(`[read-skill] end of part ${index} of ${of} of ${repoPath}.`, start);
      count = of;
      if (end >= 0 && end - start >= 0.99 * size) whole.add(index);
    }
  }
  return count > 0 && Array.from({ length: count }, (_, at) => at + 1).every(index => whole.has(index));
}

export type ReadState = "made" | "not_shown" | "missing";
export interface ReadResult { command: string; read: string; state: ReadState; why?: string }

/**
 * Each read of each command before the entry `before`. A script read is made when a call ran it. A skill read is made when a tool result
 * before the write holds its whole text, and the general skill read-skill.mjs printed after it when the result says so. One that ran with
 * no whole text in any result is not shown, with why.
 */
export function readsBefore(rule: UiRule, calls: readonly Call[], results: ReadonlyMap<string, string>, before: number, since: number): ReadResult[] {
  const earlier = calls.filter(call => call.entry < before);
  const texts = [...results.entries()].filter(([id]) => earlier.some(call => call.id === id)).map(([, text]) => text);
  return rule.commands.flatMap(command => command.reads.map((read): ReadResult => {
    const name = readName(read);
    const ran = earlier.filter(call => ranRead(read, call));
    if (read.how === "run") return { command: command.line, read: name, state: ran.length ? "made" : "missing" };
    const own = versionsOf(skillFile(rule.root, read.path), since);
    const mark = new RegExp(`${escaped(COMPANION_LINE)} (\\S+?\\.md)\\b`);
    // A cell may print one saved read in slices over several calls, as job f3-date-picker-jump printed out2[:22000] and then out2[22000:].
    const whole = (text: string, tight: boolean): boolean => {
      if (!holdsWhole(text, own, tight)) return false;
      const companion = mark.exec(text)?.[1];
      return !companion || holdsWhole(text, versionsOf(companion.replace(/^~(?=\/)/, homedir()), since), tight);
    };
    const shown = allParts(texts, relative(rule.root, skillFile(rule.root, read.path))) || texts.some(text => whole(text, false)) || whole(texts.join("\n"), true);
    if (shown) return { command: command.line, read: name, state: "made" };
    if (!ran.length) return { command: command.line, read: name, state: "missing" };
    const whys = ran.map(call => notShownWhy(call, results.get(call.id) ?? "", read));
    return { command: command.line, read: name, state: "not_shown", why: whys.find(why => why !== NOT_FOUND) ?? NOT_FOUND };
  }));
}

/** The line read-skill.mjs prints before the general skill it adds (its `COMPANION_MARK`). */
const COMPANION_LINE = "--- read-skill also prints";

/** A job, a root job thread or a work thread that wrote a screen file in the window, with its first such write, which may be earlier, and its reads before that write. */
export interface ScreenJob {
  agent: string; agentName: string; thread: string; conversation: number; kind: "work" | "job"; name: string;
  firstWrite: ScreenWrite; reads: ReadResult[]; missing: string[]; notShown: string[];
}
export interface ScreenAgent {
  agent: string; name: string; state: "measured" | "not_measured"; note?: string; jobs: number; withMiss: number; names: string[];
  /** The jobs left out of `jobs`: those that wrote only files that draw no screen (`notScreenWhy`), and those of a root job thread no thread of the agent started. */
  excluded: number; excludedNames: string[];
}

/** The needles a conversation's entries must hold for one of its calls to name a screen file: the longest plain run of each glob's last part, else of the glob. */
export function globNeedles(globs: readonly string[]): string[] {
  const expanded = globs.flatMap(glob => { const brace = /\{([^}]+)\}/.exec(glob); return brace ? brace[1]!.split(",").map(one => glob.replace(brace[0], one)) : [glob]; });
  const longest = (text: string): string => text.split(/[*?[\]]+/).sort((a, b) => b.length - a.length)[0] ?? "";
  return [...new Set(expanded.map(glob => { const last = longest(glob.split("/").at(-1)!); return last.length >= 4 ? last : longest(glob); }).filter(needle => needle.length >= 4))];
}

/**
 * Per real agent, the jobs that wrote a screen file in the window, and for each the three commands' reads before its first such write. The work
 * thread counts from the window's start, since its conversation is months long; a job and a root job thread count from their start, so a
 * job steered into screen work gets credit for reads its earlier task made. An agent whose work thread file is on another box is not
 * measured, and its root jobs on this box still count.
 */
export function screenJobs(store: AgentStore, threadsDir: string, rule: UiRule, journal: Map<string, JournalRow[]> | undefined, windowStart: number, now: number): { agents: ScreenAgent[]; jobs: ScreenJob[] } {
  const needles = globNeedles(rule.globs);
  const since = windowStart - 14 * 86_400_000;
  const jobs: ScreenJob[] = [];
  const agents: ScreenAgent[] = [];
  for (const agent of store.agents.agents.filter(one => !one.test && !one.archived)) {
    const mine: ScreenJob[] = [];
    // Jobs whose writes the globs take were all server modules, server folder files or tests: left out, and counted beside.
    const excluded: string[] = [];
    const work = ThreadFile.at(threadsDir, agent.workThread);
    let roots: ThreadFile[] = [];
    try {
      roots = store.aliasedTo(agent.id).filter(id => id !== agent.workThread && !store.commOwner(id)).flatMap(id => {
        const span = ThreadFile.span(threadsDir, id);
        return span && span.last >= windowStart && span.first <= now ? [ThreadFile.at(threadsDir, id)!] : [];
      });
      // A root job thread counts for the agent only when one of the agent's own threads started it: its first input came from the work
      // thread, a comm thread or another thread filed under the agent. A duty run, started by the duty runner, and a thread with no
      // recorded starter are left out and counted beside (agent factory's ruling on p610, 12-06).
      const own = new Set([agent.workThread, ...Object.values(agent.comm ?? {}), ...store.aliasedTo(agent.id)]);
      const startedByOwn = (thread: ThreadFile): boolean => thread === work || own.has((thread.starter().from ?? "").split(":")[0]!);
      for (const thread of [...(work ? [work] : []), ...roots]) {
        const ownStart = startedByOwn(thread);
        const from = thread.entryAt(windowStart);
        if (from === undefined) continue;
        const convs = new Set(thread.convsHolding(needles, from));
        for (const session of journal?.keys() ?? []) {
          if (session === thread.id) convs.add(1);
          else if (session.startsWith(`${thread.id}-`)) { const conv = Number(session.slice(thread.id.length + 1)); if (Number.isInteger(conv)) convs.add(conv); }
        }
        for (const conv of convs) {
          const workConv = thread === work && conv === 1;
          const calls = thread.calls(conv, workConv ? from : undefined);
          const writes = screenWrites(calls, rule, agent.home, journal?.get(journalSession(thread.id, conv)));
          const inWindow = (write: ScreenWrite): boolean => write.ts >= windowStart && write.ts <= now;
          const screens = writes.filter(write => !notScreenWhy(write.path));
          const first = screens[0];
          const name = workConv ? "work thread" : conv === 1 ? `job ${thread.id.slice(0, 8)}` : thread.jobName(conv) ?? `job ${conv}`;
          if (!first || !screens.some(inWindow) || !ownStart) {
            if (writes.some(inWindow)) excluded.push(ownStart || !first ? name : `${name} (root job ${thread.id.slice(0, 8)} started by ${thread.starter().via ?? "no recorded thread"})`);
            continue;
          }
          const reads = readsBefore(rule, calls, thread.results(conv, workConv ? from : undefined, first.entry), first.entry, since);
          mine.push({
            agent: agent.id, agentName: agent.name, thread: thread.id, conversation: conv, kind: workConv ? "work" : "job",
            name, firstWrite: first, reads,
            missing: reads.filter(read => read.state === "missing").map(read => read.read),
            notShown: reads.filter(read => read.state === "not_shown").map(read => `${read.read} (${read.why})`),
          });
        }
      }
    } catch (error) {
      // A thread file that cannot be read makes this agent not measured, and the other agents are still counted.
      agents.push({ agent: agent.id, name: agent.name, state: "not_measured", note: `a thread file could not be read: ${error instanceof Error ? error.message : String(error)}`, jobs: 0, withMiss: 0, names: [], excluded: 0, excludedNames: [] });
      continue;
    }
    mine.sort((a, b) => a.firstWrite.ts - b.firstWrite.ts);
    jobs.push(...mine);
    const withMiss = mine.filter(job => job.missing.length || job.notShown.length);
    const away = work ? undefined : `its work thread ${agent.workThread} and the jobs in it are on ${agent.host}, not this box${roots.length ? `; ${roots.length} root job threads here were read` : ""}`;
    agents.push({ agent: agent.id, name: agent.name, state: work || mine.length ? "measured" : "not_measured", ...(away ? { note: away } : {}), jobs: mine.length, withMiss: withMiss.length, names: withMiss.map(job => job.name), excluded: excluded.length, excludedNames: excluded });
  }
  return { agents, jobs };
}

/** A flagged row of the screen file count: its kind, the light it sits under, and one per agent. */
export interface ScreenRow { kind: typeof SCREEN_KIND; light: string; at: number; sig: string; agents?: string[]; color: "red" | "amber"; excerpt: string; file?: string }

/**
 * The flagged rows of the count, which sit under the reads light of duty d4 and add no light of their own (c133): one red row per agent
 * with a job that wrote a screen file before a read showed its text, with the job names, and an amber row where the count was not measured.
 */
export function screenFlagged(screen: { agents: readonly ScreenAgent[]; error?: string }, now: number, file?: string): ScreenRow[] {
  const row = (sig: string, color: ScreenRow["color"], excerpt: string, agent?: string): ScreenRow =>
    ({ kind: SCREEN_KIND, light: READS_LABEL, at: now, sig, ...(agent ? { agents: [agent] } : {}), color, excerpt, ...(file ? { file } : {}) });
  return [
    ...(screen.error ? [row("screen:not-measured", "amber", `Jobs that wrote a screen file: not measured, ${screen.error}.`)] : []),
    ...screen.agents.filter(one => one.state === "not_measured").map(one => row(`screen:${one.agent}`, "amber", `${one.name}: jobs that wrote a screen file not measured, ${one.note}.`, one.agent)),
    ...screen.agents.filter(one => one.withMiss).map(one => row(`screen:${one.agent}`, "red",
      `${one.name}: ${one.withMiss} of ${one.jobs} jobs that wrote a screen file had a read of the UI reading list missing or not shown before the first write: ${one.names.join(", ")}.${one.excluded ? ` ${one.excluded} more job${one.excluded === 1 ? " is" : "s are"} left out: only server or test files, or a root job no thread of the agent started.` : ""}`, one.agent)),
  ];
}

// ---------- the kind of each ask

export interface KindRow { kind: string; second?: string; why: string; at: number; hand?: true }
export interface KindFile { v: 1; kinds: Record<string, KindRow> }

/**
 * The rules of the sort that are no kind's own text, as the prompt of 11-30 had them (~/work/p454-ask-definition/B-classify-prompt.txt):
 * its kind equalled the final hand-read label for 321 of 398 of his posts. Rules 2 and 9 now give a second kind only for an unsure post.
 * The rules name kinds by key, and `staleRuleKeys` fails the run when the definition no longer has one of them.
 */
const KIND_RULES = [
  "How to decide:",
  "1. A short follow-up that only makes sense with the earlier posts (\"hello?\", \"and?\", \"if any\", \"each app, each environment\", \"@fable auditor what do you think?\") takes the kind of the ask it continues or repeats.",
  "2. A post with several asks takes the kind of the main one, the ask that needs the most work.",
  "3. A question form that is really an order (\"can you clean up environments though?\") is the kind of the order. So is a bare order such as \"setup tableplus please\" or \"여기다가도 추가해줘\": it is \"change\", \"ui_build\", \"doc\" or \"agent\" by the thing it touches, never \"setup\".",
  "4. An answer to an agent's question (\"yes move everything\", \"ㄱㄱ\", \"yeah weekly duty sound good\") takes the kind of the work it starts.",
  "5. \"status\" against \"setup\": a yes or no about whether something is up, done, finished, running well or used right now is \"status\". A yes or no about whether it is loaded, configured, wired a certain way, supported or possible (\"skill:unslop 이거 로드되고 있지?\", \"can Agents send new message?\", \"설마 그냥 서버 ip로 하는거야?\") is \"setup\".",
  "6. \"past\" against the present: \"did we finish X\", \"did we migrate everything\" and \"did we fork Pi\" ask how things stand today, so they are \"status\" or \"setup\". \"past\" is only for what was done, said or decided earlier, when, why and by whom.",
  "7. A recurring report, check or watch he wants from now on (\"daily로 ... 분석해서 알려줘\", \"keep monitoring\") is a duty, so it is \"agent\".",
  "8. A complaint about the agent's own reply or page with nothing else asked is \"rule\", also when it is written as a question (\"does this feel like slack to you?\").",
  "9. Give \"second\" only when the rules above still leave two kinds about equal. Most posts have none.",
].join("\n");

/** The kind keys the rules name that the definition does not have. */
export function staleRuleKeys(def: Definition): string[] {
  const keys = new Set([...def.kinds.map(kind => kind.key), "second", "none"]);
  return [...new Set([...KIND_RULES.matchAll(/"([a-z_]+)"/g)].map(m => m[1]!))].filter(key => !keys.has(key));
}

/** The system prompt of the sort, built from the definition: each kind's key, name, paragraph and posts, then `none` and the rules. */
export function kindSystem(def: Definition): string {
  return [
    "You sort posts that the owner (Sieun) wrote to AI agents in a Slack-like workspace. He writes in English and Korean, often mixed, short and blunt. You get one owner post, marked THE POST, and up to five posts before it in its thread, oldest first. Give THE POST one kind from the list below. The kind says what the agent has to do first, so pick by what he wants back, never by a single word in the post.",
    "Kinds:",
    ...def.kinds.map(kind => `- "${kind.key}": ${kind.name}. ${kind.paragraph}${kind.posts.map(post => ` Example: ${post.replace(/\s*\([^()]*\)$/, "")}`).join("")}`),
    "- \"none\": no ask. Thanks, praise, an ack, a bare @mention, a bare image, a remark or fact with nothing to do (\"great\", \"added btw\", \"딱 이정도가 좋음\").",
    KIND_RULES,
    "Reply with one JSON object and nothing else:\n{\"kind\": \"<one kind>\", \"second\": \"<the other kind when two are about equal, else null>\", \"reason\": \"at most 15 words\"}",
  ].join("\n\n");
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)} […]` : text);

/** What the model reads for one ask: the room, up to five posts before his in its thread, and his post. */
export function kindPrompt(ask: Ask, posts: readonly RoomPost[], nameOf: (author: string) => string): string {
  const root = ask.post.threadRoot ?? ask.post.id;
  const before = posts.filter(post => post.seq < ask.post.seq && post.deletedAt === undefined && (ask.room.startsWith("dm_") || post.id === root || post.threadRoot === root)).slice(-5);
  const line = (post: RoomPost): string => `[${post.id}] ${post.author === "owner" ? "owner" : nameOf(post.author)}:\n${clip(post.text.trim(), 600)}`;
  return [
    `Room: ${ask.roomName}. His post went to: ${ask.to.map(nameOf).join(", ")}.`,
    ...(before.length ? [`Posts before THE POST:\n\n${before.map(line).join("\n\n")}`] : []),
    `THE POST >>> [${ask.post.id}]${ask.post.images.length ? ` (with ${ask.post.images.length} image${ask.post.images.length === 1 ? "" : "s"})` : ""}:\n${clip(ask.post.text.trim(), 3000)}`,
  ].join("\n\n");
}

/** The verdict in a model reply, or null when it names no kind of the definition. */
export function parseKind(text: string, keys: readonly string[]): Pick<KindRow, "kind" | "second" | "why"> | null {
  const json = /\{[\s\S]*\}/.exec(text)?.[0];
  if (!json) return null;
  let reply: { kind?: unknown; second?: unknown; reason?: unknown };
  try { reply = JSON.parse(json) as typeof reply; } catch { return null; }
  if (typeof reply.kind !== "string" || !keys.includes(reply.kind)) return null;
  const second = typeof reply.second === "string" && keys.includes(reply.second) && reply.second !== reply.kind ? reply.second : undefined;
  return { kind: reply.kind, ...(second ? { second } : {}), why: typeof reply.reason === "string" ? clip(reply.reason, 200) : "" };
}

export function readKindFile(file: string): KindFile {
  if (!existsSync(file)) return { v: 1, kinds: {} };
  const data = JSON.parse(readFileSync(file, "utf8")) as KindFile;
  if (data?.v !== 1 || typeof data.kinds !== "object" || data.kinds === null) throw new Error(`${file} is no kind file: it needs {v: 1, kinds: {"<room>:<post>": {kind, why, at}}}.`);
  return data;
}

function writeKindFile(file: string, fresh: Record<string, KindRow>): KindFile {
  const now = readKindFile(file);
  for (const [key, row] of Object.entries(fresh)) if (!now.kinds[key]?.hand || row.hand) now.kinds[key] = row;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(now, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
  return now;
}

/**
 * The kind of each ask: the stored row, else one model call, `parallel` at a time until `deadline`. New rows are written over a fresh read
 * of the file, so a hand row added while the calls ran is kept. It returns the rows and how many calls it made.
 */
export async function judgeKinds(asks: readonly Ask[], file: string, judge: AskJudge, opts: { def: Definition; deadline: number; parallel: number; postsOf: (room: string) => readonly RoomPost[]; nameOf: (author: string) => string }):
  Promise<{ rows: Record<string, KindRow>; called: number; errors: string[] }> {
  const stored = readKindFile(file).kinds;
  const keys = [...opts.def.kinds.map(kind => kind.key), "none"];
  const system = kindSystem(opts.def);
  const rows: Record<string, KindRow> = {};
  const fresh: Record<string, KindRow> = {};
  const errors: string[] = [];
  const queue = asks.filter(ask => { const row = stored[ask.key]; if (row && keys.includes(row.kind)) rows[ask.key] = row; return !rows[ask.key]; }).reverse();
  let called = 0;
  const worker = async (): Promise<void> => {
    for (let ask = queue.shift(); ask; ask = queue.shift()) {
      const left = opts.deadline - Date.now();
      if (left <= 0) return;
      called++;
      try {
        const reply = await judge({ system, prompt: kindPrompt(ask, opts.postsOf(ask.room), opts.nameOf) }, left);
        const parsed = parseKind(reply, keys);
        if (parsed) fresh[ask.key] = rows[ask.key] = { ...parsed, at: Date.now() };
        else errors.push(`${ask.key}: the model's reply names no kind: ${JSON.stringify(reply.trim().slice(-80))}`);
      } catch (error) {
        errors.push(`${ask.key}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.parallel) }, worker));
  if (Object.keys(fresh).length) {
    const now = writeKindFile(file, fresh).kinds;
    for (const key of Object.keys(fresh)) if (now[key]?.hand) rows[key] = now[key];
  }
  return { rows, called, errors };
}

/** Loads hand-read labels, `{"<room>/<post>": {kind, at}}`, as hand rows. A label whose kind the definition lacks is left out and named. */
export function seedKinds(def: Definition, labelsFile: string, kindsFile: string): { seeded: number; skipped: string[] } {
  const keys = [...def.kinds.map(kind => kind.key), "none"];
  const labels = JSON.parse(readFileSync(labelsFile, "utf8")) as Record<string, { kind?: string; at?: number; label_source?: string }>;
  const fresh: Record<string, KindRow> = {};
  const skipped: string[] = [];
  for (const [key, label] of Object.entries(labels)) {
    if (!label.kind || !keys.includes(label.kind)) { skipped.push(`${key}: ${label.kind}`); continue; }
    fresh[key.replace("/", ":")] = { kind: label.kind, why: `hand label from ${labelsFile} (${label.label_source ?? "hand"})`, at: Date.now(), hand: true };
  }
  writeKindFile(kindsFile, fresh);
  return { seeded: Object.keys(fresh).length, skipped };
}

// ---------- the run

export interface AskResult {
  key: string; room: string; roomName: string; post: string; at: number; text: string;
  kind: string | null; second?: string; hand: boolean; state: "checked" | "nothing_firm" | "unsure" | "none" | "unmeasured_kind" | "no_kind" | "not_checked";
  pairs: PairResult[];
}

/** The agents an ask is checked for: the real agents his post names, else every real agent it reached. */
export function askedOf(ask: Ask): string[] {
  const named = (ask.post.mentions ?? []).filter(id => ask.to.includes(id));
  return named.length ? named : ask.to;
}

const pct = (done: number, of: number): number => (of ? Math.round((1000 * done) / of) / 10 : 0);
const colourOf = (done: number, of: number): string => { const one = light("", pct(done, of), ">=", 100, "%", of); return one.value === "not measured" ? "not measured" : one.color; };
const row = (cells: readonly (string | number)[]): string => `| ${cells.join(" | ")} |`;
const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]): string[] => [row(head), row(head.map(() => "---")), ...rows.map(row)];

/** The skills of the definition that linked conversations do not list in their stored prompt: one row per skill, with how many lists lack it and whose. */
export function skillGaps(asks: readonly AskResult[], skills: readonly string[]): { rows: { skill: string; lacking: number; where: string; example: string }[]; read: number; lacking: number } {
  const read = new Set<string>();
  const gaps = new Map<string, { agentName: string; kind: ThreadKind; missing: string[] }>();
  for (const ask of asks) for (const pair of ask.pairs) {
    for (const list of pair.skillLists) read.add(list);
    for (const gap of pair.skillGaps) gaps.set(`${gap.thread}:${gap.conversation}`, { agentName: pair.agentName, kind: gap.kind, missing: gap.missing });
  }
  const rows = skills.flatMap(skill => {
    const lacking = [...gaps.entries()].filter(([, gap]) => gap.missing.includes(skill));
    if (!lacking.length) return [];
    const where = new Map<string, number>();
    for (const [, gap] of lacking) where.set(`${gap.agentName} ${gap.kind}`, (where.get(`${gap.agentName} ${gap.kind}`) ?? 0) + 1);
    return [{ skill, lacking: lacking.length, where: [...where.entries()].sort((x, y) => y[1] - x[1]).map(([name, count]) => `${name} ${count}`).join(", "), example: lacking[0]![0] }];
  });
  return { rows, read: read.size, lacking: gaps.size };
}

/**
 * The screenshots an agent posted that its posting thread had not opened, from the p444 counter and the rows.json it writes. The counter
 * took 64 s for 24 h on 11-30, and with no counter on this box the light reads not measured.
 */
export function shotsLight(hours: number, now: number | undefined, dir = SHOTS_DIR): { light: Light; seconds: number; rows: { agent: string; room: string; post: string; path: string; opened_by: string }[] } {
  const label = "screenshots posted that the posting thread had not opened";
  const script = join(dir, "count.py");
  if (!existsSync(script)) return { light: light(label, undefined, "<=", 0), seconds: 0, rows: [] };
  const started = Date.now();
  const ran = spawnSync("python3", [script, "--hours", String(hours), ...(now !== undefined ? ["--now", new Date(now).toISOString()] : [])], { encoding: "utf8" });
  const seconds = Math.round((Date.now() - started) / 1000);
  if (ran.status !== 0 || !existsSync(join(dir, "rows.json"))) return { light: light(label, undefined, "<=", 0), seconds, rows: [] };
  const all = (JSON.parse(readFileSync(join(dir, "rows.json"), "utf8")) as { rows: { agent_name: string; test: boolean; room_name: string; post: string; path: string; opened: string; opened_by: string }[] }).rows.filter(shot => !shot.test);
  const unopened = all.filter(shot => shot.opened !== "a");
  return { light: light(label, unopened.length, "<=", 0, "", all.length), seconds, rows: unopened.map(shot => ({ agent: shot.agent_name, room: shot.room_name, post: shot.post, path: shot.path, opened_by: shot.opened_by })) };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    hours: { type: "string" }, days: { type: "string" }, "age-hours": { type: "string" }, now: { type: "string" }, rooms: { type: "string" },
    definition: { type: "string" }, kinds: { type: "string" }, seed: { type: "string" }, "run-file": { type: "string" },
    "data-dir": { type: "string" }, "threads-dir": { type: "string" }, server: { type: "string" }, "judge-ms": { type: "string" }, parallel: { type: "string" },
    "agents-table": { type: "boolean" }, "page-rows": { type: "boolean" }, json: { type: "boolean" }, "ui-rule": { type: "string" }, journal: { type: "string" }, "no-shots": { type: "boolean" },
  } });
  const definitionFile = resolve(values.definition ?? DEFINITION_FILE);
  const def = parseDefinition(readFileSync(definitionFile, "utf8"));
  ThreadFile.shownTexts = [...def.marks.values()].flatMap(line => (typeof line === "object" && !Array.isArray(line) ? [line.shows] : []));
  const noMark = unmarked(def);
  if (noMark.length) {
    process.stderr.write(`red: ${noMark.length} name${noMark.length === 1 ? "" : "s"} in ${definitionFile} that nothing can check: ${noMark.join(", ")}. Give each a line in the Marks section, or write a skill as "the skill \`name\`".\n`);
    process.exit(1);
  }
  const stale = staleRuleKeys(def);
  if (stale.length) {
    process.stderr.write(`red: the sort's rules in ask-reads.ts name ${stale.map(key => `"${key}"`).join(", ")}, which ${definitionFile} no longer has as a kind. Change KIND_RULES to the new keys.\n`);
    process.exit(1);
  }
  if (values["agents-table"]) { process.stdout.write(`${agentsTable(def).join("\n")}\n`); process.exit(0); }
  if (values["page-rows"]) { process.stdout.write(`${JSON.stringify(pageRows(def), null, 1)}\n`); process.exit(0); }
  const kindsFile = resolve(values.kinds ?? KINDS_FILE);
  if (values.seed) {
    const seeded = seedKinds(def, resolve(values.seed), kindsFile);
    process.stdout.write(`${seeded.seeded} hand rows written to ${kindsFile}${seeded.skipped.length ? `; left out, kind not in the definition: ${seeded.skipped.join(", ")}` : ""}\n`);
    process.exit(0);
  }

  const dir = resolve(values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? LIVE_DATA_DIR);
  const threadsDir = resolve(values["threads-dir"] ?? join(homedir(), ".prime/agent/pi-host/durable/threads"));
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (!Number.isFinite(now)) throw new Error(`--now ${values.now} is no time; give one such as 2026-11-30T00:00:00Z.`);
  const hours = values.days ? Number(values.days) * 24 : Number(values.hours ?? 24);
  const ageMs = Number(values["age-hours"] ?? 0) * 3600_000;
  const windowStart = now - ageMs - hours * 3600_000;
  const started = Date.now();
  const store = new AgentStore(dir);
  const nameOf = (author: string): string => (author === "owner" ? "owner" : store.agentOf(author)?.name ?? author);
  const asks = asksOf(store, now, { ageMs, windowMs: ageMs + hours * 3600_000, ...(values.rooms ? { rooms: values.rooms.split(",") } : {}) });
  const live = dir === LIVE_DATA_DIR;
  const server = values.server ?? (live ? "http://127.0.0.1:5184" : undefined);
  const judge: AskJudge = server ? serverAskJudge(server) : async () => { throw new Error("no model server for this data dir; name one with --server"); };
  const judged = await judgeKinds(asks, kindsFile, judge, {
    def, deadline: started + Number(values["judge-ms"] ?? ASK_JUDGE_MS), parallel: Number(values.parallel ?? ASK_PARALLEL), postsOf: room => store.postsOf(room), nameOf,
  });

  const kindBy = new Map(def.kinds.map(kind => [kind.key, kind]));
  const linkStarted = Date.now();
  const results: AskResult[] = asks.map(ask => {
    const verdict = judged.rows[ask.key];
    const base = { key: ask.key, room: ask.room, roomName: ask.roomName, post: ask.post.id, at: ask.post.at, text: ask.post.text.slice(0, 200), hand: verdict?.hand === true, ...(verdict?.second ? { second: verdict.second } : {}) };
    if (!verdict) return { ...base, kind: null, state: "no_kind", pairs: [] };
    if (verdict.kind === "none") return { ...base, kind: "none", state: "none", pairs: [] };
    if (verdict.second && !verdict.hand) return { ...base, kind: verdict.kind, state: "unsure", pairs: [] };
    const kind = kindBy.get(verdict.kind)!;
    if (!kind.parts.length && !kind.notFirmParts.length && !def.whens.length) return { ...base, kind: kind.key, state: "unmeasured_kind", pairs: [] };
    const pairs = askedOf(ask).flatMap(id => {
      const agent = store.agentOf(id);
      return agent ? [checkPair(store, def, kind, ask, agent, linkAsk(store, threadsDir, ask, agent, windowStart), now)] : [];
    });
    const firm = kind.parts.length > 0 || pairs.some(pair => pair.state === "checked" && pair.parts.some(part => part.when));
    return { ...base, kind: kind.key, state: !pairs.some(pair => pair.state === "checked") ? "not_checked" : firm ? "checked" : "nothing_firm", pairs };
  });

  const linkSeconds = Math.round((Date.now() - linkStarted) / 1000);

  const checked = results.filter(ask => ask.state === "checked");
  const done = (ask: AskResult): boolean => ask.pairs.filter(pair => pair.state === "checked").every(pair => pair.allDone);
  const checkedPairs = checked.flatMap(ask => ask.pairs.filter(pair => pair.state === "checked").map(pair => ({ ask, pair })));
  const misses = checkedPairs.filter(({ pair }) => !pair.allDone);
  const pending = results.flatMap(ask => ask.pairs.filter(pair => pair.state === "answer_pending").map(pair => ({ ask, pair })));
  const unsure = results.filter(ask => ask.state === "unsure");
  const unmeasured = results.filter(ask => ask.state === "unmeasured_kind" || ask.state === "nothing_firm" || ask.state === "not_checked" || ask.state === "no_kind");
  const shownPairs = results.filter(ask => ask.state === "checked" || ask.state === "nothing_firm").flatMap(ask => ask.pairs.filter(pair => pair.state === "checked").map(pair => ({ ask, pair })));
  const agents = [...new Map(checkedPairs.map(({ pair }) => [pair.agent, pair.agentName])).entries()];
  const gaps = skillGaps(results, marksOf(def, "skill"));
  // The UI builder jobs of the ui_build asks checked or still waiting for an answer, with the real-screen call in the brief and run.
  const uiJobs = results.filter(ask => ask.kind === "ui_build").flatMap(ask => ask.pairs.filter(pair => pair.state === "checked" || pair.state === "answer_pending").flatMap(pair => (pair.realScreen ?? []).map(job => ({ ask, pair, ...job }))));
  const uiBriefs = uiJobs.filter(job => job.brief).length;
  const uiRan = uiJobs.filter(job => job.ran).length;
  const lateShown = results.filter(ask => ask.kind === "ui_build").flatMap(ask => ask.pairs.filter(pair => pair.state === "checked" || pair.state === "answer_pending").flatMap(pair => (pair.lateRules ?? []).map(late => ({ ask, pair, late }))));
  // A hand run can leave out the p444 counter, which took 902 s for 24 h on 12-06.
  const shots = values["no-shots"] ? { light: light("screenshots posted that the posting thread had not opened", undefined, "<=", 0), seconds: 0, rows: [] } : shotsLight(hours, values.now ? now : undefined);
  // The jobs that wrote a screen file, whatever the ask and on a day with no ask of his (p610).
  const screenStarted = Date.now();
  const uiRuleFile = resolve(values["ui-rule"] ?? UI_RULE_FILE);
  let screen: { agents: ScreenAgent[]; jobs: ScreenJob[]; error?: string; journal?: string };
  try {
    const parsed = parseUiRule(readFileSync(uiRuleFile, "utf8"), uiRuleFile);
    const rule = { ...parsed, globs: [...parsed.globs, ...extraScreenGlobs(readFileSync(definitionFile, "utf8"))] };
    const journalDir = resolve(values.journal ?? join(rule.root, ".cache/agent-writes"));
    const journal = readJournal(journalDir, windowStart - 7 * 86_400_000, now - ageMs);
    screen = { ...screenJobs(store, threadsDir, rule, journal, windowStart, now - ageMs), ...(journal ? {} : { journal: `no write journal at ${journalDir}, so kernel writes through a variable path are not seen` }) };
  } catch (error) {
    screen = { agents: [], jobs: [], error: `${uiRuleFile}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const screenSeconds = Math.round((Date.now() - screenStarted) / 1000);
  const screenMissed = screen.jobs.filter(job => job.missing.length || job.notShown.length);

  const perKind = def.kinds.map(kind => {
    const of = checked.filter(ask => ask.kind === kind.key);
    return { kind, listed: results.filter(ask => ask.kind === kind.key).length, of: of.length, done: of.filter(done).length };
  });
  const perAgent = agents.map(([id, name]) => {
    const of = checkedPairs.filter(({ pair }) => pair.agent === id);
    return { id, name, of: of.length, done: of.filter(({ pair }) => pair.allDone).length };
  });
  const perPart = def.kinds.flatMap(kind => [...kind.parts.map(part => ({ part, firm: true })), ...kind.notFirmParts.map(part => ({ part, firm: false }))].map(({ part, firm }) => {
    const of = shownPairs.filter(({ ask }) => ask.kind === kind.key).map(({ pair }) => pair.parts.find(one => !one.when && one.part === part.text && one.firm === firm)).filter(one => one !== undefined);
    const by = (thread: ThreadKind): number => of.filter(one => one.by.includes(thread)).length;
    return { kind: kind.key, part: part.text, firm, of: of.length, done: of.filter(one => one.done).length, comm: by("comm"), work: by("work"), job: by("job") };
  }));
  // Each part of a `When` section over the checked pairs whose sessions made its trigger call, in all and per agent.
  const perWhen = def.whens.flatMap(when => when.parts.map(part => {
    const text = `${part.text} before the first ${when.trigger.text}`;
    const of = checkedPairs.flatMap(({ ask, pair }) => pair.parts.filter(one => one.when === when.name && one.part === text).map(one => ({ ask, pair, one })));
    const names = [...new Set(of.map(({ pair }) => pair.agentName))];
    return {
      when: when.name, part: text, of: of.length, done: of.filter(({ one }) => one.done).length,
      writers: of.reduce((sum, { one }) => sum + (one.writers?.length ?? 0), 0), writersRead: of.reduce((sum, { one }) => sum + (one.writers?.filter(writer => writer.read).length ?? 0), 0),
      agents: names.map(name => { const mine = of.filter(({ pair }) => pair.agentName === name); return { name, of: mine.length, done: mine.filter(({ one }) => one.done).length }; }),
      misses: of.filter(({ one }) => !one.done).map(({ ask, pair, one }) => ({ ask, pair, writers: (one.writers ?? []).filter(writer => !writer.read).map(writer => writer.who) })),
    };
  }));

  const stamp = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  const where = (ask: AskResult, pair: PairResult): string => `${ask.roomName} ${ask.post}, ${pair.agentName}`;
  const report = [
    `What each kind of ask must read: his posts from ${stamp(windowStart)}Z to ${stamp(now - ageMs)}Z, checked against ${definitionFile}.`,
    `${asks.length} posts listed, ${checked.length} asks checked, ${checked.filter(done).length} with every read done (${checked.length ? `${pct(checked.filter(done).length, checked.length)}%` : "not measured"}). ${results.filter(ask => ask.state === "none").length} posts ask nothing, ${unsure.length} are unsure, ${unmeasured.length} are not measured.`,
    "",
    "Per kind (asks):",
    ...table(["kind", "posts", "asks checked", "every read done", "share", "colour"], perKind.map(({ kind, listed, of, done: n }) =>
      [`${kind.key}: ${kind.name}`, listed, kind.parts.length ? of : kind.notFirmParts.length ? "nothing firm named" : "nothing named", of ? n : "-", of ? `${pct(n, of)}%` : "not measured", colourOf(n, of)])),
    "",
    "Per agent (one row per ask and agent):",
    ...table(["agent", "checked", "every read done", "share", "colour"], perAgent.map(({ name, of, done: n }) => [name, of, n, of ? `${pct(n, of)}%` : "not measured", colourOf(n, of)])),
    "",
    "Per part (ask and agent pairs; comm, work and job say which thread kind made the read):",
    ...table(["kind", "part", "firm", "checked", "done", "comm", "work", "job", "colour"], perPart.map(part =>
      [part.kind, part.part.replaceAll("|", "/"), part.firm ? "yes" : "not yet", part.of, part.done, part.comm, part.work, part.job, colourOf(part.done, part.of)])),
    "",
    ...perWhen.flatMap(row => [
      `${row.when}: ${row.of} asks checked made the call, and ${row.done} of them made "${row.part}" in every thread or job that made it (${row.writersRead} of ${row.writers} threads and jobs).`,
      ...table(["agent", "asks", "read first", "share", "colour"], row.agents.map(({ name, of, done: n }) => [name, of, n, `${pct(n, of)}%`, colourOf(n, of)])),
      ...row.misses.map(({ ask, pair, writers }) => `- ${where(ask, pair)} (${ask.kind}): no read first in ${writers.join(", ")}`),
      "",
    ]),
    `Misses (${misses.length}), each a candidate to read:`,
    ...misses.map(({ ask, pair }) => `- ${where(ask, pair)} (${ask.kind}): missing ${pair.missing.map(part => `"${part}"`).join("; ")}`),
    "",
    `Handed on with no answer posted yet (${pending.length}), not in the headline:`,
    ...pending.map(({ ask, pair }) => `- ${where(ask, pair)} (${ask.kind})${pair.missing.length ? `: so far missing ${pair.missing.map(part => `"${part}"`).join("; ")}` : ": every read done so far"}`),
    "",
    `Unsure kinds (${unsure.length}), not in the headline; a hand row in ${kindsFile} settles one:`,
    ...unsure.map(ask => `- ${ask.roomName} ${ask.post}: ${ask.kind} or ${ask.second}: ${ask.text.replace(/\s+/g, " ").slice(0, 120)}`),
    "",
    `Not measured (${unmeasured.length}): ${unmeasured.filter(ask => ask.state === "unmeasured_kind").length} of a kind that names nothing, ${unmeasured.filter(ask => ask.state === "nothing_firm").length} of a kind that names nothing firm, ${unmeasured.filter(ask => ask.state === "no_kind").length} with no kind yet, ${unmeasured.filter(ask => ask.state === "not_checked").length} where no agent's sessions could be checked:`,
    ...unmeasured.filter(ask => ask.state === "not_checked").map(ask => `- ${ask.roomName} ${ask.post}: ${ask.pairs.map(pair => `${pair.agentName} ${pair.state.replaceAll("_", " ")}${pair.note ? ` (${pair.note})` : ""}`).join(", ")}`),
    "",
    `The real-screen call (${REAL_SCREEN}) in UI build jobs: ${uiBriefs} of ${uiJobs.length} briefs carry it, and ${uiRan} of ${uiJobs.length} jobs ran it before the answer.`,
    ...uiJobs.filter(job => !job.brief || !job.ran).map(job => `- ${where(job.ask, job.pair)}, job ${job.job}: ${job.brief ? "brief carries it" : "brief lacks it"}, ${job.ran ? "ran it" : "did not run it"}`),
    "",
    `Rule files shown late in UI build work (${lateShown.length}): pi-host showed each after an earlier write its paths match, a write to a swap-in copy counted as one to its repo file.`,
    ...lateShown.map(({ ask, pair, late }) => `- ${where(ask, pair)}, ${late.who}: ${late.rule.split("/").pop()} at entry ${late.shownAt}, after the write of ${late.write.path} at ${late.write.entry}`),
    "",
    screen.error
      ? `Jobs that wrote a screen file: not measured, ${screen.error}.`
      : `Jobs that wrote a screen file (${screen.jobs.length}, ${screenMissed.length} with a read missing or not shown before the first write, and ${screen.agents.reduce((sum, row) => sum + row.excluded, 0)} more left out that wrote only server modules, server folder files or tests, or ran in a root job thread no thread of the agent started; reads from ${uiRuleFile}, ${screenSeconds} s${screen.journal ? `; ${screen.journal}` : ""}):`,
    ...table(["agent", "jobs", "a read missing or not shown", "left out: only server or test files, or a root job no thread of the agent started", "jobs"], screen.agents.filter(row => row.jobs || row.excluded || row.state === "not_measured").map(row => [row.name, row.state === "measured" ? row.jobs : "not measured", row.state === "measured" ? row.withMiss : "-", row.excluded, row.note ?? row.names.join(", ")])),
    ...screenMissed.map(job => `- ${job.agentName}, ${job.name} (${job.thread}:${job.conversation}): first wrote ${job.firstWrite.path} at ${stamp(job.firstWrite.ts)}Z by ${job.firstWrite.how}; ${[job.missing.length ? `missing ${job.missing.join(", ")}` : "", job.notShown.length ? `not shown ${job.notShown.join(", ")}` : ""].filter(Boolean).join("; ")}`),
    "",
    `Skills in the list: ${gaps.lacking} of ${gaps.read} linked conversations have a stored skill list that lacks a skill the definition names.`,
    ...gaps.rows.map(gap => `- ${gap.skill}: not in ${gap.lacking} lists (${gap.where}), such as ${gap.example}`),
    "",
    `Screenshots opened by the poster: ${shots.light.value === "not measured" ? "not measured" : `${shots.light.value} posted with no open by the posting thread`}. The p444 counter took ${shots.seconds} s for ${hours} h, and the sessions' link and check took ${linkSeconds} s.`,
    ...shots.rows.map(shot => `- ${shot.agent}, ${shot.room} ${shot.post}: ${shot.path} (opened by ${shot.opened_by})`),
    ...(judged.errors.length ? ["", `Kind calls that failed (${judged.errors.length}): ${judged.errors.slice(0, 3).join("; ")}`] : []),
  ].join("\n");

  const runFile = resolve(values["run-file"] ?? join(RUNS_DIR, `${new Date(now).toISOString().replace(/[:.]/g, "-")}.json`));
  const output = {
    n: { asks_all_reads_pct: checked.length, skill_lists_lacking: gaps.read },
    metrics: {
      asks_all_reads_pct: pct(checked.filter(done).length, checked.length), asks_checked: checked.length, asks_missing_reads: checked.length - checked.filter(done).length,
      asks_unsure: unsure.length, asks_unmeasured: unmeasured.length, asks_answer_pending: pending.length, kind_model_calls: judged.called,
      skill_lists_lacking: gaps.lacking, ui_jobs: uiJobs.length, ui_briefs_real_screen: uiBriefs, ui_jobs_ran_real_screen: uiRan, ui_rules_late: lateShown.length,
      ...(screen.error ? {} : { screen_jobs: screen.jobs.length, screen_jobs_reads_missing: screenMissed.length, screen_jobs_left_out: screen.agents.reduce((sum, row) => sum + row.excluded, 0) }),
    },
    lights: [
      light(READS_LABEL, pct(checked.filter(done).length, checked.length), ">=", 100, "%", checked.length),
      ...perKind.filter(({ kind }) => kind.parts.length > 0).map(({ kind, of, done: n }) => light(`${kind.name}: asks with every read made (${n} of ${of})`, pct(n, of), ">=", 100, "%", of)),
      ...perAgent.map(({ name, of, done: n }) => light(`${name}: asks with every read made (${n} of ${of})`, pct(n, of), ">=", 100, "%", of)),
      ...perWhen.map(row => light(`${row.when}: ${row.part} (${row.done} of ${row.of})`, pct(row.done, row.of), ">=", 100, "%", row.of)),
      light("UI build jobs that ran the real-screen call before the answer", pct(uiRan, uiJobs.length), ">=", 100, "%", uiJobs.length),
      light("linked conversations whose skill list lacks a skill the definition names", gaps.lacking, "<=", 0, "", gaps.read),
      shots.light,
    ] satisfies Light[],
    flagged: [
      ...misses.map(({ ask, pair }) => ({
        kind: "read_missing", at: ask.at, sig: `${ask.key}:${pair.agent}:reads`, room: ask.room, post: ask.post, agents: [pair.agent],
        excerpt: `${where(ask, pair)}, a ${ask.kind} ask: no call before the answer shows ${pair.missing.map(part => `"${part}"`).join("; ")}. His post: ${ask.text.replace(/\s+/g, " ").slice(0, 160)}`,
      })),
      ...uiJobs.filter(job => !job.ran).map(job => ({
        kind: "real_screen_not_run", at: job.ask.at, sig: `${job.ask.key}:${job.pair.agent}:${job.job}:real-screen`, room: job.ask.room, post: job.ask.post, agents: [job.pair.agent],
        excerpt: `${where(job.ask, job.pair)}, UI build job ${job.job}: ran no ${REAL_SCREEN} before the answer, and its brief ${job.brief ? "carries" : "lacks"} the call (${uiBriefs} of ${uiJobs.length} briefs carry it).`,
      })),
      ...screenFlagged(screen, now, runFile),
      ...gaps.rows.map(gap => ({
        kind: "skill_not_listed", at: now, sig: `skill-list:${gap.skill}`,
        excerpt: `The skill ${gap.skill} is in the definition and not in the stored skill list of ${gap.lacking} linked conversations (${gap.where}), such as ${gap.example}.`,
      })),
    ],
  };
  mkdirSync(dirname(runFile), { recursive: true });
  writeFileSync(runFile, `${JSON.stringify({ at: now, windowStart, hours, ageHours: ageMs / 3600_000, definition: definitionFile, ...output, perKind: perKind.map(({ kind, ...rest }) => ({ kind: kind.key, name: kind.name, ...rest })), perAgent, perPart, perWhen: perWhen.map(({ misses: rows, ...rest }) => ({ ...rest, misses: rows.map(({ ask, pair, writers }) => ({ ask: ask.key, agent: pair.agentName, kind: ask.kind, writers })) })), screenJobs: screen, asks: results, shots: shots.rows }, null, 1)}\n`);
  const json = JSON.stringify(output, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  process.stdout.write(values.json && !process.env.OUTPUT_FILE ? `${json}\n` : `${report}\n\nEvery pair with its links: ${runFile}\n`);
  process.exit(0);
}
