/**
 * The `send_message` tool: the one way a thread's agent speaks to people. The chat shows each call's text as its own message bubble in a
 * DM and posts it into the channel thread a channel turn came from; everything else the agent writes in its turn is a private working note
 * the chat folds away. Its arguments are the message, and its result is "Sent.". Beside tell_owner, in a thread whose chat posts it while it
 * runs (`speak.ts`), the result names the post, or the call fails with the posts that held it.
 *
 * Adapted from prime-agent-chat's `tell_owner` (legacy/prime/user-history/src/chat-guard.ts, chat-brief.ts), without its checks: one point
 * per message, no recap on a turn the owner did not start (c117), never "nothing needs you".
 *
 * A thread that runs Prime's chat extension (`prime-chat.ts`) speaks to the owner through Prime's own `tell_owner`, with its guard, as a
 * Prime chat does. There send_message stays as an alias (`SendMessageAlias`, same tool and result, a description that points to
 * tell_owner) for what apps/chat still asks for by this name: a check-in job's report (apps/chat/server/check-in-job.ts), which a guard built
 * for the owner's DM would hold. apps/chat draws both tools' calls as the agent's bubbles.
 */
import { Type } from "typebox";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import type { ChatApp } from "./chat-app.ts";
import { shipImages } from "./local-images.ts";
import { speak } from "./speak.ts";

export const SEND_MESSAGE_TOOL = "send_message";
export const SEND_MESSAGE_RESULT = "Sent.";

export const SEND_MESSAGE_DESCRIPTION =
  "Send one chat message to the people in this conversation: the owner in a DM, or the channel thread a channel post started. This is the " +
  "only way to reach anyone. Everything else you write is a private working note that nobody reads, so never write a final answer as plain text. " +
  "Write like a person in a Slack DM, in the owner's language: the answer first, short, one point per message. Two points are two calls. " +
  "On a turn the owner did not start (a job report, a wake, a check-in, a duty run), send nothing unless a goal he asked for finished, " +
  "a decision or a blocker needs him, or it answers his question. Never send a recap, a status reminder or \"nothing needs you\". " +
  "Use markdown, a table, a mermaid block, links and an embedded image when they carry the content better than prose (config/AGENTS.md rule 5).";

/** send_message beside tell_owner: the same tool for a channel thread's reply or a duty report, and tell_owner for the owner. */
export const SEND_MESSAGE_ALIAS_DESCRIPTION =
  "Post one chat message into the channel thread a channel post started, or send the report a duty or check-in brief asks for, which the " +
  "chat server passes to the agent's work thread. When you have tell_owner, use it to speak to the owner in your own chat. " +
  "Everything else you write is a private working note. Write like a person in a Slack thread: the answer first, short, one point per message. Two points are two calls. " +
  "If the thread got new posts since you last read it, the call posts nothing and returns them; read them, then send again or rewrite.";

export interface SendMessageArgs { text: string; to?: string }

const sendMessage = (description: string, chat?: { app: ChatApp; thread: string }): Extension => defineExtension({
  name: "send-message",
  tools: [
    defineTool({
      name: SEND_MESSAGE_TOOL,
      description,
      parameters: Type.Object({
        text: Type.String({ description: "The message, as the person reads it." }),
        to: Type.Optional(Type.String({ description: "Only on a turn a channel post started: the channel's name, like #general. Leave it out otherwise." })),
      }),
      // A rerun after a crash sends nothing twice: the feed and apps/chat's speak both key the post by the call's id.
      replay: "safe",
      execute: async (args, api, context) => {
        const blank = chat ? await shipImages(chat.app, chat.thread, args.text, context.abortSignal) : undefined;
        if (blank) return { output: [{ type: "text", text: blank }], isError: true };
        const spoke = chat ? await speak(chat.app, chat.thread, api.conversationId, api.callId, context.abortSignal) : undefined;
        if (spoke && "held" in spoke) return { output: [{ type: "text", text: spoke.held }], isError: true };
        return { output: [{ type: "text", text: spoke ? `Sent as ${spoke.posted}.` : SEND_MESSAGE_RESULT }] };
      },
    }),
  ],
});

export const SendMessage: Extension = sendMessage(SEND_MESSAGE_DESCRIPTION);
/** The same extension name, so a subagent's child drops either. */
export const SendMessageAlias: Extension = sendMessage(SEND_MESSAGE_ALIAS_DESCRIPTION);
/** The alias in a thread of the chat at `app`, which posts each call while it runs (`speak.ts`). */
export const sendMessageAlias = (app: ChatApp, thread: string): Extension => sendMessage(SEND_MESSAGE_ALIAS_DESCRIPTION, { app, thread });
