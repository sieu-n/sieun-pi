// On 11-30 the owner could not tell which check two posts in fable auditor's DM were about (dm_fable-auditor p19, c268). c268 was filed
// at once, and 0 of 212 comm threads got its line, because a comm thread's block took only a fixed list of ids that nobody had added it
// to, while 74 of 102 work threads held it. A comm thread is the thread that posts, so its block now takes every rule in force whose theme
// says it is about posts, and the tool's answer says whether comm threads read a rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCorrection, COMM_SKIPS, COMM_THEMES, commLedgerPrompt, correctionResult, JOB_RULES, jobLedgerPrompt, parseCorrectionCall, WORK_RULES, type Correction, type Ledger } from "../src/chat-corrections.ts";

const AT = "2026-11-29T19:50:00.000Z";
const CHAT = { id: "chat", name: "chat" };
const rule = (id: string, text: string, theme: string[] = [], status: Correction["status"] = "active"): Correction =>
  ({ id, at: AT, chat: CHAT, words: text, rule: text, enforcedBy: "brief", ref: "brief", status, theme, repeats: [] });
const ids = (ledger: Ledger): string[] => commLedgerPrompt(ledger).split("\n").slice(1).map(line => line.split(" ")[1]!).sort();

test("a comm thread's block holds every rule in force whose theme says it is about posts, whatever its id", () => {
  const ledger: Ledger = { corrections: [
    rule("c200", "A crawler rule no comm thread needs.", ["crawler", "proxy"]),
    rule("c84", "A clean-room check runs with no agent stepping in.", ["clean", "room", "verify"]),
    rule("c268", "A post to the owner never names a check, duty or metric as if he knows it.", ["post"]),
    rule("c233", "A reply with more than one point never runs as one paragraph.", ["reply"]),
    rule("c999", "A rule about posts filed next year.", ["room", "post", "shape"]),
    rule("c998", "A retired rule about posts.", ["post"], "retired"),
    rule("c997", "A reopened rule about posts.", ["post", "length"], "reopened"),
  ] };
  assert.deepEqual(ids(ledger), ["c233", "c268", "c997", "c999"]);
  for (const word of COMM_THEMES) assert.deepEqual(ids({ corrections: [rule("c500", "Some rule.", ["other", word])] }), ["c500"], `theme word ${word}`);
  assert.match(commLedgerPrompt(ledger).split("\n")[0]!, /^\[corrections\] The owner's corrections that bind your posts and hand-overs/);
});

test("a comm thread's block holds each of a job's rules but the work rules and COMM_SKIPS, with or without a post theme", () => {
  const ledger: Ledger = { corrections: [...JOB_RULES].map(id => rule(id, `Rule ${id}.`, ["vendor"])) };
  assert.deepEqual(ids(ledger), [...JOB_RULES].filter(id => !WORK_RULES.has(id) && !COMM_SKIPS.has(id)).sort());
});

// d10 on 12-02: c50 and c257 repeat global rules 8 and 12, which a comm thread reads with both ids, and c261 is global rule 11, which
// 940b71e6a took away from comm threads. A job still reads all three.
test("a comm thread's block leaves out c50, c257 and c261, even with a post theme, and a job still reads them", () => {
  const ledger: Ledger = { corrections: ["c50", "c257", "c261"].map(id => rule(id, `Rule ${id}.`, ["post"])).concat(rule("c62", "Never be the blocker.")) };
  assert.deepEqual(ids(ledger), ["c62"]);
  assert.deepEqual(jobLedgerPrompt(ledger).split("\n").slice(1).map(line => line.split(" ")[1]).sort(), ["c257", "c261", "c50", "c62"]);
});

// d10 on 12-04: tell_owner's text, the comm brief and comm role steps 11 and 13 hold c117, c232 and c280, and a comm thread runs no
// script, so c35's `call.mjs` read is the work thread's. A job still reads c35, and the chat's own block keeps all four.
test("a comm thread's block leaves out c117, c232, c280 and c35, which a job still reads", () => {
  const ledger: Ledger = { corrections: [rule("c117", "Message the owner only with what he needs.", ["reply"]), rule("c232", "One point per line.", ["reply"]),
    rule("c280", "A post to the owner names no source code.", ["post", "source", "code", "path"]), rule("c35", "Read Convex with call.mjs.", ["direct", "convex"]),
    rule("c18", "Replies read like Slack.", ["reply"])] };
  assert.deepEqual(ids(ledger), ["c18"]);
  assert.ok(JOB_RULES.has("c35"));
  assert.deepEqual(jobLedgerPrompt(ledger).split("\n").slice(1).map(line => line.split(" ")[1]).sort(), ["c18", "c35"]);
});

// d10 on 12-02 read c20 (a wiki article by its own subagent), c31 (the model a spawn names) and c210 (how the wip 👀 was built) in vent's
// comm block. A comm thread writes no wiki page, starts no job and is told to react by its role text, so none of the three is in its block.
test("a comm thread's block leaves out c20, c31 and c210, also under a merged id, and a job still reads c20 and c31", () => {
  const ledger: Ledger = { corrections: [rule("c20", "Wiki articles.", ["wiki"]), rule("c31", "Opus 5.5.", ["model", "pin", "job"]),
    rule("c210", "The wip emoji is not hard-coded.", ["sw", "factory", "room", "post"], "reopened"), rule("c18", "Replies read like Slack.", ["reply"])] };
  assert.deepEqual(ids(ledger), ["c18"]);
  assert.deepEqual(commLedgerPrompt(ledger).split("\n").slice(1).filter(line => /^- c(?:20|31|210) /.test(line)), []);
  assert.deepEqual(jobLedgerPrompt(ledger).split("\n").slice(1).map(line => line.split(" ")[1]).sort(), ["c18", "c20", "c31"]);
  for (const id of ["c20", "c31"]) assert.ok(WORK_RULES.has(id) && JOB_RULES.has(id), id);
  assert.ok(COMM_SKIPS.has("c210"));
  const kept = rule("c300", "A kept rule about posts.", ["post"]);
  kept.mergedFrom = [{ id: "c210", status: "active", enforcedBy: "brief", ref: "brief" }];
  assert.deepEqual(ids({ corrections: [kept] }), []);
});

test("the tool's answer to a new rule says whether comm threads read it, and a fix call with a theme puts it into their block", () => {
  const ledger: Ledger = { corrections: [] };
  const add = (theme: string) => applyCorrection(ledger, parseCorrectionCall({ words: `words ${theme}`, rule: `Rule ${theme}.`, theme, ref: "brief" }), CHAT, AT);
  const post = add("post check names");
  assert.match(correctionResult(post), /Every comm thread, the thread that posts in a room, reads it too\./);
  const other = add("sweep sensitivity important");
  assert.match(correctionResult(other), new RegExp(`A comm thread, the thread that posts in a room, does not: .* call correction_add with id "${other.entry.id}" and its theme with the word post added\\.`));
  assert.deepEqual(ids(ledger), [post.entry.id]);

  const fixed = applyCorrection(ledger, parseCorrectionCall({ id: other.entry.id, theme: "sweep sensitivity important post" }), CHAT, AT);
  assert.deepEqual(fixed.entry.theme, ["sweep", "sensitivity", "important", "post"]);
  assert.equal(fixed.entry.status, "active", "a theme change leaves the status as it was");
  assert.match(correctionResult(fixed), /; comm threads read it\.$/);
  assert.deepEqual(ids(ledger), [post.entry.id, other.entry.id].sort());
  assert.throws(() => parseCorrectionCall({ id: other.entry.id, theme: "the of" }), /theme needs key words/);
});

test("two rules that share only the word post and one more word are two rules, not a repeat", () => {
  const ledger: Ledger = { corrections: [rule("c224", "In a room, reply to a request within about a minute.", ["room", "acknowledge", "post"])] };
  const outcome = applyCorrection(ledger, parseCorrectionCall({ words: "no tables in a room post", rule: "A room post holds no table.", theme: "room post", ref: "brief" }), CHAT, AT);
  assert.equal(outcome.kind, "added");
});
