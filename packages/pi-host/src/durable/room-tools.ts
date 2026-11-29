/**
 * Tools an agent uses on the posts of its rooms, through apps/chat's HTTP API (`chat-app.ts`). One extension, `room-tools`, which a thread's
 * root conversation runs when the host loaded Prime's chat extension; a job's child conversation drops it by name (`RoomToolsName`), as it
 * drops the chat's own tools.
 *
 * `set_emoji` puts the agent's reaction on a post or takes it off, as Slack's `reactions.add` and `reactions.remove` do. The comm role text
 * asks the agent to mark the post it works on with 👀, keep it on until that work ends (the result or the checklist's last edit), add no
 * ✅ to a post it replied to, and react the way people do in Slack (`agent-profile.ts` workSteps); no code here treats an emoji specially,
 * as the owner asked on 11-03 (contract: /home/sieun/work/slack-reactions/contract.md).
 *
 * `set_room_member` (`room-members.ts`) adds an agent to a channel or Solo room or removes it.
 *
 * `edit_message` replaces the text of one of the agent's own posts, as Slack's `chat.update` does, through apps/chat's edit of the owner's
 * posts (app.ts `rewrite`): the room shows it with (edited) at once and no new post. An agent fills in results and the answer on its own
 * post instead of a new post per step (owner p106, c207), and never edits in a status of its jobs or plans (c234).
 * An edit that runs long by tell_owner's check or holds a table is held once with a note by apps/chat, which runs `editHold` on every agent
 * edit, and the same text sent again goes out (c98).
 * An edit with hand-over words is refused and one with progress words is held once (comm-guard.ts `relayEdit`).
 * An edit that embeds a screenshot file nobody above its builder opened is held once (shots-opened.ts `shotHold`, c118).
 *
 * `list_for_me_messages` and `mark_message` (`for-me.ts`) read the agent's For list and mark its items, and `save_message`, `remind_me` and
 * `list_saved_messages` (`later.ts`) keep its Later list, `read_post` (`read-post.ts`) reads one post and its thread by id, and
 * `search_messages` (`search-messages.ts`) runs the owner's Cmd K search with his filters. Every tool that names a post takes later.ts's `MESSAGE_ID`.
 */
import { Type } from "typebox";
import { defineExtension, defineTool, ROOT_CONVERSATION_ID, type Extension } from "@earendil-works/pi-durable";
import type { ChatApp } from "./chat-app.ts";
import { threadAgent } from "./agent-profile.ts";
import { crammedEdit, relayEdit } from "./comm-guard.ts";
import { closingControl, forMeTools } from "./for-me.ts";
import { laterTools, MESSAGE_ID } from "./later.ts";
import { readPostTools } from "./read-post.ts";
import { CAP_LINE } from "./room-post.ts";
import { searchTools } from "./search-messages.ts";
import { roomMemberTools } from "./room-members.ts";
import { shotHold } from "./shots-opened.ts";

export const ROOM_TOOLS_EXTENSION = "room-tools";
export const SET_EMOJI_TOOL = "set_emoji";
export const EDIT_MESSAGE_TOOL = "edit_message";

/** Only the name, so a child conversation drops the extension without the thread it was made for. */
export const RoomToolsName: Extension = defineExtension({ name: ROOM_TOOLS_EXTENSION });

export const SET_EMOJI_DESCRIPTION =
  "Add your emoji reaction to a message, or remove it. Adding a reaction that is already there, or removing one that is not, changes nothing. " +
  "The result names the post and lists its reactions now. To change the same reaction on several posts, such as taking 👀 off each post " +
  "you answered, pass them all in message_ids in one call.";

export const EDIT_MESSAGE_DESCRIPTION =
  "Replace the text of one of your own posts, as Slack's edit does. The post keeps its place, its thread and its reactions, and the room shows " +
  "it with (edited) at once, with no new post and no notification. Use it to correct or complete a post instead of posting again, such as " +
  "filling in each result on a list of findings he asked for, so the last edit carries the answer. An edit adds results and the answer, " +
  "never a status of jobs or plans. You can edit only your own posts. The result names the post, such as p14, so a later edit can use that id. " +
  "If the post's thread got new posts since you last read it, the edit is held once and returns them; read them, then edit again. " + CAP_LINE;

export interface EditMessageArgs { message_id: string; text: string }

export interface SetEmojiArgs { message_id: string; emoji: string; on: boolean }

const text = (value: string) => [{ type: "text" as const, text: value }];

/** Whether a set_emoji call names 👀, by its Slack name or the emoji itself. */
const isEyes = (emoji: string): boolean => ["eyes", ":eyes:", "👀"].includes(emoji.trim());

/** The room tools of one thread, which call apps/chat as that thread. */
export function roomTools(app: ChatApp, thread: string): Extension {
  const heldCrammed = new Set<string>();
  const heldRelays = new Set<string>();
  const heldShots = new Set<string>();
  return defineExtension({
    name: ROOM_TOOLS_EXTENSION,
    tools: [
      defineTool({
        name: SET_EMOJI_TOOL,
        description: SET_EMOJI_DESCRIPTION,
        parameters: Type.Object({
          message_id: Type.Optional(MESSAGE_ID),
          message_ids: Type.Optional(Type.Array(MESSAGE_ID, {
            description: "Several messages to put the same reaction on or take it off in one call, such as every post you answered this turn, each id as message_id takes it.",
          })),
          emoji: Type.String({ description: "The emoji's Slack name, such as eyes, +1 or pray, or the emoji itself." }),
          on: Type.Boolean({ description: "true adds your reaction, false removes it." }),
        }),
        // Both directions are idempotent on the server, so a rerun after a crash leaves the same reactions.
        replay: "safe",
        execute: async (args, api, context) => {
          // A job made before its conversation dropped this extension still lists it, so the call refuses there.
          if (api.conversationId !== ROOT_CONVERSATION_ID) return { output: text("set_emoji works only in your agent's own thread, not in a job."), isError: true };
          const ids = [...(args.message_id ? [args.message_id] : []), ...(args.message_ids ?? [])];
          if (!ids.length) return { output: text("Pass message_id for one message or message_ids for several."), isError: true };
          // One request per post: in the 7 days to 11-25 taking 👀 off cost 640 set_emoji calls, one per handled post (c245 scan).
          const lines: string[] = [];
          let failed = 0;
          for (const id of ids) {
            try {
              lines.push((await app.react(thread, { message: id, emoji: args.emoji, on: args.on }, context.abortSignal)).text);
            } catch (error) {
              if (context.abortSignal?.aborted) throw error;
              failed += 1;
              const said = error instanceof Error ? error.message : String(error);
              lines.push(ids.length > 1 ? `${id}: ${said}` : said);
            }
          }
          if (failed === ids.length) return { output: text(lines.join("\n")), isError: true };
          return { output: text(lines.join("\n")), ...await closingControl(args.on !== isEyes(args.emoji), api, context) };
        },
      }),
      defineTool({
        name: EDIT_MESSAGE_TOOL,
        description: EDIT_MESSAGE_DESCRIPTION,
        parameters: Type.Object({
          message_id: Type.String({
            description: "Your post: its id such as p14 or a room-qualified id such as dm_vent/p14 or ch_1a2b3c4d/p14; reply:<id> for your first " +
              "post that answers that owner post, such as reply:p12, reply:dm_vent/p12 or reply: with the [message id: ...] after his message; " +
              "or last for your newest post in the room.",
          }),
          text: Type.String({ description: "The whole new text of the post, which replaces the old text." }),
        }),
        // The same text again changes nothing on the server, so a rerun after a crash leaves the same post.
        replay: "safe",
        execute: async (args, api, context) => {
          if (api.conversationId !== ROOT_CONVERSATION_ID) return { output: text("edit_message works only in your agent's own thread, not in a job."), isError: true };
          const relay = relayEdit(args.text.trim(), heldRelays);
          if (relay) return { output: text(relay), isError: true };
          const crammed = crammedEdit(args.text.trim(), heldCrammed);
          if (crammed) return { output: text(crammed), isError: true };
          // A read that fails names no agent, so the edit goes out as before.
          const ref = await threadAgent(api, context).catch(() => undefined);
          const shot = ref && shotHold(args.text, { dir: ref.dir, thread, verb: "edited", resent: heldShots.has(args.text.trim()) });
          if (shot) {
            heldShots.add(args.text.trim());
            return { output: text(shot), isError: true };
          }
          try {
            const answer = await app.editPost(thread, { message: args.message_id, text: args.text }, context.abortSignal);
            return { output: text(answer.text), ...await closingControl(true, api, context) };
          } catch (error) {
            if (context.abortSignal?.aborted) throw error;
            return { output: text(error instanceof Error ? error.message : String(error)), isError: true };
          }
        },
      }),
      ...roomMemberTools(app, thread),
      ...forMeTools(app, thread),
      ...laterTools(app, thread),
      ...readPostTools(app, thread),
      ...searchTools(app),
    ],
  });
}
