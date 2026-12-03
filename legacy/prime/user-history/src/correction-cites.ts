import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseLedger, type Ledger } from "./chat-corrections.ts";

/**
 * Finds the correction ids a repo cites, like "(c47)", "owner rule c74" or board.corrections("c12"), so a test can check that each one
 * resolves to a record (`resolveCorrection`). An id counts as a cite inside an open parenthesis or a few words after owner, rule, correction
 * or ledger, and not in a quote, a path, a CSS code point or a name like c1.jpg, which test fixtures and variables use.
 */
export interface Cite { file: string; line: number; id: string }

const ID = /(?<![A-Za-z0-9_])c([1-9]\d{0,2})(?![A-Za-z0-9_])/g;
const BOARD_CALL = /corrections\(["']$/;
const NEAR_WORD = /\b(?:owner'?s?|rules?|corrections?|ledger)\b[^.;()]{0,30}$/i;

export function citesInLine(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(ID)) {
    const start = match.index, end = start + match[0].length;
    const before = text.slice(Math.max(0, start - 60), start);
    if (BOARD_CALL.test(before)) { ids.push(match[0]); continue; }
    if ("-./=+_#@$\\'\"`[".includes(before.at(-1) ?? " ") || "-/=+_@'\"`]".includes(text[end] ?? " ") || /(?:U\+|0x)$/.test(before)) continue;
    if (before.lastIndexOf("(") > before.lastIndexOf(")") || NEAR_WORD.test(before)) ids.push(match[0]);
  }
  return ids;
}

/** Every cite in a repo's tracked text files, CSS left out, read with git grep. */
export function repoCites(dir: string): Cite[] {
  const out = execFileSync("git", ["-C", dir, "grep", "-n", "-I", "-E", "(^|[^A-Za-z0-9_])c[1-9][0-9]{0,2}([^A-Za-z0-9_]|$)", "--", ".", ":!*.css", ":!*.lock", ":!package-lock.json"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return out.split("\n").flatMap(row => {
    const hit = /^(.*?):(\d+):(.*)$/.exec(row);
    return hit ? citesInLine(hit[3]!).map(id => ({ file: hit[1]!, line: Number(hit[2]), id })) : [];
  });
}

/** The owner's corrections ledger on this box: the chat's file, which prime-sync keeps equal to sieu-n/prime-shared-state each minute. */
export const ledgerPath = (env: NodeJS.ProcessEnv = process.env): string => env.CORRECTIONS_LEDGER || join(homedir(), ".prime/agent/browser-chat/corrections.json");
export const readLedger = (path: string = ledgerPath()): Ledger => parseLedger(JSON.parse(readFileSync(path, "utf8")));
/** auto-sns-agent's checkout, which cites the same ledger. */
export const autoSnsAgentDir = (env: NodeJS.ProcessEnv = process.env): string => env.AUTO_SNS_AGENT_DIR ?? join(homedir(), "Documents/Github/auto-sns-agent");
