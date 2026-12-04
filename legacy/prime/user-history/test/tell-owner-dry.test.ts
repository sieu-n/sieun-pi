// Guards c18 (owner 10-22: "dry simple message.") where the chat reads it at call time. In c18 clean-room runs 1 and 2 the brief asked for one
// dry sentence of at most 25 words, while the tell_owner description still said "1 or 2 short casual sentences", "a question goes in the same
// message as its context" and "never for the rest of the same answer", and both chats packed a status answer into 32- and 38-word sentences.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAT_BRIEF } from "../src/chat-brief.ts";
import { TELL_OWNER_DESCRIPTION } from "../src/chat-guard.ts";

test("tell_owner: the tool description asks for the same dry message as the brief, and no line asks to pack the rest of an answer in (c18)", () => {
  assert.match(TELL_OWNER_DESCRIPTION, /best as one dry, plain sentence and at most 2, each of at most 25 words with one fact or ask/);
  assert.match(TELL_OWNER_DESCRIPTION, /no lead-in sentence/);
  assert.match(TELL_OWNER_DESCRIPTION, /A question is its own call/);
  // 10-23 01:01Z and 01:04Z: a Prompt window speed-up (p917) and a Prime greeting speed-up (p927) went out as results he never asked for.
  assert.match(TELL_OWNER_DESCRIPTION, /a result he never asked for, like a speed-up or cleanup your own job found, even when its step is done/);
  assert.match(TELL_OWNER_DESCRIPTION, /a status answer gives only the one thing that matters most and the ids of the steps that hold the rest/);
  const c18 = CHAT_BRIEF.find(line => line.includes("(c18)")) ?? "";
  assert.match(c18, /best as one dry, plain sentence and at most 2, each of at most 25 words with one fact or ask/);
  assert.match(c18, /A status answer gives only the one thing that matters most/);
  // c18 run3 (10-22) asked for t92, t61 and t62 in one message and named steps as proof of detail; both texts give the same two rules.
  for (const rule of ["Each decision or todo he must act on is its own point and its own call, even a small one, so three todos are three messages, never one.", "Name a step for the rest only when its title or note already holds that detail."]) {
    assert.ok(TELL_OWNER_DESCRIPTION.includes(rule), rule);
    assert.ok(c18.includes(rule), rule);
  }
  // c18 run4 (10-22) joined the census rate and the fixes waiting on p912 with "and" in a 26-word sentence, and run5 passed with "They are
  // about 70% of its work, and its queue keeps growing.", so both texts ask for one fact a sentence and keep a second fact on the board.
  const aim = "Aim each sentence at about 15 words, so it stays under 25. Each sentence holds one fact or one ask, so never join two facts with " +
    "\"and\", as in \"They are about 70% of its work, and its queue keeps growing.\" A second fact that is not the point of the message stays on " +
    "the board, never in another sentence or call.";
  assert.ok(TELL_OWNER_DESCRIPTION.includes(aim), aim);
  assert.ok(c18.includes(aim), aim);
  const pulls = [/1 or 2 short casual sentences/, /a question goes in the same message as its context/, /never for the rest of the same answer/,
    /one answer never spreads over several messages/, /plus the question if one is open/, /a short judgment, the concrete cause and the measured cost/,
    /Two facts joined by "and" are two sentences or two calls/];
  for (const text of [TELL_OWNER_DESCRIPTION, ...CHAT_BRIEF]) for (const pull of pulls) assert.doesNotMatch(text, pull);
});

// c145 asks to "say in plain words what it is and add its id"; until d10 of 12-04 both texts said to name a step by its bare id, and work
// roots opened 2 of 755 edit_message texts and comm threads 3 of 1,490 posts with a bare id as the subject.
test("tell_owner and the chat brief name a step in plain words first, then its id (c145)", () => {
  const c145 = CHAT_BRIEF.find(line => line.includes("(c145)")) ?? "";
  for (const text of [TELL_OWNER_DESCRIPTION, c145]) {
    assert.match(text, /When you mention a plan step, goal, todo or duty, say in plain words what it is, then add its id written bare, like p684 or d9/);
    assert.doesNotMatch(text, /by its id, like p684 or d9, written bare/);
  }
});
