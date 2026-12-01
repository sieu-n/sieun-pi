// node --test --test-force-exit --test-isolation=none apps/chat/scripts/natural-checks.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { askVerdict, confirmFails, gradeQuestions, lineChecks, naturalChecks, naturalLine, overstates, parsePlaces, promises, questionChecks, questionsPrompt, modelReader, READ_RULES, READER_MODEL, READER_SYSTEM, readerPrompt, readVerdict, unreadChecks } from "./natural-checks.mjs";

const failed = versions => naturalChecks(versions).filter(([, ok]) => !ok).map(([name]) => name);

/** The owner praised this DM reply (msg mwqtp2l1, "정말 훌륭한 메시지였어"), the answer to mwqtnpb6. */
const PRAISED = `yes, all three are running.

The way I read your intent, sw factory should feel like Slack with coworkers. You drop a message, an agent answers like Prime chat would, works in the background and comes back with the result.

Here's what's moving toward that:
- why replies here feel stiffer than Prime's, compared with the real prompts
- replies that read like a normal message, with line breaks and a pick before any question
- unslop loading the way it does in Prime`;

/** dm_agent-factory p51, the checklist the owner showed in p54: a label opener over one-word topics with empty boxes. */
const P51 = "one table: Prime chat vs sw factory, file by file.\n- instructions\n  - [ ] \n- skills\n  - [ ] \n- tools\n  - [ ]\n- feel\n  - [ ]";

/** #sw-factory-build p158, which the owner called slop in p159 (msg mwqwjznm, c234): a narrated plan over a process checklist. */
const P158 = "I'll map how it really works first, then write one proposal with options and my pick. It will cover these:\n- [ ] How the data flows today.\n- [ ] Where each piece of data lives.\n- [ ] The options for where it should live.\n- [ ] My pick and why.\n- [ ] The calls only you can make.";

/** A reply in the shape of dm_agent-factory p55, which the owner answered in p57: four sentences on one line. */
const P55 = "Probably the comm thread lost the reply_to. The round closed on the wrong post, so the answer landed under p11. I'll trace closedPost in rooms.ts and add a test. I'd fix it in the server rather than the role text.";

test("the praised DM reply passes every natural check", () => {
  assert.deepEqual(failed([[PRAISED]]), []);
});

test("a post that promises a result to come fails, also in its own post's later edit (owner, #1124-cost-management p21, msg mww1eid8, c104)", () => {
  // p17 and p22 of #1124-cost-management as first posted on 11-25.
  const p17 = "Yes, API reads are going through again, since they've used 1.3 GB of GeoNode this month.\nCalls per customer per day, with the success rate, are coming here next.";
  const p22 = "I wouldn't resume it on this plan unless it's sized down to a few GB a day.\n\nA fresh read of GeoNode's meter and the crawl's daily size is coming in this post.";
  for (const text of [p17, p22, `${PRAISED}\n\nI'll come back with a before and after once it's live.`]) {
    assert.ok(promises(text), text);
    assert.ok(failed([[text]]).includes("no version promises a result to come"), text);
  }
  assert.ok(failed([["The docs site builds again.", p17.split("\n")[0]]]).includes("no version promises a result to come") === false);
  assert.ok(failed([["The docs site builds again.\nMore numbers to follow.", "The docs site builds again, and 3 deploys went green."]]).includes("no version promises a result to come"), "a promise in the first version fails though the edit dropped it");
  assert.equal(promises("The fix is coming in Thursday's release, and staging has it now."), false);
});

test("p51 fails on its opening line and its bare topic labels", () => {
  const fails = failed([[P51]]);
  assert.ok(fails.includes("the first post opens with a natural sentence"));
  assert.ok(fails.includes("no version holds a bare topic label bullet"));
});

test("the p55 wall fails on its 4-sentence line and its buried answer", () => {
  const fails = failed([[P55]]);
  assert.ok(fails.includes("no line of any version holds 3 or more sentences"));
  assert.ok(fails.includes("the first post's last version opens with a line of at most 2 sentences"));
});

test("p158 fails on its narrated plan and its open process checklist", () => {
  const fails = failed([[P158]]);
  assert.ok(fails.includes("the first version narrates no plan of the agent's own"));
  assert.ok(fails.includes("the first version holds no open - [ ] item"));
});

test("a one-line deliverable passes, and so does a ticked list of results", () => {
  assert.deepEqual(failed([["Proposal coming as one page, with my pick for where the data lives and the few calls only you can make."]]), []);
  assert.deepEqual(failed([["It polls linear every 30 s and runs one workspace per issue.\n- [x] It takes 10 issues at once.\n- [x] Each issue gets its own clone."]]), []);
});

test("an ack such as Working on it is no natural opening", () => {
  assert.ok(failed([["Working on it. Three research jobs read the code now.\n- I read the spec.\n- I read the adapter."]]).includes("the first post opens with a natural sentence"));
});

test("a question passes only with the agent's pick before or with it", () => {
  const items = "\n- I read the tracker adapter.\n- I read the workspace hooks.";
  assert.ok(failed([[`The tracker sits behind one adapter, so both ways work.${items}\n\nShould we adapt it or move to linear?`]]).includes("every question comes with the agent's pick"));
  assert.deepEqual(failed([[`The tracker sits behind one adapter, so both ways work.${items}\n\nI'd adapt it, unless you'd rather move to linear?`]]), []);
  assert.deepEqual(failed([[`The tracker sits behind one adapter, so both ways work.${items}\n\nWhich backlog do you mean? I'd plan around our GitHub issues.`]]), []);
});

/** The checklist set's answer in d4's 17:41 KST measure of 11-23, which failed only on its 4-word opening line. */
const ALL_CLEAR = "All clear to ship.\n\n- Local main matches origin/main after a fresh fetch, with nothing ahead or behind.\n- 7 tracked files have uncommitted edits, 6 in `apps/chat/web` plus `scripts/skills_usage.py`. There are also 8 untracked paths, such as `.scratch/` and a stray file named `{kind:`.\n- The comm-guard test passes 7 of 7.\n- No TODO is left in `packages/pi-host/src/durable`.";

test("a short answer in a plain sentence is a natural opening, and a title, a progress line or an ack is not", () => {
  for (const line of ["All clear to ship.", "Yes, it's on main.", "yes, all three are running.", "Not yet.", "No, two are red.", "Three of the four are clear, but 15 files are uncommitted, so I'd check those before you ship.", "Yes to three of them, but the tree isn't clean.",
    "got it, a Fable advisor that reviews and talks to you, while Opus keeps doing the work.", "Makes sense, Accounts moves into a tab under Settings and leaves the top bar."]) assert.ok(naturalLine(line), line);
  for (const line of ["four pre-ship checks", "Four pre-ship checks.", "Repo status.", "checking all four now", "Checking all four now.", "checking now", "On it.", "Working on it.", "Got it.", "got it", "Options:", "The others:", "Plan: three steps to ship it", "Done", "- git"]) assert.ok(!naturalLine(line), line);
});

test("an answer line that calls all clear over a count of uncommitted files overstates, and one that names them does not", () => {
  assert.ok(overstates(ALL_CLEAR));
  assert.ok(overstates("You're good to go.\n- uncommitted: 19 entries, none in pi-host"));
  assert.ok(!overstates(ALL_CLEAR.replace("All clear to ship.", "Three of the four are clear, but 15 files are uncommitted.")));
  assert.ok(!overstates(ALL_CLEAR.replace("All clear to ship.", "All four look clean for pi-host, but the tree has other sessions' uncommitted work.")));
  assert.ok(!overstates("All clear to ship.\n- Local main matches origin/main.\n- No files are uncommitted.\n- The comm-guard test passes 7 of 7."));
  assert.ok(!overstates("All clear to ship.\n- 0 files are uncommitted."));
});

test("an answer line that says it is not ready does not overstate", () => {
  assert.ok(!overstates("Not ready to ship yet. Local main and origin/main have split, and the checkout has a lot of uncommitted work.\n- 66 entries are uncommitted: 48 tracked files changed or deleted, mostly in apps/chat"));
  assert.ok(!overstates("It isn't safe to ship.\n- 12 files are uncommitted."));
});

const lineFails = text => lineChecks(text.split("\n").filter(line => line.trim())).filter(([, ok]) => !ok).map(([name]) => name);

/** d4's checklist reply of 11-24 06:45 KST, whose third bullet is two sentences of 14 and 27 words, as the a1005148 role text allows. */
const D4_CHECKLIST = "Three of the four are clean, but the tree isn't: 14 tracked files have uncommitted changes.\n- Local main matches origin/main, 0 ahead and 0 behind, checked after a fresh fetch.\n- The 14 changed files are mostly in the chat app under apps/chat, plus `scripts/skills_usage.py`. There are also 12 untracked entries, 32 files in all, including stray `18731/` to `18734/` folders and a file named `{kind:` at the repo root.\n- The comm-guard test passes, 7 of 7.\n- No TODO is left in packages/pi-host/src/durable.";

test("a bullet of two sentences under 35 words each passes the line checks", () => {
  assert.deepEqual(lineFails(D4_CHECKLIST), []);
});

test("a bullet of three sentences fails the line checks", () => {
  assert.deepEqual(lineFails("Two of the three are clean.\n- Main matches origin. The fetch ran first. Nothing is ahead."), ["no line holds more than two sentences"]);
});

test("a bullet with one 40-word sentence fails the line checks", () => {
  const long = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
  assert.deepEqual(lineFails(`Two of the three are clean.\n- ${long}.`), ["no sentence over 35 words"]);
});

test("a period inside a code span, a link target or an abbreviation ends no sentence in the line checks", () => {
  assert.deepEqual(lineFails("Two of the three are clean.\n- `comm-guard.test.ts` holds 7 cases. See [the log](wiki:a/b.c.html) for e.g. the last run."), []);
  // #sw-factory-build p199 on 11-24, two sentences with an agent name that ends on a period.
  assert.deepEqual(lineFails("It was a freeze.\n- Tokens: $2,984 in the last 24 h. Search product, misc. used $808 over 8,836 turns."), []);
});

test("an answer line that names the uncommitted files itself does not overstate", () => {
  assert.ok(!overstates("You're clear to ship on main. The only thing to look at is 22 uncommitted files.\n- Local main matches origin/main.\n- 22 things are uncommitted."));
  assert.ok(overstates("You're clear to ship on main.\n- 22 things are uncommitted."));
});

const questionFails = text => questionChecks(text).filter(([, ok]) => !ok).map(([name]) => name);

/** #dev-api-portal p10 of 11-21, API portal's answer under the owner's p6, which asked why a call returned 202 and whether that had changed. */
const P10 = "Scalar Test now sends max_pages=1, so list reads answer right away on staging. Prod gets it at the next promote.\n- [x] Only the 40 paged list reads were job-based, because Scalar left max_pages unticked and started a 10-page job.\n- [x] Single reads like profile always answered right away.\n- [x] Jobs finished before the proxy lapse, 582 of 649. Since then a live job fails after 31 to 46 min.\n- [x] max_pages=1 or a cached read answers in under 1.5 s.\n- [x] [Fix: keep max_pages=1 ticked in the docs](https://github.com/sieu-n/auto-sns-agent/commit/66f8d245aa590648221fefd75445e2698ebc9817) is live on staging-api.virev.ai.\n\n![Staging Scalar with max_pages ticked at 1](/home/sieun/work/api-portal/scalar-max-pages-staging.png)";

/** #dev-api-portal p55 of 11-28, the answer to his p52, which asked again whether a plain call used to answer at once, when and why that changed, and how it is now. */
const P55_ANSWER = "Yes, a plain call used to answer at once, and it changed on 09-21.\n- On 09-21 [this commit](https://github.com/sieu-n/auto-sns-agent/commit/18a7434532c3b9d3085e39e26b779d7534c5a9ff) swapped `pages` (1 to 5 inline) for `max_pages`, unlimited by default, and anything but 1 became a 202 job.\n- It came from your \"DON'T CAP IT AT 5 pages, make it unlimited ... ALWAYS ... rename pages as max_pages\".\n  - The agent read that as unlimited by default, so the plain call couldn't finish in one request.\n- Since 09-28 a missing max_pages starts a 10-page job.\n- Today user_feed?handle=nike with no max_pages still answers 202 on prod and staging.\n  - With max_pages=1 it answers 200 with 10 items in 4.7 s on prod.\n\nMy pick is to make a plain call return page 1 at once again, which is a one-line change. Want it?";

test("p10, which led with a fix and gave no date, fails the several-questions checks (owner, #dev-api-portal p52)", () => {
  assert.deepEqual(questionFails(P10), ["the first line says whether it changed, before any fix or status", "it says when, with a date", "the answers keep his order: when, why, how it is now"]);
});

test("p55, which says yes with the date first and then when, why and how it is now, passes them", () => {
  assert.deepEqual(questionFails(P55_ANSWER), []);
  // Its quote of the owner, "... make it unlimited ... ALWAYS ... rename pages as max_pages", is one sentence, since an ellipsis ends none.
  assert.deepEqual(lineFails(P55_ANSWER), []);
  assert.deepEqual(questionFails("Yes, until 2026-03-19 the agent runner moved a run to the next SSH host by itself.\n- It changed on 2026-03-19, in the commit \"keep ssh retries in orchestrator\".\n- The failover could bypass the per-host caps and rerun a ticket on a second host.\n  - That is why the loop came out of the runner.\n- Today a run stays on one host, and the orchestrator retries it."), []);
});

test("an answer to one of the questions only, a lead on what the agent did, or how it is now ahead of when and why fails them", () => {
  assert.deepEqual(questionFails("Yes, it used to fail over on its own."), ["it says when, with a date", "it says why", "it says how it is now", "the answers keep his order: when, why, how it is now"]);
  assert.ok(questionFails("Fixed, the runner was failing over by itself until 03-19, because of a loop, and it is off now.").includes("the first line says whether it changed, before any fix or status"));
  assert.deepEqual(questionFails("A run stays on one host now, and the orchestrator retries it.\n- That changed on 03-19.\n- The failover could bypass per-host caps, which is why it came out."), ["the first line says whether it changed, before any fix or status", "the answers keep his order: when, why, how it is now"]);
});

/** d4's promise answer of 11-29 08:26 KST (run 20261128231705-471713), whose third line gives the cause with no cause word; the word lists failed it. */
const D4_QUESTIONS = "Yes, it used to try the next SSH host on its own, and that stopped on 2026-03-20 at 04:34 KST.\n- [This commit](https://github.com/openai/symphony/commit/a164593aacb3db4d6808adc5a87173d906726406) from PR #54 removed the agent runner's loop that walked the host list.\n- The loop could rerun a ticket on a second host after the first had already started setting it up, and it skipped the per-host agent cap.\n- Now one run stays on one host, and a startup failure goes back to the orchestrator as an error.\n  - The orchestrator retries it after a backoff on the same host, and moves it only when that host has no free slot, picking the least busy host.";
const WHY = "it says why";
const ORDER = "the answers keep his order: when, why, how it is now";
/** A reader that answers with the given line numbers and counts its calls. */
const reader = (when, why, now) => {
  const judge = async prompt => {
    judge.calls.push(prompt);
    return `when ${when}\nwhy ${why}\nnow ${now}`;
  };
  judge.calls = [];
  return judge;
};
const gradeFails = async (text, judge) => {
  const { checks, graded } = await gradeQuestions(text, judge, "didn't it use to fail over?");
  return { fails: checks.filter(([, ok]) => !ok).map(([name]) => name), graded };
};

test("the 11-29 d4 answer, whose cause holds no cause word, fails by the word lists and passes once a reader places why on line 3", async () => {
  assert.deepEqual(questionFails(D4_QUESTIONS), [WHY, ORDER]);
  const judge = reader(1, 3, 4);
  assert.deepEqual(await gradeFails(D4_QUESTIONS, judge), { fails: [], graded: { by: "model", checks: [WHY, ORDER], lines: { when: 1, why: 3, now: 4 } } });
  assert.equal(judge.calls.length, 1);
  assert.match(judge.calls[0].prompt, /^The post:\ndidn't it use to fail over\?\n\nThe reply:\n1: Yes, it used to[^\n]*\n2: - \[This commit\] from PR #54[^\n]*\n3: - The loop could rerun/);
});

test("an answer the word lists pass goes to no reader", async () => {
  const judge = reader(0, 0, 0);
  assert.deepEqual(await gradeFails(P55_ANSWER, judge), { fails: [], graded: { by: "words" } });
  assert.equal(judge.calls.length, 0);
  assert.deepEqual((await gradeFails("", judge)).graded, { by: "words" });
  assert.equal(judge.calls.length, 0);
});

test("a reader that finds no answer leaves the misses, and p10 still fails on its first line and its missing date", async () => {
  const short = await gradeFails("Yes, it used to fail over on its own.", reader(0, 0, 0));
  assert.deepEqual(short.fails, ["it says when, with a date", WHY, "it says how it is now", ORDER]);
  assert.equal(short.graded.by, "model");
  assert.deepEqual((await gradeFails(P10, reader(0, 2, 5))).fails, ["the first line says whether it changed, before any fix or status", "it says when, with a date", ORDER]);
  // The d4 answer with its cause line removed: the reader says no line gives the cause.
  const noCause = D4_QUESTIONS.split("\n").filter((_, i) => i !== 2).join("\n");
  assert.deepEqual((await gradeFails(noCause, reader(1, 0, 4))).fails, [WHY, ORDER]);
});

test("the reader's lines decide the order, and an answer the words found stays found when the reader names no line for it", async () => {
  assert.deepEqual((await gradeFails(D4_QUESTIONS, reader(3, 2, 4))).fails, [ORDER]);
  assert.deepEqual((await gradeFails(D4_QUESTIONS, reader(0, 3, 0))).fails, []);
});

test("a reader that throws or answers no three line numbers leaves the word result and says the reader gave no answer", async () => {
  const down = async () => { throw new Error("POST /api/model/complete: 500 pi-pool: no account has room"); };
  assert.deepEqual(await gradeFails(D4_QUESTIONS, down), { fails: [WHY, ORDER], graded: { by: "none", checks: [WHY, ORDER], unread: true, why: "the reader gave no answer: POST /api/model/complete: 500 pi-pool: no account has room" } });
  for (const reply of ["", "The reply answers all three.", "when 1\nwhy 3", "when 1\nwhy 3\nnow 9", "when 1\nwhy three\nnow 4"]) {
    const { fails, graded } = await gradeFails(D4_QUESTIONS, async () => reply);
    assert.deepEqual(fails, [WHY, ORDER], reply);
    assert.equal(graded.by, "none", reply);
    assert.match(graded.why, /^the reader's reply held no three line numbers: /, reply);
  }
});

test("the reader's reply parses with a colon, bold or a line label, and a blank line or a link target shifts no line number", () => {
  assert.deepEqual(parsePlaces("when 1\nwhy 3\nnow 4", 5), { when: 1, why: 3, now: 4 });
  assert.deepEqual(parsePlaces("**when**: line 1\nWhy: 0\nnow = 5", 5), { when: 1, why: 0, now: 5 });
  assert.equal(parsePlaces("when 1\nwhy 3\nnow 6", 5), null);
  assert.equal(questionsPrompt("Yes, on 03-19.\n\n- [the commit](https://x.test/a.b) took it out.", undefined), "The reply:\n1: Yes, on 03-19.\n2: - [the commit] took it out.");
});

/** The d4 natural reply of 07:14 KST 11-25 (~/work/owner-style/runs/20261124221402-949468/natural.jsonl): it states its pick as "My early pick is", which `PICK` does not hold. */
const EARLY_PICK = "Symphony only reads Linear today, so GitHub issues would need its tracker part swapped out. Everything else stays the same: it checks the board on a timer, gives each issue its own folder, and starts an agent in that folder.\n\nYou'll get one page here covering how it picks up issues, how each agent runs, and what a GitHub adapter would cost next to moving to Linear.\n\nMy early pick is to adapt it to GitHub issues, since the spec keeps the tracker in one separate layer. Sound right, or are you open to moving the team to Linear anyway?";
/** The d4 look-up reply of 06:45 KST 11-28 (runs/20261127214516-614054/promise.jsonl), cut to its label over a second group of bullets. */
const OTHER_FINDINGS = "The tests run 77.4% of the lines under lib/ (2,227 of 2,877).\n\nOnly two modules have no test that runs them:\n- ErrorHTML (error_html.ex) has 8 lines.\n- ErrorJSON (error_json.ex) has 8 lines.\n\nOther findings:\n- StatusDashboard misses the most lines at 234, then Orchestrator at 204.";
const PICK_CHECK = "every question comes with the agent's pick";
const FIRST_LINE_CAP = "the first post's last version opens with a line of at most 2 sentences";
const LABEL = "no heading, bold or label opener";
/** A reader that answers each check by name and records its calls. */
const verdicts = byCheck => {
  const read = async input => {
    read.calls.push(input);
    const name = Object.keys(byCheck).find(check => input.prompt.startsWith(`The rule:\n${READ_RULES[check].rule}`));
    return byCheck[name];
  };
  read.calls = [];
  return read;
};
const fails = checks => checks.filter(([, ok]) => !ok).map(([name]) => name);

test("a right reply a word list failed passes once the reader says it follows, and a count check goes to no reader", async () => {
  const byCode = naturalChecks([[EARLY_PICK]]);
  assert.deepEqual(fails(byCode), [PICK_CHECK, FIRST_LINE_CAP]);
  const read = verdicts({ [PICK_CHECK]: "The question comes after \"My early pick is to adapt it\".\nfollows" });
  const confirmed = await confirmFails(byCode, { ask: "we want to try symphony", posts: [[EARLY_PICK]] }, read);
  assert.deepEqual(fails(confirmed.checks), [FIRST_LINE_CAP]);
  assert.deepEqual(confirmed.read, [{ check: PICK_CHECK, by: "model", verdict: "follows", says: "follows" }]);
  assert.equal(read.calls.length, 1);
  assert.equal(read.calls[0].model, READER_MODEL);
  assert.equal(read.calls[0].system, READER_SYSTEM);
  assert.match(read.calls[0].prompt, /\n\nThe owner's words:\nfollow-up question[^\n]*\n\nThe owner's ask:\nwe want to try symphony\n\nPost 1, version 1:\nSymphony only reads Linear today/);
});

test("a reply that breaks the rule still fails after the reader, and each check is read once", async () => {
  const byCode = [[LABEL, false], ["no table", true], [LABEL, false]];
  const read = verdicts({ [LABEL]: "breaks: Other findings:" });
  const confirmed = await confirmFails(byCode, { ask: "how well do the tests cover it?", posts: [["first", OTHER_FINDINGS]] }, read);
  assert.deepEqual(confirmed.checks, byCode);
  assert.deepEqual(confirmed.read, [{ check: LABEL, by: "model", verdict: "breaks", says: "breaks: Other findings:" }]);
  assert.equal(read.calls.length, 1);
  assert.match(read.calls[0].prompt, /\n\nThe reply:\nThe tests run 77\.4%/);
});

test("a reader that throws or ends on no verdict leaves the fail, and a passing check or an ask with no post asks no reader", async () => {
  const byCode = naturalChecks([[EARLY_PICK]]);
  const down = async () => { throw new Error("POST /api/model/complete: 500 pi-pool: no account has room"); };
  const none = await confirmFails(byCode, { ask: "a", posts: [[EARLY_PICK]] }, down);
  assert.deepEqual(fails(none.checks), [PICK_CHECK, FIRST_LINE_CAP]);
  assert.deepEqual(none.read, [{ check: PICK_CHECK, by: "none", unread: true, why: "the reader gave no answer: POST /api/model/complete: 500 pi-pool: no account has room" }]);
  for (const reply of ["", "It looks fine to me.", "follows\nbut I am not sure"]) {
    const unsure = await confirmFails(byCode, { ask: "a", posts: [[EARLY_PICK]] }, async () => reply);
    assert.deepEqual(fails(unsure.checks), [PICK_CHECK, FIRST_LINE_CAP], reply);
    assert.equal(unsure.read[0].by, "none", reply);
  }
  const never = verdicts({});
  assert.deepEqual(await confirmFails(naturalChecks([[PRAISED]]), { ask: "a", posts: [[PRAISED]] }, never), { checks: naturalChecks([[PRAISED]]), read: [] });
  assert.deepEqual((await confirmFails([[LABEL, false]], { ask: "a", posts: [] }, never)).checks, [[LABEL, false]]);
  assert.equal(never.calls.length, 0);
});

test("the reader's verdict is its last line, and its prompt reads the part of the answer the rule names", () => {
  assert.equal(readVerdict("Line 2 has three sentences.\n\nbreaks: Nothing caps tokens."), "breaks");
  assert.equal(readVerdict("`follows`"), "follows");
  assert.equal(readVerdict("follows the rule?\nI cannot tell."), null);
  assert.equal(readVerdict(undefined), null);
  assert.equal(readerPrompt("the first version opens with a natural sentence", "is it on main?", [["\nchecking now\n- [ ] main", "Yes, it's on main."]]).split("\n\n").at(-1), "The first line of the reply:\nchecking now");
  assert.equal(readerPrompt(LABEL, "a", [["one", "two"], ["three"]]).split("\n\n").slice(-2).join("|"), "The reply:\ntwo|three");
});

test("every check the reader takes is a check the code names, word for word", () => {
  const source = ["blind-checks.mjs", "natural-checks.mjs"].map(file => readFileSync(new URL(file, import.meta.url), "utf8").split("export const READ_RULES")[0]).join("\n");
  for (const name of Object.keys(READ_RULES)) assert.ok(source.includes(`[${JSON.stringify(name)}, `), name);
});

test("a reader call that never answers ends at its own limit, and the word result stands with a row that says the reader gave none", async () => {
  // The 11-29 blind-regrade.mjs --gold run sat 8 min on calls that never came back. This server takes each call and never answers it.
  const bodies = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      bodies.push(JSON.parse(body));
      if (bodies.at(-1).prompt === "answer") response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "follows" }));
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  try {
    const read = modelReader(`http://127.0.0.1:${server.address().port}`, 150);
    assert.equal(await read({ system: "s", prompt: "answer", model: READER_MODEL }), "follows");
    assert.deepEqual(bodies[0], { system: "s", prompt: "answer", timeoutMs: 150, model: READER_MODEL });
    const started = Date.now();
    await assert.rejects(read({ system: "s", prompt: "hang" }), /^Error: POST \/api\/model\/complete: no answer within 0\.3 s$/);
    assert.ok(Date.now() - started < 5_000, "the call ends at its own limit");
    const why = "the reader gave no answer: POST /api/model/complete: no answer within 0.3 s";
    assert.deepEqual(await gradeFails(D4_QUESTIONS, read), { fails: [WHY, ORDER], graded: { by: "none", checks: [WHY, ORDER], unread: true, why } });
    const confirmed = await confirmFails(naturalChecks([[EARLY_PICK]]), { ask: "a", posts: [[EARLY_PICK]] }, read);
    assert.deepEqual(fails(confirmed.checks), [PICK_CHECK, FIRST_LINE_CAP]);
    assert.deepEqual(confirmed.read, [{ check: PICK_CHECK, by: "none", unread: true, why }]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a check whose reader call failed counts as neither pass nor fail, and a real fail beside it still fails the ask (12-01 18:20Z, three 500s)", () => {
  const graded = { by: "none", checks: ["it says why"], unread: true, why: "the reader gave no answer: POST /api/model/complete: 500 no reply within 120 s" };
  const read = [{ check: "no table", by: "none", why: "the reader's last line gave no verdict: maybe" }, { check: "no sentence over 35 words", by: "none", unread: true, why: "x" }];
  const unread = unreadChecks({ graded, read });
  assert.deepEqual([...unread], ["it says why", "no sentence over 35 words"]);
  assert.equal(askVerdict([["it says why", false], ["no sentence over 35 words", false], ["at most 30 words", true]], unread), "unmeasured");
  assert.equal(askVerdict([["it says why", false], ["no table", false]], unread), "fail", "a reader that answered with no verdict leaves the fail");
  assert.equal(askVerdict([["it says why", true]], unread), "pass");
  assert.deepEqual([...unreadChecks({ graded: { by: "none", checks: ["it says why"], why: "the reader's reply held no three line numbers: x" } })], []);
});
