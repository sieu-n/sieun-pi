import { createHash } from "node:crypto";

/**
 * A prompt whose earlier messages differ from the previous request of the same session. Anthropic reads the cache only up to the first changed
 * block, and Prime's breakpoints sit on the system prompt and the newest messages, so one changed old message makes the call read the system
 * prompt alone and write the whole history again. From 11-28 to 12-01 21 Prime calls broke this way inside the TTL with no compaction, their
 * reads stopping at 18k to 43k tokens: 4.7M cache write tokens, about 1.2M a day (prod ai_usage.model_calls, ~/work/cache-mid-history-1202/).
 * Prime keeps only each session's last request (src/prompt-capture.ts), so the changed message was gone before anyone read it.
 */
export type PromptBreak = {
  at: string; sessionId: string; model: string; gapMs: number;
  /** Message counts of the previous and this request, and the index of the first message that differs. */
  previous: number; next: number; index: number;
  systemChanged: boolean; toolsChanged: boolean;
  /** The message at `index` in each request, and the one before it, as role, block types, length and the start of its text. */
  was: MessageNote[]; now: MessageNote[];
};
export type MessageNote = { index: number; role: string; blocks: string; chars: number; text: string };

/** One JSON line per break, under `<agent dir>/logs/`. */
export const PROMPT_BREAKS_LOG = "prompt-breaks.jsonl";

type Body = { model?: unknown; system?: unknown; tools?: unknown; messages?: unknown };
export type PromptShape = { at: number; model: string; system: string; tools: string; messages: readonly unknown[]; hashes: readonly string[] };

const withoutBreakpoints = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutBreakpoints);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, inner]) => [key, withoutBreakpoints(inner)]));
};
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(withoutBreakpoints(value)) ?? "").digest("hex").slice(0, 16);

/** The parts of an Anthropic payload that decide its cache prefix, with the breakpoints left out; null for a payload with no message list. */
export function promptShape(payload: unknown, at: number): PromptShape | null {
  if (typeof payload !== "object" || payload === null) return null;
  const body = payload as Body;
  if (!Array.isArray(body.messages)) return null;
  return { at, model: typeof body.model === "string" ? body.model : "", system: hash(body.system), tools: hash(body.tools), messages: body.messages,
    hashes: body.messages.map(hash) };
}

function note(messages: readonly unknown[], index: number): MessageNote | null {
  const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
  if (!message) return null;
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];
  const parts = content as { type?: unknown; text?: unknown; thinking?: unknown; content?: unknown }[];
  const text = parts.map(part => typeof part.text === "string" ? part.text : typeof part.thinking === "string" ? part.thinking
    : typeof part.content === "string" ? part.content : "").join(" ");
  return { index, role: String(message.role ?? ""), blocks: parts.map(part => String(part.type ?? "?")).join(","), chars: JSON.stringify(message.content ?? "").length,
    text: text.slice(0, 300) };
}

/**
 * The break between two requests of one session: null when `next` keeps every message of `previous` unchanged and in order, which is the
 * prefix the cache reads, or when the model changed, since a new model has its own cache.
 */
export function promptBreak(sessionId: string, previous: PromptShape, next: PromptShape): PromptBreak | null {
  if (previous.model !== next.model) return null;
  const shared = Math.min(previous.hashes.length, next.hashes.length);
  let index = 0;
  while (index < shared && previous.hashes[index] === next.hashes[index]) index++;
  if (index === previous.hashes.length) return null;
  const notes = (messages: readonly unknown[]) => [note(messages, index - 1), note(messages, index)].filter((item): item is MessageNote => item !== null);
  return { at: new Date(next.at).toISOString(), sessionId, model: next.model, gapMs: next.at - previous.at, previous: previous.hashes.length,
    next: next.hashes.length, index, systemChanged: previous.system !== next.system, toolsChanged: previous.tools !== next.tools,
    was: notes(previous.messages), now: notes(next.messages) };
}
