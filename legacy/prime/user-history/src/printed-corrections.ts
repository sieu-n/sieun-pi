import { BRIEF_CORRECTIONS } from "./chat-brief.ts";
import { commLedgerPrompt, jobLedgerPrompt, ledgerPrompt, resolveCorrection, themeTokens, type Ledger } from "./chat-corrections.ts";

/**
 * What a thread reads of the ledger, so a merge or a retire cannot drop a rule it reads with nobody told: the ids each block prints, and for
 * each one the key words of its theme. test-live/corrections-ledger.test.ts reads the list printed on 11-30 from
 * test/fixtures/printed-corrections.json and checks that each record in it still prints, or that the kept record it was folded into prints
 * in the same block and holds at least half of its key words in its rule or theme. When the owner retires a rule, regenerate the list with
 * `node --import tsx scripts/printed-corrections.ts --write`.
 */
export const BLOCKS = ["work", "comm", "job"] as const;
export type Block = (typeof BLOCKS)[number];
export type PrintedRules = Record<Block, { id: string; terms: string[] }[]>;

const blockText = (ledger: Ledger, block: Block): string => block === "work" ? ledgerPrompt(ledger, BRIEF_CORRECTIONS) ?? "" : block === "comm" ? commLedgerPrompt(ledger) : jobLedgerPrompt(ledger);
/** Each block's printed lines by id: the text after "- cNN ". */
export function printedLines(ledger: Ledger, block: Block): Map<string, string> {
  return new Map(blockText(ledger, block).split("\n").flatMap(line => { const hit = /^- (c\d+) (.*)$/.exec(line); return hit ? [[hit[1]!, hit[2]!] as const] : []; }));
}
export function printedRules(ledger: Ledger): PrintedRules {
  const terms = (id: string): string[] => themeTokens(resolveCorrection(ledger, id)?.theme ?? []).filter(word => word.length > 2);
  return Object.fromEntries(BLOCKS.map(block => [block, [...printedLines(ledger, block).keys()].map(id => ({ id, terms: terms(id) }))])) as PrintedRules;
}

/** A word's first four letters, so writing and writes, or delegation and delegate, count as one key word. */
const root = (word: string): string => word.slice(0, 4);
/** One line per rule of `before` that a thread no longer reads: folded into a record that does not print or lacks its key words, or retired. */
export function droppedRules(before: PrintedRules, ledger: Ledger): string[] {
  const out: string[] = [];
  for (const block of BLOCKS) {
    const lines = printedLines(ledger, block);
    for (const { id, terms } of before[block]) {
      const kept = resolveCorrection(ledger, id);
      if (kept?.id === id && kept.status !== "retired") continue;
      if (!kept || kept.status === "retired") { out.push(`${block}: ${id} ${kept ? "is retired" : "resolves to no record"}`); continue; }
      const line = lines.get(kept.id);
      if (line === undefined) { out.push(`${block}: ${id} was folded into ${kept.id}, which this block does not print`); continue; }
      const held = new Set(themeTokens(`${line} ${kept.rule} ${kept.theme.join(" ")}`).map(root));
      const missing = terms.filter(term => !held.has(root(term)));
      if (missing.length * 2 > terms.length) out.push(`${block}: ${id} was folded into ${kept.id}, whose rule and theme lack ${missing.join(", ")}`);
    }
  }
  return out;
}
