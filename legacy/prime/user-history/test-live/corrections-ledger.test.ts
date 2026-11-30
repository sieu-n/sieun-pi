// The live checks of the owner's corrections ledger, which read the ledger and the auto-sns-agent checkout on this box. scripts/check.mjs
// runs them from the shared checkout. A chat release runs test/ in a folder git archive filled, with a private HOME, which holds neither.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { correctionNumber, ledgerTop, resolveCorrection } from "../src/chat-corrections.ts";
import { autoSnsAgentDir, ledgerPath, readLedger, repoCites } from "../src/correction-cites.ts";
import { droppedRules, type PrintedRules } from "../src/printed-corrections.ts";

test("every correction id cited in sieun-pi and auto-sns-agent resolves to a record of the live ledger", () => {
  const path = ledgerPath();
  assert.ok(existsSync(path), `No ledger at ${path}. prime-sync writes it from sieu-n/prime-shared-state each minute; set CORRECTIONS_LEDGER to another copy.`);
  const ledger = readLedger(path);
  const top = ledgerTop(ledger);
  for (const dir of [resolve(import.meta.dirname, "../../../.."), autoSnsAgentDir()]) {
    assert.ok(existsSync(dir), `No checkout at ${dir}; set AUTO_SNS_AGENT_DIR.`);
    // Ids above the newest record are test fixtures such as c900, which no text cites as a rule.
    const dead = repoCites(dir).filter(cite => correctionNumber(cite.id) <= top && !resolveCorrection(ledger, cite.id));
    assert.deepEqual(dead.map(cite => `${cite.file}:${cite.line} ${cite.id}`), [], `cites in ${dir} that resolve to no record in ${path}`);
  }
});

test("every rule a block printed on 11-30 still prints, or its kept record prints in that block and holds its key words", () => {
  const path = ledgerPath();
  assert.ok(existsSync(path), `No ledger at ${path}. prime-sync writes it from sieu-n/prime-shared-state each minute; set CORRECTIONS_LEDGER to another copy.`);
  const before = JSON.parse(readFileSync(join(import.meta.dirname, "../test/fixtures/printed-corrections.json"), "utf8")) as PrintedRules;
  assert.deepEqual(droppedRules(before, readLedger(path)), [], "Add the key words to the kept record's rule, or, when the owner retired the rule, " +
    "run node --import tsx scripts/printed-corrections.ts --write");
});
