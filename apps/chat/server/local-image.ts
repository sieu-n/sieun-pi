/**
 * `GET /api/local-image?path=<abs path>`: an image file an agent wrote on this box and linked in a reply as `![alt](/abs/path.png)`, `~/x.png`
 * or `file:` (web/src/lib/ui/markdown.ts `imageSource`). It serves image files only, after legacy/prime/user-history's `readLocalImage`.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { boxCopy } from "./box-images.ts";

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
};
/** Hard: a guard on the chat server's memory, since the whole file is read into one buffer. */
export const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;

export class LocalImageError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The file's first bytes match the type its name says, so a renamed text file or key is never served as an image. */
export function hasSignature(bytes: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case "image/png": return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case "image/jpeg": return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif": return ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6));
    case "image/webp": return bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
    case "image/svg+xml": return /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(bytes.toString("utf8", 0, 4096));
    default: return false;
  }
}

/**
 * The file as GET /api/local-image answers it: its bytes, or `same` when the browser's copy (its If-None-Match) still has the file's tag, so
 * a reopen moves no bytes. On 11-23 from 14:12Z the owner's reopens of one reply thread fetched the same three screenshots (126 to 199 KB)
 * four times, once max-age=60 ran out, and his reply open and read mark waited 1.6 to 1.8 s behind them (work/p231-slow-calls).
 */
export type LocalImage = { kind: "same"; tag: string } | { kind: "image"; tag: string; bytes: Buffer; mimeType: string };

/** A strong tag from the file's size and change time, which an agent that writes a new screenshot to the same path changes. */
const tagOf = (size: number, mtimeMs: number): string => `"${size.toString(36)}-${Math.round(mtimeMs).toString(36)}"`;

/** Whether an If-None-Match header names `tag`: `*`, or a comma list of tags, weak ones (`W/`) included. */
export const matches = (header: string | undefined, tag: string): boolean =>
  !!header && header.split(",").some(one => one.trim() === "*" || one.trim().replace(/^W\//, "") === tag);

/** The image file a path names, checked as GET /api/local-image serves it, with its strong tag and before any read of its bytes. */
export type LocalImageFile = { path: string; mimeType: string; size: number; mtimeMs: number; tag: string };

let ownTmpOf: (author: string) => string | undefined = () => undefined;

/**
 * How this server finds the folder a test agent on this box sees at /tmp (pi-host fence.ts `OWN_TMP`), by an agent id or one of its thread
 * ids, set once by the App. Since 48b76793e a test agent's /tmp on Linux is `<agent folder>/.tmp`, so its post's `/tmp/shot.png` names a file
 * in that folder, and the real /tmp may hold another file at the same path.
 */
export function useOwnTmp(of: (author: string) => string | undefined): void {
  ownTmpOf = of;
}

/** The folder `author` sees at /tmp, its real path, for a test agent on this box with its own; undefined for every other author. */
export const ownTmp = (author: string | undefined): string | undefined => (author ? ownTmpOf(author) : undefined);

const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The file a path in `author`'s post names. A /tmp path of a test agent with its own /tmp reads its own folder, and a link that leads out of
 * that folder is refused. Any other path another box's agent embedded reads that box's copy first (box-images.ts), so the post shows the
 * file the agent saw.
 */
export async function localImageFile(path: string, author?: string): Promise<LocalImageFile> {
  const tmp = ownTmp(author);
  const own = tmp && isAbsolute(path) && inside(resolve(path), "/tmp") ? join(tmp, relative("/tmp", resolve(path))) : undefined;
  const expanded = own ?? boxCopy(path) ?? (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);
  if (!isAbsolute(expanded) || expanded.includes("\0")) throw new LocalImageError(400, "Give an absolute image path.");
  let file: string;
  try {
    file = await realpath(expanded);
  } catch {
    throw new LocalImageError(404, "Image file not found.");
  }
  if (own && !inside(file, tmp!)) throw new LocalImageError(403, "The image path is a link that leads out of /tmp; save the file itself in /tmp.");
  const mimeType = IMAGE_TYPES[extname(file).toLowerCase()];
  if (!mimeType) throw new LocalImageError(415, "Only PNG, JPEG, GIF, WebP and SVG files show as images.");
  const info = await stat(file);
  if (!info.isFile()) throw new LocalImageError(404, "Image file not found.");
  if (info.size > MAX_LOCAL_IMAGE_BYTES) throw new LocalImageError(413, "Image files over 25 MiB do not show.");
  return { path: file, mimeType, size: info.size, mtimeMs: info.mtimeMs, tag: tagOf(info.size, info.mtimeMs) };
}

export async function readLocalImage(path: string, ifNoneMatch?: string, author?: string): Promise<LocalImage> {
  const { path: file, mimeType, tag } = await localImageFile(path, author);
  if (matches(ifNoneMatch, tag)) return { kind: "same", tag };
  const bytes = await readFile(file);
  if (!hasSignature(bytes, mimeType)) throw new LocalImageError(415, "The file is not the image type its name says.");
  return { kind: "image", tag, bytes, mimeType };
}
