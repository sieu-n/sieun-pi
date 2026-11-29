/**
 * The owner's images reach the thread that does the work, as file paths in the message it gets.
 *
 * A room post's images go to the comm thread as image blocks, with no path (apps/chat `rooms.ts` and `group-rooms.ts` `deliver`), and a
 * hand-over or a job brief is text. Over the owner's 144 asks of the 14 days to 11-30, a comm thread handed on 47 asks that came with an
 * image: it described the image in words in 42, passed the file's path in 0, and a work thread or job opened the file in 3
 * (~/work/p454-ask-definition/C.md). The owner, #1128-api-portal-v2-dev p66 (mx22nth3, c259): "MAKE SURE FRONTEND RELATED SKILLS ARE READ
 * AUTOMAGICALLY", and p67 (mx22opdj, c260) asked for the reads each kind of ask needs to happen.
 *
 * So `rlm.ts` adds one line per post to a text on its way down: a comm thread's agent message to another thread gets the images of the
 * owner posts that started its turn (`turnInputs`) and of each post the text names, and a job's brief (`rlm.spawn`) and a message to a
 * job get those of each post the text names. apps/chat finds the posts and their files (`POST /api/threads/:id/post-images`, apps/chat
 * `post-images.ts`). The line passes data and stops there: nothing checks that the file was opened, and a text goes out unchanged when
 * apps/chat gives no answer.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, Harness } from "@earendil-works/pi-durable";

/** One owner post with images, as apps/chat answers it: `where` reads `#<channel name>` or the room's id, and `box` is set when the files sit on another box than the thread. */
export interface PostImages { room: string; post: string; where: string; paths: string[]; box?: string }

/** The line for one post's images. */
export function imageLine(row: PostImages): string {
  const one = row.paths.length === 1;
  return `${one ? "Image" : "Images"} of his post ${row.post} in ${row.where}${row.box ? `, saved on ${row.box}` : ""}: ${row.paths.join(", ")} ` +
    `(open ${one ? "it" : "each"} with \`await attach_image(path)\` before you judge or build from it)`;
}

/** `text` with a line for each post's images at its end, less every path the text already holds; the same text when no path is left. */
export function withImageLines(text: string, rows: readonly PostImages[]): string {
  const seen = new Set<string>();
  const lines = rows.flatMap(row => {
    const paths = row.paths.filter(path => !text.includes(path) && !seen.has(path));
    for (const path of paths) seen.add(path);
    return paths.length ? [imageLine({ ...row, paths })] : [];
  });
  return lines.length ? `${text}\n\n${lines.join("\n")}` : text;
}

/** An assistant message that ends a run: any but a tool round or a failed request the pool retries, as apps/chat's read mark takes it (`moved.ts` `readAnswer`). */
const endsRun = (message: Message): boolean => message.role === "assistant" && !["toolUse", "error"].includes((message as { stopReason?: string }).stopReason ?? "");

/**
 * The message ids of the owner inputs of the conversation's run in progress, oldest first: the base-36 time of each `pi.user` entry since
 * the last assistant message that ended a run, which is the id Prime's `[message id: ...]` note shows and apps/chat keeps on the post
 * (`RoomPost.inputs`). A post that steered the run counts with the post that started it.
 */
export async function turnInputs(harness: Harness, conversation: ConversationId, context: Context): Promise<string[]> {
  return harness.commit(async tx => {
    const ids: string[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 50, cursor);
      for (const entry of page.items) {
        const message = entry.model?.[0] as Message | undefined;
        if (message && endsRun(message)) return ids.reverse();
        if (entry.kind === "pi.user" && message?.role === "user" && typeof message.timestamp === "number") ids.push(message.timestamp.toString(36));
      }
      if (!page.next) return ids.reverse();
      cursor = page.next;
    }
  }, context);
}
