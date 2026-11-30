// A merge or a retire must not drop a rule a thread reads with nobody told. fixtures/printed-corrections.json holds what each block printed
// on 11-30 (p467), and test-live/corrections-ledger.test.ts checks the live ledger against it. In the planned merge of ledger-merge.md
// part 1, c127 folded into c257 with no word about the proxy, and c135 into c138 with no word about replies; droppedRules names each one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCorrection, parseCorrectionCall, type Correction, type Ledger } from "../src/chat-corrections.ts";
import { droppedRules, printedRules } from "../src/printed-corrections.ts";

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
