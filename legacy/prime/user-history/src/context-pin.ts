import { createHash } from "node:crypto";
import type { SessionEntry } from "prime-agent";
import { skillsUpdate, textUpdate } from "../../../../packages/pi-host/src/durable/section-updates.ts";
import { anchorOf } from "./correction-delivery.ts";

/**
 * A Prime chat or job keeps the Project Context (the AGENTS.md and CLAUDE.md files) and the skills list its system prompt began with, and
 * gets each later change of those files as a short message that holds only the changed lines or skill entries.
 *
 * Prime builds the system prompt from the files on disk whenever it builds a session's runtime again: at a reload, which the chat server
 * sends every chat and job at each release of the chat (chats.ts `refreshExtension`, `refreshJob`), and when a worker starts again after an
 * idle eviction or a Prime update (prime-agent agent-session.ts `reload` and `_rebuildSystemPrompt`). The system prompt comes before every
 * message, so one new line in ~/.prime/agent/AGENTS.md made the next call write the session's whole prompt to the cache again. From 11-16 to
 * 11-30 on us-metal02, 404 calls under an hour after the one before, on the same model and account, read about 1.4k tokens from cache where
 * the call before held a whole prompt, while a context file had changed since the session's prompt was built: 110.8M cache write tokens,
 * $886 (~/work/p467-harness-vp/resends-prime/REPORT.md). pi-host does the same for its threads in section-updates.ts, whose diff this uses.
 *
 * A context is the part of a session after its last compaction. Its first call stores the two parts as a pin. Each later call puts the
 * pinned parts back into the provider payload, and when the files differ from the pin, one update after the newest message holds what
 * changed against the pin, so a second change resends the first beside it. An update as long as the part itself, or a file that left the
 * Project Context, stores a new pin instead, and that call writes the prompt again as before. A compaction starts from the files.
 */
export const CONTEXT_PIN = "chat_context_pin";

/** The two parts of a system prompt that follow files; "" for a part the prompt lacks. */
export interface PromptFiles { context: string; skills: string }
/** A pin holds the parts; an update holds the message it placed and a hash of the parts it reflects. */
type PinData =
  | ({ kind: "pin"; after: string | null } & PromptFiles)
  | { kind: "update"; after: string | null; text: string; state: string };

const CONTEXT_HEAD = "\n\n# Project Context\n\nProject-specific instructions and guidelines:\n\n";
const SKILLS_HEAD = "\n\nThe following skills provide specialized instructions for specific tasks.\n";
const SKILLS_TAIL = "\n</available_skills>";
const CONTEXT_SHAPE = { name: "Project Context", file: /^## (\/.+)$/ };

type Span = readonly [number, number] | null;
/** Where Prime's `buildSystemPrompt` put the Project Context and the skills list: the context runs to the skills list or the end. */
function spans(system: string): { context: Span; skills: Span } {
  const skillsAt = system.indexOf(SKILLS_HEAD);
  const skillsEnd = skillsAt < 0 ? -1 : system.indexOf(SKILLS_TAIL, skillsAt);
  const skills: Span = skillsEnd < 0 ? null : [skillsAt, skillsEnd + SKILLS_TAIL.length];
  const contextAt = system.indexOf(CONTEXT_HEAD);
  const context: Span = contextAt < 0 ? null : [contextAt, skills && skills[0] > contextAt ? skills[0] : system.length];
  return { context, skills };
}
const part = (system: string, span: Span): string => span ? system.slice(span[0], span[1]) : "";

export function promptFiles(system: string): PromptFiles {
  const { context, skills } = spans(system);
  return { context: part(system, context), skills: part(system, skills) };
}

const stateOf = (files: PromptFiles): string => createHash("sha256").update(files.context).update("\0").update(files.skills).digest("hex");

function pinData(entry: SessionEntry): PinData | null {
  if (entry.type !== "custom" || entry.customType !== CONTEXT_PIN || typeof entry.data !== "object" || entry.data === null) return null;
  const data = entry.data as Partial<Record<string, unknown>>;
  if (data.kind === "pin" && typeof data.context === "string" && typeof data.skills === "string") return data as PinData;
  if (data.kind === "update" && typeof data.text === "string" && typeof data.state === "string") return data as PinData;
  return null;
}
/** The pin entries of the current context, the part of the branch after its last compaction. */
const contextPins = (branch: readonly SessionEntry[]): PinData[] =>
  branch.slice(branch.findLastIndex(entry => entry.type === "compaction") + 1).flatMap(entry => { const data = pinData(entry); return data ? [data] : []; });

/** The update message for `files` against the pin, or null when the pin has to go: a file left, a part came or went, or the update is as long. */
function updateText(pin: PromptFiles, files: PromptFiles): string | null {
  if (!pin.context !== !files.context || !pin.skills !== !files.skills) return null;
  const context = pin.context === files.context ? "" : textUpdate("context", CONTEXT_SHAPE, pin.context, files.context);
  if (context === undefined || (context && context.length >= files.context.length)) return null;
  const skills = pin.skills === files.skills ? "" : skillsUpdate("skills", "skills list", pin.skills, files.skills);
  if (skills && skills.length >= files.skills.length) return null;
  return [context, skills].filter(Boolean).join("\n\n") ||
    "[context update] The Project Context and skills list of your prompt hold again as first sent, and the update before this one no longer applies.";
}

/**
 * Runs before each model call of a chat or job: stores a pin at a context's first call and an update when the files changed, and returns the
 * updates since the newest pin, each to go right after the message its `after` names (`deliverCorrections` places them).
 */
export function followFiles(input: { branch: readonly SessionEntry[]; system: string; append: (data: PinData) => void }): { text: string; after: string | null }[] {
  const files = promptFiles(input.system);
  if (!files.context && !files.skills) return [];
  const pins = contextPins(input.branch);
  const at = pins.findLastIndex(data => data.kind === "pin");
  const pin = at < 0 ? undefined : pins[at] as Extract<PinData, { kind: "pin" }>;
  const since = pins.slice(at + 1) as Extract<PinData, { kind: "update" }>[];
  const state = stateOf(files);
  const shown = since.at(-1)?.state ?? (pin ? stateOf(pin) : undefined);
  if (state !== shown) {
    const after = anchorOf(input.branch);
    const text = pin ? updateText(pin, files) : null;
    if (text === null) {
      input.append({ kind: "pin", after, ...files });
      return [];
    }
    const update = { kind: "update" as const, after, text, state };
    input.append(update);
    since.push(update);
  }
  return since.map(({ text, after }) => ({ text, after }));
}

/** `system` with the pinned parts in place of the ones it holds, or undefined when nothing changes or a part has no place to go. */
export function pinnedText(system: string, pin: PromptFiles): string | undefined {
  const { context, skills } = spans(system);
  if (!context && !skills) return undefined;
  if (!context !== !pin.context || !skills !== !pin.skills) return undefined;
  const swaps = [[context, pin.context], [skills, pin.skills]].filter((swap): swap is [readonly [number, number], string] => swap[0] !== null)
    .sort((a, b) => b[0][0] - a[0][0]);
  let text = system;
  for (const [[start, end], held] of swaps) text = text.slice(0, start) + held + text.slice(end);
  return text === system ? undefined : text;
}

/** The provider payload with the context's pin in its system text: Anthropic's `system` (a string or text blocks) or OpenAI's `instructions`. */
export function withPinnedFiles(payload: unknown, branch: readonly SessionEntry[]): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  const pin = contextPins(branch).findLast(data => data.kind === "pin") as Extract<PinData, { kind: "pin" }> | undefined;
  if (!pin) return undefined;
  const body = payload as Record<string, unknown>;
  for (const key of ["system", "instructions"] as const) {
    const value = body[key];
    if (typeof value === "string") {
      const text = pinnedText(value, pin);
      if (text !== undefined) return { ...body, [key]: text };
    }
    if (Array.isArray(value)) {
      let changed = false;
      const blocks = value.map(block => {
        const text = typeof (block as { text?: unknown } | null)?.text === "string" ? pinnedText((block as { text: string }).text, pin) : undefined;
        if (text === undefined) return block;
        changed = true;
        return { ...(block as object), text };
      });
      if (changed) return { ...body, [key]: blocks };
    }
  }
  return undefined;
}
