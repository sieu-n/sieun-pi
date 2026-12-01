/**
 * A refine review or plan request on the wire, sent so Anthropic's prompt cache holds what two calls share.
 *
 * Until 11-30 each call went out with no breakpoint (`cacheRetention: "none"`), as the role's prompt and one user prompt that began with
 * the turn count and the kinds' counts. In the 6.4 days from 11-23 23:35Z, when these calls first left usage rows, 2,576 of them sent
 * 156M fresh input tokens, a median of 49k each, for $760, and read none from the cache (~/work/p467-prompt-slop/refine-cache/REPORT.md).
 *
 * pi-harness's `RefineRequest` gives the parts in cache order, and `sendRefine` sends the system prompt as two blocks:
 * 1. `history`, the last 20 refines, about 5k to 9k tokens. A review and the plan that follows it send the same one, a median of 14 s
 *    apart, so its breakpoint is the 5 minute one, which costs 1.25 times the input price to write and not twice.
 * 2. The role's prompt, with no breakpoint.
 * The user message is the call's own text, with the trigger, the entries shown and the transcript slice. It has no breakpoint either,
 * because no later call starts with it and a cache write of it would never be read.
 *
 * From 11-30 15:54Z a first block held 80 global entry lines, the first 40 per kind in file order, under a 1 h breakpoint. Up to
 * 12-01 06:36Z, 88 of 95 reviews read it from the cache, which prices the block at $0.0086 a call. A plan now shows the 20 global
 * entries that match its reviewer's words in its own text and a review shows none, for $0.0077 a call
 * (~/work/p467-prompt-slop/refine-global-pick/REPORT.md).
 */
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import { fitPrompt } from "../../../pi-harness/src/core/conversation.ts";
import type { RefineRequest } from "../../../pi-harness/src/core/refine.ts";

type Block = { type?: string; text?: unknown; cache_control?: unknown };
type WireMessage = { role?: string; content?: unknown };

/**
 * Places the breakpoints of an Anthropic refine request, changed in place: the system prompt's block becomes `history` with the
 * 5 minute breakpoint and the role's prompt with none, and every other breakpoint goes, pi-ai's on the user message and on its OAuth
 * identity line. Returns undefined, and changes nothing, for a body whose system prompt has no breakpoint: another provider's, or a
 * request sent with the cache off.
 */
export function refineBreakpoints(payload: unknown, request: Pick<RefineRequest, "history">): unknown {
  const { system, messages } = (payload ?? {}) as { system?: unknown; messages?: unknown };
  if (!Array.isArray(system) || !Array.isArray(messages)) return undefined;
  const last = system.at(-1) as Block | undefined;
  if (last?.type !== "text" || !last.cache_control || typeof last.text !== "string") return undefined;
  for (const message of messages as WireMessage[]) if (Array.isArray(message?.content)) for (const block of message.content as Block[]) delete block.cache_control;
  // pi-ai drops an unpaired surrogate from each text it sends, so the history is compared as pi-ai sent it.
  const history = sanitizeSurrogates(request.history);
  if (!last.text.startsWith(`${history}\n\n`)) return payload;
  for (const block of system as Block[]) delete block.cache_control;
  system.splice(-1, 1, { type: "text", text: history, cache_control: { type: "ephemeral" } }, { ...last, text: last.text.slice(history.length + 2) });
  return payload;
}

/**
 * Sends one review or plan request and answers the model's reply. The prompt is fitted to the model's window as before (`fitPrompt`),
 * and `options.reasoning` unset means reasoning off, which caps the reply at `noThinkingCap` tokens. The request starts no Anthropic
 * message thread of its own (`disableContinuation`), as it did not while it went out with the cache off.
 */
export async function sendRefine(models: Models, model: Model<Api>, request: RefineRequest, conversation: string, noThinkingCap: number, options: SimpleStreamOptions = {}): Promise<AssistantMessage> {
  const off = options.reasoning === undefined;
  const fit = fitPrompt(model, request.system, conversation, request.own, off ? noThinkingCap : model.maxTokens);
  return models.completeSimple(
    model,
    { systemPrompt: request.system, messages: [{ role: "user", content: [{ type: "text", text: fit.prompt }], timestamp: Date.now() }] },
    { ...options, maxTokens: off ? Math.min(fit.maxTokens, noThinkingCap) : fit.maxTokens, disableContinuation: true, onPayload: payload => refineBreakpoints(payload, request) },
  );
}
