/**
 * Duty helper: the whole prompt five random agents got on their newest new message, written out for the duty's job to read (owner,
 * #sw-factory-build p268, 11-30, msg mx2771n7: "각 agent의 new message에 inject되는 prompt 전체를 봐바. is there any slop?", and p277, msg
 * mx27fyh5: "duty to actually read ~5 random agent starter prompts every day and fix any slop").
 *
 * Each run draws one agent per thread kind (`KINDS`: a room's comm thread, a DM's comm thread, the work thread, a job of the work thread
 * and a duty or check-in job) from the live agents GET /api/agents lists, with a seeded random source. An agent picked within `AGAIN_MS` waits
 * its turn; when too few others are left the run takes the one picked longest ago and counts it in `repeats`. An agent with no thread of
 * the kind on this box, or whose newest input of the kind is older than `IDLE_MS`, hands the kind to the next agent, and `skipped` says so.
 *
 * A capture is the first model request after the thread's newest input (`newestRequest`). `rebuild` reads the entries of that request's
 * context from the thread file, opened read-only, and runs them through the code of the pi-host release this box runs
 * (~/.local/share/pi-host/current), in the order pi-host does: pi-durable's deriveContext, the harness digests, the turn wrappers, a comm
 * thread's lean history, the kernel hints, then the cache shape and pi-ai's Anthropic conversion. `onPayload` takes the body and throws, so
 * nothing is sent. The other way, reading the stored `pi.system` sections, the entries' own text and the digest deliveries with no
 * pi-host code, was tried beside the rebuild on ten requests of 11-30. It agreed within 2% of the tokens on the three threads with no earlier
 * turn or few, and put 3 to 5% on the wrong part on three more and 10 to 54% on four, since it knows no resent section, trimmed turn or
 * wrapper (~/work/p467-prompt-slop/prompt-sample/compare/stored-way.mts and stored-way.json). So a capture is always the rebuild, and a
 * release whose code this cannot call fails the capture by name.
 *
 * Tokens are characters times a factor per place (`FACTORS`), since this box has no Anthropic key to count with, and an image is its
 * width times its height over 750 (`imageTokens`). The tools, the system text and the images keep that estimate, and the message text
 * scales so that all parts sum to the request's stored usage (input + cacheRead + cacheWrite).
 *
 * Each run writes a folder under --out named by its start time, and deletes the run folders older than `AGAIN_MS`. Per pick it holds
 * `prompt.txt` (tools, system sections, messages, as the model reads them; its fifth line gives the lines of the three parts),
 * `sections.json` (one row per part, in that order, with its characters, tokens and lines in prompt.txt), `request.json` (the body, image
 * bytes left out) and `capture.json` (which request, its usage, how it was built). `run.json` is the helper's output. The lights judge
 * nothing: a kind's tokens of a new message without its earlier turns beside its last reading, green when read and amber "not
 * measured" when its capture failed.
 *
 * Usage: OUTPUT_FILE=<file> [STATE_FILE=<file>] node --import tsx scripts/duties/prompt-sample.ts [--seed 7] [--out ~/work/prompt-sample]
 *   [--server http://127.0.0.1:5184] [--agent ag_vent --kind work]
 * With --agent and --kind it captures that one pair and keeps no state. Without OUTPUT_FILE the result prints to stdout.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { isMain } from "./main-module.ts";
import { realAgents } from "./real-agents.ts";

export const KINDS = ["room-comm", "dm-comm", "work", "job", "duty-job"] as const;
export type Kind = typeof KINDS[number];
export const KIND_WORDS: Record<Kind, string> = { "room-comm": "room comm thread", "dm-comm": "DM comm thread", work: "work thread", job: "job", "duty-job": "duty job" };

/**
 * An agent picked this long ago or less waits for the others: 7 days, from agent factory's brief for this helper (board step p472: "no
 * agent is picked twice within 7 days"). With 18 agents and 5 picks a run, a daily run has none left on its 4th day and takes repeats.
 */
export const AGAIN_MS = 7 * 24 * 3600_000;

/**
 * A thread whose newest answered input is older than this hands its kind to the next agent: its stored request shows the layout of
 * that day, and its next request gets the layout pi-host builds now. On 12-04 the d10 read took VP of GTM's DM comm thread, idle since
 * 11-26, and read a 46,737-token part (chat brief, delegation and MCP sections, 26 skills) that no comm thread gets since 11-30
 * (~/work/d10-261204/dm-comm-vp-of-gtm.md, finding 2). Then 2 of the 15 DM comm threads had their newest input over 7 days ago.
 */
export const IDLE_MS = 7 * 24 * 3600_000;

/** Why a newest request made at `at` is too old to read, or undefined when it is recent enough. */
export const idleMiss = (kind: Kind, at: number, now: number): string | undefined =>
  now - at > IDLE_MS ? `its ${KIND_WORDS[kind]} got no input in ${Math.floor(IDLE_MS / 86_400_000)} days, so its next request has a newer layout than a capture would show` : undefined;

/**
 * Why a rebuilt request is not what the thread's next request reads, or undefined when it is: its sections have no `thread` part, so its
 * context still holds the layout from before 11-30, and its newest request is `coldMs` or more ago, so pi-host moves that context to the
 * layout it builds now on the next request (prime-prompt.ts `moves`). On 12-05 the d10 read took fable auditor's DM comm thread, idle
 * since 11-30 11:06Z, within IDLE_MS: its capture held all 13 global rules, 26 skills and the delegation and MCP parts, which pi-host
 * builds for no comm thread now (~/work/d10-261205/dm-comm-fable-auditor.md, finding 2).
 */
export const layoutMiss = (kind: Kind, sections: readonly string[], at: number, now: number, coldMs: number): string | undefined =>
  !sections.includes("thread") && now - at >= coldMs
    ? `its ${KIND_WORDS[kind]}'s newest request still has the layout from before 11-30, and its next request gets the layout pi-host builds now` : undefined;

export interface AgentRow { id: string; slug: string; name: string; host?: string; workThread?: string; comm?: Record<string, string>; archived?: boolean; test?: boolean }
/** An agent as GET /api/agents answers it: its work thread as `thread` and one `comm` item per room. */
export interface ApiAgent { id: string; name: string; kind?: string; host?: string; thread?: string; comm?: { room: string; thread: string }[]; archived?: boolean; test?: boolean }
/**
 * The row this helper samples, from the server's record. The helper read agents.json until the chat server moved its agent records into
 * chat.sqlite (chat-records.ts) and the file left the data folder on 2026-11-30, after which a run ended on ENOENT.
 */
export const agentRow = (agent: ApiAgent): AgentRow => ({
  id: agent.id, slug: agent.id.replace(/^ag_/, ""), name: agent.name,
  ...(agent.host ? { host: agent.host } : {}),
  ...(agent.thread ? { workThread: agent.thread } : {}),
  comm: Object.fromEntries((agent.comm ?? []).map(item => [item.room, item.thread])),
  ...(agent.archived ? { archived: true } : {}), ...(agent.test ? { test: true } : {}),
});
/** One pick a run kept: when, whose prompt, of which kind, and its tokens of a new message without the earlier turns. */
export interface Picked { at: number; agent: string; kind: Kind; tokens: number }
export interface State { picks: Picked[] }

/** A seeded random source (mulberry32): the same seed gives the same draws, which a test and a rerun of a run rely on. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** The picks of the last `AGAIN_MS`. */
export const keptPicks = (state: State, now: number): Picked[] => (state.picks ?? []).filter(pick => now - pick.at < AGAIN_MS);

/**
 * The order a run tries agents in: those with no pick within `AGAIN_MS` first, shuffled, then the others, the one picked longest ago
 * first. `fresh` is how many of the first kind there are.
 */
export function agentOrder(agents: readonly AgentRow[], state: State, now: number, random: () => number): { order: AgentRow[]; fresh: number } {
  const last = new Map<string, number>();
  for (const pick of keptPicks(state, now)) last.set(pick.agent, Math.max(last.get(pick.agent) ?? 0, pick.at));
  const fresh = shuffled(agents.filter(agent => !last.has(agent.id)), random);
  const again = agents.filter(agent => last.has(agent.id)).sort((a, b) => last.get(a.id)! - last.get(b.id)!);
  return { order: [...fresh, ...again], fresh: fresh.length };
}

/** The four numbers of one request's prompt: all of it, and its split into what every request carries, the new message and the earlier turns. */
export interface Tokens { total: number; everyRequest: number; thisMessage: number; earlierTurns: number }
/** What one try of a pair gives: a capture, or `miss`, why the agent has no request of the kind to read on this box. */
export type Try<C> = { capture: C } | { miss: string };
export interface Sampled<C> {
  picks: { agent: AgentRow; kind: Kind; capture: C }[];
  /** An agent that had no thread of the drawn kind here, so the kind went to the next agent. */
  skipped: { agent: string; kind: Kind; why: string }[];
  /** A kind whose capture threw, or that no agent had. */
  failed: { kind: Kind; agent?: string; error: string }[];
  /** Picks of an agent already picked within `AGAIN_MS`, taken because no other agent was left. */
  repeats: number;
}

/**
 * One agent per kind, the kinds in a shuffled order. For each kind it walks `agentOrder` past the agents this run already took and stops
 * at the first whose try gives a capture. A try that throws ends the kind as failed: its agent had a request and the capture broke.
 */
export async function sample<C>(agents: readonly AgentRow[], state: State, now: number, random: () => number, tryOne: (agent: AgentRow, kind: Kind) => Promise<Try<C>>): Promise<Sampled<C>> {
  const { order, fresh } = agentOrder(agents, state, now, random);
  const out: Sampled<C> = { picks: [], skipped: [], failed: [], repeats: 0 };
  const taken = new Set<string>();
  for (const kind of shuffled(KINDS, random)) {
    let done = false;
    for (const [index, agent] of order.entries()) {
      if (taken.has(agent.id)) continue;
      try {
        const got = await tryOne(agent, kind);
        if ("miss" in got) {
          out.skipped.push({ agent: agent.id, kind, why: got.miss });
          continue;
        }
        out.picks.push({ agent, kind, capture: got.capture });
        if (index >= fresh) out.repeats += 1;
      } catch (error) {
        out.failed.push({ kind, agent: agent.id, error: error instanceof Error ? error.message : String(error) });
      }
      taken.add(agent.id);
      done = true;
      break;
    }
    if (!done) out.failed.push({ kind, error: `no agent has a ${KIND_WORDS[kind]} with a request on this box` });
  }
  return out;
}

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: { total?: number } }
/** One request of a thread file: the input that started it, the last entry of its context and the assistant entry that holds its usage. */
export interface RequestRef { conversation: number; input: number; tail: number; request: number; at: number; model: string; api: string; usage: Usage }

const INPUT_KINDS: ReadonlySet<string> = new Set(["pi.user", "agent.message"]);
type EntryRow = { id: number; conversation: number; kind: string | null; stop: string | null; usage: string | null; at: number | null; model: string | null; api: string | null };
/** The rows one page of the scan reads. A page parses each record once for its few fields and never loads a whole table. */
const PAGE = 400;

/**
 * The first request after the newest input that has an answer. Walking the entries from the newest, it stops at the first input (an
 * owner post or an agent message) whose next entry in its conversation, system updates and failed tries aside, is an assistant entry
 * with usage. `scope` is the root conversation or every child conversation, a job. Undefined when the file holds no such request.
 */
export function newestRequest(db: DatabaseSync, scope: "root" | "children"): RequestRef | undefined {
  const page = db.prepare(`select id, conversation_id as conversation, json_extract(record, '$.kind') as kind, json_extract(record, '$.model[0].stopReason') as stop,
    json_extract(record, '$.model[0].usage') as usage, json_extract(record, '$.model[0].timestamp') as at, json_extract(record, '$.model[0].model') as model,
    json_extract(record, '$.model[0].api') as api
    from entries where id < ? and conversation_id ${scope === "root" ? "= 1" : "<> 1"} order by id desc limit ${PAGE}`);
  const answered = new Map<number, EntryRow>();
  for (let before = Number.MAX_SAFE_INTEGER; ;) {
    const rows = page.all(before) as EntryRow[];
    for (const row of rows) {
      if (row.kind === "pi.system") continue;
      if (row.kind === "pi.assistant") {
        const usage = row.usage ? JSON.parse(row.usage) as Usage : undefined;
        if (row.stop === "error" || !usage || usage.input + usage.cacheRead + usage.cacheWrite <= 0) continue;
        answered.set(row.conversation, row);
        continue;
      }
      const first = answered.get(row.conversation);
      answered.delete(row.conversation);
      if (!first || !row.kind || !INPUT_KINDS.has(row.kind)) continue;
      const tail = db.prepare("select max(id) as id from entries where conversation_id = ? and id < ?").get(row.conversation, first.id) as { id: number };
      return { conversation: row.conversation, input: row.id, tail: tail.id, request: first.id, at: first.at ?? 0, model: first.model ?? "", api: first.api ?? "", usage: JSON.parse(first.usage!) as Usage };
    }
    if (rows.length < PAGE) return undefined;
    before = rows.at(-1)!.id;
  }
}

/** An Anthropic request body, as far as this helper reads it. */
export interface Block { type: string; text?: string; thinking?: string; name?: string; input?: unknown; content?: string | Block[]; source?: { data?: string; width?: number; height?: number } }
export interface BodyMessage { role: string; content: string | Block[] }
export interface Body { system: { text: string }[]; tools: { name: string; description?: string; input_schema?: unknown }[]; messages: BodyMessage[] }

/**
 * Tokens per character by place: the leading system text, a tool's JSON as JSON.stringify writes it, a system update between turns, user
 * text and tool results, assistant text. `tools`, `system` and `user` are fitted on requests of 11-30 that read only the tools from the
 * cache, so their cacheRead is the tools and their cacheWrite the rest: 23 tools of 26,285 characters read 9,322 tokens, 20 of 24,063
 * read 8,561 and 6 of 10,900 read 3,950, and over 11 first requests of duty jobs the system and message factors leave at most 450 of
 * 58,000 to 104,000 tokens unexplained (~/work/p467-prompt-slop/prompt-sample/compare/tools-fit.mts). The factors of ~/work/comm-prompt-trim
 * that the p467 spec names, 0.383, 0.267 and 0.426, read those requests 4,600 to 9,000 tokens high. `update` and `assistant` are its factors.
 */
export const FACTORS = { system: 0.352, tools: 0.355, update: 0.372, user: 0.395, assistant: 0.363 } as const;

/**
 * An image's prompt tokens are its width times its height over 750: 143 tool-result images of 1200x750 cost 1,220 to 1,240 tokens each
 * and four of 1440x900 cost 1,742, read from the usage of the requests around them on 11-30 (167 images, median 1.02 times this;
 * ~/work/p467-prompt-slop/prompt-sample/compare/image-tokens.py). An image whose size the capture could not read takes that median, 1,222.
 */
export const imageTokens = (source: { width?: number; height?: number } | undefined): number => (source?.width && source.height ? source.width * source.height / 750 : 1222);

/** The width and height in an image's first bytes, for a PNG, a JPEG or a GIF; undefined for another type or a header cut short. */
export function imageSize(base64: string): { width: number; height: number } | undefined {
  const bytes = Buffer.from(base64.slice(0, 87_384), "base64");
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length >= 10 && bytes.toString("latin1", 0, 4) === "GIF8") return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  // A JPEG's size is in its first start-of-frame segment, marker C0 to CF without C4, C8 and CC.
  for (let at = 2; at + 9 <= bytes.length;) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
    at += 2 + bytes.readUInt16BE(at + 2);
  }
  return undefined;
}

export type When = "every request" | "earlier turns" | "this message";
export interface Row {
  section: string; sub?: string; when: When;
  /** How many blocks the row adds up, and their characters. */
  n: number; chars: number; factor: number; tokens: number; token_method: string;
  /** The line of prompt.txt where the row's first block starts, and for a row of several blocks the line of each. */
  line: number; lines?: number[];
}
/** The first and last line of prompt.txt that each part of the request takes; null when the request has no message of that part. */
export interface Ranges { everyRequest: [number, number]; earlierTurns: [number, number] | null; thisMessage: [number, number] | null }

/** What a user text block is, by how it starts; the first match names it. */
const USER_TEXT: readonly (readonly [RegExp, string])[] = [
  [/^\[harness-digest update\]/, "harness digest update"],
  [/^\[harness-digest\]/, "harness digest"],
  [/^\[not from the owner:/, "not from the owner wrapper"],
  [/^\[(message id|id):/, "message id note"],
  [/^The conversation history before this point was compacted/, "compaction summary"],
  [/^\[Earlier turns of this thread are left out/, "left-out turns note"],
  [/^\[agent-message from child:/, "job report"],
  [/^\[agent-message from /, "agent message"],
  [/^\[task from parent\]/, "task from parent"],
  [/^\[[#@][^\]]* · post \d+ from /, "room post"],
  [/^\[wake\]/, "wake note"],
  [/^\[board\]/, "board notice"],
  [/^\[check-in\]/, "check-in"],
  [/^\[skill-route\]/, "skill-route notice"],
  [/^\[bash-done/, "bash-done notice"],
  [/^# The .* duty of /, "duty brief"],
];
export const userText = (text: string): string => USER_TEXT.find(([starts]) => starts.test(text))?.[1] ?? "input text";

/** The role text of a comm or work thread is the `instructions` section; every other section keeps its key. */
const sectionName = (key: string): string => (key === "instructions" ? "role text" : key);

/** `text` cut at each place `starts` matches, the part before the first match named `intro`: one piece per context file or per skill. */
function pieces(text: string, starts: RegExp, name: (piece: string) => string, intro: string): { sub: string; text: string }[] {
  const at = [...text.matchAll(starts)].map(match => match.index);
  if (!at.length) return [{ sub: intro, text }];
  const out = at[0]! > 0 ? [{ sub: intro, text: text.slice(0, at[0]) }] : [];
  at.forEach((start, index) => {
    const piece = text.slice(start, at[index + 1] ?? text.length);
    out.push({ sub: name(piece), text: piece });
  });
  return out;
}

/** A section as the rows it gives: `context` one per instruction file, `skills` one per listed skill, every other section one row. */
function subsections(key: string, text: string): { sub?: string; text: string }[] {
  if (key === "context") return pieces(text, /^## \//gm, piece => piece.slice(3, piece.indexOf("\n")).trim(), "intro");
  if (key === "skills" || key === "repo-skills") return pieces(text, /^ *<skill>/gm, piece => /<name>([^<]*)<\/name>/.exec(piece)?.[1] ?? "skill", "intro");
  return [{ text }];
}

const number = (value: number): string => value.toLocaleString("en-US");
const blocksOf = (message: BodyMessage): Block[] => (typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content);
const isImage = (block: Block): boolean => block.type === "image";

/** A tool call as a person reads it: each argument on its own lines, a string as it is and anything else as JSON. */
function callText(block: Block): string {
  const input = typeof block.input === "object" && block.input !== null ? block.input as Record<string, unknown> : { input: block.input };
  return Object.entries(input).map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n");
}

/** A row before its tokens are known; `own` is the tokens of a row that has no characters to count, an image row. */
type Draft = Omit<Row, "tokens" | "token_method"> & { own?: number };

/**
 * The request as the text a person reads and as rows. The order is the model's: tools, the system text section by section, then the
 * messages. A message after the newest assistant message is `this message`, the new input with what rides on it; the ones before are
 * `earlier turns`, and their blocks add up to one row per kind of block, placed where the first one stands.
 *
 * `sections` is the leading system message's sections in the order sent. Each must be in the body's system text, or this throws.
 * `fitted` is whether `FACTORS` fit the model's tokens, which they do for Claude; for another model every row takes one scale.
 */
export function split(body: Body, sections: readonly (readonly [string, string])[], usage: Usage, title: readonly string[] = [], fitted = true): { text: string; rows: Row[]; tokens: Tokens; ranges: Ranges; images: number; scale: number } {
  const lines: string[] = [];
  const put = (text: string): number => {
    const at = lines.length + 1;
    lines.push(...text.split("\n"));
    return at;
  };
  const drafts: Draft[] = [];
  const sums = new Map<string, Draft>();
  const add = (section: string, when: When, chars: number, factor: number, line: number): void => {
    const key = `${when}\n${section}`;
    const row = sums.get(key);
    if (row) {
      row.n += 1;
      row.chars += chars;
      (row.lines ??= [row.line]).push(line);
    } else {
      const made: Draft = { section, when, n: 1, chars, factor, line };
      sums.set(key, made);
      drafts.push(made);
    }
  };
  put([...title, "Each part starts with a ----- line that names it; sections.json has each part's characters, tokens and lines here."].join("\n"));
  const rangesAt = put("") - 1;
  put("");

  put(`===== tools (${body.tools.length}) =====`);
  for (const tool of body.tools) {
    const line = put(`----- tool: ${tool.name} -----`);
    put(`${tool.description ?? ""}\nparameters: ${JSON.stringify(tool.input_schema ?? {}, null, 1)}\n`);
    drafts.push({ section: "tools", sub: tool.name, when: "every request", n: 1, chars: JSON.stringify(tool).length, factor: FACTORS.tools, line });
  }

  put("===== system =====");
  const system = body.system.map(block => block.text).join("\n\n");
  // What stands before the first section is the line pi-ai opens an OAuth request with.
  const identity = system.slice(0, sections[0] ? Math.max(0, system.indexOf(sections[0][1])) : system.length).trim();
  if (identity) {
    const line = put("----- identity line -----");
    put(`${identity}\n`);
    drafts.push({ section: "identity line", when: "every request", n: 1, chars: identity.length, factor: FACTORS.system, line });
  }
  let from = 0;
  for (const [key, text] of sections) {
    const at = system.indexOf(text, from);
    if (at < 0) throw new Error(`section ${key} of the leading system message is not in the request's system text`);
    from = at + text.length;
    for (const piece of subsections(key, text)) {
      const line = put(`----- section: ${sectionName(key)}${piece.sub ? `, ${piece.sub}` : ""} -----`);
      put(`${piece.text}\n`);
      drafts.push({ section: sectionName(key), ...(piece.sub ? { sub: piece.sub } : {}), when: "every request", n: 1, chars: piece.text.length, factor: FACTORS.system, line });
    }
  }

  const newest = body.messages.findLastIndex(message => message.role === "assistant");
  const messagesAt = put(`===== messages (${body.messages.length}) =====`);
  let thisAt = 0;
  body.messages.forEach((message, index) => {
    const when: When = index > newest ? "this message" : "earlier turns";
    const blocks = blocksOf(message);
    if (!blocks.length) return add(`${message.role} message with no text`, when, 0, 0, lines.length);
    const line = put(`----- message ${index + 1}, ${message.role}, ${when} -----`);
    if (when === "this message") thisAt ||= line;
    const image = (block: Block): void => {
      add("images", when, 0, 0, line);
      const row = sums.get(`${when}\nimages`)!;
      row.own = (row.own ?? 0) + imageTokens(block.source);
    };
    for (const block of blocks) {
      if (message.role === "system") {
        const text = block.text ?? JSON.stringify(block);
        const name = /^Updated system prompt section "([\w-]+)"/.exec(text)?.[1];
        add(name ? `resent section: ${sectionName(name)}` : "system update", when, text.length, FACTORS.update, put(`${text}\n`));
      } else if (message.role === "assistant") {
        if (block.type === "thinking") add("assistant thinking", when, (block.thinking ?? "").length, FACTORS.assistant, put(`[thinking]\n${block.thinking ?? ""}\n`));
        else if (block.type === "tool_use") add("assistant tool calls", when, JSON.stringify(block.input ?? {}).length + (block.name ?? "").length, FACTORS.assistant, put(`[tool call: ${block.name}]\n${callText(block)}\n`));
        else if (block.type === "text") add("assistant text", when, (block.text ?? "").length, FACTORS.assistant, put(`${block.text ?? ""}\n`));
        else add(`assistant ${block.type}`, when, JSON.stringify(block).length, FACTORS.assistant, put(`[${block.type}]\n`));
      } else if (block.type === "text") {
        add(userText(block.text ?? ""), when, (block.text ?? "").length, FACTORS.user, put(`${block.text ?? ""}\n`));
      } else if (block.type === "tool_result") {
        const inner = typeof block.content === "string" ? [{ type: "text", text: block.content }] : block.content ?? [];
        const text = inner.filter(part => !isImage(part)).map(part => part.text ?? JSON.stringify(part)).join("\n");
        inner.filter(isImage).forEach(image);
        add("tool results", when, text.length, FACTORS.user, put(`[tool result]\n${text}${inner.some(isImage) ? "\n[image]" : ""}\n`));
      } else if (isImage(block)) {
        image(block);
        put("[image]\n");
      } else {
        add(`user ${block.type}`, when, JSON.stringify(block).length, FACTORS.user, put(`[${block.type}]\n`));
      }
    }
  });

  const real = usage.input + usage.cacheRead + usage.cacheWrite;
  const images = drafts.filter(row => row.own !== undefined).reduce((sum, row) => sum + row.n, 0);
  const estimate = (row: Draft): number => row.own ?? row.chars * row.factor;
  // The tools, the system text and the images keep their estimate, and the message text, which varies from prose to code, takes the scale
  // that makes the rows sum to the request's real total. Every row takes that scale when the factors do not fit the model, or when the
  // kept rows alone come out above the total.
  const keeps = (row: Draft): boolean => row.when === "every request" || row.own !== undefined;
  const raw = (kept: boolean): number => drafts.filter(row => keeps(row) === kept).reduce((sum, row) => sum + estimate(row), 0);
  const all = !fitted || raw(true) >= real || raw(false) === 0;
  const scale = all ? real / (raw(true) + raw(false)) : (real - raw(true)) / raw(false);
  const scaleOf = (row: Draft): number => (all || !keeps(row) ? scale : 1);
  const exact = drafts.map(row => estimate(row) * scaleOf(row));
  const whole = exact.map(Math.floor);
  // The rows round so that they sum to the total: each takes its whole tokens, and the ones with the largest fractions take one more.
  const byFraction = exact.map((value, index) => [value - whole[index]!, index] as const).sort((a, b) => b[0] - a[0]);
  for (let more = real - whole.reduce((sum, value) => sum + value, 0), i = 0; more > 0 && i < byFraction.length; more--, i++) whole[byFraction[i]![1]]! += 1;
  const times = (row: Draft): string => (scaleOf(row) === 1 ? "" : ` x ${scaleOf(row).toFixed(4)}`);
  const method = (row: Draft): string => (row.own !== undefined ? `width x height / 750 per image${times(row)}` : `${number(row.chars)} characters x ${row.factor}${times(row)}`);
  const rows: Row[] = drafts.map(({ own: _own, ...row }, index) => ({ ...row, tokens: whole[index]!, token_method: method(drafts[index]!) }));
  const sum = (when: When): number => rows.filter(row => row.when === when).reduce((total, row) => total + row.tokens, 0);
  const tokens: Tokens = { total: real, everyRequest: sum("every request"), thisMessage: sum("this message"), earlierTurns: sum("earlier turns") };
  const earlierEnd = thisAt ? thisAt - 1 : lines.length;
  const ranges: Ranges = { everyRequest: [1, messagesAt - 1], earlierTurns: earlierEnd > messagesAt ? [messagesAt + 1, earlierEnd] : null, thisMessage: thisAt ? [thisAt, lines.length] : null };
  const range = (name: string, at: [number, number] | null, count: number): string => (at ? `${name}: lines ${at[0]} to ${at[1]}, ${number(count)} tokens` : `${name}: none`);
  lines[rangesAt] = `${[range("Tools and system text, sent with every request", ranges.everyRequest, tokens.everyRequest), range("earlier turns", ranges.earlierTurns, tokens.earlierTurns),
    range("this new message and what rides on it", ranges.thisMessage, tokens.thisMessage)].join("; ")}.`;
  return { text: `${lines.join("\n")}\n`, rows, tokens, ranges, images, scale };
}

/** A kind's reading of this run: its tokens, or the error that left it not measured. */
export interface KindReading { kind: Kind; agent?: string; tokens?: Tokens; error?: string }

/** A kind's tokens of a new message without its earlier turns: what every request carries plus the new message. */
export const withoutHistory = (tokens: Tokens): number => tokens.everyRequest + tokens.thisMessage;

/** The day of a time on the owner's clock, KST, as 11-29. */
const day = (at: number): string => new Date(at + 9 * 3600_000).toISOString().slice(5, 10);
const LABEL = "tokens of a new message, earlier turns left out";

/**
 * The run's lights, which judge nothing: a reading is green and a kind that was not read is amber "not measured". The headline is the
 * mean over the kinds read, beside the mean of those kinds' last readings. Three more follow (c133): the kinds not measured first, then
 * the kinds that moved most against their last reading. Every kind's numbers are in the output's `kinds`.
 */
export function lights(readings: readonly KindReading[], state: State, now: number): Light[] {
  const before = keptPicks(state, now).sort((a, b) => b.at - a.at);
  const last = (kind: Kind): Picked | undefined => before.find(pick => pick.kind === kind);
  const read = readings.filter((reading): reading is KindReading & { tokens: Tokens } => reading.tokens !== undefined);
  const mean = (values: number[]): number => Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
  const compared = read.filter(reading => last(reading.kind));
  const headline: Light = !read.length
    ? { label: `${LABEL}, mean of the kinds read`, value: "not measured", color: "amber" }
    : { label: `${LABEL}, mean of ${read.length} of ${KINDS.length} thread kinds`, color: "green",
      value: `${number(mean(read.map(reading => withoutHistory(reading.tokens))))}${compared.length === read.length ? `, last ${number(mean(compared.map(reading => last(reading.kind)!.tokens)))}` : ""}` };
  const moved = (reading: KindReading): number => {
    if (!reading.tokens) return Infinity;
    const earlier = last(reading.kind);
    return earlier ? Math.abs(withoutHistory(reading.tokens) - earlier.tokens) : 0;
  };
  const more = [...readings].sort((a, b) => moved(b) - moved(a) || (b.tokens ? withoutHistory(b.tokens) : 0) - (a.tokens ? withoutHistory(a.tokens) : 0)).slice(0, 3).map((reading): Light => {
    const label = `${KIND_WORDS[reading.kind]}: ${LABEL}`;
    if (!reading.tokens) return { label, value: "not measured", color: "amber" };
    const earlier = last(reading.kind);
    return { label, value: `${number(withoutHistory(reading.tokens))}, ${earlier ? `last ${number(earlier.tokens)} (${day(earlier.at)})` : "first reading"}`, color: "green" };
  });
  return [headline, ...more];
}

/** The state after a run: the picks of the last `AGAIN_MS` and this run's. */
export const nextState = (state: State, now: number, picks: readonly Picked[]): State => ({ picks: [...keptPicks(state, now), ...picks] });

// ---- What follows reads this box: thread files, the pi-host release and the chat server. ----

const THREADS = join(homedir(), ".prime/agent/pi-host/durable/threads");
const threadFile = (thread: string): string => join(THREADS, `${thread}.sqlite`);
const open = (file: string): DatabaseSync => new DatabaseSync(file, { readOnly: true });

/**
 * The thread among `threads` whose newest request is the newest, with that request; undefined when no file here holds one. With
 * `ordered`, the threads come newest first and the first that holds a request is the one.
 */
function newestOf(threads: readonly string[], scope: "root" | "children", ordered = false): { thread: string; ref: RequestRef } | undefined {
  let best: { thread: string; ref: RequestRef } | undefined;
  for (const thread of threads) {
    if (!existsSync(threadFile(thread))) continue;
    const db = open(threadFile(thread));
    try {
      const ref = newestRequest(db, scope);
      if (ref && (!best || ref.at > best.ref.at)) best = { thread, ref };
    } finally {
      db.close();
    }
    if (best && ordered) break;
  }
  return best;
}

interface RunsReply { duties?: { runs: { at: number; job?: { id: string } }[] }[]; runs?: { at: number; job?: { id: string } }[] }
/**
 * The threads of the agent's duty and check-in jobs, the newest run's first: each run of the new duty shape starts its own root thread.
 * A job that waits for a model account holds no request yet: on 11-30 the newest ten of devops guy's did not.
 */
async function dutyJobs(server: string, agent: AgentRow): Promise<string[]> {
  const replies = await Promise.all(["duties", "check-in"].map(async path => {
    const res = await fetch(`${server}/api/agents/${agent.id}/${path}`);
    if (!res.ok) throw new Error(`GET /api/agents/${agent.id}/${path} answered ${res.status}`);
    return await res.json() as RunsReply;
  }));
  const runs = replies.flatMap(reply => [...(reply.duties ?? []).flatMap(row => row.runs), ...(reply.runs ?? [])]).filter(run => run.job).sort((a, b) => b.at - a.at);
  return [...new Set(runs.map(run => run.job!.id))];
}

/** The agent's newest request of the kind on this box, or why it has none or why it is too old to read (`idleMiss`). */
async function find(server: string, agent: AgentRow, kind: Kind): Promise<{ thread: string; ref: RequestRef } | { miss: string }> {
  const rooms = (prefix: string): string[] => Object.entries(agent.comm ?? {}).filter(([room]) => room.startsWith(prefix)).map(([, thread]) => thread);
  const threads = kind === "room-comm" ? rooms("ch_") : kind === "dm-comm" ? rooms("dm_") : kind === "duty-job" ? await dutyJobs(server, agent) : agent.workThread ? [agent.workThread] : [];
  if (!threads.length) return { miss: `it has no ${KIND_WORDS[kind]}` };
  if (!threads.some(thread => existsSync(threadFile(thread)))) return { miss: `its ${KIND_WORDS[kind]} has no thread file on this box${agent.host ? ` (the agent runs on ${agent.host})` : ""}` };
  const got = newestOf(threads, kind === "job" ? "children" : "root", kind === "duty-job");
  if (!got) return { miss: `its ${KIND_WORDS[kind]} holds no request that answers an input` };
  const idle = idleMiss(kind, got.ref.at, Date.now());
  return idle ? { miss: idle } : got;
}

type Message = { role: string; content?: unknown; timestamp?: number; sections?: Record<string, string | null> };
type View = { messages: Message[]; entries: { id: number }[] };
type Loaded = Record<string, (...args: never[]) => unknown>;

export interface Rebuilt { body: Body; sections: [string, string][]; release: string; note?: string; stages: Record<string, number>; coldMs: number }

/**
 * The request body of `ref`, built by the pi-host release's own code from the thread file's entries; nothing is sent. `comm` is whether
 * the thread is a comm thread, whose earlier turns pi-host trims. The root conversation gets the harness digests and the turn wrappers,
 * as in pi-host, and a child conversation neither.
 */
export async function rebuild(release: string, file: string, ref: RequestRef, comm: boolean): Promise<Rebuilt> {
  const pkg = (path: string): string => join(release, "packages/node_modules/@earendil-works", path);
  const load = async (path: string): Promise<Loaded> => await import(pathToFileURL(path).href) as Loaded;
  const src = (name: string): Promise<Loaded> => load(join(release, "packages/pi-host/src/durable", name));
  const [context, harness, chat, shape, hint, anthropic] = await Promise.all([load(pkg("pi-durable/dist/harness/context.js")), src("prime-harness.ts"), src("prime-chat.ts"), src("cache-shape.ts"), src("kernel-tool-hint.ts"), load(pkg("pi-ai/dist/api/anthropic-messages.js"))]);
  const call = <T>(module: Loaded, name: string, ...args: unknown[]): T => {
    const fn = module[name] as ((...all: unknown[]) => T) | undefined;
    if (typeof fn !== "function") throw new Error(`pi-host ${basename(release)} exports no ${name}: this helper's rebuild needs an update for it`);
    return fn(...args);
  };

  const db = open(file);
  let records: { id: number; head?: number }[];
  let deliveries: { after: number; at: number; text: string }[] = [];
  try {
    const head = db.prepare("select id, head from entries where conversation_id = ? and head is not null and id <= ? order by id desc limit 1").get(ref.conversation, ref.tail) as { id: number; head: number } | undefined;
    const from = head ? Math.min(head.head, head.id) : 0;
    records = (db.prepare("select record from entries where conversation_id = ? and id >= ? and id <= ? order by id").all(ref.conversation, from, ref.tail) as { record: string }[]).map(row => JSON.parse(row.record) as { id: number; head?: number });
    if (ref.conversation === 1) {
      const doc = db.prepare(`select r.kind, r.content from documents d join document_revisions r on r.document_id = d.id
        where d.kind = ? and d.scope_kind = 'conversation' and d.owner_id = 1 order by r.seq desc limit 1`).get(JSON.stringify("prime.harness-digests")) as { kind: string; content: string } | undefined;
      // The digests document keeps its latest state as one base revision. A delta would need the revisions before it, which this does not read.
      if (doc && doc.kind !== "base") throw new Error(`the harness digests document's newest revision is a ${doc.kind}, not a base: this helper's rebuild needs an update for it`);
      deliveries = doc ? ((JSON.parse(doc.content) as { deliveries?: typeof deliveries }).deliveries ?? []).filter(delivery => delivery.at <= ref.at) : [];
    }
  } finally {
    db.close();
  }

  const storage = {
    scanEntries: async (query: { minEntryId?: number; maxEntryId?: number }) => ({
      items: records.filter(record => (query.minEntryId === undefined || record.id >= query.minEntryId) && (query.maxEntryId === undefined || record.id <= query.maxEntryId)).reverse(), next: undefined,
    }),
  };
  const view = await call<Promise<View>>(context, "deriveContext", storage, ref.conversation, { head: records.findLast(record => record.head !== undefined), tail: ref.tail }, undefined);
  const stages: Record<string, number> = { derived: view.messages.length };
  let messages: readonly Message[] = view.messages;
  if (ref.conversation === 1) {
    messages = call<Message[] | undefined>(harness, "withDigests", messages, view, deliveries) ?? messages;
    stages.digests = messages.length;
    messages = call<Message[]>(chat, "withTurnWrappers", messages, view);
    if (comm) messages = [...call<Message[]>(shape, "leanHistory", messages, ref.at)];
    stages.lean = messages.length;
  }
  messages = call<Message[] | undefined>(hint, "withKernelHints", messages) ?? messages;
  const folded = call<Message[]>(shape, "foldSystem", call<Message[]>(shape, "viewableImages", messages), ref.at);
  const { messages: ordered, stable } = call<{ messages: Message[]; stable?: string }>(shape, "stableFirst", folded);
  const sent = [...call<Message[]>(shape, "withoutEmptyReplies", ordered)];
  stages.sent = sent.length;

  const catalog = Object.values((JSON.parse(readFileSync(pkg("pi-ai/dist/providers/data/anthropic.json"), "utf8")) as Record<string, Record<string, { id: string; type?: string; compat?: object }>>)["anthropic-messages"] ?? {}).filter(model => model.type === "chat");
  if (!catalog.length) throw new Error(`pi-ai of ${basename(release)} lists no Anthropic chat model`);
  const entries = (JSON.parse(readFileSync(join(homedir(), ".prime/agent/models.json"), "utf8")) as { providers?: { anthropic?: { models?: { id: string; compat?: object }[] } } }).providers?.anthropic?.models ?? [];
  const share = (a: string, b: string): number => {
    let n = 0;
    while (n < a.length && a[n] === b[n]) n++;
    return n;
  };
  // A thread on another provider has no Anthropic body. Its messages go through the same conversion under the catalog's model nearest by
  // name, so the text is what the model read and the block shapes are Anthropic's, and the capture's note says so.
  const base = catalog.find(model => model.id === ref.model) ?? catalog.reduce((best, model) => (share(model.id, ref.model) > share(best.id, ref.model) ? model : best));
  const { compat, ...fields } = entries.find(entry => entry.id === ref.model) ?? { id: base.id };
  const model = { ...base, ...fields, compat: compat ? { ...base.compat, ...compat } : base.compat, baseUrl: "http://127.0.0.1:9" };

  let body: Body | undefined;
  const stream = call<AsyncIterable<unknown>>(anthropic, "stream", model, { messages: sent }, { apiKey: "sk-ant-oat-not-a-key", cacheRetention: "long", reasoning: "high",
    onPayload: (payload: unknown) => {
      body = structuredClone(payload) as Body;
      throw new Error("captured");
    } });
  for await (const _ of stream) { /* The capture's throw ends the stream before any fetch. */ }
  if (!body) throw new Error(`pi-ai of ${basename(release)} built no request body`);
  call(shape, "cacheableBreakpoints", body);
  if (stable !== undefined) call(shape, "splitSystem", body, stable);
  // Image bytes leave, so request.json stays readable; each image keeps its width and height, which its tokens are counted from.
  const bare = (block: Block): Block => (block.type === "image" && block.source?.data
    ? { ...block, source: { ...block.source, data: `<${block.source.data.length} base64 characters>`, ...imageSize(block.source.data) } } : block);
  for (const message of body.messages) {
    if (Array.isArray(message.content)) message.content = message.content.map(block => (block.type === "tool_result" && Array.isArray(block.content) ? { ...block, content: block.content.map(bare) } : bare(block)));
  }
  const sections = Object.entries(sent[0]?.role === "system" ? sent[0].sections ?? {} : {}).filter((pair): pair is [string, string] => typeof pair[1] === "string");
  const coldMs: unknown = shape.COLD_MS;
  if (typeof coldMs !== "number") throw new Error(`pi-host ${basename(release)} exports no COLD_MS: this helper's rebuild needs an update for it`);
  return { body, sections, release, stages, coldMs, ...(ref.api === "anthropic-messages" ? {} : { note: `the thread runs ${ref.model} on ${ref.api}; the body is the Anthropic conversion of the same messages, so the text is what the model read and the block shapes and the tools' wrapping are not` }) };
}

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

interface Capture { thread: string; ref: RequestRef; folder: string; tokens: Tokens; ranges: Ranges; rows: Row[]; release: string; scale: number; images: number; note?: string }

/** Captures one pair into its folder under `runDir`, or says why the agent has no request of the kind here. */
async function capture(server: string, release: string, runDir: string, agent: AgentRow, kind: Kind): Promise<Try<Capture>> {
  const found = await find(server, agent, kind);
  if ("miss" in found) return found;
  const { thread, ref } = found;
  const built = await rebuild(release, threadFile(thread), ref, kind === "room-comm" || kind === "dm-comm");
  const moved = layoutMiss(kind, built.sections.map(([key]) => key), ref.at, Date.now(), built.coldMs);
  if (moved) return { miss: moved };
  const { usage } = ref;
  const claude = ref.api === "anthropic-messages";
  const { text, rows, tokens, ranges, images, scale } = split(built.body, built.sections, usage, [
    `The prompt of ${agent.name}'s ${KIND_WORDS[kind]} on its newest new message: thread ${thread}, conversation ${ref.conversation}, input entry ${ref.input}, answered by entry ${ref.request} at ${new Date(ref.at).toISOString()} on ${ref.model}.`,
    `It was ${number(usage.input + usage.cacheRead + usage.cacheWrite)} prompt tokens: ${number(usage.input)} fresh input, ${number(usage.cacheRead)} read from the cache, ${number(usage.cacheWrite)} written to it.`,
    `Rebuilt from the thread file with the code of pi-host ${basename(built.release)}; nothing was sent.${built.note ? ` Note: ${built.note}.` : ""}`,
  ], claude);
  const folder = join(runDir, `${kind}-${slug(agent.slug || agent.name)}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "prompt.txt"), text);
  writeFileSync(join(folder, "sections.json"), JSON.stringify(rows, null, 1));
  writeFileSync(join(folder, "request.json"), JSON.stringify(built.body, null, 1));
  writeFileSync(join(folder, "capture.json"), JSON.stringify({
    agent: agent.id, name: agent.name, kind, thread, ...ref, way: "rebuilt with the pi-host release's code", release: built.release, stages: built.stages, ...(built.note ? { note: built.note } : {}),
    tokens, prompt_txt_lines: ranges, images, message_scale: scale,
    token_method: claude
      ? "characters times the factor of the part's place (FACTORS in prompt-sample.ts), and width x height / 750 per image; the tools, the system text and the images keep that, and the message text takes message_scale, which makes all rows sum to the request's stored usage (input + cacheRead + cacheWrite)"
      : "characters times the factor of the part's place (FACTORS in prompt-sample.ts), every row scaled by message_scale so the rows sum to the request's stored usage: the factors are fitted on Claude and this model counts tokens its own way",
  }, null, 1));
  return { capture: { thread, ref, folder, tokens, ranges, rows, release: built.release, scale, images, ...(built.note ? { note: built.note } : {}) } };
}

/** The five largest parts of a capture, for the output's table. */
const largest = (rows: readonly Row[]): { part: string; when: When; tokens: number }[] =>
  [...rows].sort((a, b) => b.tokens - a.tokens).slice(0, 5).map(row => ({ part: row.sub ? `${row.section}, ${row.sub}` : row.section, when: row.when, tokens: row.tokens }));

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { seed: { type: "string" }, out: { type: "string" }, server: { type: "string" }, agents: { type: "string" }, release: { type: "string" }, agent: { type: "string" }, kind: { type: "string" } } });
  const now = Date.now();
  const seed = values.seed === undefined ? now >>> 0 : Number(values.seed);
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const out = values.out ?? join(homedir(), "work/prompt-sample");
  const release = realpathSync(values.release ?? join(homedir(), ".local/share/pi-host/current"));
  // --agents <file> keeps the old agents.json shape, for a test or a saved copy; a real run asks the server, as the other duty helpers do.
  const listAgents = async (): Promise<AgentRow[]> => {
    const res = await fetch(`${server}/api/agents`);
    if (!res.ok) throw new Error(`GET /api/agents answered ${res.status}`);
    return (await res.json() as ApiAgent[]).filter(agent => agent.kind === "chat").map(agentRow);
  };
  const agents = realAgents(values.agents ? (JSON.parse(readFileSync(values.agents, "utf8")) as { agents: AgentRow[] }).agents : await listAgents());
  if (!agents.length) throw new Error("GET /api/agents listed no agent, so there is nothing to sample");
  const stateFile = process.env.STATE_FILE;
  const state: State = stateFile && existsSync(stateFile) ? { picks: [], ...JSON.parse(readFileSync(stateFile, "utf8") || "{}") as Partial<State> } : { picks: [] };
  mkdirSync(out, { recursive: true });
  // A run folder older than the picks the state keeps has no reader left.
  for (const name of readdirSync(out)) {
    const at = Date.parse(name.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (Number.isFinite(at) && now - at >= AGAIN_MS) rmSync(join(out, name), { recursive: true, force: true });
  }
  const runDir = join(out, new Date(now).toISOString().replace(/[-:]|\.\d+/g, ""));
  const tryOne = (agent: AgentRow, kind: Kind): Promise<Try<Capture>> => capture(server, release, runDir, agent, kind);

  let sampled: Sampled<Capture>;
  if (values.agent || values.kind) {
    const agent = agents.find(row => row.id === values.agent);
    const kind = KINDS.find(one => one === values.kind);
    if (!agent || !kind) throw new Error(`--agent takes a live agent's id and --kind one of ${KINDS.join(", ")}`);
    sampled = { picks: [], skipped: [], failed: [], repeats: 0 };
    const got = await tryOne(agent, kind);
    if ("miss" in got) sampled.skipped.push({ agent: agent.id, kind, why: got.miss });
    else sampled.picks.push({ agent, kind, capture: got.capture });
  } else {
    sampled = await sample(agents, state, now, seeded(seed), tryOne);
  }

  const readings: KindReading[] = [
    ...sampled.picks.map(pick => ({ kind: pick.kind, agent: pick.agent.id, tokens: pick.capture.tokens })),
    ...sampled.failed.map(fail => ({ kind: fail.kind, ...(fail.agent ? { agent: fail.agent } : {}), error: fail.error })),
  ];
  const json = JSON.stringify({
    lights: lights(readings, state, now),
    folder: runDir, seed, release, way: "rebuilt with the pi-host release's code",
    picks: sampled.picks.map(({ agent, kind, capture: one }) => ({
      agent: agent.id, name: agent.name, kind, folder: one.folder, thread: one.thread, conversation: one.ref.conversation, request: one.ref.request, at: one.ref.at, model: one.ref.model,
      tokens: one.tokens, without_earlier_turns: withoutHistory(one.tokens), prompt_txt_lines: one.ranges, usage: one.ref.usage, message_scale: one.scale, images: one.images, largest: largest(one.rows), ...(one.note ? { note: one.note } : {}),
    })),
    skipped: sampled.skipped, not_measured: sampled.failed, repeats: sampled.repeats,
    last: KINDS.map(kind => keptPicks(state, now).sort((a, b) => b.at - a.at).find(pick => pick.kind === kind)).filter(pick => pick !== undefined),
  }, null, 1);
  if (stateFile && !values.agent && !values.kind) {
    writeFileSync(stateFile, JSON.stringify(nextState(state, now, sampled.picks.map(pick => ({ at: now, agent: pick.agent.id, kind: pick.kind, tokens: withoutHistory(pick.capture.tokens) })))));
  }
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.json"), json);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else console.log(json);
}
