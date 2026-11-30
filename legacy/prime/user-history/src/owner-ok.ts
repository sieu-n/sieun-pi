import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type ChatService, remoteChatService, serviceCall } from "./chat-host.ts";
import { approvedTodo } from "./shared/chat-board.ts";
import type { OwnerTodo } from "./shared/types.ts";

/**
 * The owner's ok for one outside send (an email or a vendor ticket reply, c37): `<chat id>/<todo id>` names a For you todo on that chat's
 * board that is checked off and answered by the owner with its first choice or another go. The send guards (global-rules, aside-browser) ask this,
 * and pass the send's target (the page URL, the URLs in a command) as the second argument, so an answer that splits a two-item todo approves only
 * the item it says yes to (`approvedTodo`).
 *
 * The board is the live one: the chat service's on the chat host of hosts.json when that is another box, as the board skill reads it. The
 * local file is read only on the chat host, or when the chat host cannot be reached. On 10-18 the Mac's copy had stopped at 08:01Z since the
 * chat moved to us-metal02, so a Mac job's OWNER_OK for slack green guy's t26 ("Go: fix the links", 08:44Z) was refused with "no todo t26".
 * `source` says which board answered.
 */
export type OwnerOk = { ok: true; todo: OwnerTodo; source: string } | { ok: false; reason: string; source?: string };

/** AGENT_CHAT_DATA_DIR, else browser-chat in Prime's agent dir or, for an upstream Pi session, Pi's (PI_CODING_AGENT_DIR). */
export const chatDataDir = (): string => process.env.AGENT_CHAT_DATA_DIR ||
  join(process.env.PRIME_AGENT_CODING_AGENT_DIR || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".prime", "agent"), "browser-chat");

/**
 * How long the chat host may take to answer before the local file answers instead. The send guard runs this script with a 15 s limit
 * (send-guard.ts ownerOkTodo), so the read gives up before that and the fallback still runs.
 */
const SERVICE_WAIT_MS = 10_000;

type Todos = { todos: OwnerTodo[]; source: string } | { reason: string; source?: string };

/**
 * The apps/chat server a pi-host durable thread's board lives on (PI_HOST_CHAT_URL, else 127.0.0.1:5184), read at
 * `api/threads/<thread>/board` when neither the chat host nor the local file has the board. On 11-30 devops guy's t24 was answered there, and
 * OWNER_OK=76b58e4d-.../t24 was refused with "has no readable board in .../browser-chat-pi/boards".
 */
export const piHostChatUrl = (): string => (process.env.PI_HOST_CHAT_URL || "http://127.0.0.1:5184").replace(/\/+$/, "");

/** Within the send guard's 15 s limit after SERVICE_WAIT_MS; a box with no apps/chat refuses the connection at once. */
const PI_HOST_WAIT_MS = 3_000;

/** The todos of a pi-host thread's or agent's board (`chat` is the agent's work thread id or its `ag_` id), or why apps/chat gave none. */
async function piHostTodos(chat: string, piChat: string): Promise<{ todos: OwnerTodo[]; source: string } | { reason: string }> {
  try {
    const response = await fetch(`${piChat}/api/threads/${encodeURIComponent(chat)}/board`, { signal: AbortSignal.timeout(PI_HOST_WAIT_MS) });
    if (!response.ok) return { reason: `${piChat} answered ${response.status} for the board of thread ${chat}` };
    const board = ((await response.json()) as { board?: { todos?: OwnerTodo[] } | null }).board;
    return board ? { todos: board.todos ?? [], source: `the pi-host thread board on ${piChat}` } : { reason: `${piChat} has no board for a thread or agent ${chat}` };
  } catch (error) {
    return { reason: `the pi-host thread board on ${piChat} could not be reached (${error instanceof Error ? error.message : String(error)})` };
  }
}

/** The Prime chat's board when it has one, else the pi-host thread's; with neither, the reason names both reads. */
async function liveTodos(chat: string, dataDir: string, remote: () => Promise<ChatService | null>, piChat: string | null): Promise<Todos> {
  const read = await chatTodos(chat, dataDir, remote);
  if (!("reason" in read) || !piChat) return read;
  const pi = await piHostTodos(chat, piChat);
  return "reason" in pi ? { ...read, reason: `${read.reason.replace(/\.$/, "")}, and ${pi.reason}.` } : pi;
}

async function chatTodos(chat: string, dataDir: string, remote: () => Promise<ChatService | null>): Promise<Todos> {
  let fallback = "";
  try {
    const service = await remote();
    if (service) {
      const board = await serviceCall<{ todos?: OwnerTodo[] }>(service, `api/agent/board?chat=${encodeURIComponent(chat)}`, undefined, AbortSignal.timeout(SERVICE_WAIT_MS));
      const source = `the chat host ${service.origin}`;
      return board ? { todos: board.todos ?? [], source } : { reason: `Chat ${chat} has no board on ${source}.`, source };
    }
  } catch (error) {
    fallback = `, because the chat host could not be reached (${error instanceof Error ? error.message : String(error)})`;
  }
  const file = join(dataDir, "boards", `${chat}.json`);
  const source = `the local file ${file}${fallback}`;
  try {
    return { todos: (JSON.parse(readFileSync(file, "utf8")) as { todos?: OwnerTodo[] }).todos ?? [], source };
  } catch {
    return { reason: `Chat ${chat} has no readable board in ${join(dataDir, "boards")}${fallback}.`, source };
  }
}

export async function ownerOk(token: string, target = "", dataDir: string = chatDataDir(), remote: () => Promise<ChatService | null> = () => remoteChatService(), piChat: string | null = piHostChatUrl()): Promise<OwnerOk> {
  const parts = token.trim().match(/^([\w-]+)\/([\w-]+)$/);
  if (!parts) return { ok: false, reason: `"${token}" is not <chat id>/<todo id>.` };
  const [, chat, id] = parts;
  const read = await liveTodos(chat!, dataDir, remote, piChat);
  if ("reason" in read) return { ok: false, ...read };
  const { todos, source } = read;
  const refuse = (reason: string): OwnerOk => ({ ok: false, reason: `${reason} (read from ${source})`, source });
  const todo = todos.find(entry => entry.id === id);
  if (!todo) return refuse(`Chat ${chat} has no todo ${id}.`);
  if (todo.answeredBy !== "owner" || !todo.reply?.trim()) return refuse(`The owner has not answered todo ${id} yet.`);
  if (!todo.done) return refuse(`Todo ${id} is not checked off.`);
  if (!approvedTodo(todo, target)) return refuse(`The owner's answer on todo ${id} ("${todo.reply}") is not a go${target ? ` for ${target}` : ""}.`);
  return { ok: true, todo, source };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  const result = await ownerOk(process.argv[2] ?? "", process.argv[3] ?? "");
  if (result.source) process.stderr.write(`owner-ok: read ${process.argv[2]} from ${result.source}\n`);
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.ok ? 0 : 1;
}
