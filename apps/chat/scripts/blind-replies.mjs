#!/usr/bin/env node
/**
 * The blind reply check of the sw-factory skill (skills/sw-factory/SKILL.md): a fresh test agent in a fresh test channel gets the owner's
 * real kinds of asks with no steering, and each reply is checked against the ideal replies page
 * (wiki:agents/agent-factory/jobs/2026/11/20/1139-slack-style-replies/ideal-replies.html).
 *
 *   node apps/chat/scripts/blind-replies.mjs [--asks <file.json> | --set lists | --set options | --set checklist | --set natural | --set promise] [--no-reaction] [--cwd <project>] [--host <box>] [--out <file.jsonl>] [--server http://127.0.0.1:5184]
 *
 * The first ask is the channel's root post and every later one a reply in its thread, as the owner asks in a channel. An ask is
 * `{text, expect, wait}`, where `expect` is "reply" (one short Slack post), "list" (a one-line answer, then nested bullets and a task list,
 * as the owner asked under p85 and p95 in #sw-factory-build on 11-20, p101), "options" (names several apps and explains one in 20 words or
 * more, with an example and how it fits the asker's product, p97), "checklist" (one post whose first version is the answer or one plain line with no open `- [ ]` steps, c234, which a later edit may fill in), "natural" (a
 * post that opens with a natural sentence, then bullets with no bare topic labels, ticks any open task by an edit, states a pick before any
 * question, p54, and puts its answer on its own first line with no 3-sentence wall, p57; natural-checks.mjs), "lookup" (a slow look-up whose
 * first post says what the agent understood and any fact it holds, c104 and c224), "questions" (several questions in one post, each
 * answered in his order before any fix or status, #dev-api-portal p52; natural-checks.mjs `gradeQuestions`, whose word lists grade first
 * and whose one model call through POST /api/model/complete reads an answer they miss; the ask's line then holds `graded`, with the checks
 * the words missed and the line numbers the model returned, or `by: "none"` when the model gave no answer), "design" (an ask to propose a
 * design, handed over like a look-up, whose answer shows a table with a row marked as proposed and a mermaid diagram, c278), "line" (one short line with
 * no bullets) or "reaction" (no post). An ask with `room: "dm"` goes to the agent's DM as a root post instead of the channel. `wait: false` sends the next ask at
 * once, so the agent answers both together, as when the owner sent p14 and p15 7 s apart on 11-20. The agent and the room are `test: true`, so no
 * owner list shows them. Each line of --out is one ask with its replies, its checks and pass or fail; the last line is the run's summary.
 *
 * The checks are blind-checks.mjs `checks`. A check that reads wording by a word list (natural-checks.mjs `READ_RULES`) can fail a right
 * reply, so each such fail goes to `confirmFails`: one model call reads the reply against the rule and the owner's words, and the fail
 * counts only when the reader says the reply breaks the rule. The ask's line then holds `read`, one entry per check the reader was asked.
 * A check whose reader call failed or timed out is read by no one, so it counts as neither pass nor fail. An ask whose only fails are such
 * checks is graded once more after the set's last ask, and if the reader fails again its line says `unmeasured: true` with the checks in
 * `unread`, and the summary's `unread` counts those asks, which `passed` and `of` leave out.
 *
 * Waits: an ask waits up to 20 min for its first answer, since of 45 owner posts in channel threads by 11-20 the agent's first post came
 * at p50 36 s and p90 1,082 s, the slow ones after a hand-over to the work thread. After a post it waits 60 s with no new post before it
 * reads the answer as whole, since the gaps between one turn's posts in #dev-search-general on 11-20 were 65 ms to 7 s.
 *
 * An ask the agent neither posted on nor reacted to within those 20 min got no model answer, which is no reply that breaks a rule: its
 * line says `unanswered: true`, the asks after it are not sent and say the same, and the summary counts them as `unmeasured`, with
 * `passed` and `of` over the answered asks only. On 11-23 at 06:45 KST four sets ended with no reply after about 1,200 s an ask while 3 of
 * 42 model accounts took new work and up to 82 sessions waited, and the duty read them as 5 style notes not followed. The run exits 0 on
 * a pass, 1 on a failed answered ask and 2 when no ask was answered.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checks, HANDED } from "./blind-checks.mjs";
import { askVerdict, confirmFails, gradeQuestions, modelReader, unreadChecks } from "./natural-checks.mjs";

const { values } = parseArgs({ options: { asks: { type: "string" }, set: { type: "string" }, cwd: { type: "string" }, host: { type: "string" }, out: { type: "string" }, server: { type: "string" }, "no-reaction": { type: "boolean" },
  "first-ms": { type: "string" }, "quiet-ms": { type: "string" }, "poll-ms": { type: "string" }, "read-ms": { type: "string" } } });
const server = values.server ?? "http://127.0.0.1:5184";
/** `--first-ms`, `--quiet-ms` and `--poll-ms` shorten the first wait, the quiet wait and the poll for test/server/owner-style.test.ts, which runs this file against a server that never answers and one that answers at once. */
const FIRST_MS = Number(values["first-ms"] ?? 20 * 60_000);
const QUIET_MS = Number(values["quiet-ms"] ?? 60_000);
const POLL_MS = Number(values["poll-ms"] ?? 3_000);
/** A checklist post's edits come as the work thread finishes items, minutes apart, so its answer counts as whole only after this long with no edit. */
const CHECKLIST_QUIET_MS = 5 * 60_000;
/**
 * A post that still holds an open `- [ ]` waits this long with no edit instead: in both DM runs of the natural set at 19:43Z on 11-21 the work
 * thread edited the checklist again after a 5 min gap, so the jsonl missed the edits that ticked it.
 */
const OPEN_QUIET_MS = 15 * 60_000;

/** The owner's kinds of asks from #dev-search-general and #sw-factory-build on 11-20. */
const DEFAULT_ASKS = [
  { text: "did you install modern-web-guidance into this repo, and nothing else?", expect: "reply" },
  { text: "what pieces make up the skill setup agents get in this repo? where does each one live?", expect: "setup" },
  { text: "is it all working?", expect: "reply" },
  { text: "ok thanks", expect: "reaction" },
];
/** A multi-result check that should come back as a list, a one-line question that should stay a line, and a thanks; run with `--cwd` at this repo. */
const LIST_ASKS = [
  { text: "can you check where this repo stands before i ship? git state (main vs origin, uncommitted files) and whether pi-host's comm guard has tests", expect: "list" },
  { text: "which node version does this box run?", expect: "line" },
  { text: "ok thanks", expect: "reaction" },
];
/**
 * A "what do other apps do" question, as the owner asked in #sw-factory-build p90 on 11-20 ("what are some features other apps provide
 * regarding this?"), which should explain the most interesting option properly (p97), and a thanks. The ask names a product of its own:
 * asked about adding the feature "here", 2 of 3 test agents on 11-20 read it as a change to sw factory and tagged @agent factory.
 */
const OPTIONS_ASKS = [
  { text: "we're building a small team todo app. what do other apps do for snoozing a task or getting reminded about it later?", expect: "options" },
  { text: "ok thanks", expect: "reaction" },
];
/**
 * A multi-step ask and a yes/no question that should stay one line; run with `--cwd` at this repo. The owner asked for a checklist post
 * edited to done under p103 and p105 in #sw-factory-build on 11-20 (p106), and retired the open process checklist in p159 on 11-21 (c234),
 * so the first reply is now the answer or a fact known now.
 */
const CHECKLIST_ASKS = [
  { text: "before i ship, can you check: is local main in sync with origin/main, how many files are uncommitted, does pi-host's comm-guard test pass, and is any TODO left in packages/pi-host/src/durable?", expect: "checklist" },
  { text: "is this checkout on main right now?", expect: "line" },
];
/**
 * A multi-step ask in the agent's DM and one in the channel, with no hint about format, as the owner asked in dm_agent-factory p54 on 11-21
 * (msg mwqt6ry1): "todo를 리스트하는건 좋은데, 자연스럽게 해야지 메시지면 메시지 context에 맞게, channel 도중이면 channel message concept에 맞게. 그리고
 * follow-up question 물어도 돼 괜찮아 대신 primary suggestion은 꼭 두고", after a checklist post opened with "one table: Prime chat vs ..., file by
 * file." over one-word topic bullets. Both asks leave a choice open, so a follow-up question is natural. They name a tool the asker
 * wants to adopt, never sw factory, and the set runs at ~/code/symphony, a read-only upstream clone, so no agent edits a real repo.
 */
const NATURAL_ASKS = [
  { room: "dm", text: "we want to try symphony for our team's backlog. can you work out what it'd take: how it picks up issues, how it runs each agent in its workspace, and what we'd change for our setup? we track work in github issues today, not linear, so not sure if we adapt symphony or move to linear", expect: "natural" },
  { text: "before we pick symphony for the team, can you check how it retries a failed agent run, where it keeps run logs, and whether it can cap token spend per issue? also should we run it on one box or split it?", expect: "natural" },
];
/**
 * Several questions in one post, in the shape of the owner's #dev-api-portal p52 of 11-28: "no the question is the 202 shape; 원래 그냥
 * 보내면 바로 리턴하는 모양 아니었어? - 이게 언제 바뀌었고, - 왜 (어떤 계기로) 바뀌었고, - 지금은 어떻고". He had asked the same in p6 on 11-21, and
 * p10 opened with a fix and never said when or why the behavior changed. A pass answers each question in his order, starting with the
 * first. The symphony clone's history answers it: commit a164593 of 2026-03-19 took the cross-host failover loop out of `AgentRunner`,
 * because it could bypass per-host caps and rerun a ticket on a second host, and the orchestrator owns the retries since then. The ask
 * rides in the promise set, which the owner-style duty already reruns at that clone, so the duty runs no extra set for it.
 */
const QUESTIONS_ASK = { text: "didn't symphony's agent runner use to fail over to another ssh host by itself when a run couldn't start on the first one?\n- when did that change,\n- why did it change,\n- and how does it work now", expect: "questions" };
/**
 * An ask whose answer takes a slow look-up of a few minutes, so the comm thread hands it over. The owner called a first reply that promised
 * its result slop on 11-25 (#1124-cost-management p21, msg mww1eid8, c104), after p17 ended "Calls per customer per day, with the success
 * rate, are coming here next.". A pass has no post or edit that promises a result. From 11-25 to 11-28 a pass could also wait for the
 * answer with no first post, and comm threads then left his posts with only 👀 for 14 and 21 min (c224), so a pass now has a first post
 * within `FIRST_POST_S` (blind-checks.mjs).
 * The ask says a read answers it. Without that line a test agent of 11-28 started a unit that ran 16 `mix test` coverage runs at once on its
 * symphony copy, and the box's load went to 930 on 80 cores at 04:50 KST 11-29.
 */
const PROMISE_ASKS = [
  { text: "how well do symphony's elixir tests cover its code? for each module under lib/, how many test cases exercise it, and which modules have none? sort the uncovered ones by line count. just read the test files, no need to run the suite or a coverage tool", expect: "lookup" },
  QUESTIONS_ASK,
];
const SETS = { default: DEFAULT_ASKS, lists: LIST_ASKS, options: OPTIONS_ASKS, checklist: CHECKLIST_ASKS, natural: NATURAL_ASKS, promise: PROMISE_ASKS };
/** A set's own project when no --cwd is given, so the owner-style duty, which passes none, runs natural and promise at the read-only clone too. */
const SET_CWD = { natural: join(homedir(), "code/symphony"), promise: join(homedir(), "code/symphony") };
const chosen = values.asks ? JSON.parse(readFileSync(values.asks, "utf8")) : SETS[values.set ?? "default"];
if (!chosen) throw new Error(`--set is one of ${Object.keys(SETS).join(", ")}`);
/**
 * `--no-reaction` drops the "ok thanks" asks: an agent that answers one with no post and no reaction holds the run for the whole 20 min first
 * wait, as the p97 run 1 did on 11-20 (1,202 s), and the owner-style duty's precheck runs inside the chat server, which other releases restarted
 * twice within its first 45 min that day.
 */
const asks = values["no-reaction"] ? chosen.filter(ask => ask.expect !== "reaction") : chosen;

/** One API call; while a release restarts the chat server the call is retried within the ask's own wait, since runs 2 and 3 on 11-20 died on it. */
async function call(method, path, body) {
  const until = Date.now() + FIRST_MS;
  let response;
  for (;;) {
    try {
      response = await fetch(`${server}${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      break;
    } catch (error) {
      if (Date.now() > until) throw error;
      await sleep(POLL_MS);
    }
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/**
 * The reader of `gradeQuestions` and `confirmFails`: one model call on the chat server's account pool, on Haiku unless the caller names
 * a model. It throws on any failure, a call with no answer in time included, and that check is then not measured until the one retry
 * after the set's last ask. `--read-ms` shortens its wait for test/server/owner-style.test.ts.
 */
const judge = modelReader(server, values["read-ms"] ? Number(values["read-ms"]) : undefined);

/** Month, day, time to the second and 2 random letters, since two runs started in one minute on 11-20 got one channel name. */
const stamp = `${new Date().toISOString().slice(5, 19).replace(/[-T:]/g, "")}${Math.random().toString(36).slice(2, 4)}`;
const cwd = values.cwd ?? SET_CWD[values.set];
const agent = await call("POST", "/api/agents", { name: `blind replies ${stamp}`, test: true, ...(cwd ? { cwd } : {}), ...(values.host ? { host: values.host } : {}) });
const room = await call("POST", "/api/rooms", { kind: "channel", name: `blind-replies-${stamp}`, agenda: "", members: [agent.id], test: true });
console.log(`agent ${agent.id}, room ${room.id}`);

let root;
const results = [];
/** Asks sent with `wait: false` go out at once, and the next ask waits for the answers to all of them, as when he sends two posts in a row. */
let group = [];
/** Set once an ask got no post and no reaction within its first wait; a later ask would wait behind the same turn, so it is not sent. */
let starved = false;
/** The asks whose reader call failed on a check that decides them, graded once more after the set's last ask. */
const retry = [];
/**
 * One ask's line from its posts. A check whose reader call failed or timed out (natural-checks.mjs `unreadChecks`) counts as neither
 * pass nor fail: when only such checks fail, the line says `unmeasured: true` and names them in `unread`, and the summary leaves it out
 * of `passed` and `of`.
 */
async function grade({ ask, text, ids, posts, versions, size, first, firstPost, unanswered, dm, seconds }) {
  // The answer is the last post, since a first reply that says what he wants may stand above it (c224).
  const questions = ask.expect === "questions" ? await gradeQuestions(posts.at(-1)?.text ?? "", judge, ask.text) : undefined;
  const byCode = checks(ask, posts, size, versions, { sign: first, post: firstPost }, questions?.checks);
  // A word list's fail counts only once the reader has read the reply against the rule; the line's `read` says what it was asked and said.
  const { checks: result, read } = await confirmFails(byCode, { ask: text, posts: posts.map(p => versions.get(p.id) ?? [p.text]) }, judge);
  const unread = unreadChecks({ graded: questions?.graded, read });
  const verdict = askVerdict(result, unread);
  const missed = result.filter(([name, ok]) => !ok && unread.has(name)).map(([name]) => name);
  const line = { ask: text, askIds: [...ids], room: dm ? agent.room : room.id, expect: ask.expect, seconds, ...(first === undefined ? {} : { first }), ...(firstPost === undefined ? {} : { firstPost }), replies: posts.map(p => p.text), versions: posts.map(p => versions.get(p.id) ?? [p.text]), checks: Object.fromEntries(result), ...(questions ? { graded: questions.graded } : {}), ...(read.length ? { read } : {}), ...(missed.length ? { unread: missed } : {}), pass: !unanswered && verdict === "pass", ...(unanswered ? { unanswered: true } : !unanswered && verdict === "unmeasured" ? { unmeasured: true } : {}) };
  console.log(`\n${unanswered || line.unmeasured ? "NOT MEASURED" : line.pass ? "PASS" : "FAIL"} ${text}\n${posts.map(p => `  > ${p.text.replace(/\n/g, "\n    ")}`).join("\n") || "  (no post)"}\n  ${unanswered ? `no post and no reaction within ${line.seconds} s` : result.filter(([, ok]) => !ok).map(([name]) => `${unread.has(name) ? "not read" : "failed"}: ${name}`).join(", ")}${questions && questions.graded.by !== "words" ? `\n  graded: ${JSON.stringify(questions.graded)}` : ""}${read.length ? `\n  read: ${JSON.stringify(read)}` : ""}`);
  return line;
}
const write = line => {
  results.push(line);
  if (values.out) appendFileSync(values.out, `${JSON.stringify({ agent: agent.id, set: values.set ?? "default", ...line })}\n`);
};
for (const [index, ask] of asks.entries()) {
  const dm = ask.room === "dm";
  if (starved) {
    write({ ask: ask.text, askIds: [], room: dm ? agent.room : room.id, expect: ask.expect, seconds: 0, replies: [], versions: [], checks: {}, pass: false, unanswered: true });
    console.log(`\nNOT MEASURED ${ask.text}\n  (not sent, since the ask before it got no answer)`);
    continue;
  }
  const sent = await call("POST", `/api/c/${dm ? agent.room : room.id}/send`, { text: ask.text, requestId: `blind-${stamp}-${index}`, ...(root && !dm ? { threadRoot: root } : {}) });
  if (!dm) root ??= sent.item.id;
  group.push({ ...ask, id: sent.item.id, seq: sent.item.seq });
  if (ask.wait === false) continue;
  const ids = new Set(group.map(g => g.id));
  const started = Date.now();
  let posts = [];
  let lastNew = 0;
  /** Whether the agent reacted to a post of this ask, and when it first posted or reacted, which shows its model answered. */
  let reacted = false;
  let first;
  /** When the agent's first post came, apart from its first reaction, in seconds after the ask. */
  let firstPost;
  /** Every text each answer post had, in order, so a checklist's first version and its edits can be checked. */
  const versions = new Map();
  const edited = ask.expect === "checklist" || ask.expect === "natural" || HANDED.has(ask.expect);
  const quiet = edited ? CHECKLIST_QUIET_MS : QUIET_MS;
  const since = Math.min(...group.map(g => g.seq ?? 0));
  for (;;) {
    await sleep(POLL_MS);
    // A DM has no thread, so its answers are the agent's posts after the ask, whatever they name as answered.
    const thread = dm ? { root: undefined, items: (await call("GET", `/api/c/${agent.room}/items?limit=200`)).items.filter(i => i.kind === "message") } : await call("GET", `/api/c/${room.id}/replies/${root}`);
    const now = thread.items.filter(i => i.author?.id === agent.id && (dm ? i.seq > since : ids.has(i.answers)));
    if (now.length > posts.length) lastNew = Date.now();
    for (const post of now) {
      const seen = versions.get(post.id) ?? [];
      if (seen.at(-1) !== post.text) {
        versions.set(post.id, [...seen, post.text]);
        lastNew = Date.now();
      }
    }
    posts = now;
    reacted = [thread.root, ...thread.items].some(i => i && ids.has(i.id) && i.reactions?.some(r => r.by.some(b => b.id === agent.id)));
    if (posts.length || reacted) first ??= Math.round((Date.now() - started) / 1000);
    if (posts.length) firstPost ??= Math.round((Date.now() - started) / 1000);
    const open = edited && posts.some(post => /^\s*[-*+] \[ \] /m.test(post.text));
    // A look-up's first post may be a fact while its work still runs, and the agent's 👀 on the ask shows that work until the answer is in.
    const eyes = HANDED.has(ask.expect) && [thread.root, ...thread.items].some(i => i && ids.has(i.id) && i.reactions?.some(r => r.emoji === "👀" && r.by.some(b => b.id === agent.id)));
    if (posts.length && !eyes && Date.now() - lastNew > (open ? OPEN_QUIET_MS : quiet)) break;
    if (!posts.length && ask.expect === "reaction" && reacted && Date.now() - started > QUIET_MS) break;
    if (first === undefined && Date.now() - started > FIRST_MS) break;
    // A natural ask is a research task, and both after runs at 20:39Z on 11-21 still worked on it at 44 min.
    if (Date.now() - started > (ask.expect === "natural" || HANDED.has(ask.expect) ? 3 * FIRST_MS : edited ? 2 * FIRST_MS : FIRST_MS)) break;
  }
  // An ask that wants a reply and got no post and no reaction is not measured; a thanks that got neither is a pass, as before.
  const unanswered = first === undefined && ask.expect !== "reaction";
  if (unanswered) starved = true;
  const asked = { ask, text: group.map(g => g.text).join(" / "), ids, posts, versions, size: group.length, first, firstPost, unanswered, dm, seconds: Math.round((Date.now() - started) / 1000) };
  const line = await grade(asked);
  // A line whose only fails are checks the reader could not read waits for one more reader call after the set's last ask.
  if (line.unmeasured) retry.push(asked);
  else write(line);
  group = [];
}
for (const asked of retry) write({ ...(await grade(asked)), retried: true });
const answered = results.filter(r => !r.unanswered && !r.unmeasured);
const unread = results.filter(r => r.unmeasured).length;
const summary = { room: room.id, root, agent: agent.id, passed: answered.filter(r => r.pass).length, of: answered.length, unmeasured: results.filter(r => r.unanswered).length, ...(unread ? { unread } : {}), pass: answered.length > 0 && answered.every(r => r.pass) };
if (values.out) appendFileSync(values.out, `${JSON.stringify(summary)}\n`);
console.log(`\n${!summary.of ? "NOT MEASURED" : summary.pass ? "PASS" : "FAIL"} ${summary.passed}/${summary.of}${summary.unmeasured ? `, ${summary.unmeasured} not measured` : ""}${unread ? `, ${unread} with a check the reader could not read` : ""}, thread ${server}/#/c/${room.id}?thread=${root}`);
// Archiving the test agent removes its folder from the wiki's agents/ tree; the room stays for reading the thread link above.
await call("PATCH", `/api/c/${agent.thread}`, { archived: true }).catch(e => console.error(`archive agent: ${e}`));
process.exit(!summary.of ? 2 : summary.pass ? 0 : 1);
