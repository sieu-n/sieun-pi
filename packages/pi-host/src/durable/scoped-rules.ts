/**
 * A repo's path-scoped `.claude/rules` files in a durable thread. Claude Code and a Prime session load a rule file with `paths:` front
 * matter the first time they touch a matching path (`packages/pi-claude-rules`). Until 12-01 pi-host called only `SessionRules.startup`,
 * so a thread got the unscoped files in its `rules` section and no scoped file ever: in the 14 days to 11-29, 2,004 of 2,928 conversations
 * named a path one of auto-sns-agent's 19 scoped files matches, and 695 jobs touched apps/crawler-v3 without app-crawler-v3.md, which holds
 * the crawler's proxy rules (~/work/p467-prompt-slop/rule-files/use.md).
 *
 * `scopedRules` runs in the `afterTool` hook of `rules.ts`. It reads the call's paths with claude-rules' own `newRules`, as Prime's
 * `tool_result` handler does: the `path` of read, edit and write, the path words of a bash `command`, and the path words of an ipython
 * cell, each read in the cwd the kernel reported for that part of the cell (sieun-rules' `kernel-cwd.ts`). Each rule the context does not
 * hold yet goes on that call's result, rendered by claude-rules' `render`, so the text is what a Prime session gets.
 *
 * The rule goes out as a diagnostic of the result. pi-durable bounds a result's output to 50 KB and 2,000 lines after the hooks
 * ran (`finalResult`), and app-crawler-v3.md alone is 39 KB, so a rule appended to the output of a file read would be cut or would push
 * the file's text out. A diagnostic is stored at the end of the same result message, unbounded, inside pi-durable's `<harness>` tags.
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
import { homedir } from "node:os";
import { render, SessionRules } from "../../../pi-claude-rules/src/core/rules.ts";
import { cellStart, cellSteps } from "../../../sieun-rules/src/kernel-cwd.ts";
import { threadAgent } from "./agent-profile.ts";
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

/**
 * `result` with each rule file the call's paths bring into its context for the first time, or undefined when there is none. `ctx` is the
 * pi context of the call's conversation: its `cwd`, and its `rlmSessionDir`, where the kernel reports its cwd.
 */
export async function scopedRules(harness: Harness, call: ToolHookCall, result: ToolExecutionResult, api: HookApi, ctx: Record<string, unknown>, context: Context): Promise<ToolExecutionResult | undefined> {
  if (call.parent) return undefined;
  const input = call.arguments ?? {};
  if (!PATH_ARGUMENTS.some(key => typeof input[key] === "string")) return undefined;
  if (api.conversationId === ROOT_CONVERSATION_ID && (await threadAgent(api, context))?.role === "comm") return undefined;
  const matched = hostRules().newRules(call.name, input, ctx, new Set());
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
