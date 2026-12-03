/**
 * A repo's path-scoped `.claude/rules` files in a durable thread. A rule file with `paths:` front matter reaches a context the first time
 * one of its tool calls writes a file the globs match. Until 12-01 pi-host called only `SessionRules.startup`, so a thread got the unscoped
 * files in its `rules` section and no scoped file ever: in the 14 days to 11-29, 2,004 of 2,928 conversations named a path one of
 * auto-sns-agent's 19 scoped files matches (~/work/p467-prompt-slop/rule-files/use.md).
 *
 * A read loads nothing, which differs from Claude Code and a Prime session (`packages/pi-claude-rules`), where a read loads the rule too.
 * A job that only reads under a path cannot break that path's rules, and of 58 sampled jobs that touched a scoped path 22 never wrote
 * under it (agent factory's ruling of 12-01, c250, ~/work/p467-prompt-slop/scoped-loader/REPORT.md).
 *
 * What a call wrote (`writtenPaths`) comes from two records, with no reading of the cell's or the command's text beyond the paths it names:
 *
 * 1. A file the call names whose change time is at or after the call's start. That covers the write and edit tools, a shell command such
 *    as `sed -i`, a redirect or a formatter, and a cell that spells the path it writes. A folder does not count, since its change time
 *    moves when any session adds a file to it. On us-metal02 (ext4, Linux 7.0) a file's change time sat at most 0.35 ms before a clock
 *    read taken just before the write, in 3,000 writes, and a call starts its write later than that after its `beforeTool` hook.
 * 2. For an ipython cell, the write journal: sieun-rules' kernel-journal.py records every file a kernel, or a Python it starts, opens for
 *    writing in a shared checkout, by session, in `<checkout>/.cache/agent-writes/<UTC day>/<session>.jsonl`. It names the files a cell
 *    wrote through a path it did not spell, such as a name an earlier cell set: 647 of 1,289 journal records of 100 sampled jobs. The
 *    records are read from the conversation's last read on, so a write by a command the cell left running counts at the next cell. A
 *    path under a folder whose name ends in `_cache` is left out: 912 of 12,401 records in two days were pytest's cache.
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
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { render, SessionRules } from "../../../pi-claude-rules/src/core/rules.ts";
import { cellStart, cellSteps } from "../../../sieun-rules/src/kernel-cwd.ts";
import { threadAgent } from "./agent-profile.ts";
import { inKept, inside, type Overlay, realOf } from "./fence.ts";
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

/** What `writtenPaths` needs to know about one call: when it started, and where its conversation's kernel journals. */
export interface CallRun {
  /** The clock when the call's `beforeTool` hook ran. */
  since: number;
  /** The conversation's session id as its kernel has it (`harnessSessionOf`). */
  session: string;
  /** The oldest time the conversation's journal was not read for yet; default `since`. */
  journalSince?: number;
}

/**
 * The files a call wrote: those it names that changed since it started, and for an ipython cell those its session's journal names. `at`
 * gives the path where the file is on this box, the copy's for a test agent's overlaid checkout (`overlayPaths`).
 */
export function writtenPaths(call: ToolHookCall, ctx: Record<string, unknown>, run: CallRun, now = Date.now(), at: (path: string) => string = path => path): string[] {
  const host = hostRules();
  const named = host.touched(call.name, call.arguments ?? {}, ctx).map(at);
  const out = new Set(named.filter(path => {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat?.isFile() === true && stat.ctimeMs >= run.since;
  }));
  if (call.name === "ipython") {
    const roots = new Set([typeof ctx.cwd === "string" ? at(ctx.cwd) : ctx.cwd as string, at(cellStart(ctx)), ...named.map(path => dirname(path))].map(dir => host.rootOf(dir)).filter(root => root !== null));
    for (const root of roots) for (const path of journalWrites(root, run.session, run.journalSince ?? run.since, now)) out.add(path);
  }
  return [...out];
}

/**
 * For a test agent whose fence shows a driver's checkout copy at a real checkout's path (fence.ts `Overlay`): the path in the copy of a path
 * the agent names, and back. Its writes land in the copy, so the real checkout's files never change and its rule files are not the agent's.
 * A path in a kept folder (`Overlay.keep`) stays the real one, as the fence shows that folder from the real checkout.
 */
export function overlayPaths(overlays: readonly Overlay[] | undefined): { at: (path: string) => string; back: (path: string) => string } {
  const pairs = (overlays ?? []).map(o => ({ real: realOf(o.real), copy: realOf(o.copy), ...o.keep ? { keep: o.keep } : {} }));
  const move = (path: string, from: "real" | "copy", to: "real" | "copy") => {
    const target = realOf(path);
    const pair = pairs.find(o => inside(target, o[from]) && !(from === "real" && inKept(o, target)));
    return pair ? join(pair[to], relative(pair[from], target)) : path;
  };
  return pairs.length ? { at: path => move(path, "real", "copy"), back: path => move(path, "copy", "real") } : { at: path => path, back: path => path };
}

/**
 * `result` with each rule file the call's writes bring into its context for the first time, or undefined when there is none. `ctx` is the
 * pi context of the call's conversation: its `cwd`, and its `rlmSessionDir`, where the kernel reports its cwd.
 */
export async function scopedRules(harness: Harness, call: ToolHookCall, result: ToolExecutionResult, api: HookApi, ctx: Record<string, unknown>, run: CallRun, context: Context): Promise<ToolExecutionResult | undefined> {
  if (call.parent) return undefined;
  const input = call.arguments ?? {};
  if (!PATH_ARGUMENTS.some(key => typeof input[key] === "string")) return undefined;
  const agent = await threadAgent(api, context);
  if (api.conversationId === ROOT_CONVERSATION_ID && agent?.role === "comm") return undefined;
  // A test agent with a checkout copy gets the copy's rule files, named by the real path its fence shows them at.
  const paths = overlayPaths(agent?.test ? agent.overlays : undefined);
  const written = writtenPaths(call, ctx, run, Date.now(), paths.at);
  if (!written.length) return undefined;
  const view = typeof ctx.cwd === "string" ? { ...ctx, cwd: paths.at(ctx.cwd) } : ctx;
  const matched = hostRules().rulesFor(written, view, new Set()).map(rule => ({ ...rule, file: paths.back(rule.file) }));
  if (!matched.length) return undefined;
  const summary = await contextSummary(harness, api.conversationId, context);
  if (!summary) return undefined;
  const others = (held: readonly HeldRule[]) => keptRules(summary.head?.id, held).filter(rule => rule.call !== call.id);
  const fresh = (kept: readonly HeldRule[]) => matched.filter(rule => !kept.some(other => other.file === rule.file));
  if (!fresh(others((await api.snapshot(ScopedRulesDoc, api.conversationId, context))?.held ?? [])).length) return undefined;
  const conversation = await harness.conversation(api.conversationId, context);
  if (!conversation) return undefined;
  const loaded = await conversation.commit(async tx => {
    const doc = await tx.doc(ScopedRulesDoc, api.conversationId);
    const kept = others(doc.held);
    const mine = fresh(kept);
    doc.held = [...kept, ...mine.map(rule => ({ file: rule.file, call: call.id, after: summary.tail }))];
    return mine;
  }, context);
  if (!loaded.length) return undefined;
  return { ...result, diagnostics: [...(result.diagnostics ?? []), ...loaded.map(rule => ({ severity: "info" as const, code: RULE_DIAGNOSTIC, message: render(rule) }))] };
}
