/**
 * The image files a post embeds by path show in the room, also when the thread runs on another box than the chat server.
 *
 * apps/chat draws `![alt](/abs/shot.png)` and a bare image path from its own box's disk (GET /api/local-image). On 12-01 5180 designer, the
 * one agent on the owner's Mac, posted its verdict on the MCP page as p185 in ch_f7d79163 with a path on the Mac, and the post drew no
 * picture, as ch_6ce9929c p5 had since 11-25. So before send_message, tell_owner or edit_message reaches the room, `shipImages` asks apps/chat
 * which embedded files it lacks (`POST /api/threads/:id/local-images`, apps/chat `box-images.ts`) and sends each one's bytes in parts of
 * at most `PART_BYTES`. The post keeps the path the agent wrote, and apps/chat draws its copy of the file from then on.
 *
 * A path with no file, on this box for a thread elsewhere or on the chat server's box for a thread there, fails the call with the path named,
 * and nothing is posted, since the post would draw a blank box.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { ChatApp, LocalImageState } from "./chat-app.ts";

/** A text with no image file name in it skips the check, so most sends make no extra call. */
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)\b/i;
/**
 * One part's raw bytes: base64 makes it 5.6 MB, about 6 s through the Mac's chat proxy at the about 1 MB/s the agent factory work thread
 * measured on 12-01, inside ChatApp's 15 s call limit.
 */
export const PART_BYTES = 4 * 1024 * 1024;
/** Hard: apps/chat's own limit on a shown image (local-image.ts `MAX_LOCAL_IMAGE_BYTES`), a guard on its memory. */
const MAX_BYTES = 25 * 1024 * 1024;

const onDisk = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/** Sends one file's bytes to apps/chat, unless its copy there already has the file's size and change time. */
async function send(app: ChatApp, thread: string, file: Extract<LocalImageState, { state: "copy" }>, signal?: AbortSignal): Promise<string | undefined> {
  let info;
  try {
    info = statSync(onDisk(file.path));
  } catch {
    return `${file.path}: no such file on ${hostname()}, where this thread runs.`;
  }
  if (!info.isFile()) return `${file.path}: not a file on ${hostname()}.`;
  if (info.size > MAX_BYTES) return `${file.path}: ${info.size} bytes; the chat shows images up to 25 MiB, so save a smaller one.`;
  const mtimeMs = Math.round(info.mtimeMs);
  if (file.have?.size === info.size && file.have.mtimeMs === mtimeMs) return undefined;
  const bytes = readFileSync(onDisk(file.path));
  for (let offset = 0; offset === 0 || offset < bytes.length; offset += PART_BYTES) {
    const data = bytes.subarray(offset, offset + PART_BYTES).toString("base64");
    await app.localImagePart(thread, { path: file.path, size: bytes.length, mtimeMs, offset, data }, signal);
  }
  return undefined;
}

/**
 * Makes every image file `text` embeds by path showable for the post, or returns the call's error, which names each path that would draw
 * blank. A chat server without the check's route (an older apps/chat) lets the text through as before.
 */
export async function shipImages(app: ChatApp, thread: string, text: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!IMAGE_NAME.test(text)) return undefined;
  let files: LocalImageState[];
  try {
    files = await app.localImages(thread, text, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    if ((error as { status?: number }).status === 404) return undefined;
    return `Not sent: the chat server did not answer which of this post's images it can show (${error instanceof Error ? error.message : String(error)}). Send it again.`;
  }
  const wrong: string[] = [];
  for (const file of files) {
    if (file.state === "missing") wrong.push(`${file.path}: ${file.error}`);
    if (file.state !== "copy") continue;
    try {
      const why = await send(app, thread, file, signal);
      if (why) wrong.push(why);
    } catch (error) {
      if (signal?.aborted) throw error;
      wrong.push(`${file.path}: the copy to the chat server failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!wrong.length) return undefined;
  return `Not sent: ${wrong.length === 1 ? "an image" : `${wrong.length} images`} in the text would show as a blank box.\n` +
    `${wrong.map(line => `- ${line}`).join("\n")}\nWrite the file or fix its path, then send again.`;
}
