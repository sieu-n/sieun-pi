// p467 (the owner's p268, "is there any slop?") planned a merge of 58 corrections into 34 kept ones. A merge deleted the folded record, so
// 438 cites in sieun-pi and 544 in auto-sns-agent, such as "(c47)" in the global rules file, would have named no record. A folded id now
// resolves to its kept record through mergedFrom, and test-live/corrections-ledger.test.ts fails on any cite that resolves to nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCorrection, commLedgerPrompt, jobLedgerPrompt, parseCorrectionCall, resolveCorrection, type Correction, type Ledger } from "../src/chat-corrections.ts";
import { citesInLine } from "../src/correction-cites.ts";

const CHAT = { id: "chat", name: "chat" };
const AT = "2026-11-30T10:00:00.000Z";
const rule = (id: string, fields: Partial<Correction> = {}): Correction =>
  ({ id, at: AT, chat: CHAT, words: `words ${id}`, rule: `Rule ${id}.`, enforcedBy: "brief", ref: "brief", status: "active", theme: ["other"], repeats: [], ...fields });

test("a cite is an id in parentheses, after a rule word or in board.corrections, and not a variable, a quote, a path or a code point", () => {
  assert.deepEqual(citesInLine("the owner corrected it (c60, c65, c71, c72 and c73 in the ledger)"), ["c60", "c65", "c71", "c72", "c73"]);
  assert.deepEqual(citesInLine("owner rule c113 lets a test send through; c74's tooling part"), ["c113"]);
  assert.deepEqual(citesInLine('read board.corrections("c12") first'), ["c12"]);
  assert.deepEqual(citesInLine("f.release([c5], extra); const c1 = 2; ids('c7'); url /c1.jpg; U+c561; c014-a01"), []);
});

test("a folded id resolves to its kept record, and a fix or a job's block that names it reaches that record", () => {
  const ledger: Ledger = { corrections: [rule("c47"), rule("c900"), rule("c901", { status: "retired" })] };
  applyCorrection(ledger, parseCorrectionCall({ id: "c47", mergeInto: "c900" }), CHAT, AT);
  assert.equal(ledger.corrections.some(entry => entry.id === "c47"), false);
  assert.equal(resolveCorrection(ledger, "c47")?.id, "c900");
  assert.equal(resolveCorrection(ledger, "c901")?.status, "retired");
  assert.equal(resolveCorrection(ledger, "c902"), undefined);
  applyCorrection(ledger, parseCorrectionCall({ id: "c47", rule: "Rule c900, reworded.", status: "active" }), CHAT, AT);
  assert.equal(resolveCorrection(ledger, "c900")?.rule, "Rule c900, reworded.");
  assert.match(jobLedgerPrompt(ledger), /^- c900 Rule c900, reworded\.$/m, "c47 is a job rule, so its kept record prints in a job's block");
  assert.match(commLedgerPrompt(ledger), /^- c900 /m);
});
