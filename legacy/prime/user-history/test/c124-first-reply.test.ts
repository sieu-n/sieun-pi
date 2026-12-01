// On 12-01 a blind set of six fresh comm threads got the owner-style ask "... propose todos & issues for adopting it? one page with the
// findings would be good". In 4 of 6 runs tell_owner refused the first reply under c124, because "one page" read as a way to arrange a screen
// and "or ...?" about where the issues go read as the pick (~/work/p467-prompt-slop/edit-report/blind/blind-results.md). The owner wants
// that first reply within about a minute (c224), and every such check is a soft cap (c98). So a layout pick in words now needs the pick
// and the options in one sentence, or two or more options, and on a reply to his message the c124 checks send the post with a note.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TELL_OWNER_DONE, tellOwner, tellTurn } from "../src/chat-guard.ts";
import { designPageForScreens, layoutPickInWords } from "../src/shared/layout-ask.ts";
import type { ThreadMessage } from "../src/shared/types.ts";

const at = (clock: string): number => Date.parse(`2026-12-01T${clock}Z`);
const TASK = "we're thinking of running symphony for our team. can you research and assess how it picks up issues from linear, how it runs " +
  "the agents in their workspaces, and how it tracks token use, and propose todos & issues for adopting it? one page with the findings would be good";
const owner = (text: string): ThreadMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: at("12:08:25") }) as ThreadMessage;
const wake = { role: "custom", customType: "agent_message", content: "[job] swipe layouts reported", timestamp: at("12:20:00") } as unknown as ThreadMessage;
/** The comm thread's turn on his post, settled with no reply before the job's report woke it. */
const settled = { role: "assistant", content: [], stopReason: "stop", timestamp: at("12:09:00") } as unknown as ThreadMessage;
const anyPage = (): boolean => true;
/** The turn as a sw factory comm thread reads it, with a room post's 120-word cap (pi-host `room-post.ts` ROOM_LONG). */
const room = (messages: ThreadMessage[]) => ({ ...tellTurn(messages), long: { words: 120, note: "Keep the post within 120 words." } });

/** The four first replies the 12-01 blind set's comm threads sent, each refused once under c124 (runs high-1, high-3 try 2, low-2 try 2, low-3 try 2). */
const REFUSED = [
  "Got it, you want one page on how Symphony takes Linear issues, runs agents in their workspaces and counts tokens, plus todos and issues to adopt it.\n" +
    "- The repo's config polls Linear every 5 s and runs up to 10 Codex agents at once.\n- Each agent gets its own folder under ~/code/symphony-workspaces.\n\n" +
    "I'd list the issues on the page and file them in Linear once you pick, on t1. Or should they go straight into Linear?",
  "Got it, one page on how Symphony picks up Linear issues, runs each agent in its own workspace and counts tokens, plus todos and issues for " +
    "starting to use it on the team.\nThe repo here has a language-neutral SPEC.md and an Elixir reference build, and its README calls it an " +
    "engineering preview for trusted environments only.\nShould the proposed issues stay as a list on the page, or also go into Linear as draft " +
    "issues? My pick is the page first, so you can cut the list before anything shows up in Linear.",
  "Got it, you want one page on how Symphony works with Linear, its agent workspaces and token use, plus the todos and issues to adopt it.\n\n" +
    "My pick is to keep the proposed issues as a draft list on the page so you can trim them first. Do you want them filed in Linear after that?",
  "Got it, one page on whether Symphony fits the team, with the todos and issues to adopt it.\nIt covers how it picks up Linear issues, how it " +
    "runs agents in their workspaces, and how it counts tokens.\nShould I also file those issues in Linear? My pick is to keep them as drafts on " +
    "the page until you've read it.",
];

/** The 10-28 shape: a pick between Swipe layouts in words with no 5180 link. */
const SWIPE = "Which Swipe layout, A where the card is their profile page with a post grid (my pick), B with an up-next list on the left, or C with posts first?";

test("the four first replies the 12-01 blind set refused under c124 hold no layout pick and go out", () => {
  for (const text of REFUSED) {
    assert.equal(layoutPickInWords(text), null, text);
    assert.deepEqual(tellOwner({ text }, room([owner(TASK)]), Date.now(), anyPage), { kind: "sent", text: TELL_OWNER_DONE }, text);
  }
});

test("a layout pick in words on a reply to his message goes out with the c124 note in the answer", () => {
  for (const text of [SWIPE, "I can do it two ways, a profile-first card or a posts-first card. Which do you want?"]) {
    const out = tellOwner({ text }, room([owner("swipe needs a rethink, it should feel more like bio")]), Date.now(), anyPage);
    assert.equal(out.kind, "sent", text);
    assert.equal(out.text, TELL_OWNER_DONE, text);
    assert.match(out.note ?? "", /pick a layout from words.*c124.*5180/s, text);
  }
});

test("the same pick on a turn a job's report started is still refused once", () => {
  const out = tellOwner({ text: SWIPE, why: "decision", about: "Swipe layout" }, room([owner("swipe needs a rethink"), settled, wake]), Date.now(), anyPage);
  assert.equal(out.kind, "refused");
  assert.match(out.text, /pick a layout from words.*c124/s);
});

test("a layout word and a question in different sentences are no pick", () => {
  for (const text of [
    "The new Swipe layout is on Staging now. Which day works for the demo?",
    "Got it, one page on the Inbox numbers. Should I file the issues in Linear or keep them on the page?",
  ]) assert.equal(layoutPickInWords(text), null, text);
});

/** The two refusals real agents' comm threads got in the 14 days to 12-01, both on a word: Crawler guy's on "layout" of databases (11-23) and
 * agent factory's on "layouts" in a post that said the layouts come as switchable versions (11-21). */
const REAL = [
  "The usual setup is one database per use, with the same names and tables in local, staging and prod. Each environment gets its own server and never a renamed copy.\n- That gives otel, langfuse (run by Langfuse's own migrations), one product database for usage and links, and crawler.\n- One set of migrations in the repo creates all of them in every environment, so the three can't drift.\n- Most crawler tables come in groups, a data table plus its `_mv`, `_kv` and `_marks` helpers.\n\nA page is coming with the table count per database in each environment, which tables nothing uses anymore, and my pick for the layout.",
  "design's up → [Skills tab design](wiki:domains/devops/agent-skills/skills-tab-design.html)\n\n- the tab opens on duplicated, outdated and bloated skills\n- a skills table in the DB owns what exists and where, and `sw skills apply` makes the disk match\n- three layouts are coming as versions of the tab you can switch between",
];

test("the two real refusals of the 14 days to 12-01 hold no layout pick and no design page", () => {
  for (const text of REAL) {
    assert.equal(layoutPickInWords(text), null, text);
    assert.equal(designPageForScreens(text), null, text);
  }
});
