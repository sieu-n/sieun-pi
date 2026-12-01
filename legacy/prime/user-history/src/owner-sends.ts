import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type OtherSent, SENT_WINDOW_MS, toldOwner } from "./chat-guard.ts";
import { copyPath, mirrorPath } from "./host-copy-paths.ts";
import { loadHosts } from "./hosts.ts";
import { ownerChats } from "./owner-chats.ts";
import { historyMessages, readBranchPage } from "./session-tail.ts";
import { TELL_OWNER_TOOL } from "./shared/chat-feed.ts";
import { messageText } from "./shared/turns.ts";
import type { ThreadMessage } from "./shared/types.ts";

/**
 * The decisions and blockers the owner's other chats sent him as messages in the last SENT_WINDOW_MS, which tell_owner's same-sent check reads
 * (chat-guard.ts `sameSent`). Each chat's file is the one the d11 precheck reads: this box's own session file, else this box's copy of another
 * box's file. A chat whose file does not read adds none.
 */
export async function otherSends(dataDir: string, sessionId: string, now = Date.now()): Promise<OtherSent[]> {
  const chats = (await ownerChats(dataDir)).filter(id => id !== sessionId);
  const sends = await Promise.all(chats.map(async chat => {
    const file = await chatFile(dirname(dataDir), chat).catch(() => null);
    return file ? sentAsks(chat, file, now - SENT_WINDOW_MS).catch(() => []) : [];
  }));
  return sends.flat();
}

/** The decisions and blockers a chat's session file shows sent since `since`: a tell_owner call whose result says it went out. */
export async function sentAsks(chat: string, file: string, since: number): Promise<OtherSent[]> {
  const entries = [];
  for (let from = null; ;) {
    const page = await readBranchPage(file, from, { messages: 200, bytes: 2 * 1024 * 1024 });
    if (!page) break;
    entries.unshift(...page.entries);
    if (!page.before || !page.entries.length || Date.parse(page.entries[0]!.timestamp) < since) break;
    from = page.before;
  }
  const messages = historyMessages(entries) as ThreadMessage[];
  const sent = new Set(messages.flatMap(message => message.role === "toolResult" && message.toolName === TELL_OWNER_TOOL && !message.isError
    && toldOwner(messageText(message).trim()) ? [message.toolCallId] : []));
  return messages.flatMap(message => message.role !== "assistant" || typeof message.timestamp !== "number" || message.timestamp < since ? [] :
    message.content.flatMap(part => part.type === "toolCall" && part.name === TELL_OWNER_TOOL && sent.has(part.id) && typeof part.arguments?.text === "string"
      && (part.arguments.why === "decision" || part.arguments.why === "blocker")
      ? [{ chat, text: part.arguments.text.trim(), ...(typeof part.arguments.about === "string" ? { about: part.arguments.about } : {}), at: message.timestamp as number }] : []));
}

const found = new Map<string, string>();
/**
 * A chat's session file on this box: `sessions/<id>.jsonl` under the agent dir, else this box's copy of the file another box lists for it in
 * its session list copy (host-copy-paths.ts `copyPath`, `mirrorPath`). A copy's path never changes, so it is kept once found.
 */
async function chatFile(agentDir: string, chat: string): Promise<string | null> {
  const own = join(agentDir, "sessions", `${chat}.jsonl`);
  if (await stat(own).then(() => true, () => false)) return own;
  const known = found.get(chat);
  if (known) return known;
  for (const host of (await loadHosts()).hosts) {
    const text = await readFile(copyPath(host.name), "utf8").catch(() => "");
    const line = text.split("\n").find(row => row.includes(`"sessionId":"${chat}"`));
    if (!line) continue;
    let remote: unknown;
    try { remote = (JSON.parse(line.trim().replace(/,$/, "")) as { sessionFile?: unknown }).sessionFile; } catch { continue; }
    if (typeof remote !== "string") continue;
    const copy = mirrorPath(host, remote);
    found.set(chat, copy);
    return copy;
  }
  return null;
}
