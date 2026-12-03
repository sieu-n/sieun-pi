import { createHash } from "node:crypto";
import { withoutImageData } from "./prompt-capture.ts";

/**
 * A prompt whose cached prefix differs from the previous request of the same session. Anthropic reads the cache up to the first changed block,
 * in the order tools, system, messages, so one changed old message makes a call write the rest again. From 11-28 to 12-01 21 Prime calls broke
 * this way inside the TTL with no compaction (prod ai_usage.model_calls, ~/work/cache-mid-history-1202/).
 * The first request after a reload or a worker start compares with the session's saved capture (src/prompt-capture.ts), since that is when
 * Prime rebuilds the prompt: the 4 breaks of 12-02 22:17Z to 22:29Z each came on a new worker, after an idle unload or the chat release's
 * reload, and the detector, which then held the last request only in memory, logged none of them.
 */
export type PromptBreak = {
  at: string; sessionId: string; model: string; gapMs: number;
  /** True when the previous request came from the saved capture, as on the first call after a reload or a worker start. */
  reloaded: boolean;
  /** Message counts of the previous and this request, and the index of the first message that differs (`previous` when none does). */
  previous: number; next: number; index: number;
  systemChanged: boolean; toolsChanged: boolean;
  /** The first system paragraph (split on blank lines) that differs, with its index and both texts. */
  system?: { index: number; was: string; now: string };
  /** The tools added, removed or changed by name. */
  tools?: { added: string[]; removed: string[]; changed: string[] };
  /** The message at `index` in each request, and the one before it, as role, block types, length and the start of its text. */
  was: MessageNote[]; now: MessageNote[];
};
export type MessageNote = { index: number; role: string; blocks: string; chars: number; text: string };

/** One JSON line per break, under `<agent dir>/logs/`. */
export const PROMPT_BREAKS_LOG = "prompt-breaks.jsonl";

type Body = { model?: unknown; system?: unknown; tools?: unknown; messages?: unknown };
export type PromptShape = {
  at: number; model: string; paragraphs: readonly string[]; paragraphHashes: readonly string[]; tools: ReadonlyMap<string, string>;
  messages: readonly unknown[]; hashes: readonly string[];
};

// The capture writes each image's data as a note of its length (`withoutImageData`), so both sides hash an image by that length, and a
// capture compares with a live request. A shrunk or swapped image of another length still counts as a change.
const NOTED = /^\[(\d+) characters of image data left out of the capture\]$/;
const imageless = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null, function (this: unknown, key: string, inner: unknown) {
  if (typeof inner === "string") { const noted = NOTED.exec(inner); if (noted) return `[image ${noted[1]}]`; }
  const cut = withoutImageData.call(this, key, inner);
  return cut !== inner && typeof inner === "string" ? `[image ${inner.length}]` : cut;
}));
const withoutBreakpoints = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutBreakpoints);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "cache_control").map(([key, inner]) => [key, withoutBreakpoints(inner)]));
};
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(withoutBreakpoints(imageless(value))) ?? "").digest("hex").slice(0, 16);

function systemParagraphs(system: unknown): string[] {
  const blocks = typeof system === "string" ? [system] : Array.isArray(system)
    ? system.map(block => typeof block === "string" ? block : typeof (block as { text?: unknown })?.text === "string" ? (block as { text: string }).text : JSON.stringify(block))
    : [];
  return blocks.flatMap(text => text.split(/\n\s*\n/));
}

/** The parts of an Anthropic payload that decide its cache prefix, with the breakpoints left out; null for a payload with no message list. */
export function promptShape(payload: unknown, at: number): PromptShape | null {
  if (typeof payload !== "object" || payload === null) return null;
  const body = payload as Body;
  if (!Array.isArray(body.messages)) return null;
  const paragraphs = systemParagraphs(body.system);
  const tools = new Map<string, string>((Array.isArray(body.tools) ? body.tools : []).map((tool, at) =>
    [String((tool as { name?: unknown })?.name ?? `#${at}`), hash(tool)]));
  return { at, model: typeof body.model === "string" ? body.model : "", paragraphs, paragraphHashes: paragraphs.map(hash), tools, messages: body.messages,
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

const firstDiff = (a: readonly string[], b: readonly string[]): number => {
  let index = 0;
  while (index < Math.min(a.length, b.length) && a[index] === b[index]) index++;
  return index;
};

/**
 * The break between two requests of one session: null when `next` keeps the tools, the system prompt and every message of `previous`
 * unchanged and in order, which is the prefix the cache reads, or when the model changed, since a new model has its own cache.
 */
export function promptBreak(sessionId: string, previous: PromptShape, next: PromptShape, reloaded = false): PromptBreak | null {
  if (previous.model !== next.model) return null;
  const index = firstDiff(previous.hashes, next.hashes);
  const paragraph = firstDiff(previous.paragraphHashes, next.paragraphHashes);
  const systemChanged = paragraph < previous.paragraphHashes.length || paragraph < next.paragraphHashes.length;
  const added = [...next.tools.keys()].filter(name => !previous.tools.has(name));
  const removed = [...previous.tools.keys()].filter(name => !next.tools.has(name));
  const changed = [...next.tools.keys()].filter(name => previous.tools.has(name) && previous.tools.get(name) !== next.tools.get(name));
  const order = [...previous.tools.keys()].join("\n") !== [...next.tools.keys()].join("\n");
  const toolsChanged = added.length + removed.length + changed.length > 0 || order;
  if (index === previous.hashes.length && !systemChanged && !toolsChanged) return null;
  const notes = (messages: readonly unknown[]) => [note(messages, index - 1), note(messages, index)].filter((item): item is MessageNote => item !== null);
  return { at: new Date(next.at).toISOString(), sessionId, model: next.model, gapMs: next.at - previous.at, reloaded, previous: previous.hashes.length,
    next: next.hashes.length, index, systemChanged, toolsChanged,
    ...systemChanged ? { system: { index: paragraph, was: (previous.paragraphs[paragraph] ?? "").slice(0, 300), now: (next.paragraphs[paragraph] ?? "").slice(0, 300) } } : {},
    ...toolsChanged ? { tools: { added, removed, changed } } : {},
    was: notes(previous.messages), now: notes(next.messages) };
}
