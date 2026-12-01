/**
 * The read-only history tools every conversation of a chat thread offers, a job's child conversation too: `search_history` (every session
 * transcript, `prime-chat.ts`), `read_post` (one post and its thread by id, `read-post.ts`) and `search_messages` (the owner's Cmd K search,
 * `search-messages.ts`), each with the definition the root conversation gets. A Prime chat job has `search_history`, and until 11-30 a
 * pi-host job had none of the three: its child conversation drops `prime-chat` and `room-tools` by name, so it read the past of a room
 * from chat.sqlite with file reads (owner c260; ~/work/p454-ask-definition/C.md).
 *
 * A child keeps this extension, and with it the three tools after the coding tools. In the root the same definitions replace the ones
 * `prime-chat` and `room-tools` registered, each at the place it already had, so a root's tool list keeps its bytes and order.
 * No tool here posts, edits or reacts.
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { SEARCH_HISTORY_TOOL } from "../../../pi-history/src/pi/index.ts";
import { primeChatTools, type ChatThread, type PrimeChat } from "./prime-chat.ts";
import { READ_POST_TOOL, readPostTools } from "./read-post.ts";
import { SEARCH_MESSAGES_TOOL, searchTools } from "./search-messages.ts";

export const THREAD_READS_EXTENSION = "thread-reads";
/** The tools of the extension, in the order a job's request lists them. */
export const THREAD_READ_TOOLS = [SEARCH_HISTORY_TOOL, READ_POST_TOOL, SEARCH_MESSAGES_TOOL] as const;

export function threadReads(chat: PrimeChat, thread: ChatThread): Extension {
  return defineExtension({
    name: THREAD_READS_EXTENSION,
    tools: [
      ...primeChatTools(chat, thread).filter(tool => tool.name === SEARCH_HISTORY_TOOL),
      ...readPostTools(chat.app, thread.id),
      ...searchTools(chat.app, thread.id),
    ],
  });
}
