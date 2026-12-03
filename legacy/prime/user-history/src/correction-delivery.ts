import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "prime-agent";
import { correctionNumber, jobLedgerPrompt, ledgerPrompt, ledgerTop, newRulesPrompt, type Ledger } from "./chat-corrections.ts";

export const CORRECTION_CHECKPOINT = "chat_correction_checkpoint";

/** `upTo`: the highest correction number in the ledger when the checkpoint went in, so a later call sends only rules filed after it. */
type Checkpoint = { kind: "snapshot" | "update"; lines: string[]; text: string; after: string | null; upTo?: number };

const message = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
/** False for a failed or aborted reply: pi-ai drops it from every provider request. */
const sent = (value: AgentMessage): boolean => !(value.role === "assistant" && (value.stopReason === "error" || value.stopReason === "aborted"));
const visible = (entry: SessionEntry): boolean => entry.type === "message" || entry.type === "custom_message" || entry.type === "branch_summary";
const checkpoint = (entry: SessionEntry): Checkpoint | null => {
  if (entry.type !== "custom" || entry.customType !== CORRECTION_CHECKPOINT || typeof entry.data !== "object" || entry.data === null) return null;
  const data = entry.data as Partial<Checkpoint>;
  return (data.kind === "snapshot" || data.kind === "update") && Array.isArray(data.lines) && data.lines.every(line => typeof line === "string") &&
    typeof data.text === "string" && (typeof data.after === "string" || data.after === null) && (data.upTo === undefined || typeof data.upTo === "number")
    ? data as Checkpoint : null;
};
/**
 * What the session's checkpoints carried: the highest correction number, the time of the first one and the ids of the rule lines they showed.
 * A checkpoint written before `upTo` existed carried every correction filed before its entry's time.
 */
function carried(branch: readonly SessionEntry[], ledger: Ledger): { after: number; since: string; shown: Set<string> } {
  let after = 0;
  let since = "";
  const shown = new Set<string>();
  for (const entry of branch) {
    const data = checkpoint(entry);
    if (!data) continue;
    since ||= entry.timestamp;
    const at = Date.parse(entry.timestamp);
    after = Math.max(after, data.upTo ?? Math.max(0, ...ledger.corrections.filter(rule => Date.parse(rule.at) <= at).map(rule => correctionNumber(rule.id))));
    for (const line of data.lines) { const id = /^- (c\d+) /.exec(line)?.[1]; if (id) shown.add(id); }
  }
  return { after, since, shown };
}

/**
 * A session's first prompt, a job's brief, read from the whole branch so the block a compaction brings back reads it too; "" with none. A job
 * started with rlm.spawn gets its brief as an `agent_message` custom message that opens "[task from parent]", a root as its first user message.
 * Until 10-29 only a user message was read, so no spawned job got the brief lines (c48, c78, c157): the c157 clean room of 10-28 had two jobs
 * asked where tokens go and how to cut them, and neither got the c157 line.
 */
function firstPrompt(branch: readonly SessionEntry[]): string {
  const text = (content: string | readonly { type: string; text?: string }[]): string =>
    typeof content === "string" ? content : content.flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
  for (const entry of branch) {
    if (entry.type === "custom_message" && entry.customType === "agent_message") {
      const task = text(entry.content);
      if (task.startsWith("[task from parent]")) return task;
    }
    if (entry.type === "message" && entry.message.role === "user") return text(entry.message.content);
  }
  return "";
}

/** A message's role, time and tool call id, the same in the branch and in the context Prime builds from it. */
const messageKey = (value: AgentMessage): string =>
  `${value.role}@${value.timestamp}@${(value as { toolCallId?: unknown }).toolCallId ?? ""}`;

/** The id a message placed now goes after: the newest message the context holds (a failed reply it leaves out), or its compaction when it has none yet. */
export function anchorOf(branch: readonly SessionEntry[]): string | null {
  const compact = branch.findLastIndex(entry => entry.type === "compaction");
  return branch.slice(compact + 1).findLast(entry => visible(entry) && (entry.type !== "message" || sent(entry.message)))?.id ??
    (compact >= 0 ? branch[compact]!.id : null);
}

export function deliverCorrections(input: {
  messages: AgentMessage[];
  branch: SessionEntry[];
  ledger: Ledger | null;
  job: boolean;
  /** The correction ids the chat brief holds (BRIEF_CORRECTIONS): ledgerPrompt leaves those out of a chat's block unless the rule is reopened. */
  brief: ReadonlySet<string>;
  append: (data: Checkpoint) => void;
  /**
   * Which harness put the digests in context. `prime` (the default): Prime's buildSessionContext rule, the newest digest and its stacked
   * updates, cut at a compaction that carries `harnessDigest`. `pi-harness`: every harness_digest message in the live context, since
   * pi-harness drops none and sends a full digest again as a message after a compaction; its context hook removes refinement_outcome
   * messages, so those count only while the messages still hold them.
   */
  digests?: "prime" | "pi-harness";
  /** Other messages placed the same way, after the corrections at the same anchor, such as the context-file updates of `context-pin.ts`. */
  extra?: readonly { text: string; after: string | null }[];
}): AgentMessage[] {
  const { branch, ledger, job, append } = input;
  const compact = branch.findLastIndex(entry => entry.type === "compaction");
  const active = branch.slice(compact + 1);
  const checkpoints = active.flatMap(entry => { const data = checkpoint(entry); return data ? [data] : []; });
  const previous = checkpoints.at(-1);
  // The block goes in once per context: at the first call, and again after a compaction. A rule filed later goes in once as a short "update"
  // after the newest message of the call that first sees it, and it stays there, so the block and the cached prefix never change. On 10-15
  // the update resent every changed line, 195 times in a day; it now names only rules filed after the session's last checkpoint and reopened
  // rules reopened since the first one that no checkpoint showed. On 11-29 a thread went over an hour without c257 to c260, because no later rule reached a running session.
  const after = anchorOf(branch);
  const current = previous ? null : job ? jobLedgerPrompt(ledger, firstPrompt(branch)) : ledger && ledgerPrompt(ledger, input.brief);
  const held = previous && ledger ? carried(branch, ledger) : null;
  const update = held && ledger ? newRulesPrompt(ledger, held, job ? new Set() : input.brief) : null;
  const text = current !== null && (ledger !== null || job) ? current : update;
  if (text !== null) {
    const data: Checkpoint = { kind: previous ? "update" : "snapshot", lines: text.split("\n"), text, after, ...(ledger ? { upTo: ledgerTop(ledger) } : {}) };
    append(data);
    checkpoints.push(data);
  }
  const placed = [...checkpoints, ...input.extra ?? []];
  if (!placed.length) return input.messages;
  const live = compact < 0 ? branch : (() => {
    const compaction = branch[compact]!;
    if (compaction.type !== "compaction") return active;
    const kept = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
    return [compaction, ...(kept < 0 ? [] : branch.slice(kept, compact)), ...active];
  })();
  // The digests Prime sends, as its buildSessionContext picks them: the newest and every "[harness-digest update]" it stacked on, back to the
  // first one that replaced its predecessors, and none before a compaction that folded them. Counting only the newest put the block one
  // message later at each stacked update past the second, and on 10-21 under s3int.1-test those calls rewrote the whole cached prefix.
  const piHarness = input.digests === "pi-harness";
  const compactedDigest = !piHarness && compact >= 0 && branch[compact]?.type === "compaction" && branch[compact].harnessDigest !== undefined;
  const keptDigests = new Set<string>();
  if (piHarness) for (const entry of live) if (entry.type === "custom_message" && entry.customType === "harness_digest") keptDigests.add(entry.id);
  for (let index = piHarness ? -1 : branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type !== "custom_message" || entry.customType !== "harness_digest") continue;
    if (compactedDigest && index < compact) break;
    keptDigests.add(entry.id);
    if ((entry.details as { stacked?: unknown } | undefined)?.stacked !== true) break;
  }
  // Counted back from the newest message, skipping failed replies: Prime keeps a retried call's failed reply in the session but not in the
  // context, so counting from the start put the checkpoint at the end, where it moved on every call and rewrote the prompt cache.
  const outcomesShown = input.messages.some(value => value.role === "custom" && (value as { customType?: string }).customType === "refinement_outcome");
  const counted = live.filter(entry => !(entry.type === "custom_message" && entry.customType === "harness_digest" && !keptDigests.has(entry.id)) &&
    !(piHarness && !outcomesShown && entry.type === "custom_message" && entry.customType === "refinement_outcome") &&
    (entry.type === "compaction" || visible(entry)) && (entry.type !== "message" || sent(entry.message))).map(entry => entry.id);
  // Prime writes a message to the session file in a queue that runs behind the agent loop, so a call can carry its newest tool results and
  // reply before the branch has them. Counting from the end then put the block one or more messages too late, and the next call put it back:
  // from 12-02 01:40Z to 12-03 03:30Z wiki dream 01a2343a rewrote its cache 94 times this way, 8.52M tokens (logs/prompt-breaks.jsonl). The
  // count starts at the context's copy of the branch's newest message instead, found by its role, time and tool call id.
  // A custom message gets a new time when Prime saves it, so the count starts at the newest saved user, assistant or tool result message
  // and steps over the messages the branch holds after it.
  const newest = live.findLast(entry => entry.type === "message" && counted.includes(entry.id));
  const newestKey = newest?.type === "message" ? messageKey(newest.message) : null;
  const saved = newestKey === null ? -1 : input.messages.findLastIndex(value => messageKey(value) === newestKey);
  let end = input.messages.length;
  if (saved >= 0) {
    end = saved + 1;
    for (let left = counted.length - 1 - counted.indexOf(newest!.id); end < input.messages.length && left > 0; end++) if (sent(input.messages[end]!)) left--;
    while (end < input.messages.length && !sent(input.messages[end]!)) end++;
  }
  // A message placed after an entry the context leaves out, such as a failed reply of a credential wait or a digest a newer one replaced, goes
  // after the newest counted entry before it. Counting it as missing put it at the start of the context: on 12-03 at 01:21Z a [context update]
  // anchored on a failed reply went in before 5180 port metal's harness digest, and the call read only the system prompt.
  const order = new Map(counted.map((id, index) => [id, index]));
  const countedIndex = (after: string | null): number => {
    if (!after) return -1;
    const found = order.get(after);
    if (found !== undefined) return found;
    for (let index = branch.findIndex(entry => entry.id === after); index >= 0; index--) {
      const earlier = order.get(branch[index]!.id);
      if (earlier !== undefined) return earlier;
    }
    return -1;
  };
  const at = (after: string | null) => {
    let index = end;
    for (let left = counted.length - 1 - countedIndex(after); index > 0 && left > 0; index--) if (sent(input.messages[index - 1]!)) left--;
    return index;
  };
  const messages = [...input.messages];
  const spots = placed.map((data, order) => ({ index: at(data.after), order, text: data.text }));
  for (const spot of spots.sort((a, b) => b.index - a.index || b.order - a.order)) messages.splice(spot.index, 0, message(spot.text));
  return messages;
}
