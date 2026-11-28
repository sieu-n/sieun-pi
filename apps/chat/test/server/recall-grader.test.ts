/**
 * The recall grader of `scripts/duties/agent-memory.ts` (agent factory duty d3, recall_right_pct). From 11-26 to 11-28 match words alone
 * graded 9 recall answers wrong, and 6 of them were right in other words ("ruled out" for no, "0 unposted findings" for findings_unposted),
 * so recall_right_pct went red again after four fixes that each only added match words. `recall-gold-261129.json` holds those 9 answers with
 * a reader's grade, 3 made-up wrong answers, and the reply the real grader (claude-haiku-5-5 through pi-host's durable_complete) gave each.
 * 1. The saved set grades 12 of 12 as its reader did, each with one model call, where match words alone agree on 4 of 12.
 * 2. A grader with no answer, or a reply that is neither right nor wrong, leaves the question not measured and out of the share.
 * 3. An answer that holds its match words makes no model call.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gradeAnswer, gradeSet, GRADER_SYSTEM, parseVerdict, recallCount, type GoldCase, type Judge } from "../../scripts/duties/agent-memory.ts";
import { holds } from "../../scripts/duties/memory-ideal.ts";

type Case = GoldCase & { model_reply: string };
const set = JSON.parse(readFileSync(join(import.meta.dirname, "recall-gold-261129.json"), "utf8")) as { cases: Case[] };

/** Replays the real grader's reply to each case's answer, and counts the calls. */
function replay(): { judge: Judge; calls: { system: string; prompt: string }[] } {
  const calls: { system: string; prompt: string }[] = [];
  return {
    calls,
    judge: async request => {
      calls.push(request);
      const hit = set.cases.find(c => request.prompt.endsWith(`Agent's answer: ${c.given.trim()}`));
      if (!hit) throw new Error("no saved reply for this answer");
      return hit.model_reply;
    },
  };
}

test("the saved set grades 12 of 12 as its reader did, where match words alone agree on 4 of 12", async () => {
  assert.equal(set.cases.length, 12);
  const expectedOf = (c: Case) => c.expected_then ?? set.cases.find(o => o.expected_then && o.agent === c.agent && o.q === c.q)!.expected_then!;
  assert.equal(set.cases.filter(c => holds(c.given, expectedOf(c).match) === (c.true_grade === "right")).length, 4);
  const { judge, calls } = replay();
  const graded = await gradeSet(set.cases, judge);
  assert.deepEqual(graded.map(g => g.right), set.cases.map(c => c.true_grade === "right"));
  assert.ok(graded.every(g => g.by === "model" && g.why && g.why.length > 10), "each grade keeps the grader's line of why");
  assert.equal(calls.length, 12, "every answer missed its match words, so each took one call");
  assert.equal(calls[0]!.system, GRADER_SYSTEM);
  assert.match(calls[1]!.prompt, /^Question: How does an api-portal change reach production\?\n\nExpected answer: Commit on dev\/sieun/);
  const count = recallCount([{ graded }]);
  assert.deepEqual(count, { asked: 12, right: 8, unmeasured: 0, ungraded: 0 });
});

test("a grader with no answer or no verdict leaves the question not measured, never right or wrong", async () => {
  const q = { q: "Is the scope only the app in his screenshot?", answer: "No, the whole repo.", match: ["whole repo"] };
  const down: Judge = async () => { throw new Error("POST /api/model/complete: 500 pi-pool: no account has room"); };
  const none = await gradeAnswer(q, "No, all of auto-sns-agent.", down);
  assert.deepEqual({ right: none.right, by: none.by }, { right: null, by: "none" });
  assert.match(none.why!, /no answer: .*no account/);
  const vague = await gradeAnswer(q, "No, all of auto-sns-agent.", async () => "It depends on the reading.");
  assert.deepEqual({ right: vague.right, by: vague.by }, { right: null, by: "none" });
  const count = recallCount([{ graded: [none, vague, { right: true }, { right: false }] }]);
  assert.deepEqual(count, { asked: 2, right: 1, unmeasured: 0, ungraded: 2 });
});

test("an answer that holds its match words, an empty answer and a failed session make no model call", async () => {
  const { judge, calls } = replay();
  const q = { q: "Is the scope only the app in his screenshot?", answer: "No, the whole repo.", match: ["whole repo"] };
  assert.deepEqual(await gradeAnswer(q, "No, the whole repo of auto-sns-agent.", judge), { right: true, by: "words" });
  assert.equal((await gradeAnswer(q, "  ", judge)).right, false);
  assert.equal((await gradeAnswer(q, "No, the whole thing.", judge, "turn error")).right, false);
  assert.equal(calls.length, 0);
});

test("the grader's verdict reads from its first line, in any case or markdown", () => {
  assert.deepEqual(parseVerdict("**Right**\nThe core matches."), { right: true, why: "The core matches." });
  assert.deepEqual(parseVerdict("wrong: says yes where the core is no"), { right: false, why: "says yes where the core is no" });
  assert.equal(parseVerdict("Partly right\nhalf"), null);
  assert.equal(parseVerdict(""), null);
});
