import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The last provider request of each session, as the extension's `before_provider_request` handler saw it: the final payload, after every
 * extension that rewrites it, since user-history loads last and no other extension in ~/.prime/agent/extensions hooks the event.
 * `<dataDir>/prompts/<sessionId>.json`, rewritten on every call; `api/threads/<id>/prompt` reads it (src/prompt-view.ts).
 */
export type PromptCapture = {
  capturedAt: string;
  sessionId: string;
  sessionFile: string | null;
  provider: string;
  model: string;
  payload: unknown;
};

export const PROMPTS_DIR = "prompts";

export function captureFile(dataDir: string, sessionId: string): string {
  return join(dataDir, PROMPTS_DIR, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
}

const chains = new Map<string, Promise<void>>();
let serial = 0;

/**
 * Serializes the capture now, while the payload is the one going on the wire, and writes it (tmp + rename) without holding the request.
 * The returned promise settles when the file is in place; the handler does not await it. A failed write is dropped.
 */
export function recordPrompt(dataDir: string, capture: PromptCapture): Promise<void> {
  const file = captureFile(dataDir, capture.sessionId);
  const body = JSON.stringify(capture, withoutImageData);
  const temporary = `${file}.${process.pid}.${++serial}.tmp`;
  const previous = chains.get(file) ?? Promise.resolve();
  const next = previous.then(async () => {
    try {
      await mkdir(join(dataDir, PROMPTS_DIR), { recursive: true, mode: 0o700 });
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, file);
    } catch { await rm(temporary, { force: true }).catch(() => {}); }
  });
  chains.set(file, next);
  void next.then(() => { if (chains.get(file) === next) chains.delete(file); });
  return next;
}

/**
 * A JSON.stringify replacer that writes each image's base64 data as a note of its length: the Prompt view counts an image by its pixels and
 * draws "[image]", never its bytes. On 10-22 images were 4.59 MB of frontend bro's 5.07 MB capture, which the chat host read over the Mac
 * relay in 1.0 to 2.2 s on every Prompt open; without them it is 0.51 MB, and the stringify took 3 to 13 ms against 8 to 42 ms.
 * Anthropic sends an image as `source: {type: "base64", data}`, OpenAI as a `data:` URL in `image_url` or `image_url.url`.
 */
export function withoutImageData(this: unknown, key: string, value: unknown): unknown {
  if (typeof value !== "string") return value;
  const image = (key === "data" && (this as { type?: unknown } | null)?.type === "base64") || ((key === "url" || key === "image_url") && value.startsWith("data:"));
  return image ? `[${value.length} characters of image data left out of the capture]` : value;
}

/** The session's last saved request, read in one go before this request's capture replaces it; null when there is none. */
export function savedCapture(dataDir: string, sessionId: string): PromptCapture | null {
  let raw: string;
  try { raw = readFileSync(captureFile(dataDir, sessionId), "utf8"); } catch { return null; }
  return parseCapture(raw, sessionId);
}

export async function readCapture(dataDir: string, sessionId: string): Promise<PromptCapture | null> {
  let raw: string;
  try { raw = await readFile(captureFile(dataDir, sessionId), "utf8"); } catch { return null; }
  return parseCapture(raw, sessionId);
}

/** A capture file's text, from this box or read through another box's relay; null when it is not `sessionId`'s capture. */
export function parseCapture(raw: string, sessionId: string): PromptCapture | null {
  try {
    const value = JSON.parse(raw) as Partial<PromptCapture>;
    if (typeof value !== "object" || value === null || value.sessionId !== sessionId || typeof value.capturedAt !== "string") return null;
    return { capturedAt: value.capturedAt, sessionId, sessionFile: typeof value.sessionFile === "string" ? value.sessionFile : null,
      provider: typeof value.provider === "string" ? value.provider : "", model: typeof value.model === "string" ? value.model : "", payload: value.payload };
  } catch { return null; }
}
