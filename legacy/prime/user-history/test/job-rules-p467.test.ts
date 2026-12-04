// p467 (the owner's p268, "is there any slop?") found three gaps in what a job, a comm thread and a work thread read from the ledger.
// A job and a comm thread met c257 and c261 only in global rules 11 and 12, and a job read the paid proxy rule (c230), the no repo copy
// rule (c193) and the Mac rule (c103) in no list. Every job read c49, which c214, c74 and c269 replaced. And a merge folds a record the
// work block printed into a kept record the chat brief names or code holds, so the work block lost that line: 11 lines across 8 kept
// records in the planned merge of ledger-merge.md part 1.
// On 12-01 the job block took c4 (sign in yourself, which holds c270) and lost three lines a job reads elsewhere with their ids: c193 in its
// fixed line, and c37 and c79 in the first line of the block. ~/work/p467-prompt-slop/job-rules-swap/REPORT.md has the use counts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyCorrection, commLedgerPrompt, jobLedgerPrompt, ledgerPrompt, newRulesPrompt, parseCorrectionCall, parseLedger, type Correction, type Ledger } from "../src/chat-corrections.ts";

const CHAT = { id: "chat", name: "chat" };
const AT = "2026-11-30T10:00:00.000Z";
const rule = (id: string, fields: Partial<Correction> = {}): Correction =>
  ({ id, at: AT, chat: CHAT, words: `words ${id}`, rule: `Rule ${id}.`, enforcedBy: "brief", ref: "brief", status: "active", theme: ["other"], repeats: [], ...fields });
const shown = (block: string | null): string[] => (block ?? "").split("\n").slice(1).map(line => line.split(" ")[1]!).sort();

test("a job's block holds c257, c261, c230, c103 and c4, and no longer c49, c193, c37 or c79 as lines", () => {
  const ledger: Ledger = { corrections: ["c49", "c257", "c261", "c230", "c193", "c103", "c4", "c37", "c79", "c61"].map(id => rule(id)) };
  const block = jobLedgerPrompt(ledger);
  assert.deepEqual(shown(block), ["c103", "c230", "c257", "c261", "c4"]);
  const first = block.split("\n")[0]!;
  assert.match(first, /get the owner's ok on a For you todo \(c37\)/);
  assert.match(first, /Never ask a vendor's support for help, and never ask the owner to approve that \(c79\)/);
});

test("a job's block prints c4 for a ledger that folded c270 into it", () => {
  const ledger: Ledger = { corrections: [rule("c4"), rule("c270"), rule("c61")] };
  applyCorrection(ledger, parseCorrectionCall({ id: "c270", mergeInto: "c4" }), CHAT, AT);
  assert.deepEqual(shown(jobLedgerPrompt(ledger)), ["c4"]);
  assert.deepEqual(shown(commLedgerPrompt(ledger)), []);
});

// d10 on 12-04: a job's block printed c47 beside c72, and global rule 7 states both, so a job read one rule three times. Global rule 7
// stays in a job's rules file, and c72 stays in both blocks.
test("a job's and a comm thread's block print c72 and no c47, and global rule 7 still says what c47 said", () => {
  const ledger: Ledger = { corrections: ["c47", "c72", "c61"].map(id => rule(id)) };
  assert.deepEqual(shown(jobLedgerPrompt(ledger)), ["c72"]);
  assert.deepEqual(shown(commLedgerPrompt(ledger)), ["c72"]);
  const rule7 = readFileSync(new URL("../../../../config/AGENTS.md", import.meta.url), "utf8").split("\n").find(line => line.startsWith("7. "));
  assert.match(rule7 ?? "", /add no waiting rule, review round, safety gate or cautious setting unless the owner asks for caution.*\(c72\)/);
});

// On 12-02 (d10) c257 and c261 left the comm block: global rule 12 gives a comm thread c257 with its id, and 940b71e6a took rule 11 (c261)
// away from comm threads.
test("a comm thread's block holds no c257, c261, c49 or rule about work it hands on", () => {
  const ledger: Ledger = { corrections: ["c49", "c257", "c261", "c230", "c193", "c103", "c4", "c37", "c79", "c61", "c62"].map(id => rule(id)) };
  const block = commLedgerPrompt(ledger);
  assert.deepEqual(shown(block), ["c62"]);
  // Global rule 8, which a comm thread keeps, holds c37 and c79, so its block's first line names neither.
  assert.doesNotMatch(block.split("\n")[0]!, /c37|c79/);
});

test("a work block prints a kept record the brief names once it took in a record the block printed", () => {
  const ledger: Ledger = { corrections: [rule("c72"), rule("c71"), rule("c43", { enforcedBy: "code", ref: "sieun-pi abc" })] };
  const brief = new Set(["c72"]);
  assert.deepEqual(shown(ledgerPrompt(ledger, brief)), ["c71"]);
  applyCorrection(ledger, parseCorrectionCall({ id: "c71", mergeInto: "c72" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c72", status: "active" }), CHAT, AT);
  assert.deepEqual(shown(ledgerPrompt(ledger, brief)), ["c72"]);
  assert.deepEqual(ledger.corrections.find(entry => entry.id === "c72")!.mergedFrom?.map(folded => folded.id), ["c71"]);
});

test("a kept record stays out of the work block when each record it took in was out of it too", () => {
  const ledger: Ledger = { corrections: [rule("c72", { enforcedBy: "code", ref: "sieun-pi abc" }), rule("c43", { enforcedBy: "code", ref: "sieun-pi def" }), rule("c47")] };
  const brief = new Set(["c47"]);
  for (const id of ["c43", "c47"]) applyCorrection(ledger, parseCorrectionCall({ id, mergeInto: "c72" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c72", status: "active" }), CHAT, AT);
  assert.equal(ledgerPrompt(ledger, brief), null);
});

// d10 on 12-04: c31 showed in vent's work block only because c221, retired on 11-13, was folded into it.
test("a retired record folded into a kept record does not bring the kept record into the work block", () => {
  const ledger: Ledger = { corrections: [rule("c31"), rule("c221"), rule("c61")] };
  applyCorrection(ledger, parseCorrectionCall({ id: "c221", status: "retired" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c221", mergeInto: "c31" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c31", status: "active" }), CHAT, AT);
  assert.equal(ledger.corrections.find(entry => entry.id === "c31")!.mergedFrom?.[0]?.status, "retired");
  const brief = new Set(["c31"]);
  assert.deepEqual(shown(ledgerPrompt(ledger, brief)), ["c61"]);
  assert.deepEqual(shown(ledgerPrompt(ledger, new Set())), ["c31", "c61"]);
});

// d10 on 12-02: a work thread's role text cites c234, which c207 took in, so the block held c207 though the text it reads states it.
test("a brief that names a merged id holds the kept record, in the work block and in the update notice", () => {
  const ledger: Ledger = { corrections: [rule("c207"), rule("c234"), rule("c61")] };
  applyCorrection(ledger, parseCorrectionCall({ id: "c234", mergeInto: "c207" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c207", status: "active" }), CHAT, AT);
  const brief = new Set(["c234"]);
  assert.deepEqual(shown(ledgerPrompt(ledger, brief)), ["c61"]);
  assert.deepEqual(shown(ledgerPrompt(ledger, new Set())), ["c207", "c61"]);
  assert.deepEqual(shown(newRulesPrompt(ledger, { after: 200, since: AT, shown: new Set() }, brief)), []);
  assert.deepEqual(shown(newRulesPrompt(ledger, { after: 200, since: AT, shown: new Set() }, new Set())), ["c207"]);
  applyCorrection(ledger, parseCorrectionCall({ id: "c207", status: "reopened" }), CHAT, AT);
  assert.deepEqual(shown(ledgerPrompt(ledger, brief)), ["c207", "c61"], "a reopened record always shows");
});

test("a merge carries the folded record's own merged ids, and the ledger file keeps them", () => {
  const ledger: Ledger = { corrections: [rule("c20"), rule("c247"), rule("c248", { enforcedBy: "test", ref: "sieun-pi 123" })] };
  applyCorrection(ledger, parseCorrectionCall({ id: "c248", mergeInto: "c247" }), CHAT, AT);
  applyCorrection(ledger, parseCorrectionCall({ id: "c247", mergeInto: "c20" }), CHAT, AT);
  const kept = parseLedger(JSON.parse(JSON.stringify(ledger))).corrections;
  assert.deepEqual(kept.map(entry => entry.id), ["c20"]);
  assert.deepEqual(kept[0]!.mergedFrom, [
    { id: "c247", status: "reopened", enforcedBy: "brief", ref: "brief" },
    { id: "c248", status: "active", enforcedBy: "test", ref: "sieun-pi 123" },
  ]);
});
