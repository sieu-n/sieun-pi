/**
 * Reads and parses a large skills inventory off the serving thread (skills.ts `Skills.parse`): one message with the file's head as JSON
 * text and its skill rows as UTF-8 JSON in chunks, whose buffers move to the server with no copy, or what went wrong.
 */
import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";

const { file, rows } = workerData as { file: string; rows: number };

/** What the worker answers: no file, a file that is no JSON, or the head (null when the file holds no skills list) and the rows' chunks. */
export type ParsedOffThread = { missing: true } | { notJson: string } | { head: string | null; chunks: ArrayBuffer[] };

async function parsed(): Promise<ParsedOffThread> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { missing: true };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (reason) {
    return { notJson: reason instanceof Error ? reason.message : String(reason) };
  }
  const whole = json as { generatedAt?: unknown; definition?: unknown; boxes?: unknown; skills?: unknown } | null;
  if (typeof whole !== "object" || whole === null || Array.isArray(whole) || !Array.isArray(whole.skills)) return { head: null, chunks: [] };
  const chunks: ArrayBuffer[] = [];
  for (let at = 0; at < whole.skills.length; at += rows) {
    const bytes = new TextEncoder().encode(JSON.stringify(whole.skills.slice(at, at + rows)));
    chunks.push(bytes.buffer as ArrayBuffer);
  }
  return { head: JSON.stringify({ generatedAt: whole.generatedAt, definition: whole.definition, boxes: whole.boxes }), chunks };
}

const answer = await parsed();
parentPort!.postMessage(answer, "chunks" in answer ? answer.chunks : []);
