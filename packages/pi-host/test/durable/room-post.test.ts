/**
 * A comm thread gets Prime's tell_owner text without its rules on how a message reads, and a brief of its own that holds none, so the role
 * text is the one place for a post's shape (`room-post.ts`; owner p54 in dm_agent-factory, msg mwqt6ry1, and the 11-21 channel-thread capture).
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { TELL_OWNER_DESCRIPTION, TELL_OWNER_PARAMETERS } from "../../../../legacy/prime/user-history/src/chat-guard.ts";
import { tellOwner } from "../../../../legacy/prime/user-history/src/chat-guard.ts";
import { LONG_REPLY_MARK } from "../../../../legacy/prime/user-history/src/shared/reply-lint.ts";
import { MODEL_POST } from "../../src/durable/agent-profile.ts";
import { COMM_REMOVED_TOOLS } from "../../src/durable/agent-profile.ts";
import { COMM_BRIEF, ROOM_LONG, ROOM_TELL_OWNER_DESCRIPTION, ROOM_TELL_OWNER_PARAMETERS } from "../../src/durable/room-post.ts";

const SHAPE = /no bullets|Two points are two calls|Call it again for a second point|three todos are three messages|Put no colon|best as one dry, plain sentence/;

test("tell_owner in a room keeps Prime's rules for when to post and leaves how a post reads to the role text", () => {
  assert.match(TELL_OWNER_DESCRIPTION, SHAPE);
  assert.doesNotMatch(ROOM_TELL_OWNER_DESCRIPTION, SHAPE);
  assert.match(ROOM_TELL_OWNER_DESCRIPTION, /^Post one message to the owner in the room, as a coworker posts in Slack\. On a turn he started, answer him\./);
  assert.match(ROOM_TELL_OWNER_DESCRIPTION, /the default is no call[\s\S]*is kept as a note \(c117\)\. Use the plain words he would use[\s\S]*\(c145\)\. How a post reads[\s\S]*is in your role steps\. A post or an edit over 120 words[\s\S]*is held once, and the same text again goes out;[\s\S]*If the thread got new posts since you last read it, the call posts nothing[\s\S]*which edit_message takes\.$/);
  assert.deepEqual(ROOM_TELL_OWNER_PARAMETERS.required, TELL_OWNER_PARAMETERS.required);
  assert.deepEqual(ROOM_TELL_OWNER_PARAMETERS.properties.why, TELL_OWNER_PARAMETERS.properties.why);
  assert.match(ROOM_TELL_OWNER_PARAMETERS.properties.reply_to.description, /lands in that post's thread[\s\S]*set it when you answer an older post/);
});

test("a comm thread's brief is its own short list: what it does itself, and nothing on jobs, the board's plan or how a post reads", () => {
  const text = COMM_BRIEF.join("\n");
  // Until 11-30 it was the Prime chat's brief, 2,835 words with 1,233 on jobs and the board (~/work/p467-prompt-slop/room-comm/REPORT.md).
  assert.ok(text.split(/\s+/).length < 1200, `${COMM_BRIEF.length} bullets, ${text.split(/\s+/).length} words`);
  // A comm thread starts no job and moves no thread, and its role text is the one place for how a post reads and where a question goes.
  assert.doesNotMatch(text, SHAPE);
  assert.doesNotMatch(text, /rlm\.spawn|Start a job|start a job|goes to a job|\bsubagent|poteto|heartbeat|move-thread-host|5180|git\.md|jobs\.md/);
  assert.doesNotMatch(text, /This session is a chat|This replaces|in its own tell_owner|second tell_owner|in its own message|Other text shows only in the fold/);
  // No bullet names a tool the comm filter takes beside the coding tools.
  assert.deepEqual(COMM_REMOVED_TOOLS.slice(4), ["list_saved_messages", "poteto_mode", "send_message"]);
  assert.doesNotMatch(text, /list_saved_messages|poteto_mode|send_message/);
  // What a comm thread acted on in 14 days and no other text of its request says (~/work/p467-prompt-slop/comm-brief/bullets.md).
  for (const kept of [
    /Do only minute-long read-only look-ups yourself, such as a file, the board, a work report, a room's posts or `attach_image`, and hand anything longer to the work thread\./,
    // A comm thread timed a test suite itself in 3 of 3 blind runs on 12-01, so the bullet says a test run is no look-up.
    /to the work thread\. A test run, a build or a script is no look-up, also when it takes a second\. Read the test file and say what it holds, or hand the run to the work thread\./,
    /Mark a step done or a feature live only from the real state you checked/,
    /On a turn the owner did not start[\s\S]*never post a status recap[\s\S]*reminder of an open For you todo[\s\S]*\(c117\)[\s\S]*"이딴거 마구 쳐 보내지마"[\s\S]*Message another thread only when it must act, and never ask the owner to relay a message to another thread\./,
    /Push back with your reason[\s\S]*\(c16\)/,
    /The owner wants to be asked \(c96\)[\s\S]*at the end of that reply with your pick first[\s\S]*For you todo with 2 to 4 choices[\s\S]*"make me a page about where our CI time goes, something i can share w the team"/,
    /A For you todo holds only what he must decide or do now \(c14\)[\s\S]*\(c32\)[\s\S]*\(c42\), unless it is a move he already asked for[\s\S]*\(c62\)\. Base limits \(c43\)[\s\S]*\(c17\) on measured evidence/,
    /find his own message that gave it to them[\s\S]*how a page looks is a separate task from wiring it into the product \(c150\)/,
    /A progress percent counts verified done checks[\s\S]*\(c151\)/,
    /plain, normal measure[\s\S]*\(c172\)/,
    /Answer the question the owner asked first, in plain words: a short judgment with its concrete cause, then the measured cost or what is unknown\.[\s\S]*no ratio whose meaning you cannot say in one sentence \(c152\)/,
    /with an aggregate measurement and its scope \(how many, over what window, p50 or p90\)[\s\S]*say that plainly \(c153\)/,
    /answer every part of his original request[\s\S]*\(c162\)/,
    /check it the way he sees it[\s\S]*"Your list doesn't show it"[\s\S]*\(c190\)\. A fault you name comes with what fixes it and where that stands\./,
    // c280 (#1128-api-portal-v2-dev p298, p305, 12-02): a real example in plain words, never the file paths p291 gave or the code p303 showed.
    /For how something works or is built, show a real example with its values, such as a list entry and its saved row, and each step and wait \(c132, c155\), naming no file, function or code \(c280\)\./,
    /never call a large cached volume waste[\s\S]*judge a cut by net cache-aware cost and measured useful work \(c157\)/,
    /record it with `correction_add` in the same turn/,
    /SKILL\.md before a board write; references\/owner\.md[\s\S]*references\/corrections\.md when corrected; references\/check-ins\.md and references\/plan-and-duties\.md/,
  ]) assert.match(text, kept);
  // Duty d10 cut three repeats on 12-02: role step 12 lists the shell, global rule 8 holds c50 and c269, and the comm corrections block
  // prints c132 (~/work/d10-261202/dm-comm-devops-guy.md, room-comm-vent.md).
  assert.doesNotMatch(text, /`bash\(\)` with rg|\(c50\)|\(c269\)|nothing reaches prod|lead with one real example/);
  assert.equal(new Set(COMM_BRIEF).size, COMM_BRIEF.length);
});

test("the post the owner called a model goes out on the first try in a room, and a longer one is held with the room's note (msg mwqtp2l1)", () => {
  const turn = { owner: true, ownerIds: new Set<string>() };
  const held = tellOwner({ text: MODEL_POST }, turn);
  assert.equal(held.kind, "refused", "a Prime chat's 80 words hold it");
  assert.match(held.kind === "refused" ? held.text : "", /^Not sent, it runs long, with 81 words in all\. Text him like a Slack DM/);
  assert.notEqual(tellOwner({ text: MODEL_POST }, { ...turn, long: ROOM_LONG }).kind, "refused");
  const longer = `${MODEL_POST}\n${"- one more point the post did not need to carry at all\n".repeat(4)}`;
  const note = tellOwner({ text: longer }, { ...turn, long: ROOM_LONG });
  assert.equal(note.kind, "refused");
  assert.ok(note.kind === "refused" && note.text.startsWith(LONG_REPLY_MARK));
  assert.match(note.kind === "refused" ? note.text : "", /words in all\. Keep the post within 120 words: the answer on its own line[\s\S]*\(c98\)\.$/);
  assert.doesNotMatch(note.kind === "refused" ? note.text : "", /one or two short sentences/);
});
