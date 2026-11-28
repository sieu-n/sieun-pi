/**
 * An agent's memory row as the refine planner reads it: `memory-ideal.json` in the agent's folder, one folder above its store
 * (`<agents dir>/<slug>/harness`). The row lists the entries the agent's store must hold, each with the words a right entry keeps, and
 * apps/chat's memory check grades the store against it (`scripts/duties/memory-ideal.ts`, whose `ROW_FILE` is the same file name).
 *
 * The planner runs after any turn of any thread of the agent, so it reads the row itself. On 11-29 contact finder's Area review ran the
 * check at 22:26:31Z and passed, and an auto-refine at 22:27:38Z rewrote "Who owns the pieces around the finder" without the words
 * "crawler vp", so the 22:31Z check read the store off its row.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const MEMORY_ROW_FILE = "memory-ideal.json";

/** One expected entry of a row: all of `match` must be in one entry's title or content, and a word written "a|b" takes either form. */
export interface MemoryRowEntry {
  title: string;
  match: string[];
}

/** The expected entries of the row beside the store in `storeDir`; none when the agent has no row or the file does not read as one. */
export function readMemoryRow(storeDir: string): MemoryRowEntry[] {
  let row: unknown;
  try {
    row = JSON.parse(readFileSync(join(resolve(storeDir, ".."), MEMORY_ROW_FILE), "utf8"));
  } catch {
    return [];
  }
  const expected = typeof row === "object" && row !== null ? (row as { expected?: unknown }).expected : undefined;
  if (!Array.isArray(expected)) return [];
  return expected.flatMap((item: unknown) => {
    const { title, match } = (typeof item === "object" && item !== null ? item : {}) as { title?: unknown; match?: unknown };
    if (typeof title !== "string" || !title.trim() || !Array.isArray(match)) return [];
    const words = match.filter((word): word is string => typeof word === "string" && word.trim() !== "");
    return words.length ? [{ title: title.trim(), match: words }] : [];
  });
}
