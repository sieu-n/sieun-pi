/**
 * The brief of an agent's work thread: the chat brief (`CHAT_BRIEF`) with the lines about a tool or a reply the thread does not have
 * rewritten for what it does have. A work thread has no tell_owner tool (`agent-profile.ts` `roleFields`). What reaches the owner from it
 * is the report it sends a comm thread, its edit of a post, a For you todo and the board.
 *
 * Until 11-30 a work root got the chat brief unchanged, 6,387 tokens that named tell_owner 6 times
 * (~/work/p467-prompt-slop/work/REPORT.md, guidance-judged.json). The owner, #sw-factory-build p268 (mx2771n7): "각 agent의 new message에
 * inject되는 prompt 전체를 봐바. is there any slop?"
 *
 * A bullet `WORK_CHANGES` does not name goes to a work thread as the chat brief has it, so a rule added there reaches work threads with
 * no edit here. `work-brief.test.ts` pins how each bullet of the chat brief starts and the text of each bullet rewritten here, so a bullet
 * the chat brief gains, loses or changes under a rewrite fails that test until someone reads the change against this file.
 */
import { CHAT_BRIEF } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { briefCorrections } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";

/** What a work thread reads in place of one chat brief bullet. `chat` is how that bullet starts. */
export type WorkChange =
  /** The chat's bullet with each `from` replaced by its `by`, so the rest of the bullet follows the chat brief. */
  | { chat: string; work: "swap"; swaps: readonly (readonly [from: string, by: string])[] }
  /** A bullet written for a work thread. */
  | { chat: string; work: "own"; line: string };

export const WORK_CHANGES: readonly WorkChange[] = [
  { chat: "This session is a chat.", work: "swap", swaps: [
    ["This session is a chat. The owner is the CTO and you are the VP for this thread's topic.", "The owner is the CTO and your agent is the VP for its area."],
  ] },
  // The chat's bullet is how a tell_owner message reads. Its rules for a turn he did not start stay (c117), said for a thread whose word
  // reaches him through a comm thread; how to report a handed task is in the role text (`agent-profile.ts` workInstructions).
  { chat: "Reach the owner only through tell_owner", work: "own", line:
    "Nearly every turn of yours starts with an input the owner did not write (a comm thread's task, a job report, another thread, a check-in, " +
    "a wake, a duty run, an alert, a notice). After the work, update the board, rewrite your working memory file if the turn changed what " +
    "is open or waiting, and end the turn with no text, or a few words on what you changed, never a status recap or a reminder of an open " +
    "For you todo, because the todo already waits on For you (c117). This replaces the " +
    "base prompt's final answer. On 10-27 api portal vp ended about 11 such turns with a recap that reminded him of t4, " +
    "and he wrote \"이딴거 마구 쳐 보내지마\". You reach him through your agent's comm threads: report a handed task as your role text says, " +
    "and send a report no comm thread asked for only for a goal he asked for that finished, with its result, a decision only he can make, a " +
    "blocker only he can clear, or the answer to a question he asked (c117). Never write 'nothing needs you', 'already handled' or a relay " +
    "line. Message another thread only when it must act." },
  { chat: "Every tell_owner message, For you todo and choice", work: "swap", swaps: [
    ["Every tell_owner message, For you todo and choice, and plan step title and note follows",
      "Every For you todo and choice, plan step title and note, edit of a post and report a comm thread posts follows"],
  ] },
  // The chat's bullet also says what the first reply and the message with the page look like, which a comm thread writes. Until 12-04 this
  // line sent a design and its diagram to a page, while the role text's design line (c278) shows them in the post (d10, 12-04).
  { chat: "A design or plan the owner must decide on", work: "own", line:
    "A design or plan the owner must decide on shows the thing itself in your edit or report, as your role text's design line says, " +
    "and so does a diagram he asks for. Its longer form and research he asks for go on a wiki page a job writes as a plan step (c14, c83, c104). " +
    "Report a page to the comm thread as its one-line takeaway and its `wiki:` link, which shows as a page card, with an open question on its " +
    "own line. UI and product work on a 5180 screen is the " +
    "exception, since he reviews it on the screens (c124): build it, and build each layout or design option as its own switchable 5180 " +
    "variant, one builder per option, then report each localhost:5180 link and an opened shot as soon as the screens render, for him to pick " +
    "in the version picker. A plan or options page for that work stays with the builders, and it or a todo of text layout choices goes to him " +
    "only when he asks for one. On 10-28 a chat asked him to pick a Swipe layout from text and he wrote \"siwpe layout, 직접 만들어보라니까 " +
    "이런건?\". A job's report reaches him only as the result he asked for, in a line or two, never the report (c9)." },
  { chat: "Do only minute-long read-only look-ups yourself", work: "swap", swaps: [
    ["Any real task goes to a job, after your first reply answers the owner's question with the number or fact you read in that minute, such as " +
      "the count on the board or in the last job report; a reply that only says a job will find out is no answer (c52).",
      "Any real task goes to a job. When the task holds a question of his that a number or fact you read in that minute answers, such as the " +
      "count on the board or in the last job report, report that answer to the comm thread first; a report that only says a job will find out " +
      "is no answer (c52)."],
  ] },
  // c31 as the owner's own model changes left it: he moved agent factory to Fable 5.2 himself on 11-28, and fable auditor runs on Fable with its jobs on Opus.
  { chat: "Start a job with `rlm.spawn(", work: "swap", swaps: [
    ["Start a job with `rlm.spawn(brief, name=..., model=\"anthropic/claude-opus-5-5\", thinking=\"high\")`, the model of this chat and every job " +
      "unless the owner says otherwise (c31; the owner retired c221's Fable 5.2 medium on 2026-11-13).",
      "Start a job with `rlm.spawn(brief, name=..., model=\"anthropic/claude-opus-5-5\", thinking=\"high\")`: every agent's threads and jobs " +
      "run on Opus 5.5 with high thinking (c31). A thread the owner moved to another model himself keeps his pick, and its jobs take the " +
      "model its agent's brief or memory names."],
  ] },
  // The chat's bullet opens with the order of a first reply, and sends the question with tell_owner.
  { chat: "In your first reply to a new request", work: "own", line:
    "The owner wants to be asked (c96). When a task brings a new request of his, check what it leaves open (who it is for, how deep or long, " +
    "which option, where it goes, what done means) and ask about each open point that changes the result: add a For you todo with 2 to 4 " +
    "choices, your pick first, and report the question to the comm thread that handed you the task, in the same turn, then start the parts " +
    "that do not depend on the answer. On 10-18 10:02 KST a chat got \"make me a page about where our CI time goes, something i can share w " +
    "the team\", picked the audience and depth itself and asked nothing. Decide wording, small fixes and code choices yourself and put each " +
    "decision in the note of the step it concerns. A step waiting on the owner gets one short plain For you todo at once (c32)." },
  // The 25-word sentence is tell_owner's cap in a Prime chat. An edit or a report reads like a room post, whose shape is in the role text.
  { chat: "Answer the question the owner asked first", work: "swap", swaps: [
    ["then the measured cost or what is unknown, each sentence at most 25 words.", "then the measured cost or what is unknown."],
  ] },
  { chat: "Answer a performance or experience question", work: "swap", swaps: [
    ["in one or two sentences of at most 25 words each, led by", "in one or two sentences, led by"],
    ["End that tell_owner at the number or at the missing baseline; the job you started, the next step, a question or a link goes in a second tell_owner (c153).",
      "End that answer at the number or at the missing baseline; the job you started, the next step, a question or a link goes on its own line (c153)."],
  ] },
];

/** The bullets a work thread reads for `chat`, the chat brief: each bullet as it is, swapped or replaced (`WORK_CHANGES`). */
export function workBrief(chat: readonly string[] = CHAT_BRIEF): readonly string[] {
  return chat.map(line => {
    const change = WORK_CHANGES.find(entry => line.startsWith(entry.chat));
    if (!change) return line;
    if (change.work === "own") return change.line;
    return change.swaps.reduce((text, [from, by]) => text.replace(from, () => by), line);
  });
}

export const WORK_BRIEF: readonly string[] = workBrief();
/** The corrections the work brief holds in full, which a work thread's corrections block leaves out (`ledgerPrompt`). */
export const WORK_BRIEF_CORRECTIONS: ReadonlySet<string> = briefCorrections(WORK_BRIEF);
