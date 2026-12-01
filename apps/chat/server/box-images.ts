/**
 * Image files an agent on another box embeds in a post by path, such as `![shot](/Users/sieunpark/.../verdict.png)` from 5180 designer on
 * the owner's Mac. GET /api/local-image reads a path on this box only, so on 12-01 the designer's p185 in ch_f7d79163 drew no picture
 * (404), as ch_6ce9929c p5 had since 11-25.
 *
 * So before a thread on another box posts or edits a post, its pi-host asks which embedded files this server lacks (`localImagesAsAgent`,
 * POST /api/threads/:id/local-images) and sends their bytes (POST /api/threads/:id/local-image). This server keeps each copy under
 * `<data dir>/box-images/<box>/<hash of the path>.<ext>`, with the file's own size and change time, and the path in the post stays as the
 * agent wrote it. `localImageFile` (local-image.ts) and `localImageSizes` (image-size.ts) read the copy before the path on this box, so the
 * post, the thread's "Show work" view and a search hit draw the same file, also while the agent's box sleeps. A path whose file is on
 * neither box makes the agent's send fail with the path named (pi-host `local-images.ts`).
 *
 * The bytes come as base64 in JSON, in parts of at most 4 MiB, because that box reaches this server through the agent relay's chat proxy,
 * which carries a body as text (relay-host.ts `chatHttp`) under pi-host's 15 s call limit (chat-app.ts `ChatApp`).
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { LOCAL_IMAGE } from "./image-size.ts";

let root: string | undefined;

/** Where this server keeps the copies: `<data dir>/box-images`, set once by the App. */
export function useBoxCopies(dir: string): void {
  root = dir;
}

const fileName = (path: string): string => `${createHash("sha256").update(path).digest("hex").slice(0, 32)}${extname(path).toLowerCase()}`;
const boxDir = (box: string): string => join(root ?? "", box.replace(/[^\w.-]/g, "_"));

/** The copy of `path` that `box` sent, which may not exist yet. */
export const copyOf = (box: string, path: string): string => join(boxDir(box), fileName(path));

/** The newest copy of the file `path` names that any box sent, or undefined. The path is the text's own string, `~/` included. */
export function boxCopy(path: string): string | undefined {
  if (!root || !existsSync(root)) return undefined;
  let best: { file: string; at: number } | undefined;
  for (const box of readdirSync(root)) {
    const file = join(root, box, fileName(path));
    try {
      const at = statSync(file).mtimeMs;
      if (!best || at > best.at) best = { file, at };
    } catch { /* no copy from this box */ }
  }
  return best?.file;
}

/** The image paths a post's text draws from a box's disk, as the page draws them (markdown.ts `imageSource`), less those in code. */
export function localImagePaths(text: string): string[] {
  const prose = text.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ").replace(/`[^`\n]*`/g, " ");
  return [...new Set([...prose.matchAll(LOCAL_IMAGE)].map(match => match[0]))];
}

/** What a sender needs to know of one embedded file: this box reads it (`here`), reads nothing (`missing`), or keeps a copy (`copy`). */
export type LocalImageState =
  | { path: string; state: "here" }
  | { path: string; state: "missing"; error: string }
  | { path: string; state: "copy"; have?: { size: number; mtimeMs: number } };

/** The copy `box` holds of `path`, as its size and change time, which match the sender's file once it is current. */
export function copyState(box: string, path: string): LocalImageState {
  try {
    const info = statSync(copyOf(box, path));
    return { path, state: "copy", have: { size: info.size, mtimeMs: Math.round(info.mtimeMs) } };
  } catch {
    return { path, state: "copy" };
  }
}

/** One part of a file's bytes from another box, as POST /api/threads/:id/local-image carries it. */
export interface CopyPart { path: string; size: number; mtimeMs: number; offset: number; data: string }

/**
 * Writes one part of `box`'s file at `part.path`: the first part starts the file, a later part goes on at its offset, so a part sent again
 * lands once. The last part moves the file into place with the sender's change time. `done` says whether the whole file is in place.
 */
export function writePart(box: string, part: CopyPart, check: (bytes: Buffer) => string | undefined): { have: number; done: boolean } {
  const copy = copyOf(box, part.path);
  const partial = `${copy}.${Math.round(part.mtimeMs).toString(36)}-${part.size.toString(36)}.part`;
  mkdirSync(boxDir(box), { recursive: true });
  const bytes = Buffer.from(part.data, "base64");
  if (part.offset === 0) writeFileSync(partial, bytes);
  else {
    const have = existsSync(partial) ? statSync(partial).size : 0;
    if (have < part.offset) throw new Error(`The copy of ${part.path} holds ${have} bytes; send the part at offset ${have}.`);
    if (have > part.offset) truncateSync(partial, part.offset);
    appendFileSync(partial, bytes);
  }
  const have = statSync(partial).size;
  if (have > part.size) {
    rmSync(partial, { force: true });
    throw new Error(`The parts of ${part.path} came to ${have} bytes, more than its size ${part.size}; send it again from offset 0.`);
  }
  if (have < part.size) return { have, done: false };
  const wrong = check(readFileSync(partial));
  if (wrong) {
    rmSync(partial, { force: true });
    throw new Error(`${part.path}: ${wrong}`);
  }
  renameSync(partial, copy);
  utimesSync(copy, new Date(), new Date(Math.round(part.mtimeMs)));
  return { have, done: true };
}
