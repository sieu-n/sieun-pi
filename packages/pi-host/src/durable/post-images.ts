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
 *
 * A hand-over carries his words the same way. In the 14 days to 12-01, 173 of 500 hand-overs to a work thread left out at least one owner
 * post of their run word for word, and a blind set of 12-02 posted "p901: `total()` ... fix it and add a test." and got 12 of 12
 * hand-overs that quoted it without "p901:", so no work thread saw the step id and each named its test after a step p1 of its own
 * (~/work/p507-handover-keeps-step-id/REPORT.md). So `withPostWords` adds each owner post of the comm thread's run that a hand-over to its
 * own work thread does not hold whole, read from the comm thread's own entries.
 *
 * The files sit on the chat server's box. A thread on another box, such as 5180 designer on the owner's Mac, cannot open that path, so
 * pi-host there copies each file to its own disk first (`onThisBox`, `GET /api/threads/:id/post-image`) and the line names the copy. The
 * bytes come as base64 in JSON, because that box reaches apps/chat through the agent relay's chat proxy, which carries a body as text
 * (components/prime-relay/agents/chat-proxy.ts). Every thread of a box shares one folder of copies, `post-images` beside the thread files,
 * so a post that a hand-over and a later job brief both name is one file with one path.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationId, Cursor, Harness } from "@earendil-works/pi-durable";
import { ownWords } from "./prime-harness.ts";

/**
 * One owner post with images, as apps/chat answers it: `where` reads `#<channel name>` or the room's id, and `box` is set when the paths
 * are files on the chat server's box and the thread runs on another, so `onThisBox` copies them before a line names them.
 */
export interface PostImages { room: string; post: string; where: string; paths: string[]; box?: string }

/** Where a box keeps its copies of the owner's images from the chat server's box: `post-images` beside the thread files. */
export const copiesDir = (threadFile: string): string => join(dirname(dirname(threadFile)), "post-images");

/**
 * The rows with each file of another box copied into `dir`: a path becomes `<dir>/<its file name>`, read with `bytes` unless that copy
 * exists, since an upload's name is a fresh id and its bytes never change, and the row loses its `box`. A file whose copy fails drops out
 * of its row with one `log` line, so no line ever names a path of another box.
 */
export async function onThisBox(rows: readonly PostImages[], dir: string, bytes: (file: string) => Promise<Buffer>, log: (line: string) => void): Promise<PostImages[]> {
  const out: PostImages[] = [];
  for (const { box, ...row } of rows) {
    if (!box) {
      out.push(row);
      continue;
    }
    const paths: string[] = [];
    for (const path of row.paths) {
      const file = basename(path);
      const copy = join(dir, file);
      try {
        if (!existsSync(copy)) {
          const data = await bytes(file);
          mkdirSync(dir, { recursive: true });
          // Two threads can copy one file at once, so each writes its own part and renames it into place.
          const part = `${copy}.${randomBytes(4).toString("hex")}.part`;
          writeFileSync(part, data);
          renameSync(part, copy);
        }
        paths.push(copy);
      } catch (error) {
        log(`the image ${file} of ${row.where} ${row.post} on ${box} was not copied to this box: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    out.push({ ...row, paths });
  }
  return out;
}

/** The line for one post's images, whose paths are files on the thread's box. */
export function imageLine(row: PostImages): string {
  const one = row.paths.length === 1;
  return `${one ? "Image" : "Images"} of his post ${row.post} in ${row.where}: ${row.paths.join(", ")} ` +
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

/** An owner input of a run: its message id, the base-36 time Prime's `[message id: ...]` note shows, and the text of its entry. */
export interface TurnInput { id: string; text: string }

/**
 * The owner inputs of the conversation's run in progress, oldest first: each `pi.user` entry since the last assistant message that ended a
 * run, whose id apps/chat keeps on the post (`RoomPost.inputs`). A post that steered the run counts with the post that started it.
 */
export async function turnInputs(harness: Harness, conversation: ConversationId, context: Context): Promise<TurnInput[]> {
  return harness.commit(async tx => {
    const inputs: TurnInput[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 50, cursor);
      for (const entry of page.items) {
        const message = entry.model?.[0] as Message | undefined;
        if (message && endsRun(message)) return inputs.reverse();
        if (entry.kind === "pi.user" && message?.role === "user" && typeof message.timestamp === "number") {
          const content = message.content;
          const text = typeof content === "string" ? content : content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
          inputs.push({ id: message.timestamp.toString(36), text });
        }
      }
      if (!page.next) return inputs.reverse();
      cursor = page.next;
    }
  }, context);
}

/** A text as a quote of it may read: without `> ` quote marks, with curly quotes straight and each run of white space one space. */
const plain = (text: string): string =>
  text.replace(/^> ?/gmu, "").replace(/[\u2018\u2019]/gu, "'").replace(/[\u201c\u201d]/gu, "\"").replace(/\s+/gu, " ").trim();

/**
 * A line that opens one post of an input: a room post's header, or the age line of a post that waited or came late, alone or in a bundle
 * (apps/chat `group-rooms.ts` `envelope` and `bundleText`, `rooms.ts` `agedPost`, `latePost` and `bundlePosts`).
 */
const POST_LINE = /^\[(?:[^\n]* · post \d+ from [^\n]* · hops \d+|(?:\d+ of \d+, )?written [^\n]*|\d+ posts [^\n]*)\]$/u;
const ROOM_HEAD = / · post \d+ from [^\n]* · hops \d+\]$/u;
const OWNER_HEAD = / \(owner\) · hops \d+\]$/u;

/**
 * The owner's own words in a `pi.user` input, one piece per post: without a header, its notes and the thread or channel under a post
 * (`ownWords`). A room post another agent wrote has its own header and drops out, because a bundle of posts that waited for a box goes
 * as one owner input when any of them is his (`group-rooms.ts` `deliver`). An agent's post alone, an agent message and a wake come as
 * `agent.message` entries, which `turnInputs` never reads.
 */
export function ownerWords(text: string): string[] {
  const posts: string[][] = [[]];
  for (const line of text.split("\n")) {
    if (POST_LINE.test(line)) posts.push([line]);
    else posts.at(-1)!.push(line);
  }
  return posts.flatMap(lines => {
    if (ROOM_HEAD.test(lines[0] ?? "") && !OWNER_HEAD.test(lines[0]!)) return [];
    const words = ownWords(lines.join("\n")).trim();
    return words ? [words] : [];
  });
}

/**
 * `text` with a block at its end for each input whose own words (`ownerWords`) the text does not hold whole, each line quoted; the same
 * text when it holds them all.
 */
export function withPostWords(text: string, inputs: readonly TurnInput[]): string {
  const held = plain(text);
  const blocks = inputs.flatMap(input => {
    const missing = ownerWords(input.text).filter(words => !held.includes(plain(words)));
    if (!missing.length) return [];
    const quoted = missing.map(words => words.split("\n").map(line => `> ${line}`.trimEnd()).join("\n")).join("\n>\n");
    return [`His post [message id: ${input.id}], word for word:\n${quoted}`];
  });
  return blocks.length ? `${text}\n\n${blocks.join("\n\n")}` : text;
}
