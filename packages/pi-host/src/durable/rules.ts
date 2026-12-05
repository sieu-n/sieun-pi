/**
 * sieun-rules' tool_call and tool_result handlers (packages/sieun-rules/src/index.ts, the extension every Prime and pi-host Pi session loads)
 * around every tool call of a durable thread, through the adapter in `pi-extensions.ts` (p1331, 11-01). A durable thread runs no pi agent
 * loop, so before p1331 none of them ran: no send guard (c37), no auto-sns-agent repo guard (c193 and the shared-checkout rules) and no
 * transcript guard.
 *
 * 1. `beforeTool` emits pi's `tool_call` event with a copy of the call's arguments and a pi context whose `rlmSessionDir` names the
 *    conversation's kernel folder (`artifactDirOf`), where kernel-cwd.py reports the kernel's cwd. The first `block` refuses the call with its
 *    reason. A handler's edit of the arguments, such as kernel-guard.ts's prelude, is dropped, because `rlm.ts` gives the kernel the prelude
 *    and the thread keeps the call as the model wrote it.
 * 2. `afterTool` emits `tool_result`, and a handler's `content`, such as a repo guard note, replaces the result's output. The pi context
 *    names the conversation's kernel session (`JOURNAL_SESSION`), under which sieun-rules' tool-journal.ts journals a write or edit call.
 * 3. A handler that throws is logged and skipped, so a guard bug fails open as it does in Prime.
 * 4. `afterTool` then adds each path-scoped `.claude/rules` file the call's writes bring into its context for the first time, or its
 *    touches for an agent with `rulesAt: "touch"` (`scoped-rules.ts`), with the same pi context. `beforeTool` notes where an ipython cell
 *    started, because by `afterTool` the kernel's cwd report names where the cell ended, and when the call started, which tells a file
 *    the call wrote from one it read. A failure there is logged
 *    and the result goes out without the rule.
 * 5. For an agent with `rulesAt: "before-write"`, `beforeTool` holds a write or edit call whose path brings a rule the context does not
 *    hold yet (`rulesBeforeWrite`), and `afterTool` answers it with a line and the rule (`heldResult`). A write sent again with empty content
 *    runs with the held content (`resentWrite`). A failure there is logged and the call runs.
 */
import { defineExtension, hook, ToolTask, type Extension, type Harness, type JsonObject, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { CELL_START, cellStart } from "../../../sieun-rules/src/kernel-cwd.ts";
import { JOURNAL_SESSION } from "../../../sieun-rules/src/tool-journal.ts";
import { harnessSessionOf } from "./agent-profile.ts";
import { artifactDirOf, sessionOf } from "./children.ts";
import { loadPiExtension, piContext, type LoadedPiExtension } from "./pi-extensions.ts";
import { heldLine, heldResult, resentWrite, rulesBeforeWrite, scopedRules, type HeldCall } from "./scoped-rules.ts";

export const RULES_EXTENSION = "sieun-rules";

/** The thread a conversation's tool calls belong to. */
export interface RulesThread {
  id: string;
  file: string;
  name: () => string;
  cwd: () => string;
  /** The thread's open Harness, which keeps the scoped rule files each conversation holds; without it no scoped rule loads. */
  harness?: () => Harness | undefined;
}

export class DurableRules {
  private constructor(readonly loaded: LoadedPiExtension, private readonly log?: (line: string) => void) {}

  /** Loads sieun-rules' extension once for the host, as Prime loads it once per session. */
  static async load(options: { log?: (line: string) => void } = {}): Promise<DurableRules> {
    const rules = (await import("../../../sieun-rules/src/index.ts")) as { default: (pi: never) => unknown };
    return new DurableRules(await loadPiExtension(rules.default, options.log ? { log: options.log } : {}), options.log);
  }

  private context(thread: RulesThread, conversation: number): Record<string, unknown> {
    const session = { id: sessionOf(thread.id, conversation), name: thread.name(), file: thread.file, cwd: thread.cwd() };
    return { ...piContext(session), rlmSessionDir: artifactDirOf(thread.file, thread.id, conversation), [JOURNAL_SESSION]: harnessSessionOf(thread.id, conversation) };
  }

  /** The hooks one thread's conversations select. */
  extension(thread: RulesThread): Extension {
    // When each running call started, and up to when each conversation's write journal was read (`scoped-rules.ts` CallRun).
    const started = new Map<string, number>();
    // The folder each running ipython cell started in, which `afterTool` passes on, because by then the kernel's report names where it ended.
    const cellStarts = new Map<string, string>();
    const journalRead = new Map<number, number>();
    // The write and edit calls `rulesBeforeWrite` held, whose result `afterTool` writes.
    const heldCalls = new Map<string, HeldCall>();
    return defineExtension({
      name: RULES_EXTENSION,
      hooks: [hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const key = `${api.conversationId}:${call.id}`;
          started.set(key, Date.now());
          const ctx = this.context(thread, api.conversationId);
          if (call.name === "ipython") cellStarts.set(key, cellStart(ctx));
          const event = { type: "tool_call", toolName: call.name, toolCallId: call.id, input: structuredClone(call.arguments ?? {}) };
          for (const verdict of await this.loaded.emit("tool_call", event, ctx)) {
            const block = verdict as { block?: boolean; reason?: string } | undefined;
            if (block?.block) return { block: block.reason ?? `sieun-rules refused this ${call.name} call` };
          }
          const harness = thread.harness?.();
          if (!harness) return undefined;
          try {
            const held = await rulesBeforeWrite(harness, call, api, ctx, context);
            if (held) {
              heldCalls.set(key, held);
              return { block: heldLine(call, held) };
            }
            const resent = await resentWrite(harness, call, api, ctx, context);
            if (resent) return { arguments: resent as JsonObject };
          } catch (error) {
            this.log?.(`the rule before ${call.name} ${call.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
          return undefined;
        },
        afterTool: async (call, result, api, context) => {
          const key = `${api.conversationId}:${call.id}`;
          const held = heldCalls.get(key);
          if (held) {
            heldCalls.delete(key);
            started.delete(key);
            return heldResult(call, held);
          }
          const event = { type: "tool_result", toolName: call.name, toolCallId: call.id, input: call.arguments ?? {}, content: result.output, isError: result.isError === true };
          const start = cellStarts.get(key);
          cellStarts.delete(key);
          const ctx = { ...this.context(thread, api.conversationId), ...(start === undefined ? {} : { [CELL_START]: start }) };
          let output = result.output;
          for (const changed of await this.loaded.emit("tool_result", { ...event }, ctx)) {
            const content = (changed as { content?: unknown } | undefined)?.content;
            if (Array.isArray(content)) output = content as ToolExecutionResult["output"];
          }
          const guarded = output === result.output ? result : { ...result, output };
          const harness = thread.harness?.();
          const since = started.get(key);
          started.delete(key);
          const conversation = api.conversationId as unknown as number;
          const run = since === undefined ? undefined : { since, session: harnessSessionOf(thread.id, conversation), journalSince: Math.min(since, journalRead.get(conversation) ?? since) };
          if (since !== undefined && call.name === "ipython") journalRead.set(conversation, Date.now());
          const ruled = harness && run && await scopedRules(harness, call, guarded, api, ctx, run, context).catch(error => {
            this.log?.(`scoped rules for ${call.name} ${call.id} failed: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
          });
          return ruled ?? (guarded === result ? undefined : guarded);
        },
      })],
    });
  }
}
