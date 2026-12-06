/**
 * A repo's path-scoped `.claude/rules` files in a durable thread. A rule file with `paths:` front matter reaches a context the first time
 * one of its tool calls writes a file the globs match. An agent whose `agent.ref` says `rulesAt: "touch"` gets it at the first call that
 * touches a matching file or folder instead, a read included, as in Claude Code and a Prime session (`packages/pi-claude-rules`). Until
 * 12-01 pi-host called only `SessionRules.startup`, so a thread got the unscoped files in its `rules` section and no scoped file ever.
 *
 * Why both. In five fresh-builder runs on apps/api-portal on 12-03 the rule file arrived after both files were written in 5 of 5, since a
 * builder writes several files in one ipython cell seconds apart (board step p559). Loading at the first touch would add about 2,300 rule
 * shows and 7.4M tokens a day over all agents, about $197 a day at Opus cache rates, with no measured effect yet, so it is an agent's
 * setting, off by default, until a test run shows whether it changes what a builder does (c238).
 *
 * An agent whose ref says `rulesAt: "before-write"` gets the checkout's own rule before a write or edit tool call runs, since that call
 * names its path in its arguments (`rulesBeforeWrite`). A user rule under ~/.claude/rules keeps the default timing: typescript.md was in
 * 538 of 1,284 calls this would have held from 11-29 to 12-05, and no served-file break stands behind it. On 12-05 job 1aa680c1 wrote apps/api-portal outreach.ts in place with the write tool at 09:48:54Z,
 * got app-api-portal.md, which says to use swap-in.mjs, on that result, and put HEAD back at 09:49:02Z; the portal answered 500 in between
 * (board step p604). The call is held once: rules.ts answers it with a line and the rule instead of running it, records the rule as held
 * the way a result does, and the same call sent again runs. The rule reaches the same writers as by default, one round trip earlier; the
 * round trip costs one more request on the cached context plus the call sent again. A held write keeps its content (`HeldWriteDoc`), so
 * the resend may name the path with empty content (`resentWrite`). An ipython cell or a shell command keeps the default timing, since its
 * paths are known only after it ran.
 *
 * The paths of a call come from two records, with no reading of the cell's or the command's text beyond the paths it names:
 *
 * 1. The paths the call names (claude-rules' `touchedPaths`): a `path` or `file_path` argument, as the read, write and edit tools have, and
 *    each word with a slash in a shell command or a cell, read against the folder it runs in, that names a file or folder that exists. At
 *    the first touch each of them counts (`touchedPaths`), and so does each folder a `cd`, `pushd`, `-C`, `os.chdir` or `cwd=` moves into
 *    and each file the call names from there (`movedPaths`). At the first write only a file whose change time is at or after the call's start
 *    counts (`writtenPaths`): the write and edit tools, a shell `sed -i`, a redirect or a formatter, and a cell that spells the path it
 *    writes. A folder does not count there, since its change time moves when any session adds a file to it. On us-metal02 (ext4, Linux
 *    7.0) a file's change time sat at most 0.35 ms before a clock read taken just before the write, in 3,000 writes.
 * 2. For an ipython cell, the write journal: sieun-rules' kernel-journal.py records every file a kernel, or a Python it starts, opens for
 *    writing in a shared checkout, by session, in `<checkout>/.cache/agent-writes/<UTC day>/<session>.jsonl`. It names the files a cell
 *    wrote through a path it did not spell, such as a name an earlier cell set: 647 of 1,289 journal records of 100 sampled jobs. The
 *    records are read from the conversation's last read on, so a write by a command the cell left running counts at the next cell. A
 *    path under a folder whose name ends in `_cache` is left out: 912 of 12,401 records in two days were pytest's cache.
 *
 * A path of either record inside a folder that auto-sns-agent's swap-in.mjs `start` made counts as the checkout path its copy stands for,
 * read from the folder's `.swap-in.json` (`swapSource`).
 *
 * Each rule the context does not hold yet goes on that call's result, rendered by claude-rules' `render`, so the text is what a Prime
 * session gets. It goes out as a diagnostic of the result. pi-durable bounds a result's output to 50 KB and 2,000 lines after the hooks
 * ran (`finalResult`), and app-crawler-v3.md alone is 39 KB, so a rule appended to the output of a long cell would be cut or would push
 * the cell's text out. A diagnostic is stored at the end of the same result message, unbounded, inside pi-durable's `<harness>` tags.
 *
 * Which files a context holds is in the conversation's `claude-rules.held` document, since one `SessionRules` serves every thread. Each
 * entry names the call that brought the file and the context's newest entry at that time. A compaction or reset ends the entries from
 * before it, as Prime's `session_compact` handler clears its set, so the rule loads again on its next match. The document is written in
 * its own commit before the result is. A call that runs its hooks again after a crash finds its own entry and gets the rule again, and
 * two calls of one round that match the same file settle in the commit which of them carries it.
 *
 * Nothing in the request before the result changes, so the cached prefix holds (c41). A comm thread's root gets no rule, as it gets no
 * `rules` section. A nested call's result goes to the program that made the call, so it loads none.
 */
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, ROOT_CONVERSATION_ID, type Harness, type HookApi, type ToolExecutionResult, type ToolHookCall } from "@earendil-works/pi-durable";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { namedPaths, render, SessionRules, touchedPaths as namedFiles, type Rule } from "../../../pi-claude-rules/src/core/rules.ts";
import { cellStart, cellSteps, pathValue } from "../../../sieun-rules/src/kernel-cwd.ts";
import { threadAgent } from "./agent-profile.ts";
import { inKept, inside, type Overlay, ownScratchDir, type PrivateScratch, realOf } from "./fence.ts";
import { contextSummary } from "./context-summary.ts";

/** A rule file one context holds: the call whose result carries it, and the context's newest entry when it loaded. */
export type HeldRule = { file: string; call: string; after: number };

export const ScopedRulesDoc = defineDoc<{ held: HeldRule[] }>({
  kind: "claude-rules.held",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ held: [] }),
  checkpointWhen: () => true,
});

export const RULE_DIAGNOSTIC = "claude_rule";

/**
 * claude-rules for every thread of the host, made at first use so its user rules come from the HOME of that moment. It follows the rule
 * files: before 12-01 a repo's files were read once per pi-host process, so on 11-30 every job started after the app repo cut its
 * unscoped files at 16:09Z still got the 77,152 characters pi-host had read at its 15:54Z start.
 */
let rules: SessionRules | undefined;
export const hostRules = (): SessionRules => rules ??= new SessionRules({ cellStart, cellSteps }, homedir(), { follow: true });

/** The arguments claude-rules reads paths from (`touchedPaths`). */
const PATH_ARGUMENTS = ["path", "file_path", "code", "command"];

/** The entries of `held` that the context whose head marker is `head` still holds. */
export const keptRules = (head: number | undefined, held: readonly HeldRule[]): HeldRule[] => held.filter(rule => rule.after >= (head ?? 0));

const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The files session `session` wrote under `root` at or after `since`, from the write journal kernel-journal.py keeps there. */
export function journalWrites(root: string, session: string, since: number, now: number): string[] {
  const folder = process.env.AGENT_WRITES_ROOT || join(root, ".cache", "agent-writes");
  const out = new Set<string>();
  for (const day of new Set([utcDay(since), utcDay(now)])) {
    let text: string;
    try {
      text = readFileSync(join(folder, day, `${session}.jsonl`), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line) as { path?: unknown; ts?: unknown };
        if (typeof record.path !== "string" || typeof record.ts !== "number" || record.ts < since) continue;
        if (record.path.split("/").slice(0, -1).some(folder => folder.endsWith("_cache"))) continue;
        out.add(join(root, record.path));
      } catch {
        // A line another process is still writing.
      }
    }
  }
  return [...out];
}

/** What `writtenPaths` and `touchedPaths` need to know about one call: when it started, and where its conversation's kernel journals. */
export interface CallRun {
  /** The clock when the call's `beforeTool` hook ran. */
  since: number;
  /** The conversation's session id as its kernel has it (`harnessSessionOf`). */
  session: string;
  /** The oldest time the conversation's journal was not read for yet; default `since`. */
  journalSince?: number;
}

/** The files a call wrote in its session's write journal, for an ipython cell; `named` are the paths the cell names. */
function cellWrites(call: ToolHookCall, ctx: Record<string, unknown>, run: CallRun, now: number, at: (path: string) => string, named: readonly string[]): string[] {
  if (call.name !== "ipython") return [];
  const host = hostRules();
  const roots = new Set([typeof ctx.cwd === "string" ? at(ctx.cwd) : ctx.cwd as string, at(cellStart(ctx)), ...named.map(path => dirname(path))].map(dir => host.rootOf(dir)).filter(root => root !== null));
  return [...roots].flatMap(root => journalWrites(root, run.session, run.journalSince ?? run.since, now));
}

/**
 * The files a call wrote: those it names that changed since it started, and for an ipython cell those its session's journal names. `at`
 * gives the path where the file is on this box, the copy's for a test agent's overlaid checkout (`overlayPaths`).
 */
export function writtenPaths(call: ToolHookCall, ctx: Record<string, unknown>, run: CallRun, now = Date.now(), at: (path: string) => string = path => path): string[] {
  const named = hostRules().touched(call.name, call.arguments ?? {}, ctx).map(at);
  const changed = named.filter(path => {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() === true && stat.ctimeMs >= run.since;
  });
  return [...new Set([...changed, ...cellWrites(call, ctx, run, now, at, named)])];
}

/**
 * The files and folders a call touched: those it names, the folders it moves into and the files it names from there (`movedPaths`), and
 * for an ipython cell those its session's journal says it wrote.
 */
export function touchedPaths(call: ToolHookCall, ctx: Record<string, unknown>, run: CallRun, now = Date.now(), at: (path: string) => string = path => path): string[] {
  const input = call.arguments ?? {};
  const cwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
  const start = call.name === "ipython" ? cellStart(ctx) : cwd;
  const named = namedFiles(call.name, input, cwd, { cellStart: () => start, cellSteps }, ctx).map(at);
  const moved = movedPaths(call.name, input, cwd, start).map(at);
  return [...new Set([...named, ...moved, ...cellWrites(call, ctx, run, now, at, named)])];
}

/**
 * A child name no file has. A folder a call moves into is touched as this child, so only a glob that takes every file under the folder, such
 * as `apps/api-portal/**`, matches it, and `**\/*.svelte` does not.
 */
export const ANY_FILE = "\u0000";

const HOME_WORD = String.raw`(?:~|\$HOME|\$\{HOME\})?[\w.@+\-/]+`;
/**
 * A shell `cd` or `pushd`, and the folder of `-C`, `--dir`, `--directory`, `--prefix`, `--cwd` or `--work-tree`, as `git -C`, `make -C`,
 * `pnpm -C` and `npm --prefix` take it. Each is read in a bash command and in a cell's text, where `bash('cd apps/x && ...')` spells it.
 */
const MOVES = new RegExp(String.raw`(?:^|[\s;&|(\`'"{])(?:cd|pushd)\s+(?:--\s+)?["']?(${HOME_WORD})|(?:^|\s)(?:-C|--dir|--directory|--prefix|--cwd|--work-tree)(?:\s+|=)["']?(${HOME_WORD})`, "g");
/** A Python `cwd=` argument, as `subprocess.run(..., cwd=...)` takes it. */
const CWD_ARGUMENT = /\bcwd\s*=\s*/g;

const expandHome = (word: string): string => word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, homedir());

/** The first of `bases` against which `word` names a folder, or null. */
function folderAt(word: string, bases: readonly string[]): string | null {
  const path = expandHome(word);
  for (const base of isAbsolute(path) ? [""] : bases) {
    const dir = resolve(base, path);
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
  }
  return null;
}

/** The Python expression at `from`, up to the first comma, closing bracket or line end outside strings and brackets. */
function argumentAt(code: string, from: number): string {
  let depth = 0;
  let quote = "";
  for (let i = from; i < code.length; i++) {
    const ch = code[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (depth === 0 && (ch === "," || ch === ")" || ch === "]" || ch === "}" || ch === "\n")) return code.slice(from, i);
    else if (")]}".includes(ch)) depth--;
  }
  return code.slice(from);
}

/**
 * The folders a call moves into, each as its `ANY_FILE` child, and the files it names relative to them that exist: after a `cd`, `pushd` or
 * `-C` in a command or a cell, in a cell part after an `os.chdir` (`cellSteps`), and anywhere in a cell that passes `cwd=`. claude-rules'
 * `touchedPaths` reads a command's paths against the folder the command starts in, so `cd apps/api-portal && sed -n 1,80p src/lib/x.ts`
 * named `apps/api-portal/src/lib/x.ts` only here. It reads the call's own text and checks each folder and file it finds with one stat.
 */
export function movedPaths(toolName: string, input: Record<string, unknown>, cwd: string, start: string): string[] {
  const parts: { text: string; cwd: string; moved: boolean }[] = [];
  if (typeof input.command === "string") parts.push({ text: input.command, cwd, moved: false });
  if (toolName === "ipython" && typeof input.code === "string") parts.push(...cellSteps(input.code, start).map((step, i) => ({ text: step.code, cwd: step.cwd, moved: i > 0 })));
  const out = new Set<string>();
  for (const part of parts) {
    // An os.chdir before this part moved the cell there; claude-rules already read the part's paths against it.
    const moved = part.moved ? folderAt(part.cwd, []) : null;
    if (moved) out.add(join(moved, ANY_FILE));
    const folders: { dir: string; from: number }[] = [];
    let last = part.cwd;
    for (const match of part.text.matchAll(MOVES)) {
      const dir = folderAt(match[1] ?? match[2]!, [last, part.cwd]);
      if (!dir) continue;
      last = dir;
      folders.push({ dir, from: match.index + match[0].length });
    }
    if (toolName === "ipython") {
      for (const match of part.text.matchAll(CWD_ARGUMENT)) {
        const value = pathValue(argumentAt(part.text, match.index + match[0].length), new Map());
        const dir = value === null ? null : folderAt(value, [part.cwd]);
        if (dir) folders.push({ dir, from: 0 });
      }
    }
    for (const { dir, from } of folders) {
      out.add(join(dir, ANY_FILE));
      for (const path of namedPaths(part.text.slice(from), dir)) if (!out.has(path) && existsSync(path)) out.add(path);
    }
  }
  return [...out];
}

/**
 * For a test agent whose fence shows a driver's checkout copy at a real checkout's path (fence.ts `Overlay`): the path in the copy of a path
 * the agent names, and back. Its writes land in the copy, so the real checkout's files never change and its rule files are not the agent's.
 * A path in a kept folder (`Overlay.keep`) stays the real one, as the fence shows that folder from the real checkout.
 *
 * On Linux a test agent's ~/scratch is its own folder (`scratch`, fence.ts `PrivateScratch`), so a path there goes to that folder, as its
 * file tools write it (`overlaid`). A folder the fence binds at its real path under ~/scratch, such as a home there, stays as named: a path
 * that exists only there is kept. Before, a write tool write into ~/scratch/<job>/swap was looked for at the real ~/scratch, where neither
 * the file nor the `.swap-in.json` was, so svelte.md reached p604's test jobs only at `apply`, 41 s to 1,020 s later in 9 of 23 runs.
 */
export function overlayPaths(overlays: readonly Overlay[] | undefined, scratch?: PrivateScratch): { at: (path: string) => string; back: (path: string) => string } {
  const pairs = (overlays ?? []).map(o => ({ real: realOf(o.real), copy: realOf(o.copy), ...o.keep ? { keep: o.keep } : {} }));
  const move = (path: string, from: "real" | "copy", to: "real" | "copy") => {
    const target = realOf(path);
    const pair = pairs.find(o => inside(target, o[from]) && !(from === "real" && inKept(o, target)));
    return pair ? join(pair[to], relative(pair[from], target)) : path;
  };
  const own = (path: string, from: "at" | "dir", to: "at" | "dir") => {
    if (!scratch) return path;
    const target = realOf(path);
    if (!inside(target, scratch[from])) return path;
    const moved = join(scratch[to], relative(scratch[from], target));
    return to === "dir" && existsSync(path) && !existsSync(moved) ? path : moved;
  };
  if (!pairs.length && !scratch) return { at: path => path, back: path => path };
  return {
    at: path => { const moved = move(path, "real", "copy"); return moved === path ? own(path, "at", "dir") : moved; },
    back: path => move(own(path, "dir", "at"), "copy", "real"),
  };
}

/** A test agent's own ~/scratch as its fence shows it (`PrivateScratch`), or undefined for any other agent and on macOS. */
export function testScratch(agent: { test?: true; dir: string } | undefined, home = homedir(), platform = process.platform): PrivateScratch | undefined {
  const dir = agent?.test ? ownScratchDir(agent.dir, platform) : undefined;
  return dir ? { at: realOf(join(home, "scratch")), dir: realOf(dir) } : undefined;
}

/** The file auto-sns-agent's scripts/repo/agent/swap-in.mjs `start` writes in the folder of its copies: `{ repo, base }`. */
export const SWAP_MANIFEST = ".swap-in.json";

/**
 * The checkout path a file stands for when it sits in a folder that swap-in.mjs `start` made: the nearest folder above it with a
 * `.swap-in.json`, whose `repo` names the checkout, joined with the file's path under that folder, which is the path `apply` moves it to.
 * Else null. API portal's jobs edit copies there, outside the checkout, so on 12-04 the svelte rule reached job 312504 only at its `apply`,
 * 69 s after it wrote the first .svelte.ts copy.
 */
export function swapSource(path: string): string | null {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = join(dir, SWAP_MANIFEST);
    if (!existsSync(manifest)) continue;
    if (path === manifest) return null;
    try {
      const repo = (JSON.parse(readFileSync(manifest, "utf8")) as { repo?: unknown }).repo;
      return typeof repo === "string" && isAbsolute(repo) ? join(repo, relative(dir, path)) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * `result` with each rule file the call's writes, or for an agent with `rulesAt: "touch"` its touches, bring into its context for the first
 * time, or undefined when there is none. `ctx` is the pi context of the call's conversation: its `cwd`, and its `rlmSessionDir`, where the
 * kernel reports its cwd.
 */
export async function scopedRules(harness: Harness, call: ToolHookCall, result: ToolExecutionResult, api: HookApi, ctx: Record<string, unknown>, run: CallRun, context: Context): Promise<ToolExecutionResult | undefined> {
  if (call.parent) return undefined;
  const input = call.arguments ?? {};
  if (!PATH_ARGUMENTS.some(key => typeof input[key] === "string")) return undefined;
  const agent = await threadAgent(api, context);
  if (api.conversationId === ROOT_CONVERSATION_ID && agent?.role === "comm") return undefined;
  // A test agent with a checkout copy gets the copy's rule files, named by the real path its fence shows them at.
  const paths = overlayPaths(agent?.test ? agent.overlays : undefined, testScratch(agent));
  const found = (agent?.rulesAt === "touch" ? touchedPaths : writtenPaths)(call, ctx, run, Date.now(), paths.at).map(path => {
    const source = swapSource(path);
    return source ? paths.at(source) : path;
  });
  const loaded = await loadRules(harness, call, api, context, matchedRules(found, ctx, paths));
  if (!loaded.length) return undefined;
  return { ...result, diagnostics: [...(result.diagnostics ?? []), ...ruleDiagnostics(loaded)] };
}

/** The rules whose paths match `found`, read in the checkout copy for a test agent and named by the real path. */
function matchedRules(found: readonly string[], ctx: Record<string, unknown>, paths: ReturnType<typeof overlayPaths>): Rule[] {
  if (!found.length) return [];
  const view = typeof ctx.cwd === "string" ? { ...ctx, cwd: paths.at(ctx.cwd) } : ctx;
  return hostRules().rulesFor(found, view, new Set()).map(rule => ({ ...rule, file: paths.back(rule.file) }));
}

const ruleDiagnostics = (rules: readonly Rule[]) => rules.map(rule => ({ severity: "info" as const, code: RULE_DIAGNOSTIC, message: render(rule) }));

/** Records each of `matched` the context does not hold yet as brought by `call`, and returns those; none when it holds them all. */
async function loadRules(harness: Harness, call: ToolHookCall, api: HookApi, context: Context, matched: readonly Rule[]): Promise<Rule[]> {
  if (!matched.length) return [];
  const summary = await contextSummary(harness, api.conversationId, context);
  if (!summary) return [];
  const others = (held: readonly HeldRule[]) => keptRules(summary.head?.id, held).filter(rule => rule.call !== call.id);
  const fresh = (kept: readonly HeldRule[]) => matched.filter(rule => !kept.some(other => other.file === rule.file));
  if (!fresh(others((await api.snapshot(ScopedRulesDoc, api.conversationId, context))?.held ?? [])).length) return [];
  const conversation = await harness.conversation(api.conversationId, context);
  if (!conversation) return [];
  return conversation.commit(async tx => {
    const doc = await tx.doc(ScopedRulesDoc, api.conversationId);
    const kept = others(doc.held);
    const mine = fresh(kept);
    doc.held = [...kept, ...mine.map(rule => ({ file: rule.file, call: call.id, after: summary.tail }))];
    return mine;
  }, context);
}

/** The tools that name the file they change in a `path` or `file_path` argument, known before the call runs. */
const WRITE_TOOLS = new Set(["write", "edit"]);

/** A write or edit call an agent with `rulesAt: "before-write"` holds once: the path it names and the rules it brings. */
export interface HeldCall { path: string; rules: Rule[] }

/** The resolved file a write or edit call names. */
const targetOf = (call: ToolHookCall, ctx: Record<string, unknown>): string | undefined => {
  const input = call.arguments ?? {};
  return hostRules().touched(call.name, { path: input.path, file_path: input.file_path }, ctx)[0];
};

/**
 * For an agent with `rulesAt: "before-write"`, the rule files a write or edit call would bring into its context for the first time, recorded
 * as held by this call before it runs, or undefined to let it run. A held write's content is kept for its resend (`HeldWriteDoc`).
 */
export async function rulesBeforeWrite(harness: Harness, call: ToolHookCall, api: HookApi, ctx: Record<string, unknown>, context: Context): Promise<HeldCall | undefined> {
  if (call.parent || !WRITE_TOOLS.has(call.name)) return undefined;
  const agent = await threadAgent(api, context);
  if (agent?.rulesAt !== "before-write" || (api.conversationId === ROOT_CONVERSATION_ID && agent.role === "comm")) return undefined;
  const target = targetOf(call, ctx);
  if (!target) return undefined;
  const paths = overlayPaths(agent.test ? agent.overlays : undefined, testScratch(agent));
  const source = swapSource(paths.at(target));
  // Only the checkout's own rule files hold a call; a user rule under ~/.claude/rules still comes on the write's result.
  const checkout = hostRules().rootOf(dirname(source ?? target));
  const own = checkout ? join(checkout, ".claude", "rules") : null;
  const matched = matchedRules([source ? paths.at(source) : paths.at(target)], ctx, paths).filter(rule => own !== null && inside(rule.file, own));
  const rules = await loadRules(harness, call, api, context, matched);
  if (!rules.length) return undefined;
  const content = call.arguments?.content;
  if (call.name === "write" && typeof content === "string" && content) await keepHeldWrite(harness, api, context, target, content);
  return { path: target, rules };
}

/** The text a held call's result carries before the rules, which go after it as its diagnostics (`heldResult`). */
export function heldLine(call: ToolHookCall, held: HeldCall): string {
  const root = hostRules().rootOf(dirname(held.path));
  const files = held.rules.map(rule => (root && inside(rule.file, root) ? relative(root, rule.file) : rule.file)).join(" and ");
  const named = typeof call.arguments?.path === "string" ? call.arguments.path : typeof call.arguments?.file_path === "string" ? call.arguments.file_path : held.path;
  const resend = call.name === "write" ? ` To skip repeating the content, send write with the same path and content "".` : "";
  const below = held.rules.length > 1 ? "They are below" : "It is below";
  return `Held once, not written yet, so you can read ${files}, which covers ${named}. ${below}. Send the same call again and it goes through.${resend}`;
}

/** The result of a call `rulesBeforeWrite` held: its line, and each rule as a diagnostic, as a result that brings a rule carries it. */
export const heldResult = (call: ToolHookCall, held: HeldCall): ToolExecutionResult => ({
  output: [{ type: "text", text: heldLine(call, held) }],
  isError: true,
  diagnostics: ruleDiagnostics(held.rules),
});

/**
 * The content of the newest write a conversation held, and the call that used it, which a resend that names the same path with empty
 * content runs with (`resentWrite`), since a write call sent again repeats its whole content.
 */
export const HeldWriteDoc = defineDoc<{ write: { path: string; content: string; usedBy?: string } | null }>({
  kind: "claude-rules.held-write",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ write: null }),
  checkpointWhen: () => true,
});

async function keepHeldWrite(harness: Harness, api: HookApi, context: Context, path: string, content: string): Promise<void> {
  const conversation = await harness.conversation(api.conversationId, context);
  await conversation?.commit(async tx => { (await tx.doc(HeldWriteDoc, api.conversationId)).write = { path, content }; }, context);
}

/**
 * The arguments a write call with empty content runs with when the conversation's held write names the same path: the held content. The
 * write is marked used by this call, so a later empty write runs as written, and this call's rerun after a crash gets the same content.
 */
export async function resentWrite(harness: Harness, call: ToolHookCall, api: HookApi, ctx: Record<string, unknown>, context: Context): Promise<Record<string, unknown> | undefined> {
  if (call.parent || call.name !== "write" || call.arguments?.content !== "") return undefined;
  const held = (await api.snapshot(HeldWriteDoc, api.conversationId, context))?.write;
  if (!held || (held.usedBy !== undefined && held.usedBy !== call.id) || held.path !== targetOf(call, ctx)) return undefined;
  const conversation = await harness.conversation(api.conversationId, context);
  if (!conversation) return undefined;
  await conversation.commit(async tx => { (await tx.doc(HeldWriteDoc, api.conversationId)).write = { ...held, usedBy: call.id }; }, context);
  return { ...call.arguments, content: held.content };
}
