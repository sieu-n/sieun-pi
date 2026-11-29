/**
 * Which screenshot files an agent's threads opened, and the hold on a post that shows one nobody above its builder looked at (c118: "Before
 * reporting a UI job done or sending its screenshots, open each shot and compare it with the real apps").
 *
 * Prime's tell_owner holds a shot once when its chat saw no image in the turn (chat-guard.ts `UI_HANDOFF`, `looked`), since on 10-19 50 of
 * frontend bro's 78 such texts went out unseen, and 13 of the 25 after c118 was filed. On pi-host that check ran only in a comm thread's
 * tell_owner, while a work thread posts through edit_message. In the 72 h to 01:14 KST 11-30, 3 agents sent 34 screenshot embeds in 15 posts
 * and edits (~/work/p444-shots-opened/count.md): the posting thread had opened 9, only a builder job 22 and nobody 3. All 25 unseen ones
 * went through edit_message, 25 of its 31, and tell_owner, which held 2 such calls, sent 3 of 3 opened. 23 of the 25 were API portal's work
 * thread from 20:00 KST 11-29 on, and the owner called its MCP page "absolute slop" (#1128-api-portal-v2-dev p48, mx210zk0).
 *
 * 1. `noteOpened` appends one line per image a root conversation loads with attach_image to `<agent folder>/shots-opened.log` (`rlm.ts`), or
 *    reads with the read tool (`prime-chat.ts`). attach_image's display names the file, so the line holds the exact path.
 * 2. `shotHold` holds once a tell_owner, send_message or edit_message text that embeds a local image file which neither the posting thread
 *    nor the agent's work or comm threads opened since the file was last written. The very same text sent again goes out, so the hold is a
 *    soft cap (c98). A job's own look does not count, since the builder judged its own work, and a file missing on this box is left alone.
 */
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** The display Prime's attach_image publishes for each image it loads (attach_image.py `_emit_attachment`), whose `path` names the file. */
const ATTACHMENT_MIME = "application/vnd.prime-agent.attachment+json";
export const SHOTS_OPENED_FILE = "shots-opened.log";

/** One open: when, by which thread in which role (`agent.ref`), and the file. */
export interface ShotOpen { at: number; thread: string; role: string; path: string }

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
  } catch { /* no log, so the next post of this file is held once */ }
}

/** The opens in the agent's log; none when it has no log yet. */
export function shotOpens(dir: string): ShotOpen[] {
  let log = "";
  try {
    log = readFileSync(join(dir, SHOTS_OPENED_FILE), "utf8");
  } catch {
    return [];
  }
  return log.split("\n").flatMap(line => {
    const [at, thread, role, ...path] = line.split("\t");
    return at && thread && role && path.length ? [{ at: Number(at), thread, role, path: path.join("\t") }] : [];
  });
}

const EMBED = /!\[[^\]]*\]\(\s*(\/[^)\s]+\.(?:png|jpe?g|webp|gif))(?:\s[^)]*)?\)/giu;

/** The local image files a post embeds as `![..](/abs/path.png)`, each once. */
export const embeddedShots = (text: string): string[] => [...new Set([...text.matchAll(EMBED)].map(match => match[1]!).filter(isAbsolute))];

/** When the file was last written, or undefined when this box has no such file. */
function writtenAt(path: string): number | undefined {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.mtimeMs : undefined;
}

/**
 * The embedded image files on this box that nobody above their builder opened since they were last written: no open by the posting thread
 * itself, and none by the agent's work or comm threads.
 */
export function unopenedShots(text: string, opens: readonly ShotOpen[], thread: string, written: (path: string) => number | undefined = writtenAt): string[] {
  return embeddedShots(text).filter(path => {
    const at = written(path);
    if (at === undefined) return false;
    return !opens.some(open => open.path === path && open.at >= at && (open.thread === thread || open.role === "work" || open.role === "comm"));
  });
}

/** How a post or an edit held for an unopened screenshot reads after "Not sent" or "Not edited". */
export const SHOT_MARK = "it shows a screenshot you have not opened";

/**
 * The note for a post (`verb` "sent") or an edit ("edited") that embeds an unopened screenshot, or undefined when it has none or `resent`
 * says this very text was held once already.
 */
export function shotHold(text: string, at: { dir: string; thread: string; verb: "sent" | "edited"; resent: boolean }, written?: (path: string) => number | undefined): string | undefined {
  if (at.resent || !embeddedShots(text).length) return undefined;
  const unopened = unopenedShots(text, shotOpens(at.dir), at.thread, written);
  if (!unopened.length) return undefined;
  return `Not ${at.verb}, ${SHOT_MARK}: ${unopened.join(", ")}. Neither this thread nor your agent's work or comm thread has loaded ` +
    `${unopened.length === 1 ? "that file" : "those files"} since ${unopened.length === 1 ? "it was" : "they were"} last written, and a job's own look does not count. ` +
    "Open each with `await attach_image(path)` in ipython and compare it with the reference the owner or the brief names, or else with the same kind of " +
    "screen in the real app: its frame, spacing, buttons, and how much text it needs to explain itself. A screen that looks unlike its reference goes back " +
    `to its job with what differs, not to him. If you compared them, send the very same text again and it ${at.verb === "sent" ? "goes out" : "is edited in"} (c118, c98).`;
}
