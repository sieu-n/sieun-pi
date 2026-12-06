/**
 * The agent a durable thread belongs to, and what its folder gives every conversation of that thread.
 *
 * apps/chat writes an `agent.ref` chat.doc into the root conversation of each work thread, each root job thread filed under an agent and
 * each comm thread (`apps/chat/docs/agent-model.md`, phases 3 and 4). The agent folder (`~/.pi/agent/agents/<slug>/`) holds `brief.md`, which
 * every conversation of the thread reads as one more Prime context file (`prime-prompt.ts`), and `harness/harness_state.json`, a Prime
 * harness store that is the thread's local store in place of its per-thread one: the digest merges it over the global store, and the
 * kernel's `RLM_HARNESS_STATE_DIR` points at it, so `rlm.harness` and `refine.run()` write agent memory. A thread with no ref, or a ref of a
 * bad shape, keeps its own store and no brief.
 *
 * The ref's role also sets the root conversation's tools and instructions (`applyAgentRole`), in the commit that writes the ref and again
 * each time pi-host opens the thread, so a release that changes a role's text reaches every thread of that role: a comm thread loses the
 * coding tools that change files and gets `stop_work` (`comm.ts`), a work thread loses `tell_owner` and the tools it never calls
 * (`WORK_REMOVED_TOOLS`), also before its comm thread exists, and a job thread loses the tools that speak to the owner or act on a room's
 * posts (`JOB_REMOVED_TOOLS`).
 * pi-host keeps what it wrote in the `agent.role` document, so it changes or clears only a value it set itself.
 */
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { AgentDoc, defineDoc, ROOT_CONVERSATION_ID, type AgentState, type ConversationId, type DocumentReader, type Tx } from "@earendil-works/pi-durable";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { HARNESS_EMPTY, isHarnessGlobal, type Overlay, parseOverlays } from "./fence.ts";
import { parseRefuseHosts } from "./fence-net.ts";
import { ownGlobalHarness } from "./own-ledger.ts";
import { threadHarnessDir } from "./prime-harness.ts";
import { ChatDoc } from "./chat-doc.ts";
import { COMM_SHELL } from "./room-post.ts";
import { getHarnessStatePath, getLocalHarnessStateDir } from "./vendor/prime-harness.ts";

/**
 * An `agent.ref` value: the agent's id, its folder on this box, and what the thread is to it. `work` is the agent's work thread, with `comm`
 * the id of its main comm thread once it has one, its DM's or else its first room's; `job` is a job filed under it; `comm` speaks for the
 * agent in room `room` (a DM `dm_<slug>`, a channel `ch_` or a Solo room `so_`) and hands work to the work thread `work`. `test` marks a walk's
 * throwaway agent (apps/chat `POST /api/agents {test: true}`), whose refine keeps every lesson in its own store (`refine.ts`). `overlays`, on a
 * test agent alone, names the checkout copies its fence shows at real checkout paths (`fence.ts` `Overlay`). `corrections`, on a test agent
 * alone, is the absolute path of the ledger its prompt, its board skill and its fence show in place of the owner's (`fence.ts` `NamedLedger`).
 * `refuseHosts`, on a test agent alone, are the hosts its egress proxy closes to it (`fence-net.ts` `parseRefuseHosts`). `rulesAt`, on any
 * agent, sets when a path-scoped rule file loads (`scoped-rules.ts`): "touch" at the first call that touches its paths, a read included,
 * and "before-write" before the first write or edit tool call under them runs, instead of on the first write's result. apps/chat sets it
 * with `PUT /api/agents/:id/rules-at` or at a test agent's create. Any other value reads as absent.
 * `harnessGlobal`, on a test agent alone, is the global harness store it reads in place of the owner's (`fence.ts` `harnessGlobalRefusal`,
 * `globalHarnessOf`).
 */
export type AgentRef = (
  | { agent: string; dir: string; role: "work"; comm?: string }
  | { agent: string; dir: string; role: "job" }
  | { agent: string; dir: string; role: "comm"; room: string; work: string }
) & { test?: true; overlays?: Overlay[]; corrections?: string; refuseHosts?: string[]; rulesAt?: "touch" | "before-write"; harnessGlobal?: string };
export type AgentRole = AgentRef["role"];
export const AGENT_REF_DOC = "agent.ref";

const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** The ref in a chat.doc value, or undefined for any other shape. */
export function parseAgentRef(value: unknown): AgentRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { agent, dir, role, comm, room, work, test, overlays, corrections, refuseHosts, rulesAt, harnessGlobal } = value as Record<string, unknown>;
  if (!isId(agent) || typeof dir !== "string" || !isAbsolute(dir)) return undefined;
  // A real agent's ref with overlays reads as no ref, as does a test agent's with a pair that is not two absolute paths.
  const pairs = overlays === undefined ? undefined : test === true ? parseOverlays(overlays) : undefined;
  if (overlays !== undefined && !pairs) return undefined;
  // Likewise a ref with a corrections file that is not a test agent's or not an absolute path.
  if (corrections !== undefined && (test !== true || typeof corrections !== "string" || !isAbsolute(corrections))) return undefined;
  // Likewise a ref with closed hosts that is not a test agent's or not a list of host names.
  const closed = refuseHosts === undefined ? undefined : test === true ? parseRefuseHosts(refuseHosts) : undefined;
  if (refuseHosts !== undefined && !closed) return undefined;
  // Likewise a ref with a global harness store that is not a test agent's or neither "empty" nor an absolute path.
  if (harnessGlobal !== undefined && (test !== true || !isHarnessGlobal(harnessGlobal))) return undefined;
  const flag = {
    ...test === true ? {
      test, ...pairs ? { overlays: pairs } : {}, ...corrections ? { corrections } : {}, ...closed?.length ? { refuseHosts: closed } : {},
      ...harnessGlobal ? { harnessGlobal: harnessGlobal as string } : {},
    } : {},
    ...rulesAt === "touch" || rulesAt === "before-write" ? { rulesAt } : {},
  };
  if (role === "job") return { agent, dir, role, ...flag };
  if (role === "work") {
    if (comm === undefined) return { agent, dir, role, ...flag };
    return isId(comm) ? { agent, dir, role, comm, ...flag } : undefined;
  }
  if (role === "comm" && isId(room) && isId(work)) return { agent, dir, role, room, work, ...flag };
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------------------
// What a role sets on the root conversation.

/** The deferred tool a comm thread is offered (`comm.ts`); no other thread loads it. */
export const STOP_WORK_TOOL = "stop_work";
/**
 * The tools a comm thread does without. The coding tools: it reads files, and it hands any change to the work thread. And three tools a
 * comm thread had no use for. In the 14 days to 11-30 the 88 comm threads on us-metal02 called list_saved_messages 0 times and poteto_mode
 * 4 times (`python3 ~/work/p467-prompt-slop/comm-brief/measure.py`). In the 14 days to 12-01 the 95 comm threads called send_message 7
 * times in 6,532 requests, each with a `to` naming a channel. The 4 calls from a DM posted nothing, though 3 returned "Sent.", and the 3
 * from a channel posted where tell_owner posts (`python3 ~/work/p467-prompt-slop/rows/comm-send-message/measure.py`). No text a comm
 * thread gets asks for any of the three. It keeps save_message and remind_me, whose reminder wakes it, and `stop_work`, which its
 * hand-over step names.
 */
export const COMM_REMOVED_TOOLS = ["write", "edit", "bash", "subagent", "list_saved_messages", "poteto_mode", "send_message"] as const;

/** Whether a room is a group room, a channel (`ch_`) or a Solo room (`so_`), whose posts the owner and other agents share. */
const isGroupRoom = (room: string): boolean => room.startsWith("ch_") || room.startsWith("so_");

/**
 * The root conversation's instructions for a comm thread: the DM text for a `dm_` room, the group text for a channel or a Solo room, with the
 * platform agent's steps (`platformFeedbackStep`, `memoryStep`) by `platform`.
 */
export function commInstructions(ref: { agent: string; room: string; work: string }, platform: PlatformAgent): string {
  return isGroupRoom(ref.room) ? groupCommInstructions(ref, platform) : dmCommInstructions(ref, platform);
}

/**
 * A step as its opening sentence and one rule per line under it. Until 11-30 the hand-over step was one line of 428 words and the post
 * step one of 2,199 (~/work/p467-prompt-slop/room-comm/REPORT.md), so no rule had a place of its own.
 */
const ruleLines = (lead: string, rules: readonly string[]): string => [lead, ...rules.map(rule => `- ${rule}`)].join("\n");

/**
 * The steps a comm thread takes with its work thread, in a DM or a group room. On 11-20 the owner saw 👀 stay on his #sw-factory-build p72
 * after its answer, ✅ on most of his posts, and results land in the thread of a newer post (p44, the compaction answer to p37,
 * sat under p27), and wrote "시작하면서 눈까리 붙였으면 끝났을 떄 떼야지 / 체크도 남발하지 마 제발 the final outcome should ALWAYS act like a Slack thread".
 * So a later result names its post with reply_to.
 * 👀 first came off with the first reply. On 11-21 he asked (p128) how his #dev-app-search-prospect p14 and its follow-up p16 moved through
 * the threads, and the trace (wiki domains/devops/sw-factory-threads/message-flow-example.html) showed p14 with no mark for 27 min after its
 * checklist went out, p16 answered with only a checklist for 5.6 min although the comm thread held the earlier findings, and 3 fresh jobs
 * for p16 plus a page writer started beside its researchers. So 👀 stays until the work ends, as p75's "끝났을 떄 떼야지" says, a follow-up
 * gets its answer at once with the proof after it (c52, c132), and the work thread steers or seeds one job and starts a writer last.
 * From 11-25 (56f10712) the hand-over step said to post nothing when the first look found no fact. In the 3 days to 11-28, 9 of his 88
 * posts that needed a reply had a comm turn that ended within 2 min and posted nothing (~/work/first-reply/measure.md): his
 * #sw-factory-build p250 got its first reply after 14 min, his two posts in #1128-api-portal-v2-dev had only 👀 after 21 min, and that comm
 * thread reasoned "one instruction asks for a quick reply while another says to stay silent". He had asked for the reply on 11-19
 * (ch_30b50688/p4, c224): "이런 메시지 보면 일단 일차적으로 보고 ~1분 안에 알겠다고 답장해". So a first reply always goes out: what the agent
 * understood, and a fact when it has one.
 * Until 11-30 the hand-over step also had the comm thread tell the work thread that an edit holds no status of its jobs and that a page
 * writer starts after the other jobs report. The work role text says both itself (`workInstructions`), so each hand-over repeated them.
 * Until 12-01 the work thread sent a one-line report after its last edit, and the comm thread took 👀 off when it came. In the 14 days to
 * 11-30 that was 249 messages and 235 comm turns, 47 of them cold, for $105.24, and 👀 came off 0.31 min after the edit at the median
 * (~/work/p467-prompt-slop/edit-report/REPORT.md). A reaction and a For list mark belong to the agent, whichever of its threads calls
 * (apps/chat `reactAsAgent`, `markForMe`), so the work thread now makes both calls itself and sends no report for an edit, and pi-host
 * counts the edit as the report (`comm.ts` `RoomEditsDoc`). A result the comm thread must post or act on still comes as a report.
 */
function workSteps(work: string, room: string): string[] {
  return [
    "When you start on a post whose work runs past this turn, put 👀 on it with `set_emoji(message_id, \"eyes\", true)`. " +
      "👀 means its work still runs, so keep it on through a first reply while the work thread works on the post, and take it off with `set_emoji(message_id, \"eyes\", false)` when the work ends: in the turn in which you post the result, or the work thread does after its last edit of your post. " +
      "A post you answer in full in this turn, such as a quick question, gets the answer and no 👀, the way a person in Slack just replies. " +
      "Your reply is the outcome, the way a person answers in a Slack thread, so put no ✅ on a post you replied to. " +
      "Put ✅ on a post only for a quick ask you did where a reply would add nothing, such as \"pin that\", and take 👀 off then too. " +
      "A post a reaction answers, such as \"ok thanks\", gets that one reaction and no 👀. Keep ✅ and 👀 out of your post text too.",
    "React to posts with fitting emoji the way people do in Slack, such as 👍 to acknowledge, 🙏 for thanks, 🎉 on a ship and 😅 on a slip. When a reaction says it all, such as an acknowledgment with nothing to add, react and post nothing.",
    "Answer a status question, such as what the agent works on, from its working memory, the \"# Working memory\" part of your prompt, and from the board, which you read with chat_board. " +
      `Read the work thread's live state in ipython with \`await agent_observe.get_agent(${work})\` or \`await agent_observe.recent_messages(${work})\` only when the question needs what it does this minute and neither says it. Never ask the work thread for its status.`,
    `Hand any task that takes more than a minute to the work thread by running \`await agent_message.send(task, receiver_role="sibling", receiver_name=${work})\` in ipython, since agent_message is a Python module in the kernel, not a tool. Steer it the same way with \`mode="steer"\`, and stop its turn with stop_work.`,
    ruleLines("When you hand a task over, name his post's [message id] in the task, and post nothing that only reports the hand-over: your 👀 already shows it.", [
      "If you can answer in full yourself, answer and hand nothing over.",
      "Within about a minute, take a first look and reply with tell_owner, with no `reply_to` when his post started this turn (c224, #dev-search-general p4: \"이런 메시지 보면 일단 일차적으로 보고 ~1분 안에 알겠다고 답장해\").",
      "That first reply is one plain sentence that shows you got it, with what he wants in your own words, as in \"got it, a Fable advisor that reviews and talks to you, while Opus keeps doing the work\", with no colon in it, since \"got it:\" reads as a label, and on the next line a fact you know now when the look found one. For a design ask, that sentence is the whole first reply, and its question ends the answer.",
      "👀 alone is never your first reply: when the look found no fact yet, that one sentence is the whole post, and it goes out in the turn that hands the task over.",
      "It says what he wants, never what you or the work thread do next.",
      "No post promises a result, such as \"build times per page are coming here next\" or \"I'll report back\", and none says what you are doing, such as \"on it\" or \"running the tests now\" (#1124-cost-management p21, c104).",
      "A first reply is the one post for his ask: a question the work needs goes at its end, after your pick, never as a post of its own.",
      `In the task, tell the work thread that its last edit of your post, \`edit_message("reply:${room}/<his post's [message id]>", <the whole post>)\`, carries the answer and that it posts nothing new, or, if your first reply did not go out, that its report to you leads with the answer.`,
      "The work thread edits that post into the answer when its work ends, then takes 👀 off his post and marks it on the For list itself, with no report to you.",
      "When its report or the work-done notice comes, read the post, edit it yourself only if the answer is missing, and post again only for a new question to him.",
      "If your first reply did not go out, post the answer from the report as your one post, with `reply_to` set to his post.",
      "Then take 👀 off.",
      "A `[work-done: no-reply]` that comes while the work thread's jobs still run, with the post still unanswered, ends only its first turn, so keep 👀 on: the work thread takes it off after its last edit, or reports.",
    ]),
    "A follow-up in a thread you already worked on gets its answer within a minute from what you already hold: the thread so far with the edited answer, an earlier report and its page. " +
      "Open with the answer, draw the flow as a ```mermaid block when it reads shorter as one (c52), and show one real example, such as a saved row, when you hold one (c132). " +
      "Keep 👀 on and hand any missing proof to the work thread in the same turn, naming the earlier post and its board step, and tell it to steer the job that did it if that job still runs, else to start one job that starts from its findings, never a fresh round of research jobs, and to correct your answer in an edit if the proof differs.",
  ];
}

/**
 * The step that has a comm thread shape its posts the way rule 5 of ~/.prime/agent/AGENTS.md (sieun-pi config/AGENTS.md) asks. Without
 * it a comm thread followed the chat brief's line that a diagram the owner asks for lives on a wiki page: on 11-03 the owner asked vent in #vent-dev "idk can you explain in
 * diagram", and vent's comm thread answered in prose and handed a wiki page to its work thread, reasoning that a mermaid block would not
 * render in the room. Until 12-03 it sent a design's longer form to a page and cited c83, which says a design is never spelled out in chat,
 * while the design line of the steps (c278, 12-02) shows it in the post at any length (d10, 12-03). Since c104 itself says this (d10,
 * 12-04), the step no longer says it replaces c104's line.
 */
function richPostStep(): string {
  return "Shape each post for the eye, as rule 5 of ~/.prime/agent/AGENTS.md says. The room renders markdown, links, images and a ```mermaid block as a drawn diagram. " +
    "When someone asks for a diagram or a picture, or a flow reads shorter as one, draw it yourself as a ```mermaid block in your post, and one short sentence beside it. " +
    "A diagram or explanation he asks for goes in the post, and so does a design, as the design line above says (c278).";
}

/**
 * The line that has the thread above a builder open a screenshot before it posts it (c118, filed on 10-19 for Prime chats: "Before reporting a
 * UI job done or sending its screenshots, open each shot and compare it with the real apps"). Prime's tell_owner holds a shot once when its
 * chat opened no image in the turn (chat-guard.ts `UI_HANDOFF`), and on pi-host that check runs only in a comm thread's tell_owner. A work
 * thread posts through edit_message, which has no such check, and until 11-30 neither role text named screenshots. From 20:00 KST 11-29 to 01:01 KST
 * 11-30 API portal's work thread opened 0 images and put 23 screenshot embeds into its edits, each opened only by its builder job
 * (~/work/p444-shots-opened/count.md), and its comm thread opened the MCP page's shot and still wrote that it was "like
 * SocialCrawl's" (#1128-api-portal-v2-dev p32). The owner, p48 (mx210zk0): "for the MCP connection UI you made, it's absolute slop. have a
 * look at Socialcrawl and actual virev.ai". `what` is how the role hands a screen on and `back` where a bad one goes; `shots-opened.ts`
 * logs each open.
 */
export function shotLine(what: string, back: string): string {
  return `Before you ${what}, open each screenshot yourself with \`await attach_image(path)\` in ipython. ` +
    "Compare its frame, spacing, buttons and how much text it needs to explain itself with the reference he or the brief names, or else with the same kind of screen in the real app (c118). " +
    `A job's own look at its shot is not yours. A screen that looks unlike its reference goes back to ${back} with what differs, never to him as done. ` +
    "No post calls a screen \"like\" a reference you did not open beside it.";
}

/**
 * The post the owner called a model on 11-21 (dm_agent-factory, msg mwqtp2l1, "정말 훌륭한 메시지였어"), agent factory's answer to his
 * mwqtnpb6. A room's word cap was set so that it passes (`long-edit.ts` `ROOM_LONG_WORDS`), which `room-post.test.ts` and
 * `long-edit.test.ts` check. The role text showed it until 11-30, and the sw-factory skill's references show it now. Its closing line,
 * "I'll come back with a before and after once it's live.", is cut, since on 11-25 the owner called such a promise line slop
 * (#1124-cost-management p21, msg mww1eid8, c104).
 */
export const MODEL_POST = `yes, all three are running.

The way I read your intent, sw factory should feel like Slack with coworkers. You drop a message, an agent answers like Prime chat would, works in the background and comes back with the result.

Here's what's moving toward that:
- why replies here feel stiffer than Prime's, compared with the real prompts
- replies that read like a normal message, with line breaks and a pick before any question
- unslop loading the way it does in Prime`;

/**
 * Real posts from the rooms as bad and good pairs, which `slackPostStep` shows after its rules (owner, dm_agent-factory msg mwqvt8s4,
 * 11-21: "few shot example을 좀 넣어봐 이런것들은"). Until 11-30 the step showed 13 pairs and the post he called a model, 1,305 of its
 * 2,199 words, in every request of every comm thread. These four stay because no guard checks their rule and he corrected each one: a
 * plan of the agent's own steps (#sw-factory-build p158, his p159, c234: "이런건 내부적으론 알아서 하고, 밖에서 보낼땐 slop slop slop
 * fucking disgusting try again"), a question with no pick first (his dm_agent-factory p54), several questions answered out of order
 * (#dev-api-portal p10, his p52) and options with none explained (his #sw-factory-build p97). The other nine and the model post show
 * rules that tell_owner or edit_message already holds or refuses (`crammedLine`, `ROOM_LONG`, `relayWords`, `shopTalk`, the table hold),
 * or that a rule sentence states alone, and they live in the sw-factory skill's references, for whoever changes this text
 * (~/work/fable-injected-prompt/round2/layout-tables-gaps.md, part d, has the hold counts). Each post is cut to its first lines where the
 * rest adds nothing.
 */
export const ROOM_EXAMPLES: readonly { case: string; bad: { at: string; text: string }; good: { at: string; text: string } }[] = [
  {
    case: "The first reply in a channel thread",
    bad: { at: "#sw-factory-build p158", text: "I'll map how it really works first, then write one proposal with options and my pick. It will cover these:\n\n- [ ] how it works today, every service and store, with one diagram" },
    good: { at: "#sw-factory-build p5, sent 7 s after his p4 (c224)", text: "Makes sense, Accounts moves into a tab under Settings and leaves the top bar." },
  },
  {
    case: "A question back",
    bad: { at: "dm_agent-factory p59", text: "not really, it's only listed by name, and I never opened it this session.\n\n- my pick\n  - put unslop's full text into every comm thread's prompt, so none can skip it" },
    good: { at: "dm_agent-factory p71", text: "my pick is a done-claim auditor, since it catches what hurts most today.\n\nI'd start with done claims only. Sound right?" },
  },
  {
    case: "Several questions in one post",
    bad: { at: "#dev-api-portal p10, cut to its first lines, under his p6, which asked why a call returned 202 and whether that had changed", text: "Scalar Test now sends max_pages=1, so list reads answer right away on staging. Prod gets it at the next promote.\n- [x] Only the 40 paged list reads were job-based, because Scalar left max_pages unticked and started a 10-page job." },
    good: { at: "#dev-api-portal p55, cut to three of its bullets and put in plain words under c280, after he asked again in p52 whether a plain call used to answer at once, when that changed, why, and how it is now", text: "Yes, a plain call used to answer at once, and it changed on 09-21.\n- On 09-21 the page limit went from 5 pages answered at once to no limit by default, and any call for more than 1 page became a job.\n- It came from your \"DON'T CAP IT AT 5 pages, make it unlimited ... ALWAYS ... rename pages as max_pages\".\n- Today a call for nike's feed with no page count still comes back as a job on prod and staging." },
  },
  {
    case: "A list of options",
    bad: { at: "d4 blind run of 11-22, ch_a875dc52 p2", text: "They split it two ways: snooze hides the task until later, and a reminder pings you while it stays visible.\n\n- Gmail, Linear and Asana snooze to presets like tomorrow or next week, then put the item back on top.\n- Linear brings a snoozed item back early when someone comments on it.\n\nMy pick is Linear's way." },
    good: { at: "written for this case on 11-22, after the owner's #sw-factory-build p97", text: "I'd copy Linear's snooze, because a comment brings the task back early, so nothing waits on a stale date.\n- you snooze a task to Monday, a teammate comments Friday, and it's back on top Friday\n- for us that's a snooze on each task card that a new comment cancels\n- Things' start date would keep a task out of Today, which helps one person more than a team" },
  },
];

/** The pairs as the role text shows them, each post quoted. */
export function roomExamples(): string {
  const fence = (text: string) => text.split("\n").map(line => `> ${line}`.trimEnd()).join("\n");
  return ROOM_EXAMPLES.map(pair => `${pair.case}. Bad (${pair.bad.at}):\n${fence(pair.bad.text)}\nGood (${pair.good.at}):\n${fence(pair.good.text)}`).join("\n\n");
}

/**
 * The step that has a comm thread write like a coworker in Slack. The chat brief it shares with Prime's chats asks for one dry sentence per
 * message and two calls for two points (c97), and rule 5 asks for a table for a comparison. In a room that read as a report: on 11-20 the
 * owner asked Search product, misc. in a #dev-search-general thread for "our definitive catalog", and it posted a 4-column table the thread
 * pane cut off, then two more posts, the last a bare "No." that answered his next post. Asked "does this feel like slack to you?", agent
 * factory answered with two stiff posts, and he wrote "no this is not Chat. this is Slack."
 * Then the step's "no bullet reports" line crammed results into one sentence: agent factory's #sw-factory-build p85 (memory, 4 results) and
 * p95 (reactions, 3 fixes and 2 checks) each came as one long sentence, and he wrote under them (p101) "이런거 답변할때 hierarchical bullet
 * point, checkmark 등 feature를 활용해서 답변해. like multiple todoes, points, …". So a post with several points lists them, and one with
 * one point stays a line. Under p103 and p105 he added (p106) "checks를 먼저 얘기하고, `edit` 방식으로 체크리스트를 체크하거나 때론 수정하는
 * 방식도 추천해.", so a multi-step ask first gets its checks as a `- [ ]` list, and edits of that post tick them off (`edit_message`).
 * The d4 owner-style blind run of 11-20 08:22Z then failed one agent in each set: a lists reply whose last edit flattened its topic groups
 * into one task list with items over 35 words, and a checklist whose last edit opened with three sentences on one line, which the agent
 * read as "the answer on one line". So each item is one short line with detail nested under it.
 * Those runs also led the step to group items under topic bullets of a word or two and to cap the top line at 20 words, and on 11-21 the
 * owner saw dm_agent-factory p51 open with "one table: Prime chat vs ..., file by file." over bare topic bullets with empty boxes under
 * them, which read like a form. He wrote (p54, msg mwqt6ry1) "그리고 이럴때 todo를 리스트하는건 좋은데, 자연스럽게 해야지 메시지면 메시지
 * context에 맞게, channel 도중이면 channel message concept에 맞게. 그리고 follow-up question 물어도 돼 괜찮아 대신 primary suggestion은
 * 꼭 두고". So a checklist opens with a natural sentence for the place, its items are plain sentences with no topic labels, and a
 * question to him carries the agent's own pick.
 * The chat brief's tell_owner line and tell_owner's own text then still asked for one point in one or two sentences with no bullets, while
 * this step asked for lists, and a capture of agent factory's #sw-factory-build comm thread that day held both. So a comm thread gets both
 * texts without their shape rules (`room-post.ts`), and this step is the one place for how a post looks.
 * The 17:52 KST d4 run then failed a checklist for "is it all working?" whose last edit grew from 63 to 95 words: its open Mac items got
 * sub-bullets that repeated the top line ("its last memory sync push was at 14:17 KST today", "I'll check again once it wakes"). So every
 * edit stayed within 80 words, a nested detail must add a fact, and a finished or blocked item says so in its own line.
 * Agent factory listed Hey, Superhuman, Gmail and Linear in one line each for "what are some features other apps provide regarding this?",
 * and he asked under it (p97): "Superhuman's "remind me if no reply" intereseting can you elaborate? 이런거 말할떄는 가장 흥미로운거 하나는 제대로
 * 설명해야지^^". So a list of options explains its most interesting one.
 * The step once said to open an answer to an older post with his line quoted as `> ...`, which suits a chat with no threads. On 11-21 in
 * #dev-app-search-prospect the comm thread answered the owner's p9 "is our API serving?" in a turn the work thread's report woke after his
 * newer cost ask p11, opened the post with "> is our API serving?" and set no reply_to, so the answer sat in p11's thread, and he wrote
 * "slop slop slop" under it (p33). So an answer to an older post names it with reply_to and quotes nothing.
 * The same post p33 was also about p13, the cost answer beside it, which put three results in three sentences on one line ("breathing
 * costs about $1,850-2,210 a month ... one tracked brand adds under 2 cents a month. the demo load alone would fit a $148.50 metered
 * GeoNode plan, ..."). So the step says what counts as several results, and tell_owner holds such a line once (`comm-guard.ts`
 * `crammedLine`).
 * On 11-21 agent factory answered him in dm_agent-factory p56 with one paragraph of four sentences (its guess, the cause, the plan and its
 * pick), and he wrote (p57, msg mwqtjlth, c233) "이런것도 엔터, bullet point 똑바로 쓰고." So the answer goes on its own line and each point on
 * its own line or bullet, and tell_owner's `crammedLine` hold already holds such a paragraph once.
 * The step then said to keep each bullet to one point in one or two sentences, and fresh agents still wrote a third: rescored with the
 * list and checklist line checks of 2561162c, 4 of 13 checklist and 5 of 13 list replies of 11-23 held a bullet of three sentences, such
 * as "- 17 tracked files are modified and 9 untracked paths sit around, ... None of them are under packages/pi-host. One odd untracked file
 * is literally named `{kind:`." So a bullet stops at two sentences, a third fact gets its own or a nested bullet, and a pair from
 * #vent-dev p3, no blind ask's answer, shows it, since on 11-23 all 5 checklist reruns copied a rule example taken from their own ask.
 * After that, 1 of 5 fresh lists runs on 11-24 still wrote "- Yes, pi-host's comm guard has tests. `...` holds 8 cases, last changed 9
 * hours ago. I didn't run them.", the shape of all 5 failing list replies of 11-23, so the rule names a bullet that opens with yes or no.
 * Later that day he called a 92-word DM post a model (`MODEL_POST`), which the 80-word check had held once, so a post's cap is
 * `ROOM_LONG_WORDS`. The p174 captures found 7 of 8 channel posts opening "done, ..." over topic lists while Prime's 7 posts had no bullets,
 * so the step's stock openers ("yes", "nope", "not yet", "got it") gave way to a plain opening sentence, and the step was cut to the lines
 * the owner asked for (wiki domains/devops/sw-factory-threads/prime-vs-sw-factory-prompt.html, change 23).
 * Under c234 (#sw-factory-build p159, msg mwqwjznm) a first reply carries no plan of the agent's own steps, a checklist holds only results,
 * and comm-guard no longer asks a post after a hand-over for an open box.
 * The step said to answer two waiting posts in one post, and in p173's blind-reactions run 1 on 11-21 a DM agent merged two owner posts
 * into one that answered only the first, so each post that asks its own thing gets its own answer with reply_to.
 * On 11-24 fable auditor's DM got two sweep posts in our own names, such as "agent factory d4 ... blind_follow_pct read 90%" (p14), and he
 * wrote "slop slop slop slop you talk disgusting" (p15, msg mwtu7pgu) and "일단 미시적으로 니가 말하는 말투 하나도 모르겠고 load unslop skill."
 * (p16, msg mwtu8ihv). Every thread already carried unslop's full text, whose rule 12 keeps real names verbatim, and the 11-21 owner style
 * note "plain-words" (ch_e6bd8de7/p11) had reached this step only as "a plain sentence". So a post names no metric key or job name, and says
 * what he would see. A duty or step id may still follow the thing it names, since c145 asks for ids the room renders as chips, and
 * `author-boards.svelte.ts` chips an id against the posting agent's own board, so another agent's ids stay out.
 * On 11-21 the owner asked API portal why a call returned 202 and whether that had changed (#dev-api-portal p6), and p10 opened with a
 * fix, "Scalar Test now sends max_pages=1, so list reads answer right away on staging.", and never said when or why it changed. On 11-28
 * he asked again (p52): "no the question is the 202 shape; 원래 그냥 보내면 바로 리턴하는 모양 아니었어? - 이게 언제 바뀌었고, - 왜 (어떤 계기로)
 * 바뀌었고, - 지금은 어떻고". So a post answers each of his questions in his order before any fix or status, and p10 and p55 are a pair.
 * On 11-30 the step was one line of 2,199 words that every comm thread got again whole at each role text change (207 resends, 2.1 M
 * tokens in 14 days, ~/work/p467-prompt-slop/room-comm/REPORT.md). Now each rule is one line with his words where he gave them, the
 * rule to end on the last fact is the hand-over step's no-promise line alone, and four pairs stay (`ROOM_EXAMPLES`). Two rules that
 * only a moved example showed got a line: his p62 on a status question, which the model post showed, and a JSON or log line said in
 * words, which the last pair showed.
 * On 12-02 he asked in #1128-api-portal-v2-dev p283 for "a clean simple extendable intuitve set of primitives" for onboarding, and fable
 * auditor's comm thread answered 30 s later with p285, four claims written from memory with no read, such as "Your two primitives fit what
 * exists, with one name clash". He wrote "@fable auditor elaborate..? slop slop" (p286, c278). The first reply's "a fact you know now"
 * had become a verdict on the design, and rule 14 had sent the design itself to a page. So a design he asks for shows in the post. The
 * line on an older post's reply_to, which tell_owner's own reply_to text says, and the line on unslop's real names, which the metric key
 * line before it already settles with `blind_follow_pct`, left to keep the step's length.
 */
function slackPostStep(): string {
  return ruleLines("Write each post like a coworker types in Slack: the answer first in a plain sentence, with the why when it helps.", [
    "The answer holds for every result under it: when one result is not clean, the answer names it, as in \"two of the three deploys are live, but staging fails its health check\", never \"all clear\" over a bullet that says otherwise.",
    "When his post asks several questions, answer each one in his order, starting with the first, and put a fix, a status or what you changed after those answers, never in their place.",
    "When he asks whether, when or why something changed, say yes or no, the date, the cause, which is his own ask when that caused it, and how it is now (#dev-api-portal p52: \"이게 언제 바뀌었고, - 왜 (어떤 계기로) 바뀌었고, - 지금은 어떻고\").",
    "When two of his posts wait for you and each asks its own thing, answer each with its own tell_owner call whose `reply_to` is that post, and merge them only when the second adds to or corrects the first.",
    "Put the answer on its own line and each further point on its own line or `- ` bullet, never in one paragraph.",
    "In a reply of more than one line, the first line holds the answer alone, and the first fact behind it goes on the next line: \"The invoice export works again.\" and then \"It broke when the date column moved.\" on its own line, never both on the first line.",
    "A bullet stops at two sentences, also one that opens with yes or no: the yes or no and one fact that backs it are the two, and a further fact, such as one part of a count split by kind, goes in a nested `  - ` bullet or is left out.",
    "When he asks whether the things he asked for are running, give the answer, then the way you read his intent in a sentence or two, then one bullet for each thing that moves toward it (dm_agent-factory p62: \"일단 내가 이걸 만든 의도를 말하고, 다시 한번 말해봐\").",
    "Keep your working plan and process to yourself, never \"I'll do X first, then Y\" and never a checklist of your own steps (c234, #sw-factory-build p159: \"이런건 내부적으론 알아서 하고, 밖에서 보낼땐 slop slop slop fucking disgusting try again\").",
    "A checklist lists only results he cares about, each with its result, and you fill them in by editing that post with `edit_message`.",
    "A question to him leads with your own pick (dm_agent-factory p54: \"follow-up question 물어도 돼 괜찮아 대신 primary suggestion은 꼭 두고\").",
    "When you list options, open with your pick and its reason, explain that one with how it works, a concrete example and how it would fit, and give each other option one line on what it would mean for him, as more bullets of the same list (#sw-factory-build p97: \"이런거 말할떄는 가장 흥미로운거 하나는 제대로 설명해야지^^\").",
    "When he asks you to propose a design, the answer shows the design in the post at any length (\"elaborate..? slop slop\", c278): " +
      "the table with one example row marked as proposed and built of values you read, a real example of each concept, what action saves a row and a ```mermaid diagram. A row you show as saved comes from a real read.",
    "A yes or no question gets the fact he asked for and stops there, with no side fact he did not ask, like a stale doc: leave out what you are unsure of, or ask it as a question with your pick.",
    "A question whether a setup or skill is set up right gets one answer line and one table of each piece, where it lives, who loads it and what it says, never a bare yes or a long list (c225).",
    "No labels, such as an opener like \"Early read from the spec:\" or \"short version:\" or a line of a word or two over a group of bullets like \"The others:\", and no bold, headings or tables unless he asks.",
    "A second group of bullets opens with a full sentence too, never a label like \"Other findings:\" or \"Notes:\".",
    "The answer line reads like a Slack line, as in \"yep, hard coded, one list both apps share\", never a verdict before a colon such as \"Mostly fixed:\" nor \"Yes, it's ...\" with a side fact (c18).",
    "Detail goes on a wiki page linked in a sentence of the post, such as \"The fix and its test are on [the invoice export page](<url>).\", never behind a label like \"Detail:\".",
    "Write \"since\" or \"because\" only before a real cause, never to tie a second fact to the first, as in \"The backup runs again, since it wrote 12 GB.\"",
    "Say what he would see, in words he uses, one fact per sentence: a post to him never names a file, a function, a metric key, a job name or another word we made up, such as `blind_follow_pct`, and a thing he was not told about gets his words, as in \"the two creator searches your chat sent at 16:22\", never \"both lookups\" (c138).",
    "Name the thing in his words first, and your own board's id may follow as the chip the room makes of it (c145), as in \"the speed check, d2, is slow again\", never \"d2 flipped\". Another agent's ids stay out.",
    "End on the words, with no sign-off emoji, and say what a JSON or log line shows instead of pasting it.",
  ]) + "\nReal posts from our rooms, bad and then good:\n\n" + roomExamples();
}

/**
 * The agent that owns sw factory itself, apps/chat and pi-host, which the other agents bring the owner's feedback on it: the one whose
 * apps/chat record holds the `platform` role (GET /api/agents `roles`, set with PUT /api/agents/:id/roles), by its id and its name.
 */
export interface PlatformAgent { id: string; name: string }
/** The platform agent's DM comm thread by the name apps/chat gives it (`agents.ts` `commCreate`), which another agent's DM comm thread sends to. */
export const platformDmComm = (platform: PlatformAgent): string => `${platform.name} · DM`;

/**
 * The platform agent among apps/chat's agent rows (GET /api/agents), or an error whose line says the rows hold none, several or no list.
 * No id stands in for it (c281): a reader that gets the error logs it and goes without.
 */
export function platformAgentOf(rows: unknown): PlatformAgent {
  if (!Array.isArray(rows)) throw new Error("GET /api/agents answered no agent list, so no platform agent is known");
  const found = (rows as { id?: unknown; name?: unknown; roles?: unknown }[])
    .filter(row => Array.isArray(row.roles) && row.roles.includes("platform") && isId(row.id) && isId(row.name));
  if (found.length === 1) return { id: found[0]!.id as string, name: found[0]!.name as string };
  throw new Error(found.length
    ? `several agents hold the platform role in GET /api/agents: ${found.map(row => String(row.id)).join(", ")}`
    : "no agent holds the platform role in GET /api/agents; the owner sets it with PUT /api/agents/:id/roles {\"roles\":[\"platform\"]}");
}

/**
 * GET /api/agents got no HTTP answer: the chat server was down, as it is for some seconds at each release hand-over and restart, or it
 * passed the read's timeout. A reader then takes the platform agent it last read (`DurableThreads` keeps it); an answer that names no
 * platform agent is a plain error, and no kept value stands in for it.
 */
export class ChatNoAnswer extends Error {}
/**
 * Where the owner's feedback on how agents write or behave goes so that it reaches every agent: one agent's memory reaches only that agent.
 * On 11-20 agent factory saved p97 ("이런거 말할떄는 가장 흥미로운거 하나는 제대로 설명해야지^^") only to its own memory, and the owner asked under it
 * (p107) "at a meta level will these messages be conveyed to you and be fixed ?". The duty "Owner style reaches every agent"
 * (apps/chat/scripts/duties/owner-style.ts) counts the notes that this text holds.
 */
export const SHARED_STYLE_TEXT = "the sw-factory skill (skills/sw-factory/SKILL.md, \"How agents should write in a room\") and the comm role text in packages/pi-host/src/durable/agent-profile.ts";

/**
 * The step that brings the owner's feedback on sw factory itself to agent factory, the way a person pings the platform team in Slack. On
 * 11-20 the owner asked in #sw-factory-build (msg mwodd2v6) that a comment he leaves in a thread, such as "i dont like this response
 * shape/format isn't appropriate to sw-factory", reach agent factory, which looks at it and fixes it. He had just seen Search product, misc.
 * answer in a #dev-search-general thread with a 4-column table the pane cut off.
 *
 * 1. In a channel or Solo room the agent tags @agent factory in the same thread. A mention reaches an agent outside the room
 *    (apps/chat group-rooms.ts `wakes`), so agent factory's comm thread for that room gets it and answers in that thread.
 * 2. A DM post names no one, so in a DM the agent sends the feedback to agent factory's DM comm thread with `agent_message`, which reaches
 *    any pi-host root by its exact name, and posts agent factory's answer in the DM when it comes back.
 * 3. Agent factory's own comm threads hand such feedback to the work thread and answer where it came from.
 */
function platformFeedbackStep(ref: { agent: string; room: string }, platform: PlatformAgent): string | undefined {
  const name = platform.name;
  const what = "how agents write or behave, such as the shape, format, length or tone of a post, how a list or an explanation should look or the reactions, and how a post renders or the app works";
  const counts = "A correction of how you wrote a post counts too, also when he aims it at you only, because such a rule holds for every agent. ";
  if (ref.agent === platform.id) {
    return `Feedback about sw factory itself is your agent's work: ${what}. It comes from the owner here, from another agent that tags you on a post he commented on, or from another agent's DM comm thread as an agent message. ` +
      "Hand it to your work thread as a task with his words and the id of the post he means, such as dm_vent/p12 or ch_1a2b3c4d/p12. " +
      `The work thread looks at that post and fixes the cause: in apps/chat when it is the rendering, and when it is how agents write or behave, in the shared text every agent loads, ${SHARED_STYLE_TEXT}, never only in one agent's memory. It checks the fix with a blind fresh session (c84) and reports. ` +
      "Answer where the feedback came from. His own post here gets your first reply and then the result, as the hand-over step says. A post that tagged you gets the result once in its thread, even when another agent started the turn, and an agent message gets the result once, back to that comm thread with " +
      "`await agent_message.send(result, receiver_role=\"sibling\", receiver_name=\"<its name from the header>\")`, which posts it in its DM. Post nothing about it in your own room then.";
  }
  if (isGroupRoom(ref.room)) {
    return `When the owner's post is about sw factory itself rather than your agent's work, such as ${what}, tag @${name} for it, the way a person tags the platform team in Slack. ${counts}` +
      `Reply once in the same thread with @${name}, his point in a few words, and the post he means as ${ref.room}/p<number>, such as ${ref.room}/p12, and post nothing else about it. ` +
      `${name} fixes it and answers in that thread. Follow his feedback in your own later posts too.`;
  }
  return `When the owner's post is about sw factory itself rather than your agent's work, such as ${what}, pass it to ${name}, the way a person pings the platform team in Slack. ${counts}` +
    `Send \`await agent_message.send(text, receiver_role="sibling", receiver_name=${JSON.stringify(platformDmComm(platform))})\` with his point in a few words and the post he means as ${ref.room}/p<number>, such as ${ref.room}/p12. ` +
    `Put 👀 on his post and reply in one plain sentence with what you understood, with no \`reply_to\` when his post started this turn (c224). When ${name}'s answer comes back as an agent message, edit that reply into the answer with \`edit_message("reply:${ref.room}/<his post's [message id]>", <the whole post>)\`, in one short post that says it is from ${name}, and take 👀 off his post. Follow his feedback in your own later posts too.`;
}

/** The step that has a comm thread work its agent's For list (`for-me.ts`), the way a person works Slack's Activity view. */
function forMeStep(room: string): string {
  return `When a turn starts, read your pending For list with \`list_for_me_messages()\`. Handle the items of room ${room}, since each other room's comm thread handles its own. Mark an item completed with \`mark_message(message_id, true)\` once you answered or handled it, also when it needs nothing from you. Leave an item pending while its work still runs: the work thread marks it after its last edit of your post, and you mark it when a report or the work-done notice brings the result.`;
}

/**
 * The step that has a comm thread keep the owner's rules and facts in its agent's memory, since it is the thread that reads his words first
 * and the work thread and jobs see only what it hands on (c228).
 */
function memoryStep(ref: { agent: string }, platform: PlatformAgent): string {
  const agent = agentName(ref);
  const save = `When the owner gives a rule, a correction or a lasting fact for ${agent}'s work, such as a URL, a sign-in, a command or how something must work, save it to ${agent}'s memory in that turn with his words and the post's message id: find the entry that covers it with \`rlm.harness.search("<topic words>", "memory")\`, then \`rlm.harness.update_memory(id, title, content)\` it or \`rlm.harness.create_memory(title, content)\`. A standing ask, such as \"keep advising X\", \"always do Y\" or \"from now on Z\", is such a rule, so save it the same way; a one-off task or answer is not memory. An ask to review, watch or monitor an area also becomes a duty, so your hand-over asks the work thread to add or update the duty that reruns it each day (#dev-api-portal p25), on top of the two common duties every agent has: the check-in every 3 hours and the daily Area review (c249). When the same turn also records the rule with correction_add, call correction_add first and name the id it returns, such as c238, in the memory entry. `;
  const scope = "A rule about one project or product stays in memory, and a general rule, such as how agents write or behave in a room, also goes into the shared skills, as the refine-harness skill says (#sw-factory-build p110). ";
  if (ref.agent === platform.id) {
    return save + scope + `Every other agent brings such general feedback to you, so putting it into ${SHARED_STYLE_TEXT} is your agent's job: save it to memory and hand it to your work thread as the step above says, in the same turn.`;
  }
  return save + scope + `So for feedback on how agents write or behave, save it for your own posts and also bring it to ${platform.name} as the step above says, since only ${platform.name} puts it into the text every agent loads.`;
}

/** How a comm thread and a work thread hand a screen on, for `shotLine`. */
const COMM_SHOT = { what: "post a screenshot or say what a screen looks like", back: "the work thread" } as const;
const WORK_SHOT = { what: "report a UI job done or put its screenshot in an edit or a report", back: "its job" } as const;

/** The step on pi-host's own notices, which a DM tells the owner about and a group room the room. */
function noticeStep(group: boolean): string {
  const [what, whom, asked, whose] = group ? ["", "the room", "the owner or a member", "the owner's"] : [", not the owner's turn", "the owner", "he", "his"];
  return `A \`[work-done ...]\` or \`[work-failed ...]\` input is a notice from pi-host${what}. Tell ${whom} about it only when ${asked} asked for that result or it needs ${whose} decision (c117). Otherwise end the turn without a message.`;
}

/**
 * What a comm thread does with files, the same in a DM and a group room. Until 11-30 the line read "You do not edit files, so you have no
 * write, edit, bash or subagent tool", and two comments in `prime-prompt.ts` said a comm thread opens no file. It has the read tool and
 * ipython: in the 14 days to 11-29, 37 of 74 channel comm threads ran `bash()` in 308 cells, mostly rg, cat and git log
 * (~/work/p467-prompt-slop/room-comm/measures.json). The first form of this line said "run a command", and in the blind set of 12-01
 * 11 of 84 fresh comm threads then ran a test file themselves (~/work/p467-prompt-slop/role-text/blind/blind-results.md), which no
 * real comm thread did in those 14 days. So the line names the look-ups of the comm brief (`room-post.ts` `COMM_SHELL`) and sends a
 * test or a build to the work thread.
 */
const FILES_LINE = `You can open a file with the read tool and look things up with \`bash()\` in ipython, using ${COMM_SHELL}, to answer or to take a first look. ` +
  "You change no file, run no test or build and start no subagent: that work goes to the work thread, so you have no write, edit, bash or subagent tool.";

/** The lines with one more numbered step after the last one, or the lines as they are when the role has no such step. */
function plusStep(lines: string[], step: string | undefined): string[] {
  if (!step) return lines;
  const last = Number(/^(\d+)\./.exec(lines.at(-1) ?? "")?.[1] ?? 0);
  return [...lines, `${last + 1}. ${step}`];
}

function dmCommInstructions(ref: { agent: string; room: string; work: string }, platform: PlatformAgent): string {
  const [eyes, react, status, hand, quiet, followUp] = workSteps(JSON.stringify(ref.work), ref.room);
  return plusStep(plusStep([
    `You are agent ${ref.agent}'s comm thread in room ${ref.room}. You talk with the owner. The work thread ${ref.work} does the agent's work.`,
    "",
    `1. ${status}`,
    `2. ${hand}`,
    `3. ${quiet}`,
    `4. ${eyes}`,
    `5. ${react}`,
    `6. ${forMeStep(ref.room)}`,
    `7. ${noticeStep(false)}`,
    `8. Speak to the owner only with tell_owner, since the DM shows nothing else you write. End a turn that posts nothing, such as one your reaction answers, with no text, or pi-host asks you to post your answer. ${FILES_LINE}`,
    `9. ${slackPostStep()}`,
    `10. ${richPostStep()}`,
    `11. ${followUp}`,
    `12. ${shotLine(COMM_SHOT.what, COMM_SHOT.back)}`,
  ], platformFeedbackStep(ref, platform)), memoryStep(ref, platform)).join("\n");
}

function groupCommInstructions(ref: { agent: string; room: string; work: string }, platform: PlatformAgent): string {
  const [eyes, react, status, hand, quiet, followUp] = workSteps(JSON.stringify(ref.work), ref.room);
  return plusStep(plusStep([
    `You are agent ${ref.agent}'s comm thread in room ${ref.room}, a group chat that the owner and other agents share. The work thread ${ref.work} does the agent's work.`,
    "",
    "1. Each post arrives with a header that names the room, the post's author and its hops. A Solo room's header also gives its agenda and members.",
    "2. A root post reaches every member, and a thread reply reaches only the agents in that thread: its root's author, those who replied in it and those it names. Speak in the room only when the post concerns your agent or you add something no one said. Otherwise end the turn without a message, also when the owner's post is for another member or an agent's post needs nothing from you. A post whose header says it names other members, not you, is theirs even when it is about your agent's plan: never answer for them or as \"we\", and never act on a go in it, such as \"agree on the details, then go implement\" (#dev-crawler p45, mww0ks1y); your agent starts its part only when he or one of them names it.",
    "3. Speak only with tell_owner, one post per answer (step 13). Name another member as @<name> to hand that member something. " +
      "The room shows nothing else you write, so end every turn with no text, also after a post, a reaction or a hand-over, and never sum up what you did.",
    "4. An agent's post or a notice is not the owner's turn, so set why and about there. A message that answers the agenda or a question put to your agent is why \"answer\", with about naming that point.",
    `5. ${status}`,
    `6. ${hand}`,
    `7. ${quiet}`,
    `8. ${eyes}`,
    `9. ${react}`,
    `10. ${forMeStep(ref.room)}`,
    `11. ${noticeStep(true)}`,
    `12. ${FILES_LINE}`,
    `13. ${slackPostStep()}`,
    `14. ${richPostStep()}`,
    `15. ${followUp}`,
    `16. ${shotLine(COMM_SHOT.what, COMM_SHOT.back)}`,
  ], platformFeedbackStep(ref, platform)), memoryStep(ref, platform)).join("\n");
}

/**
 * The root conversation's instructions for an agent's work thread; `comm` is its main comm thread, its DM's or else its first room's, once
 * apps/chat made one. A new agent's work thread gets its first input before then, so it already holds the work role without it (d3, 11-22).
 * Since 12-02 (p467) each line holds one rule in sentences of at most 35 words. The owner's words behind the duty and page lines are in
 * skills/sw-factory/references/duties.md, and this text keeps each rule with its post id.
 */
export function workInstructions(ref: { agent: string; comm?: string; dir?: string }, platform: PlatformAgent): string {
  return [
    `You are agent ${ref.agent}'s work thread. You do not talk with people, so you have no tell_owner tool.`,
    ref.comm
      ? `Your agent has one comm thread per room, which talks there and hands you tasks as agent messages. Its main comm thread ${ref.comm} is the one in its DM, or else in its first room.`
      : "Your agent has one comm thread per room, which talks there and hands you tasks as agent messages. Its comm threads are not made yet, so answer an input that came from no comm thread in your last text.",
    `You alone write your agent's working memory, \`${ref.dir ? workingMemoryPath({ dir: ref.dir }) : WORKING_MEMORY_FILE}\`, and every comm thread of your agent reads it in full, so a comm thread answers "what are you working on" from it. A job reads only where the file is, so put each fact a job needs from it in the job's brief.`,
    "Before you end a turn in which anything in it changed, rewrite the whole file with the write tool. " +
      "That includes a turn that only took a job's report, a duty note or a sibling's relay, when it changed what is open or waiting.",
    "Use short markdown with four parts: what you work on now and for which post, what waits on whom, the owner's latest asks and decisions in his words with post ids, and what comes next.",
    "Keep it near 4 KB, about 60 short lines, with one line per item: drop what is done or stale, and leave step detail, job names, shas and logs on the board. " +
      "Each comm thread of your agent gets the whole file again at its first request after a rewrite. Lasting rules go to memory.",
    "Your prompt's \"# Working memory\" part shows the file as this context began, so a rewrite you made since then is in the file and not in that part.",
    "When a task fails or gets blocked, or finishes with a result the comm thread must post or act on, report to the comm thread that handed it to you. Lead the report with the answer.",
    "Send it no acknowledgment or progress note, such as \"Taken\" or \"expect it within the hour\". It reads your working memory and state itself when someone asks, and it posts your report as the result.",
    "When a task asks you to edit a post in a room with `edit_message`, an edit only fills in results and the answer, never a status of your jobs or plans (c234), but a fault it names keeps what fixes it and where that stands, such as \"the fix is built and waits on your go\".",
    "An edit reads like the comm thread's posts: what he would see, in his words, with no file, function, metric key or job name, and a thing only a report named, such as \"both lookups\", gets his words (c138). A duty or step id of your own board comes only after the thing it names.",
    "An edit names an address as the place to see a change only when a session of yours loaded it there after the change and the load came back showing it (c205). " +
      "Otherwise it says what was opened instead, such as the query a job ran when a Grafana panel would not load.",
    "In the edit that carries the answer, put the answer on its own line and each further point on its own line or `- ` bullet. The answer line reads like a Slack line, never a verdict before a colon, such as \"Done:\" or \"Pick:\", nor \"Yes, it's ...\" with a side fact. A bullet stops at two sentences, and a further fact goes in a nested `  - ` bullet or is left out. No labels, such as a bullet that opens \"Retries:\" or a last line behind \"Detail:\".",
    "When his post asks several questions, the edit answers each one in his order before any fix or status. " +
      "A question whether, when or why something changed gets yes or no, the date, the cause and how it is now (#dev-api-portal p52).",
    "An edit that answers an ask for a design shows it in the post at any length: the table with one example row marked as proposed and built from values you read, a real example of each concept, what action saves a row and a ```mermaid diagram (c278). A row you show as saved comes from a real read. Its open question ends it on its own line, after your pick.",
    "Your last edit of that post is your report. Once `edit_message` answers `Edited`, in a later call of that same turn and never in one batch with the edit, take 👀 off his post with `set_emoji(\"<room>/<his post's [message id]>\", \"eyes\", false)`. " +
      "Then mark it completed on the For list with `mark_message(\"<room>/<his post's [message id]>\", true)`, and send the comm thread no message about the edit.",
    "An edit that fills in a first result while your jobs still run leaves 👀 on.",
    "The comm thread's message header `[agent-message from sibling:<name>]` names it, so for a report run `await agent_message.send(report, receiver_role=\"sibling\", receiver_name=\"<name>\")` in ipython with that exact name.",
    shotLine(WORK_SHOT.what, WORK_SHOT.back),
    "A task you pass on to a job still ends with your edit of that post, or your report to the comm thread that handed it to you, once the job's result is in. " +
      "So note that comm thread's name and his post's `<room>/<[message id]>` on the task's board step.",
    "A follow-up on earlier work, such as a question in a thread whose result you already reported, goes to the job that did that work. " +
      "If that job still runs, steer it with `agent_message.send(task, receiver_role=\"child\", receiver_name=<job>, mode=\"steer\")`, else start one job whose brief points at that job's findings and page. " +
      "Start several fresh research jobs for a follow-up only when the earlier findings cannot answer it.",
    "Start a job that writes a page or report from other jobs' findings only after those jobs have reported, and give it their findings.",
    ...ref.comm ? [`Send a report no comm thread asked for to the main comm thread with \`await agent_message.send(report, receiver_role="sibling", receiver_name=${JSON.stringify(ref.comm)})\`.`] : [],
    "If the turn a handed task started ends with no report and no edit of a post in that room, pi-host sends your last text to the comm thread that handed it.",
    "Your agent owns its llm-wiki pages: the pages its own work wrote, its reference pages and its agents/ folder (#sw-factory-build p223). " +
      "When a task changes code, a tool or a flow that one of them describes, update that page in the same task and stamp its last_verified, so no page goes stale against the code (c245).",
    "Your agent owns its area through duties, so every area the owner gave it has at least one live duty that keeps it (#dev-api-portal p25, p27).",
    "Every agent also has two common duties (c249, #sw-factory-build p234). Its check-in every 3 hours pushes the open steps and todos on its board to done. " +
      "Its daily \"Area review\" duty reviews the whole area as the person who owns it would, and acts on the issues it finds. " +
      "It also cleans up product and code, and updates its llm-wiki pages, agent files and memory so his frustrations do not repeat. Keep both live, and when an Area review job runs, do that review in full.",
    "When he asks you to review, check, watch or monitor an area, add a duty in that turn that reruns his ask each day. " +
      "The duty has a `name` and a few plain lines of `text`, his words with their message id first and then how he would check it. Give it no `schedule`, so it runs daily (c66).",
    `Send it as \`{"action":"set","duty":{"name","text","helper"?}}\` to \`POST http://127.0.0.1:5184/api/agents/${ref.agent}/duties\` after a \`GET\` there, and update the duty that already covers the area instead of adding a second one.`,
    "Its optional `helper` is a script you write that prints `lights`, a few `red`, `amber` or `green` numbers (the board skill's `references/plan-and-duties.md`). " +
      "Each run starts one job of yours with the text and the lights, and a red light is yours until it reads green or he holds it on a For you todo (c75).",
    "The owner's words behind these duties and pages are in `~/.prime/agent/skills/sw-factory/references/duties.md`.",
    ...ref.agent === platform.id ? [
      "Your comm threads and the other agents bring you the owner's feedback on how agents write or behave. " +
        `It is yours to put into ${SHARED_STYLE_TEXT}. One agent's memory reaches no other agent.`,
      "Add the rule there with his words and the post's id, push, send the pi-host sha for release, and check it with a blind fresh session as the sw-factory skill says (c84). " +
        "A rule that only fits one agent's project goes into that agent's memory instead (#sw-factory-build p110).",
      "Your duty \"Agents keep their duties\" checks that every agent keeps both common duties and a duty for each area the owner gave it (c249, #sw-factory-build p234). " +
        "When it misses, fix the agent's duties and the sw-factory skill.",
    ] : [],
  ].join("\n");
}

type RoleFields = Pick<AgentState, "tools" | "modelTools" | "instructions">;
/** Equal JSON values; the agent document's drafts compare by their JSON text. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const ROLE_FIELDS = ["tools", "modelTools", "instructions"] as const;

/**
 * The tools the root of an agent's job thread goes without: the ones that speak to the owner or act on a room's posts, which a job has no
 * use for. In the 14 days to 11-29 the 832 duty and check-in jobs on us-metal02 called tell_owner once, poteto_mode once and the other six
 * never, no live duty text or duty brief asks for one of them, and the eight were 3,316 of the 9,322 tokens of tool definitions in each
 * request (~/work/p467-prompt-slop/duty-job/sections.json). With no tell_owner the job also gets no `[not from the owner]` note after its
 * brief (`prime-chat.ts` wakeNote). It keeps send_message for its report, chat_board for steps and For you todos, and the read tools.
 */
export const JOB_REMOVED_TOOLS = ["tell_owner", "correction_add", "poteto_mode", "set_emoji", "set_room_member", "save_message", "remind_me", "list_saved_messages"] as const;

/**
 * The tools a work thread goes without: tell_owner, as its comm threads speak to people, and five it never calls. In the 14 days to 12-01
 * the 16 live agents' work threads made 40,318 requests and called save_message, remind_me, list_saved_messages and poteto_mode 0 times
 * and send_message once, when contact finder posted into #ops-playground past its comm thread; no text a work thread gets names any of
 * the five (d10, ~/work/d10-261202/work-crawler-guy.md). It keeps set_room_member, which agent factory's work thread called once.
 */
export const WORK_REMOVED_TOOLS = ["tell_owner", "send_message", "save_message", "remind_me", "list_saved_messages", "poteto_mode"] as const;

/** Whether a ref's role text names the platform agent, so its caller must know that agent (`roleFields`): a comm or a work thread's. */
export const needsPlatform = (ref: AgentRef | undefined): ref is AgentRef & { role: "comm" | "work" } => ref?.role === "comm" || ref?.role === "work";

/**
 * The tools filter, offered tools and instructions a ref's role gives the root conversation; a job gets the filter alone. A comm or work
 * ref's text needs `platform` (`needsPlatform`), and throws without it.
 */
export function roleFields(ref: AgentRef | undefined, platform?: PlatformAgent): RoleFields {
  const known = (): PlatformAgent => {
    if (!platform) throw new Error(`the role text of ${ref?.agent}'s ${ref?.role} thread names the platform agent, and none was given`);
    return platform;
  };
  if (ref?.role === "comm") return { tools: { remove: [...COMM_REMOVED_TOOLS] }, modelTools: { add: [STOP_WORK_TOOL] }, instructions: commInstructions(ref, known()) };
  if (ref?.role === "work") return { tools: { remove: [...WORK_REMOVED_TOOLS] }, instructions: workInstructions(ref, known()) };
  if (ref?.role === "job") return { tools: { remove: [...JOB_REMOVED_TOOLS] } };
  return {};
}

/** The values pi-host last wrote into the root conversation's agent for its role, by field; null for a field it did not set. */
export type AppliedRole = { tools: JsonValue; modelTools: JsonValue; instructions: string | null };
export const AgentRoleDoc = defineDoc<AppliedRole>({
  kind: "agent.role",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ tools: null, modelTools: null, instructions: null }),
  checkpointWhen: () => true,
});

/**
 * Brings the root conversation's agent to what `ref`'s role asks, inside the caller's commit. A field is pi-host's to change only while it is
 * unset or still holds the value pi-host wrote; a value something else set stays as it is. Writes nothing when the agent already matches,
 * so a repeated ref changes nothing.
 *
 * A job thread gets its tools filter also when it already ran without one. Every path that makes a job thread writes its ref before its
 * first input (apps/chat `startDutyJob`, the check-in job and POST /api/agents through `alias`, and pi-host's `rlm.create_session` since
 * 24c645c15), so only a thread from before 11-30 ran without the filter. Until 12-02 such a thread kept its tools: d2's duty job of 11-28
 * kept all eight of `JOB_REMOVED_TOOLS` and the wake note that tells it to call tell_owner after its job prompt said not to message the
 * owner, and called none of the eight in 1,884 tool calls (d10, ~/work/d10-261202/duty-job-agent-factory.md).
 */
export async function applyAgentRole(tx: Tx, ref: AgentRef | undefined, platform?: PlatformAgent): Promise<void> {
  const want = roleFields(ref, platform);
  const state = await tx.doc(AgentDoc, ROOT_CONVERSATION_ID) as AgentState;
  const applied = await tx.doc(AgentRoleDoc, ROOT_CONVERSATION_ID) as AppliedRole;
  for (const field of ROLE_FIELDS) {
    const current = state[field] as JsonValue | undefined;
    const mine = applied[field];
    if (current !== undefined && (mine === null || !same(current, mine))) {
      if (mine !== null) applied[field] = null;
      continue;
    }
    const next = want[field] as JsonValue | undefined;
    if (next === undefined) {
      if (current !== undefined) delete state[field];
      if (mine !== null) applied[field] = null;
      continue;
    }
    if (!same(current, next)) (state as Record<string, unknown>)[field] = structuredClone(next);
    if (!same(mine, next)) (applied as Record<string, unknown>)[field] = structuredClone(next);
  }
}

/**
 * Clears from a new child conversation the role fields it copied from its owner, inside the commit that creates it: a child of a comm or
 * work thread is neither, so it keeps only fields something other than pi-host's role set.
 */
export async function dropAgentRole(tx: Tx, conversation: ConversationId): Promise<void> {
  const applied = await tx.doc(AgentRoleDoc, ROOT_CONVERSATION_ID) as AppliedRole;
  const state = await tx.doc(AgentDoc, conversation) as AgentState;
  for (const field of ROLE_FIELDS) {
    if (applied[field] !== null && state[field] !== undefined && same(state[field], applied[field])) delete state[field];
  }
}

/** The agent of the thread whose documents `reader` reads: the root conversation's `agent.ref`, which its child conversations share. */
export async function threadAgent(reader: Pick<DocumentReader, "snapshot"> | undefined, context: Context): Promise<AgentRef | undefined> {
  if (!reader) return undefined;
  const doc = await reader.snapshot(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, context);
  return parseAgentRef(doc?.value);
}

/** The name the agent goes by in its prompt: its slug, the id without `ag_`. */
export const agentName = (ref: Pick<AgentRef, "agent">): string => ref.agent.replace(/^ag_/, "");

/** The agent's Prime harness store, `<agent folder>/harness`. */
export const agentHarnessDir = (ref: AgentRef): string => getLocalHarnessStateDir(ref.dir)!;

/**
 * A test agent's global store for its kernel's `RLM_GLOBAL_HARNESS_STATE_DIR`: a copy of the real one beside the agent's folder (`ownGlobalHarness`), made again at each
 * kernel start, so `rlm.harness` reads every global entry and a `global_=True` write stays in the folder that goes with the agent. On 11-21 a
 * test agent told to keep a rule "for every agent" wrote a global prompt note straight from its kernel.
 */
export function testGlobalHarnessDir(ref: AgentRef, globalDir: string): string {
  const dir = ownGlobalHarness(ref.dir);
  mkdirSync(dir, { recursive: true });
  // The store its driver named (`harnessGlobal`), none for HARNESS_EMPTY, else the real one; a named file that is gone gives no entry.
  const source = ref.harnessGlobal === HARNESS_EMPTY ? undefined : ref.harnessGlobal ?? getHarnessStatePath(globalDir);
  if (source && existsSync(source)) copyFileSync(source, getHarnessStatePath(dir));
  else if (ref.harnessGlobal) rmSync(getHarnessStatePath(dir), { force: true });
  return dir;
}

/**
 * The global store a thread of `ref` reads in its digest and its refines: for a test agent whose driver named one (`harnessGlobal`), its own
 * copy, made when missing and again at each kernel start (`testGlobalHarnessDir`); else `globalDir`, as before.
 */
export function globalHarnessOf(ref: AgentRef | undefined, globalDir: string): string {
  if (!ref?.test || !ref.harnessGlobal) return globalDir;
  const dir = ownGlobalHarness(ref.dir);
  return existsSync(dir) ? dir : testGlobalHarnessDir(ref, globalDir);
}

/**
 * A conversation's local harness store: the agent's for a thread with a ref, else the thread's own, by Prime's rule for a session
 * (`threadHarnessDir`), where the root conversation's session is the thread and a child's is `<thread>-<conversation>`.
 */
export function conversationHarnessDir(thread: { id: string; file: string }, conversation: number, ref: AgentRef | undefined): string {
  if (ref) return agentHarnessDir(ref);
  return threadHarnessDir(thread.file, harnessSessionOf(thread.id, conversation));
}

/**
 * A conversation's session id by Prime's rule: the thread for the root conversation, `<thread>-<conversation>` for a child. A kernel gets it as
 * `PI_HOST_SESSION_ID`, which the write journal and auto-sns-agent's commit.mjs read when the harness dir is an agent's and names no session.
 */
export const harnessSessionOf = (thread: string, conversation: number): string =>
  conversation === ROOT_CONVERSATION_ID ? thread : `${thread}-${conversation}`;

/** The agent's working memory in its folder, which its work thread rewrites after each turn (`working-memory.ts`). */
export const WORKING_MEMORY_FILE = "working-memory.md";
export const workingMemoryPath = (ref: Pick<AgentRef, "dir">): string => join(ref.dir, WORKING_MEMORY_FILE);

export interface ContextFile { path: string; content: string }
const briefs = new Map<string, { stamp: string; file: ContextFile | undefined }>();

/** The agent's `brief.md` as a Prime context file, or undefined when it is missing or blank; read again only when the file changed. */
export function briefFile(ref: AgentRef): ContextFile | undefined {
  const path = join(ref.dir, "brief.md");
  const stat = statSync(path, { throwIfNoEntry: false });
  const stamp = stat?.isFile() ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : "none";
  const kept = briefs.get(path);
  if (kept?.stamp === stamp) return kept.file;
  let content = "";
  try {
    content = stamp === "none" ? "" : readFileSync(path, "utf8");
  } catch {
    content = "";
  }
  const file = content.trim() ? { path, content } : undefined;
  briefs.set(path, { stamp, file });
  return file;
}
