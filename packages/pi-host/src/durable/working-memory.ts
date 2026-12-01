/**
 * An agent's working memory (apps/chat/docs/agent-model.md, "Working memory"): `working-memory.md` in the agent's folder, next to
 * `brief.md`, says what the agent knows now across its rooms. The agent's work thread rewrites it after each of its turns, as its role text
 * says (`workInstructions`), and the root of the work thread and of each comm thread reads it in full. A job, a root job or a
 * conversation inside any thread, reads where the file is and opens it when its task needs it (`reads`).
 *
 * It is the `working` section. pi-durable writes a changed section as a new `pi.system` entry at the end of the context, so a rewrite
 * reaches each comm thread at its next request as that one section, and the cached prefix before it holds. The work thread, which wrote
 * the rewrite, and a job keep the text their context began with (`followsRewrites`).
 * The extension installs last, so the section comes after the other extensions' sections and before pi-durable's `instructions`.
 */
import { readFileSync, statSync } from "node:fs";
import { defineExtension, ROOT_CONVERSATION_ID, section, type Extension } from "@earendil-works/pi-durable";
import { agentName, threadAgent, workingMemoryPath, type AgentRef } from "./agent-profile.ts";
import { freshContext } from "./section-updates.ts";

export { workingMemoryPath };

export interface WorkingFile { path: string; text: string; modifiedAt: number }

const files = new Map<string, { stamp: string; file: WorkingFile | undefined }>();

/** The file's text, or undefined when it is missing, unreadable or blank; read again only when the file changed. */
export function readWorkingMemory(ref: Pick<AgentRef, "dir">): WorkingFile | undefined {
  const path = workingMemoryPath(ref);
  const stat = statSync(path, { throwIfNoEntry: false });
  const stamp = stat?.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : "none";
  const kept = files.get(path);
  if (kept?.stamp === stamp) return kept.file;
  let text = "";
  try {
    text = stamp === "none" ? "" : readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  const file = text.trim() && stat ? { path, text, modifiedAt: stat.mtimeMs } : undefined;
  files.set(path, { stamp, file });
  return file;
}

const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;

/**
 * The section a thread of `agent` reads: what the file is, who writes it, and its whole text, or a line that the file is not written yet.
 * A missing file still gets the section, so writing the file later changes its text and never adds a section before `instructions`, which
 * would have pi-durable send every section again.
 *
 * A job (`reader` "job") gets two sentences in place of the text: what the file is, where it is and when it was last written. The text
 * was 2,427 of the 49,523 tokens of a job's first request, and a job keeps the copy from its start, so it aged for the job's whole run.
 * Of 2,172 jobs with a working memory in the 14 days to 11-29, 22 named it as the source of a fact and 6 of those had to correct a
 * stale one, 82 wrote a sha, message id or path that only it held before any input did, and 38 opened the file themselves
 * (~/work/fable-injected-prompt/round2/row3-working-memory-in-job.md).
 */
export function workingMemoryText(agent: string, path: string, file: WorkingFile | undefined, reader: "writer" | "comm" | "job" = "comm"): string {
  if (!file) return `# Working memory\n\nAgent ${agent} has no working memory yet. Its work thread writes it to ${path} after its turns.`;
  if (reader === "job") {
    return "# Working memory\n\n" +
      `Agent ${agent}'s working memory is the file ${file.path}: what the agent works on now across its rooms, what it waits on and the owner's latest asks, rewritten by its work thread after each of its turns and last written ${minute(file.modifiedAt)} when this context began. ` +
      "Its text is not in this prompt. Open the file when your task needs the agent's current state, and check a fact from it before you act on it, because it may be stale.";
  }
  return [
    "# Working memory",
    "",
    `Agent ${agent}'s working memory, ${file.path}, last written ${minute(file.modifiedAt)}. It says what the agent knows now across its rooms. ` +
      (reader === "writer"
        ? "You alone write it. This is its text as this context began: a rewrite you make reaches the file and your comm threads, and this copy stays as it is until your next context. "
        : "Its work thread rewrites it after each of its turns, and no other thread writes it, so send the work thread what changed instead. ") +
      "Step status lives on the board.",
    "",
    "<working_memory>",
    file.text.trimEnd(),
    "</working_memory>",
  ].join("\n");
}

/**
 * How a conversation reads the file: the root of the agent's work thread is the one conversation that writes it, the root of a comm
 * thread reads it in full, and every other conversation is a job, which reads its path.
 */
const reads = (ref: AgentRef, conversation: number): "writer" | "comm" | "job" =>
  conversation !== ROOT_CONVERSATION_ID || ref.role === "job" ? "job" : ref.role === "work" ? "writer" : "comm";

/** The `working` section of one conversation of a thread of `ref`'s agent, from the file as it is now. apps/chat's Prompt tab shows it too. */
export const workingSection = (ref: AgentRef, conversation: number): string =>
  workingMemoryText(agentName(ref), workingMemoryPath(ref), readWorkingMemory(ref), reads(ref, conversation));

/**
 * Whether a conversation gets each rewrite: only the root of a comm thread, which answers what the agent works on from it. Every other
 * conversation keeps the text its context began with and reads the file again at its next context, after a compaction.
 * - The work thread's root wrote the rewrite, so the copy told it nothing: in 14 days to 11-29 the 18 work threads got 1,153 copies of
 *   their own file, 2.1M tokens, and fable auditor's got 37 in 24 h, 8 of them in 10 minutes (~/work/p467-prompt-slop/fleet/resends.json
 *   `working_resends`, ~/work/fable-injected-prompt/b.md).
 * - A job, a root job or a conversation inside any thread, as Prime pins a job's digest. On 11-23, in the first 28 min after the install,
 *   one job of agent factory got 9 copies, 28 KB, while its work thread rewrote the file after each turn
 *   (~/work/working-memory/measure-2150.json).
 */
const followsRewrites = (ref: AgentRef, conversation: number): boolean => conversation === ROOT_CONVERSATION_ID && ref.role === "comm";

/** The extension with the `working` section, for a thread whose root conversation names an agent. */
export function workingMemory(): Extension {
  return defineExtension({
    name: "working-memory",
    sections: [section("working", async (input, context) => {
      const ref = await threadAgent(input.read, context);
      if (!ref) return undefined;
      if (input.shown.working !== undefined && !freshContext(input.shown) && !followsRewrites(ref, input.conversationId)) return input.shown.working;
      return workingSection(ref, input.conversationId);
    }, { tag: false })],
  });
}
