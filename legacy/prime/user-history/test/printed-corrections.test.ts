// A merge or a retire must not drop a rule a thread reads with nobody told. fixtures/printed-corrections.json holds what each block printed
// on 11-30 (p467). In the planned merge of ledger-merge.md part 1, c127 folded into c257 with no word about the proxy, and c135 into c138
// with no word about replies; this test names each such record.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyCorrection, parseCorrectionCall, type Correction, type Ledger } from "../src/chat-corrections.ts";
import { ledgerPath, readLedger } from "../src/correction-cites.ts";
import { droppedRules, printedRules, type PrintedRules } from "../src/printed-corrections.ts";

const CHAT = { id: "chat", name: "chat" };
const AT = "2026-11-30T10:00:00.000Z";
const rule = (id: string, fields: Partial<Correction> = {}): Correction =>
  ({ id, at: AT, chat: CHAT, words: `words ${id}`, rule: `Rule ${id}.`, enforcedBy: "brief", ref: "brief", status: "active", theme: ["other"], repeats: [], ...fields });

test("a printed record folded into a kept record that prints and holds its key words passes, and one that loses them or is retired fails", () => {
  const ledger: Ledger = { corrections: [rule("c901", { theme: ["proxy", "geonode"] }), rule("c902", { theme: ["length", "limit"] }), rule("c903"), rule("c904")] };
  const before = printedRules(ledger);
  assert.deepEqual(droppedRules(before, ledger), []);
  applyCorrection(ledger, parseCorrectionCall({ id: "c901", mergeInto: "c903" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c903", rule: "Every read goes through the paid proxy, GeoNode today.", status: "active" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c902", mergeInto: "c904" }), CHAT, AT);
  assert.deepEqual(droppedRules(before, ledger), ["work: c902 was folded into c904, whose rule and theme lack length, limit"]);
  applyCorrection(ledger, parseCorrectionCall({ id: "c904", status: "retired" }), CHAT, AT);
  assert.deepEqual(droppedRules(before, ledger), ["work: c902 is retired", "work: c904 is retired"]);
});

test("every rule a block printed on 11-30 still prints, or its kept record prints in that block and holds its key words", () => {
  const path = ledgerPath();
  assert.ok(existsSync(path), `No ledger at ${path}. prime-sync writes it from sieu-n/prime-shared-state each minute; set CORRECTIONS_LEDGER to another copy.`);
  const before = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/printed-corrections.json"), "utf8")) as PrintedRules;
  assert.deepEqual(droppedRules(before, readLedger(path)), [], "Add the key words to the kept record's rule, or, when the owner retired the rule, " +
    "run node --import tsx scripts/printed-corrections.ts --write");
});
