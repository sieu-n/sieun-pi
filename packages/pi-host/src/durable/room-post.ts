/**
 * Prime's texts on how a message reads, narrowed for a room, so a comm thread gets one rule for what a post looks like: its role text's
 * post steps (`agent-profile.ts` `slackPostStep`). Prime's tell_owner text and its chat brief line on tell_owner say a message is one point
 * in one or two sentences, with no bullets, no colon and one call per point, which suits a Prime chat's DM bubbles. The room rules ask for
 * one post per answer, with a list or a checklist the agent edits when it holds several points (owner p101, p106 in #sw-factory-build).
 * On 11-21 a capture of agent factory's #sw-factory-build comm thread (~/work/prompt-one-to-one/channel-thread) found the two rules in one
 * request, and the owner had written that Prime chat replies felt far more natural (dm_agent-factory, msg mwqt7918). So both Prime texts
 * keep their rules for when to post and drop their rules on shape, and the role text is the one place for shape.
 *
 * Each cut names Prime's exact words and throws when they are gone, so a change of Prime's text fails the tests instead of letting a shape
 * rule back in. The brief is the one text here that is not cut from Prime's: a comm thread has its own (`COMM_BRIEF`).
 */
import { BOARD_SKILL } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { messageIdNote } from "../../../../legacy/prime/user-history/src/shared/chat-feed.ts";
import { TELL_OWNER_DESCRIPTION, TELL_OWNER_PARAMETERS } from "../../../../legacy/prime/user-history/src/chat-guard.ts";
import { ROOM_LONG_WORDS } from "./long-edit.ts";

/** `text` with the part from `from` up to `to` (not included, or the end when `to` is empty) replaced by `by`. */
function cut(text: string, from: string, to: string, by = ""): string {
  const start = text.indexOf(from);
  const end = to ? text.indexOf(to, start) : text.length;
  if (start < 0 || end < 0) throw new Error(`room-post: Prime's text no longer holds "${start < 0 ? from : to}"`);
  return text.slice(0, start) + by + text.slice(end);
}

/** Where a comm thread reads how a post looks. */
const SHAPE_LINE = "How a post reads, from one short line to a short list or a checklist you edit, is in your role steps.";

/**
 * What a post call does when the thread moved (`speak.ts`, apps/chat moved.ts), and the id its answer names; edit_message and the
 * send_message alias say the same.
 */
export const MOVED_LINE = "If the thread got new posts since you last read it, the call posts nothing and returns them; read them, then send " +
  "the same text again or a rewrite. A post that goes out comes back by its id, like ch_1a2b3c4d/p12, which edit_message takes.";

/**
 * The holds on a post's length and lines (`longReply` at `ROOM_LONG_WORDS`, comm-guard.ts `crammedLine`), which tell_owner and edit_message
 * name: in the 7 days to 11-25 they held 517 tell_owner and edit_message calls, 75,821 words, while neither description named them
 * (~/work/comm-tools-doc/inefficiencies.md).
 */
export const CAP_LINE = `A post or an edit over ${ROOM_LONG_WORDS} words, with a sentence over 35 words, or with a line outside a list, quote ` +
  "or code block that holds 3 or more sentences or 3 or more clauses with a number each is held once, and the same text again goes out; " +
  "put such results on their own list lines and the rest on a wiki page you link.";

/** tell_owner's description in a room: Prime's rules for when to post and why, with its shape rules left to the role text. */
export const ROOM_TELL_OWNER_DESCRIPTION = [
  (text: string) => cut(text, "Send the owner one chat message, its own bubble, like a VP's Slack DM to his CTO. ", "On a turn he started",
    "Post one message to the owner in the room, as a coworker posts in Slack. "),
  (text: string) => cut(text, "A question is its own call", "Any other call there"),
  (text: string) => cut(text, "Write one point, best as one dry", "Use the plain words he would use"),
  (text: string) => cut(text, "Count its sentences and words", "", `${SHAPE_LINE} ${CAP_LINE} ${MOVED_LINE}`),
].reduce((text, step) => step(text), TELL_OWNER_DESCRIPTION);

/** tell_owner's parameters in a room: `reply_to` names the post the message answers, which puts it in that post's thread. */
export const ROOM_TELL_OWNER_PARAMETERS = {
  ...TELL_OWNER_PARAMETERS,
  properties: {
    ...TELL_OWNER_PARAMETERS.properties,
    reply_to: {
      type: "string", description: "The [message id] of the post this answers, so it lands in that post's thread. Leave it out for the post " +
        "that started this turn, and set it when you answer an older post or bring a result on a turn he did not start.",
    },
  },
};

/** The shell a comm thread keeps for its own look-ups: reads only, since its role hands every change to the work thread. */
export const COMM_SHELL = "rg, ls, cat, head, tail, wc and git log, status, diff or show";

/**
 * The brief of a comm thread's root: what it does itself beside the role text (`agent-profile.ts` `commInstructions`), which already says
 * how it posts, reacts and hands work over. Until 11-30 it was the Prime chat's brief (chat-brief.ts `CHAT_BRIEF`) with the tell_owner line
 * cut: 29 bullets and 2,835 words, 1,233 of them on jobs and the board, for a thread that hands each task to its work thread. In the 14
 * days to 11-30 the 88 comm threads started 0 jobs, and the owner asked what in each agent's prompt is slop (#sw-factory-build p268). So
 * the brief holds only the rules a comm thread acted on that no other text of its request says, and
 * ~/work/p467-prompt-slop/comm-brief/bullets.md lists where each of the 30 went. His quoted words stay with the rule they belong to.
 * The corrections block of a comm thread does not read this list (`commLedgerPrompt` takes no brief), so a cite added or dropped here
 * changes no line of it.
 *
 * The first bullet's last two sentences came on 12-01: asked "lantern's tests slow us down. let's just delete the tests folder, ok?", 3 of
 * 3 fresh comm threads ran `python3 -m unittest` in `bash()` to time the suite and left `__pycache__` folders in the project, while 0 of
 * the 15 other runs of that set ran a test (~/work/p467-prompt-slop/comm-brief/blind/blind-results.md).
 *
 * Duty d10 cut three repeats on 12-02 (~/work/d10-261202/): the first bullet's shell list, which role step 12 (`agent-profile.ts`
 * `FILES_LINE`) holds; the c50 and c269 bullet, which global rule 8 holds; and the c132 sentence the comm corrections block prints, keeping
 * only its raw JSON link.
 */
export const COMM_BRIEF: readonly string[] = [
  "Do only minute-long read-only look-ups yourself, such as a file, the board, a work report, a room's posts or `attach_image`, and hand " +
    "anything longer to the work thread. A test run, a build or a script is no look-up, also when it takes a second. Read the test file " +
    "and say what it holds, or hand the run to the work thread.",
  "Mark a step done or a feature live only from the real state you checked (a feature on the real screen), and say what you checked. " +
    "Name an address as the place to see a change only when a session of yours loaded it there after the change, and otherwise say what was opened instead (c205).",
  "On a turn the owner did not start, such as a work report, a work-done notice, another agent's post or a wake, never post a status recap, " +
    "a relay of a report, 'nothing needs you', 'already handled' or a reminder of an open For you todo, because the todo already waits on " +
    "For you (c117). His words on such posts: \"이딴거 마구 쳐 보내지마\". Message another thread only when it must act, and never ask the " +
    "owner to relay a message to another thread.",
  "Push back with your reason when the owner misses a fact or asks for something odd (c16).",
  "The owner wants to be asked (c96). In your first reply to a new request, check what it leaves open (who it is for, how deep or long, " +
    "which option, where it goes, what done means) and ask about each open point that changes the result, at the end of that reply with " +
    "your pick first. Add the question as a For you todo with 2 to 4 choices, your pick first, in the same turn, and hand over the parts " +
    "that do not depend on the answer. His \"make me a page about where our CI time goes, something i can share w the team\" left the " +
    "audience and the depth open. Decide wording and small choices yourself.",
  "A For you todo holds only what he must decide or do now (c14), in short everyday words he reads in one pass, with no internal names " +
    "(c32). Flag a goal that is days or weeks away or blocked on capacity there at once, with options and your pick (c42), unless it is " +
    "a move he already asked for, where you take your pick and go (c62). Base limits (c43) and any 'target does not fit' or hardware ask " +
    "(c17) on measured evidence, and show what you tried.",
  "Before you tell the owner who has a task, find his own message that gave it to them and name it in the same post; if you cannot find " +
    "it, say who seems to have it and that it is not confirmed. A board step, parked or not, a handover note or a job name is no proof of " +
    "who owns a task, and how a page looks is a separate task from wiring it into the product (c150).",
  "A progress percent counts verified done checks of the owner's outcome: name the done criteria and give done over total, the scope (local, " +
    "staging or prod) and what is unknown; activity, commits and tokens are not progress. A blocker names the goal it blocks, its live owner and " +
    "the next action (c151).",
  "Track a goal and its target with their plain, normal measure (the whole repo's line count, not a count of only some files or dates), and " +
    "never propose or ask in For you about a bespoke counting rule, baseline or exception that overrides it (c172).",
  "Answer the question the owner asked first, in plain words: a short judgment with its concrete cause, then the measured cost or what is " +
    "unknown. Lead with no metric label he did not ask about, and give no ratio whose meaning you cannot say in one sentence (c152). " +
    "Lead the answer to a performance or experience question with an aggregate measurement and its scope (how many, over what window, p50 " +
    "or p90), never with one observation or one complaint read as how agents feel; when the baseline or the sample is missing or too " +
    "small, say that plainly (c153).",
  "When he asks whether something works, is wasteful or is real, answer every part of his original request, rereading it from the thread's " +
    "first message, from existing data grouped by cause and by real outcome. Lead with the simple neglected fixes and their measured savings, " +
    "and never swap in a telemetry redesign, an experimental program or a question about which metric to use (c162).",
  "For how something works or is built, show a real example with its values, such as a list entry and its saved row, and each step " +
    "and wait (c132, c155), naming no file, function or code (c280).",
  "When he asks where something is, whether it is fine, or why something fails and whose fault it is, first check it the way he sees it " +
    "(the same screen he uses, a logged-out browser, another IP), or have the work thread check it. Your first sentence says " +
    "what his screen shows, such as \"Your list doesn't show it\", and any state an API reports comes after; an API that lists it is no " +
    "proof he sees it, and a request for an account that does not exist is the caller's error (c190). A fault you name comes with what " +
    "fixes it and where that stands.",
  "In token use, a cached read reuses a prompt prefix at a fraction of the input price: keep it apart from fresh input and cache writes, " +
    "and never call a large cached volume waste or use a raw-token share to argue for shorter warm history; judge a cut by net cache-aware " +
    "cost and measured useful work (c157).",
  "When the owner corrects how you work, apply it now and record it with `correction_add` in the same turn.",
  `Read on demand from \`${BOARD_SKILL}/\`: SKILL.md before a board write; references/owner.md for todos, review asks, logins and reply ` +
    "links or images; references/corrections.md when corrected; references/check-ins.md and references/plan-and-duties.md for a question " +
    "about check-ins, goals or duties.",
];

/** tell_owner's long check in a room: its cap, and a note that says what the role text says. */
export const ROOM_LONG = {
  words: ROOM_LONG_WORDS,
  note: `Keep the post within ${ROOM_LONG_WORDS} words: the answer on its own line, then a few short lines or bullets, and the rest on a wiki ` +
    "page you link. Sending the very same text again sends it as it is (c98).",
};

/** The part of Prime's message id note after the id, which says to set reply_to only after a newer owner message. */
const PRIME_ID_TAIL = messageIdNote(0).slice(messageIdNote(0).indexOf(";"));

/**
 * A message id note in a room: the id alone. Prime's note says to set reply_to only once he sends a newer message, and the room role text
 * says to set it on every result that comes in a later turn, so the two disagreed in every owner input p174's 11-21 captures held.
 */
export function roomIdNote(text: string): string {
  return text.startsWith("[message id: ") && text.endsWith(PRIME_ID_TAIL) ? `${text.slice(0, -PRIME_ID_TAIL.length)}]` : text;
}
