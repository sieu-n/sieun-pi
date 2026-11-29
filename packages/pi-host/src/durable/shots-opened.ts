/**
 * Which image files an agent's own threads opened, as a log a count of screenshots posted with no look above their builder can read (c118:
 * "Before reporting a UI job done or sending its screenshots, open each shot and compare it with the real apps").
 *
 * In the 72 h to 01:14 KST 11-30, 3 agents sent 34 screenshot embeds in 15 posts and edits (~/work/p444-shots-opened/count.md): the posting
 * thread had opened 9, and only a builder job the other 25, all through edit_message. 23 of the 25 were API portal's work thread from 20:00
 * KST 11-29 on, and the owner called its MCP page "absolute slop" (#1128-api-portal-v2-dev p48, mx210zk0). The role text asks for the look
 * (`agent-profile.ts` `shotLine`). That count followed each attach_image call through the transcripts and could not name the file of 13
 * of the 883 images API portal's threads saw.
 *
 * `noteOpened` appends one line per image a root conversation loads with attach_image to `<agent folder>/shots-opened.log` (`rlm.ts`), or
 * reads with the read tool (`prime-chat.ts`): the time, the thread, its role and the file. attach_image's display names the file, so the
 * line holds the exact path, also when the cell passed it in a variable and printed nothing.
 */
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** The display Prime's attach_image publishes for each image it loads (attach_image.py `_emit_attachment`), whose `path` names the file. */
const ATTACHMENT_MIME = "application/vnd.prime-agent.attachment+json";
export const SHOTS_OPENED_FILE = "shots-opened.log";

/** The image files a cell's attach_image calls showed the model, as absolute paths; `cwd` is the kernel's folder for a relative one. */
export function attachedPaths(displays: readonly Record<string, unknown>[], cwd: string): string[] {
  return displays.flatMap(display => {
    const path = (display[ATTACHMENT_MIME] as { path?: unknown } | undefined)?.path;
    return typeof path === "string" && path ? [resolve(cwd, path)] : [];
  });
}

/** Appends the opens to the agent's log. A write that fails is dropped, so it never fails the call that opened the image. */
export function noteOpened(dir: string, open: { thread: string; role: string; paths: readonly string[] }, now = Date.now()): void {
  if (!open.paths.length) return;
  try {
    appendFileSync(join(dir, SHOTS_OPENED_FILE), open.paths.map(path => `${now}\t${open.thread}\t${open.role}\t${path}\n`).join(""));
  } catch { /* no line for this open */ }
}
