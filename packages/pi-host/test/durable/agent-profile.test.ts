/**
 * A thread that belongs to an agent (an `agent.ref` doc in its root conversation) loads the agent's folder the way Prime loads its own
 * files: the brief is one more Prime context file in "# Project Context", after the AGENTS.md files and behind Prime's preamble, an edit
 * reaches the next request as a new context section alone, and the agent's harness store is the local store of the root's digest and of a
 * child conversation's harness section. A thread with no ref, or a ref of a bad shape, keeps its own store and no brief.
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { AgentDoc, ROOT_CONVERSATION_ID, type AgentState, type EntryRecord } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { PRIME_BASE_PROMPT } from "@sieun-pi/pi-family/preamble";
import { WORK_BRIEF } from "../../src/durable/work-brief.ts";
import { agentHarnessDir, AgentRoleDoc, briefFile, commInstructions, conversationHarnessDir, MODEL_POST, parseAgentRef, platformAgentOf, roleFields, ROOM_EXAMPLES, SHARED_STYLE_TEXT, WORK_REMOVED_TOOLS, workInstructions, type AppliedRole } from "../../src/durable/agent-profile.ts";
import { threadHarnessDir } from "../../src/durable/prime-harness.ts";
import { commPostRefusal } from "../../src/durable/comm-guard.ts";
import { relayWords } from "../../src/durable/relay-line.ts";
import { COMM_BRIEF, COMM_SHELL } from "../../src/durable/room-post.ts";
import { EDIT_MESSAGE_DESCRIPTION } from "../../src/durable/room-tools.ts";
import { MEMORY_SCOPE_LINE, primeModules, primePromptParts, primeResources, SPAWN_MODEL_LINE } from "../../src/durable/prime-prompt.ts";

import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL, textOf } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

/** pi-host's sentence on a child's model for the fixture, whose settings.json names no default model (prime-prompt.ts `baseSwaps`). */
const OWN_MODEL = "A child starts on this host's job default, `anthropic/claude-opus-5-5` at high thinking, whatever model you run. To start it on " +
  "another model, pass `model` an exact selector from `await rlm.find_models(...)`, and pass `thinking` to change the level. A model the catalog lacks fails spawn.";

/** The sw-factory skill's duties reference, which holds the owner's words behind the work role text's duty and page lines. */
const DUTIES_REF = readFileSync(new URL("../../../../skills/sw-factory/references/duties.md", import.meta.url), "utf8");

const dir = mkdtempSync(join(tmpdir(), "pi-host-agent-profile-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

/** The fixture agent dir, a repo cwd with its AGENTS.md, an empty bundled skills folder, and agent `vent`'s folder with a brief and a memory. */
function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(root, "repo");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Repo rules\n\nRun npm test before a commit.\n");
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  const folder = join(root, "agents", "vent");
  mkdirSync(join(folder, "harness"), { recursive: true });
  writeFileSync(join(folder, "brief.md"), "# Vent\n\nYou own the vent crawler and its daily report.\n");
  const memory = { id: "vent_quota", kind: "memory", title: "Vent quota", content: "The vent crawler stops at 500 reads a day.", path: "general", scope: "local",
    reference: {}, arguments: {}, metadata: {}, source: "owner", created_at: "2026-10-29T00:00:00+00:00", updated_at: "2026-10-29T00:00:00+00:00", version: 1 };
  writeFileSync(join(folder, "harness", "harness_state.json"), JSON.stringify({ schema: 1, entries: { prompt: {}, memory: { vent_quota: memory }, skill: {}, subagent: {} }, refinements: [] }, null, 2));
  return { agentDir, cwd, bundled, ledgerDir: join(agentDir, "browser-chat"), folder, ref: { agent: "ag_vent", dir: folder, role: "work" as const } };
}

const systemEntries = (entries: readonly EntryRecord[]) => entries.filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Record<string, string | null> }).sections ?? {});
const userTexts = (messages: readonly Message[]) => messages.filter(message => message.role === "user").map(message => textOf(message.content));

/** One DurableThreads on the fixture whose faux model records each request, and answers `delegate` with a subagent call. */
function threadsOn(f: ReturnType<typeof fixture>, name: string) {
  const roots: Message[][] = [];
  const children: Message[][] = [];
  const respond = ({ messages }: { messages: Message[] }) => {
    if (userTexts(messages).some(text => text.includes("child task"))) {
      children.push(messages);
      return fauxAssistantMessage("child answer");
    }
    roots.push(messages);
    const last = textOf([...messages].reverse().find(m => m.role === "user")?.content ?? "");
    if (last === "delegate" && messages.at(-1)?.role !== "toolResult") return fauxAssistantMessage([fauxToolCall("subagent", { task: "child task" })], { stopReason: "toolUse" });
    return fauxAssistantMessage("ok");
  };
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, name, "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 20 }, () => respond));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL,
    defaultThinkingLevel: "off",
    defaultCwd: f.cwd,
    prompt: { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir },
  });
  const ask = async (id: string, text: string) => {
    const { submission } = await threads.submit(id, { text });
    assert.equal((await threads.wait(id, submission)).status, "done");
  };
  const systems = async (id: string, conversation?: number) => systemEntries((await threads.entries(id, { after: 0, limit: 500, ...(conversation ? { conversation } : {}) })).entries);
  return { threads, roots, children, ask, systems };
}

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test("an agent.ref value reads as an agent only in its exact shape", () => {
  assert.deepEqual(parseAgentRef({ agent: "ag_vent", dir: "/a/vent", role: "job" }), { agent: "ag_vent", dir: "/a/vent", role: "job" });
  assert.deepEqual(parseAgentRef({ agent: "ag_t", dir: "/a/t", role: "work", test: true }), { agent: "ag_t", dir: "/a/t", role: "work", test: true });
  assert.deepEqual(parseAgentRef({ agent: "ag_t", dir: "/a/t", role: "work", test: "yes" }), { agent: "ag_t", dir: "/a/t", role: "work" });
  for (const bad of [null, "ag_vent", [], { agent: "", dir: "/a", role: "work" }, { agent: "a", dir: "relative", role: "work" }, { agent: "a", dir: "/a", role: "boss" }, { agent: "a", role: "work" }]) {
    assert.equal(parseAgentRef(bad), undefined, JSON.stringify(bad));
  }
  const file = "/d/threads/t.sqlite";
  assert.equal(conversationHarnessDir({ id: "t", file }, 1, undefined), threadHarnessDir(file, "t"));
  assert.equal(conversationHarnessDir({ id: "t", file }, 3, undefined), threadHarnessDir(file, "t-3"));
  assert.equal(conversationHarnessDir({ id: "t", file }, 3, { agent: "a", dir: "/a/vent", role: "work" }), "/a/vent/harness");
});

test("rulesAt \"touch\" stays on a ref, and a ref that still says \"before-write\", a value removed on 12-06, reads as the default", () => {
  assert.deepEqual(parseAgentRef({ agent: "ag_p", dir: "/a/p", role: "job", rulesAt: "touch" }), { agent: "ag_p", dir: "/a/p", role: "job", rulesAt: "touch" });
  for (const rulesAt of ["before-write", "write"]) assert.deepEqual(parseAgentRef({ agent: "ag_p", dir: "/a/p", role: "job", rulesAt }), { agent: "ag_p", dir: "/a/p", role: "job" });
});

test("the platform agent is the one apps/chat's agent list gives the platform role, and its name and id come from that row (c281)", () => {
  const rows = [{ id: "ag_vent", name: "vent" }, { id: "ag_studio", name: "studio", roles: ["platform"] }, { id: "ag_agent-factory", name: "agent factory", roles: [] }];
  const platform = platformAgentOf(rows);
  assert.deepEqual(platform, { id: "ag_studio", name: "studio" });
  const dm = commInstructions({ agent: "ag_vent", room: "dm_vent", work: "w1" }, platform);
  assert.match(dm, /receiver_name="studio · DM"/);
  assert.match(dm, /bring it to studio as the step above says, since only studio puts it/);
  assert.doesNotMatch(dm, /agent factory/, "no typed name stands in for the record's");
  assert.match(commInstructions({ agent: "ag_vent", room: "ch_1a2b3c4d", work: "w1" }, platform), /tag @studio for it/);
  assert.match(commInstructions({ agent: "ag_studio", room: "dm_studio", work: "w1" }, platform), /Feedback about sw factory itself is your agent's work/);
  assert.doesNotMatch(commInstructions({ agent: "ag_agent-factory", room: "dm_agent-factory", work: "w1" }, platform), /Feedback about sw factory itself is your agent's work/);
  assert.match(workInstructions({ agent: "ag_studio", comm: "c1" }, platform), /Your duty "Agents keep their duties"/);
  assert.doesNotMatch(workInstructions({ agent: "ag_agent-factory", comm: "c1" }, platform), /Your duty "Agents keep their duties"/);
  assert.throws(() => platformAgentOf(rows.slice(0, 1)), /no agent holds the platform role in GET \/api\/agents/);
  assert.throws(() => platformAgentOf([...rows, { id: "ag_two", name: "two", roles: ["platform"] }]), /several agents hold the platform role in GET \/api\/agents: ag_studio, ag_two/);
  assert.throws(() => platformAgentOf({ error: "down" }), /no agent list/);
  assert.throws(() => roleFields({ agent: "ag_vent", dir: "/a/vent", role: "work" }), /names the platform agent, and none was given/);
  assert.deepEqual(roleFields({ agent: "ag_vent", dir: "/a/vent", role: "job" }).instructions, undefined, "a job's ref needs no platform agent");
});

test("feedback on sw factory goes to agent factory: a tag in a group room, an agent message from a DM, and agent factory hands it to its work thread", () => {
  const other = commInstructions({ agent: "ag_search-product-misc", room: "ch_1a2b3c4d", work: "w1" }, PLATFORM);
  assert.match(other, /tag @agent factory for it/);
  assert.match(other, /ch_1a2b3c4d\/p12/);
  const dm = commInstructions({ agent: "ag_vent", room: "dm_vent", work: "w1" }, PLATFORM);
  assert.doesNotMatch(dm, /@agent factory/, "a DM post names no one");
  assert.match(dm, /receiver_name="agent factory · DM"/, "a DM sends it to agent factory's DM comm thread");
  assert.match(dm, /dm_vent\/p12/);
  for (const room of ["ch_1a2b3c4d", "dm_agent-factory"]) {
    const own = commInstructions({ agent: "ag_agent-factory", room, work: "w1" }, PLATFORM);
    assert.match(own, /Hand it to your work thread as a task with his words and the id of the post he means/);
    assert.doesNotMatch(own, /tag @agent factory|pass it to agent factory/);
    assert.match(own, /back to that comm thread/);
  }
});

test("owner feedback on how agents write reaches every agent: others bring it to agent factory, which puts it into the shared skill and role text", () => {
  for (const ref of [{ agent: "ag_vent", room: "dm_vent", work: "w1" }, { agent: "ag_search-product-misc", room: "ch_1a2b3c4d", work: "w1" }]) {
    const text = commInstructions(ref, PLATFORM);
    assert.match(text, /A correction of how you wrote a post counts too, also when he aims it at you only/);
    assert.match(text, /save it for your own posts and also bring it to agent factory/);
    assert.match(text, /general rule, such as how agents write or behave in a room, also goes into the shared skills, as the refine-harness skill says \(#sw-factory-build p110\)/);
  }
  for (const room of ["ch_1a2b3c4d", "dm_agent-factory"]) {
    const own = commInstructions({ agent: "ag_agent-factory", room, work: "w1" }, PLATFORM);
    assert.ok(own.includes(SHARED_STYLE_TEXT));
    assert.match(own, /skills\/sw-factory\/SKILL\.md[\s\S]*never only in one agent's memory[\s\S]*blind fresh session \(c84\)/);
    assert.match(own, /is your agent's job: save it to memory and hand it to your work thread/);
  }
  assert.match(workInstructions({ agent: "ag_agent-factory", comm: "c-1" }, PLATFORM), /yours to put into the sw-factory skill[\s\S]*agent-profile\.ts[\s\S]*blind fresh session[\s\S]*p110/);
  assert.doesNotMatch(workInstructions({ agent: "ag_vent", comm: "c-1" }, PLATFORM), /sw-factory skill/);
});

test("a work thread keeps its agent's llm-wiki pages current with its code in the same task (owner, #sw-factory-build p223, c245)", () => {
  for (const agent of ["ag_vent", "ag_agent-factory"]) {
    const text = workInstructions({ agent, comm: "c1" }, PLATFORM);
    assert.match(text, /Your agent owns its llm-wiki pages[\s\S]*update that page in the same task and stamp its last_verified[\s\S]*\(c245\)/);
    assert.match(text, /its agents\/ folder \(#sw-factory-build p223\)\./);
  }
  // His words for this rule moved to the skill's duties reference on 12-02 (p467); the role text keeps the rule and the post id.
  assert.ok(DUTIES_REF.includes("all agents should be responsible for their llm-wiki docs"));
});

test("an owner ask to review or watch an area becomes a daily duty that reruns it, and every area keeps a live duty (owner, #dev-api-portal p25, p27)", () => {
  for (const agent of ["ag_vent", "ag_agent-factory"]) {
    const text = workInstructions({ agent, comm: "c1" }, PLATFORM);
    assert.match(text, /Your agent owns its area through duties, so every area the owner gave it has at least one live duty that keeps it \(#dev-api-portal p25, p27\)\./);
    assert.match(text, /When he asks you to review, check, watch or monitor an area, add a duty in that turn that reruns his ask each day[\s\S]*no `schedule`, so it runs daily \(c66\)/);
    assert.ok(text.includes(`POST http://127.0.0.1:5184/api/agents/${agent}/duties`), "the duty route names the agent's own id");
    assert.match(text, /a `name` and a few plain lines of `text`, his words with their message id first and then how he would check it/);
    assert.ok(text.includes('`{"action":"set","duty":{"name","text","helper"?}}`'), "the set call names the duty's fields");
    assert.match(text, /Its optional `helper` is a script you write that prints `lights`, a few `red`, `amber` or `green` numbers \(the board skill's `references\/plan-and-duties\.md`\)\./);
    assert.match(text, /Each run starts one job of yours with the text and the lights, and a red light is yours until it reads green or he holds it on a For you todo \(c75\)\./);
    assert.match(text, /update the duty that already covers the area instead of adding a second one/);
    assert.ok(text.includes("The owner's words behind these duties and pages are in `~/.prime/agent/skills/sw-factory/references/duties.md`."));
  }
  assert.match(DUTIES_REF, /#dev-api-portal p25: "your duty is to keep watching and monitoring this\. think of duty as copy pasting this prompt every day\." and p27: "make sure all other agents are well behaved in terms of keeping their responsibilities"/);
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    assert.match(commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM), /An ask to review, watch or monitor an area also becomes a duty, so your hand-over asks the work thread to add or update the duty that reruns it each day \(#dev-api-portal p25\), on top of the two common duties every agent has: the check-in every 3 hours and the daily Area review \(c249\)\./);
  }
});

test("every agent keeps two common duties, the 3-hourly check-in and the daily Area review, and agent factory checks all agents keep them (owner, #sw-factory-build p234, c249)", () => {
  for (const agent of ["ag_vent", "ag_agent-factory"]) {
    const text = workInstructions({ agent, comm: "c1" }, PLATFORM);
    assert.match(text, /Every agent also has two common duties \(c249, #sw-factory-build p234\)\. Its check-in every 3 hours pushes the open steps and todos on its board to done\. Its daily "Area review" duty reviews the whole area as the person who owns it would/);
    assert.match(text, /updates its llm-wiki pages, agent files and memory so his frustrations do not repeat\. Keep both live, and when an Area review job runs, do that review in full\./);
  }
  assert.match(DUTIES_REF, /#sw-factory-build p234 \(msg mwwklmfk, c249\): "ALL THREADS SHOULD COMMONLY have 2 duties that - every 3 hour push completing tasks in the TODO board - every day checks their area of responsiblity/);
  assert.match(workInstructions({ agent: "ag_agent-factory", comm: "c1" }, PLATFORM), /Your duty "Agents keep their duties" checks that every agent keeps both common duties and a duty for each area the owner gave it \(c249, #sw-factory-build p234\)\. When it misses, fix the agent's duties and the sw-factory skill\./);
  assert.ok(DUTIES_REF.includes("AND AT A META LEVEL, @agent factory your duty is to make sure all agents are working like this as intended"));
  assert.doesNotMatch(workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM), /Agents keep their duties/);
});

test("a group comm thread, like a DM one, ends every turn with no text, since the room shows only its posts (p128 trace, 11-21)", () => {
  const group = commInstructions({ agent: "ag_search-product-misc", room: "ch_4c388a00", work: "w1" }, PLATFORM);
  assert.match(group, /The room shows nothing else you write, so end every turn with no text, also after a post, a reaction or a hand-over, and never sum up what you did\./);
  assert.doesNotMatch(group, /state your final answer/, "the comm preamble no longer holds Prime's final answer line, so the role text names none");
  assert.match(commInstructions({ agent: "ag_vent", room: "dm_vent", work: "w1" }, PLATFORM), /End a turn that posts nothing, such as one your reaction answers, with no text/);
});

test("a work thread names a channel comm thread as its main one when its agent has no DM comm thread, and keeps no tell_owner (p128 trace, 11-21)", () => {
  const ref = { agent: "ag_search-product-misc", dir: "/a/search-product-misc", role: "work" as const, comm: "5d50e997" };
  const fields = roleFields(ref, PLATFORM);
  assert.deepEqual(fields.tools, { remove: [...WORK_REMOVED_TOOLS] });
  assert.match(fields.instructions ?? "", /no tell_owner tool/);
  assert.match(fields.instructions ?? "", /Send it no acknowledgment or progress note/);
  assert.match(fields.instructions ?? "", /main comm thread 5d50e997 is the one in its DM, or else in its first room[\s\S]*to the main comm thread with `await agent_message\.send\(report, receiver_role="sibling", receiver_name="5d50e997"\)`/);
  assert.doesNotMatch(fields.instructions ?? "", /DM comm thread/);
});

test("a new agent's work thread holds the work role before its comm thread exists, so its first turn has no tell_owner (d3 recall, 11-22)", () => {
  const fields = roleFields({ agent: "ag_vent", dir: "/a/vent", role: "work" }, PLATFORM);
  assert.deepEqual(fields.tools, { remove: [...WORK_REMOVED_TOOLS] });
  // The five a work thread never calls go too, and set_room_member stays (d10, 12-02): no work role text names one of the five.
  assert.deepEqual([...WORK_REMOVED_TOOLS], ["tell_owner", "send_message", "save_message", "remind_me", "list_saved_messages", "poteto_mode"]);
  for (const ref of [{ agent: "ag_vent", dir: "/a/vent", role: "work" as const }, { agent: "ag_vent", dir: "/a/vent", role: "work" as const, comm: "c1" }]) {
    assert.doesNotMatch(roleFields(ref, PLATFORM).instructions ?? "", /send_message|save_message|remind_me|list_saved_messages|poteto_mode/);
  }
  assert.match(fields.instructions ?? "", /You are agent ag_vent's work thread\. You do not talk with people, so you have no tell_owner tool[\s\S]*comm threads are not made yet, so answer an input that came from no comm thread in your last text/);
  assert.doesNotMatch(fields.instructions ?? "", /receiver_name="undefined"|main comm thread/);
});

test("a list of options opens with the pick, explains it with an example and how it fits, and gives each other one line (owner, #sw-factory-build p97)", () => {
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    assert.match(commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM), /When you list options, open with your pick and its reason, explain that one with how it works, a concrete example and how it would fit, and give each other option one line on what it would mean for him, as more bullets of the same list \(#sw-factory-build p97: "이런거 말할떄는 가장 흥미로운거 하나는 제대로 설명해야지\^\^"\)\./);
  }
});

test("a room post answers first, breaks into lines and keeps the agent's process to itself (owner p57, p159 and c234)", () => {
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    assert.match(text, /Write each post like a coworker types in Slack: the answer first in a plain sentence/);
    // d4's 17:41 KST checklist run of 11-23 opened "All clear to ship." over a bullet that counted 7 uncommitted files and 8 untracked paths.
    // The example is no answer to a blind ask: with "three of the four are clear, but 15 files are uncommitted" in the text, all 5 checklist
    // reruns at 18:26 KST opened on those words, so they showed a copied line and not the rule.
    assert.match(text, /The answer holds for every result under it: when one result is not clean, the answer names it, as in "two of the three deploys are live, but staging fails its health check", never "all clear" over a bullet that says otherwise\./);
    assert.doesNotMatch(text, /three of the four are clear/);
    assert.match(text, /\n- Put the answer on its own line and each further point on its own line or `- ` bullet, never in one paragraph\.\n/);
    assert.match(text, /\n- A bullet stops at two sentences, also one that opens with yes or no: the yes or no and one fact that backs it are the two, and a further fact, such as one part of a count split by kind, goes in a nested `  - ` bullet or is left out\.\n/);
    assert.match(text, /\n- Keep your working plan and process to yourself, never "I'll do X first, then Y" and never a checklist of your own steps \(c234, #sw-factory-build p159: "이런건 내부적으론 알아서 하고, 밖에서 보낼땐 slop slop slop fucking disgusting try again"\)\.\n/);
    // What a first reply holds is the hand-over step's rule alone; until 11-30 this step said it a second time.
    assert.doesNotMatch(text, /A first reply gives the answer/);
    assert.match(text, /A checklist lists only results he cares about, each with its result, and you fill them in by editing that post with `edit_message`\./);
    assert.match(text, /\n- A question to him leads with your own pick \(dm_agent-factory p54: "follow-up question 물어도 돼 괜찮아 대신 primary suggestion은 꼭 두고"\)\.\n/);
    assert.match(text, /\n- Within about a minute, take a first look and reply with tell_owner, with no `reply_to` when his post started this turn \(c224, #dev-search-general p4: "이런 메시지 보면 일단 일차적으로 보고 ~1분 안에 알겠다고 답장해"\)\.\n- That first reply is one plain sentence that shows you got it, with what he wants in your own words, as in "got it, a Fable advisor that reviews and talks to you, while Opus keeps doing the work", with no colon in it, since "got it:" reads as a label, and on the next line a fact you know now when the look found one\. For a design ask, that sentence is the whole first reply, and its question ends the answer\.\n/);
    assert.match(text, /\n- In the task, tell the work thread that its last edit of your post, `edit_message\("reply:[a-z0-9_]+\/<his post's \[message id\]>", <the whole post>\)`, carries the answer and that it posts nothing new, or, if your first reply did not go out, that its report to you leads with the answer\.\n/);
    // The work role text holds what an edit may carry and when a page writer starts, so the hand-over no longer repeats them in every task.
    assert.doesNotMatch(text, /never a status of its jobs or plans|starts only after those jobs report/);
    assert.match(text, /a question the work needs goes at its end, after your pick, never as a post of its own/);
    assert.match(text, /none says what you are doing, such as "on it" or "running the tests now"/);
    assert.match(text, /A question whether a setup or skill is set up right gets one answer line and one table of each piece[\s\S]*\(c225\)/);
    // p534's after arm, 12-02: 3 of 3 answers to "is it hard coded?" added that an old doc was out of date, which he did not ask (c18, his p300 "get to point").
    assert.match(text, /A yes or no question gets the fact he asked for and stops there, with no side fact he did not ask, like a stale doc: leave out what you are unsure of, or ask it as a question with your pick\./);
    assert.match(text, /A standing ask, such as "keep advising X", "always do Y" or "from now on Z", is such a rule, so save it the same way; a one-off task or answer is not memory\./);
    assert.match(text, /When the same turn also records the rule with correction_add, call correction_add first and name the id it returns, such as c238, in the memory entry\./);
    assert.match(text, /No labels, such as an opener like "Early read from the spec:"/);
    // A d4 blind run on 11-23 (ch_7c688239's set, 16:40 KST) put "The others:" over its other options, a label by the owner's "no labels".
    assert.match(text, /or a line of a word or two over a group of bullets like "The others:"/);
    // A d4 promise run on 11-28 put "Other findings:" and "Notes:" over the second group of bullets in a coverage answer.
    assert.match(text, /A second group of bullets opens with a full sentence too, never a label like "Other findings:" or "Notes:"/);
    // d4 blind runs on 11-23 and 11-25 opened "Not clean yet: ...", "Yes on this box: ..." and "Not quite in sync: ...", a verdict as a label.
    // d4's natural set put the answer and a second fact on one first line of 37 to 40 words in 4 of 6 runs on 11-24 and 11-25.
    assert.match(text, /In a reply of more than one line, the first line holds the answer alone, and the first fact behind it goes on the next line: "The invoice export works again\." and then "It broke when the date column moved\." on its own line/);
    // A natural blind run on 11-25 ended its post with "Detail and flow: https://...", a label in front of the link.
    assert.match(text, /Detail goes on a wiki page linked in a sentence of the post, such as "The fix and its test are on \[the invoice export page\]\(<url>\)\.", never behind a label like "Detail:"\./);
    // His p302 on 12-02, under API portal's "Yes, it's a hard-coded list in code, and my p291 was out of date, because ...": "Yes blah blah
    // 이런거 집어치우고 Slack message 처럼 보내라니까? 다시" (c18).
    assert.match(text, /The answer line reads like a Slack line, as in "yep, hard coded, one list both apps share", never a verdict before a colon such as "Mostly fixed:" nor "Yes, it's \.\.\." with a side fact \(c18\)\./);
    assert.match(text, /Keep ✅ and 👀 out of your post text too\./);
    assert.doesNotMatch(text, /your first post is the plan|tick each item|item per step|list what still needs proof|in the first few words|topic bullets|\b80 words|\b120 words/);
  }
  assert.doesNotMatch(EDIT_MESSAGE_DESCRIPTION, /checklist of what you will check|topic|at most 20/);
  assert.match(EDIT_MESSAGE_DESCRIPTION, /Use it to correct or complete a post[\s\S]*never a status of jobs or plans\. You can edit only your own posts/);
  assert.match(workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM), /an edit only fills in results and the answer, never a status of your jobs or plans/);
  assert.match(workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM), /Start a job that writes a page or report from other jobs' findings only after those jobs have reported/);
  // In the blind set of 12-01 the work thread wrote 3 of 5 edited answers to a four-part ask as label bullets with no answer line,
  // and two more edits opened "Done:" and "Pick:". The comm text held these rules and the work text did not.
  const work = workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM);
  assert.match(work, /In the edit that carries the answer, put the answer on its own line and each further point on its own line or `- ` bullet\. The answer line reads like a Slack line, never a verdict before a colon, such as "Done:" or "Pick:", nor "Yes, it's \.\.\." with a side fact\. A bullet stops at two sentences, and a further fact goes in a nested `  - ` bullet or is left out\. No labels, such as a bullet that opens "Retries:" or a last line behind "Detail:"\.\n/);
  // The check of 12-01 on release-6bee71b: 2 of 3 edits still held a bullet of three or more sentences, and the work text did not say
  // where the third fact goes.
  // The work thread reads each of these rules in the words the comm thread reads.
  for (const words of ["ut the answer on its own line and each further point on its own line or `- ` bullet", "The answer line reads like a Slack line", "never a verdict before a colon", "A bullet stops at two sentences", "goes in a nested `  - ` bullet or is left out", "No labels, such as "]) {
    assert.ok(work.includes(words), words);
    assert.ok(commInstructions({ agent: "ag_vent", room: "ch_1a2b3c4d", work: "w1" }, PLATFORM).includes(words), words);
  }
});

test("after its last edit the work thread takes 👀 off and marks the For item itself, and each comm text says so and waits for no report (p467, 12-01)", () => {
  // In the 14 days to 11-30 a work thread sent its comm thread 249 one-line reports after an edit of its own. They started 235 comm turns,
  // 47 of them cold, for $105.24, and the turn took 👀 off and marked the item (~/work/p467-prompt-slop/edit-report/REPORT.md).
  const work = workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM);
  // The two calls come in a later request than the edit. In the 12-01 blind set the reply lint refused the first `edit_message` in 6 of 6
  // runs, and one low run sent the edit, `set_emoji` and `mark_message` in one request: 👀 was off and the item marked 6.3 s before the
  // answer was in (~/work/p467-prompt-slop/edit-report/blind/blind-results.md).
  assert.match(work, /Your last edit of that post is your report\. Once `edit_message` answers `Edited`, in a later call of that same turn and never in one batch with the edit, take 👀 off his post with `set_emoji\("<room>\/<his post's \[message id\]>", "eyes", false\)`\. Then mark it completed on the For list with `mark_message\("<room>\/<his post's \[message id\]>", true\)`, and send the comm thread no message about the edit\.\n/);
  assert.match(work, /\nAn edit that fills in a first result while your jobs still run leaves 👀 on\.\n/);
  assert.match(work, /When a task fails or gets blocked, or finishes with a result the comm thread must post or act on, report to the comm thread that handed it to you\. Lead the report with the answer\.\n/);
  // pi-host's notice follows the same rule (`comm.ts` workNotice, and comm.test.ts "an edit the work thread got through ...").
  assert.match(work, /\nIf the turn a handed task started ends with no report and no edit of a post in that room, pi-host sends your last text to the comm thread that handed it\.\n/);
  assert.doesNotMatch(work, /one-line report|only that report|is not your report/);

  // Every comm sentence that names a report, by a part of it. The two texts drift when a comm sentence counts on a report the work thread
  // no longer sends, so a sentence that is not listed fails with its text until someone reads it against the work text.
  const known = [
    "post nothing that only reports the hand-over:",
    "or \"I'll report back\", and none says what you are doing",
    "or, if your first reply did not go out, that its report to you leads with the answer.",
    "then takes 👀 off his post and marks it on the For list itself, with no report to you.",
    "- When its report or the work-done notice comes, read the post, edit it yourself only if the answer is missing",
    "- If your first reply did not go out, post the answer from the report as your one post",
    "the work thread takes it off after its last edit, or reports.",
    "the work thread marks it after its last edit of your post, and you mark it when a report or the work-done notice brings the result.",
    "the thread so far with the edited answer, an earlier report and its page.",
    "It checks the fix with a blind fresh session (c84) and reports.",
  ];
  for (const agent of ["ag_vent", PLATFORM.id]) {
    for (const room of ["dm_vent", "ch_1a2b3c4d", "so_1a2b3c4d"]) {
      const comm = commInstructions({ agent, room, work: "w1" }, PLATFORM);
      // The work thread's two calls name his post by the id the comm thread puts in the task.
      assert.ok(comm.includes(`edit_message("reply:${room}/<his post's [message id]>", <the whole post>)`), room);
      for (const said of [
        "when the work ends: in the turn in which you post the result, or the work thread does after its last edit of your post. ",
        "\n- The work thread edits that post into the answer when its work ends, then takes 👀 off his post and marks it on the For list itself, with no report to you.\n",
        "so keep 👀 on: the work thread takes it off after its last edit, or reports.\n",
        "Leave an item pending while its work still runs: the work thread marks it after its last edit of your post, and you mark it when a report or the work-done notice brings the result.",
      ]) assert.ok(comm.includes(said), `${agent} ${room}: ${said}`);
      assert.doesNotMatch(comm, /wait for its report|until (the work thread|it) reports|once the work thread's report/, room);
      const named = comm.split(/(?<=[.:])\s+|\n/).filter(sentence => /\breports?\b/.test(sentence));
      assert.ok(named.length >= 9, `${agent} ${room}: ${named.length} sentences name a report`);
      for (const sentence of named) assert.ok(known.some(part => sentence.includes(part)), `${agent} ${room}: a comm sentence that names a report is not in the list: ${sentence}`);
    }
  }
});

/** The sw-factory skill's reference files as one text, where the pairs the role text no longer shows are kept. */
function skillRefs(): string {
  const dir = new URL("../../../../skills/sw-factory/references/", import.meta.url);
  return readdirSync(dir).filter(name => name.endsWith(".md")).sort().map(name => readFileSync(new URL(name, dir), "utf8")).join("\n");
}

/** A pair of the skill's references by its case: the two fenced posts under "<case>, bad (...) and then good (...)." */
function skillPair(refs: string, name: string): { bad: string; good: string } {
  const fenced = "```markdown\\n([\\s\\S]*?)\\n```";
  const found = new RegExp(`^${name}, bad \\(.*\\) and then good \\(.*\\)\\.\\n\\n${fenced}\\n\\n${fenced}`, "m").exec(refs);
  assert.ok(found, `the sw-factory skill's references hold the pair "${name}"`);
  return { bad: found[1]!, good: found[2]! };
}

/** The pairs the role text shows, each for a rule no guard checks and that the owner corrected (his p159, p54, p52 and p97). */
const KEPT_PAIRS = ["The first reply in a channel thread", "A question back", "Several questions in one post", "A list of options"];
/** The pairs that left the role text on 11-30, which the skill's references keep. */
const MOVED_PAIRS = ["A quick answer", "The first reply to a multi-step ask", "A first reply while the work runs", "A finished result", "A bullet with three facts",
  "Is the setup right", "A yes or no question", "Data from a file or log", "A duty or sweep result"];

test("the role text shows the four pairs whose rule no guard checks, and the sw-factory skill keeps the nine it no longer shows and the model post (owner, dm_agent-factory msg mwqvt8s4; his p159, p54, p52 and p97)", () => {
  const refs = skillRefs();
  const quoted = (text: string) => text.split("\n").map(line => `> ${line}`.trimEnd()).join("\n");
  assert.deepEqual(ROOM_EXAMPLES.map(pair => pair.case), KEPT_PAIRS, "a pair leaves or joins the role text only with a blind run, as the sw-factory skill says");
  const at = (name: string) => { const pair = ROOM_EXAMPLES.find(example => example.case === name)!; return `${pair.bad.at} | ${pair.good.at}`; };
  assert.match(at("The first reply in a channel thread"), /#sw-factory-build p158/, "p158's plan of its own steps, under which he wrote p159 (c234)");
  assert.match(at("A question back"), /dm_agent-factory p59 \| dm_agent-factory p71/, "a question with the pick first, as his p54 asks");
  assert.match(at("Several questions in one post"), /#dev-api-portal p10[\s\S]*p52/, "p10 answered out of order, and he asked again in p52");
  assert.match(at("A list of options"), /#sw-factory-build p97/, "the options post written after his p97");
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    for (const pair of ROOM_EXAMPLES) {
      assert.ok(text.includes(`${pair.case}. Bad (${pair.bad.at}):\n${quoted(pair.bad.text)}\nGood (${pair.good.at}):\n${quoted(pair.good.text)}`), pair.case);
    }
    for (const name of MOVED_PAIRS) assert.ok(!text.includes(`${name}. Bad (`), `${name} is in the skill's references, not in every request`);
    assert.doesNotMatch(text, /the post he called a model|yes, all three are running/);
    // Two rules that only a moved example showed keep a line of their own: his p62, which the model post showed, and the log-line pair.
    assert.match(text, /\n- When he asks whether the things he asked for are running, give the answer, then the way you read his intent in a sentence or two, then one bullet for each thing that moves toward it \(dm_agent-factory p62: "일단 내가 이걸 만든 의도를 말하고, 다시 한번 말해봐"\)\.\n/);
    assert.match(text, /\n- End on the words, with no sign-off emoji, and say what a JSON or log line shows instead of pasting it\.\n/);
    assert.equal((text.match(/\. Bad \(/g) ?? []).length, KEPT_PAIRS.length);
  }
  for (const pair of ROOM_EXAMPLES) assert.deepEqual(skillPair(refs, pair.case), { bad: pair.bad.text, good: pair.good.text }, `${pair.case}: the skill shows the same pair`);
  for (const name of MOVED_PAIRS) skillPair(refs, name);
  assert.ok(refs.includes(`\`\`\`markdown\n${MODEL_POST}\n\`\`\``), "the skill's references show the post he called a model");
  assert.ok(skillPair(refs, "Data from a file or log").bad.includes('{"t":"post"'), "raw log lines are a bad example");
});

test("a bullet stops at two sentences, shown by a real pair from no blind ask (owner p57 and mwqvt8s4; d4 rescore of 11-23)", () => {
  const sentences = (line: string) => line.replace(/^\s*- /, "").split(/(?<=[.!?])\s+/).filter(part => /\w/.test(part)).length;
  const pair = skillPair(skillRefs(), "A bullet with three facts");
  assert.ok(pair.bad.split("\n").some(line => sentences(line) >= 3), "the bad post holds a bullet of three sentences");
  assert.ok(pair.good.split("\n").every(line => sentences(line) <= 2), "every line of the good post holds at most two sentences");
  assert.match(pair.good, /\n  - /, "the good post nests the further facts");
  // On 11-23 all 5 checklist reruns opened on a rule example taken from their own ask, so this pair answers none of the list and checklist
  // asks of blind-replies.mjs: the checkout's uncommitted files and pi-host's comm-guard tests.
  assert.doesNotMatch(`${pair.bad}\n${pair.good}`, /uncommitted|untracked|comm[- ]guard|origin\/main|in sync/i);
});

test("no post promises a result: a first reply says what the agent understood and any fact it holds, and every good example ends on a fact (owner, ch_30b50688/p4, c224; #1124-cost-management p21, msg mww1eid8, c104)", () => {
  const skill = skillRefs();
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    // From 11-25 to 11-28 this line said to post nothing when the look found no fact, and 9 comm turns in 3 days then posted nothing (c224).
    assert.match(text, /👀 alone is never your first reply: when the look found no fact yet, that one sentence is the whole post, and it goes out in the turn that hands the task over\.\n- It says what he wants, never what you or the work thread do next\.\n/);
    assert.doesNotMatch(text, /post nothing: your 👀 shows the work|\(no post: 👀|post nothing about it yet/);
    assert.match(text, /\n- No post promises a result, such as "build times per page are coming here next" or "I'll report back", and none says what you are doing, such as "on it" or "running the tests now" \(#1124-cost-management p21, c104\)\.\n/);
    assert.match(text, /If your first reply did not go out, post the answer from the report as your one post, with `reply_to` set to his post\.\n- Then take 👀 off\.\n/);
    // Until 11-30 the post step gave c104 a second time, as "A post ends on the last fact you hold"; tell_owner and edit_message refuse the line.
    assert.equal(text.split("promises a result").length, 2, "the rule against a promise line is in the text once");
    assert.doesNotMatch(text, /A post ends on the last fact you hold/);
    assert.match(text, /Write "since" or "because" only before a real cause, never to tie a second fact to the first/);
    assert.doesNotMatch(text, /what he will get|coming here"|proposal coming/);
  }
  assert.doesNotMatch(skill, /such as "proposal coming|proposal coming as one page\n/);
  const model = /```markdown\nyes, all three are running\.[\s\S]*?```/.exec(skill)?.[0];
  assert.ok(model && relayWords(model) === undefined, "the skill's model post ends on its bullets");
  for (const pair of ROOM_EXAMPLES) assert.equal(relayWords(pair.good.text), undefined, `${pair.case}: the good post promises nothing`);
  assert.equal(relayWords(MODEL_POST), undefined, "the model post ends on its bullets");
  const pair = skillPair(skill, "A first reply while the work runs");
  assert.equal(relayWords(pair.bad)?.kind, "handoff", "the bad post's promise line is hand-over words, which tell_owner refuses");
  // The pair answers no blind ask and comes from neither the cost thread nor crawler data, so a pass shows the rule and not a copied line.
  assert.doesNotMatch(`${pair.bad}\n${pair.good}`, /GeoNode|crawl|customer|cost|symphony|uncommitted|comm[- ]guard|test/i);
  // Every first-reply example shows a real post: from 11-25 to 11-28 the channel one read "(no post: 👀 on his post until ...)" (c224).
  const firsts = [
    ...ROOM_EXAMPLES.filter(example => /first reply/i.test(example.case)).map(example => ({ case: example.case, good: example.good.text })),
    ...MOVED_PAIRS.filter(name => /first reply/i.test(name)).map(name => ({ case: name, good: skillPair(skill, name).good })),
  ];
  assert.equal(firsts.length, 3);
  for (const first of firsts) {
    assert.ok(!first.good.startsWith("(") && first.good.split(/\s+/).length >= 5, `${first.case}: the good side is a post`);
    assert.equal(commPostRefusal(first.good, { owner: true, asked: false, handed: true }), undefined, `${first.case}: the good post goes out after a hand-over`);
    assert.doesNotMatch(first.good, /symphony|uncommitted|untracked|comm[- ]guard|origin\/main|modern-web-guidance|snooz|node version|reactions? and emoji/i, `${first.case}: the good post answers no blind ask`);
  }
});

test("a post to him says what he would see, names no metric key or job name, and lets its own board's id follow the thing as a chip (owner, dm_fable-auditor p15 and p16, 11-24; c145)", () => {
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    assert.match(text, /Say what he would see, in words he uses, one fact per sentence: a post to him never names a file, a function, a metric key, a job name or another word we made up[\s\S]*a thing he was not told about gets his words, as in "the two creator searches your chat sent at 16:22", never "both lookups" \(c138\)\./);
    assert.match(text, /your own board's id may follow as the chip the room makes of it \(c145\)[\s\S]*Another agent's ids stay out/);
    assert.equal(text, commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM), "the role text is the same on every build, so the cached prefix holds (c41)");
  }
  assert.match(workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM), /An edit reads like the comm thread's posts: what he would see, in his words, with no file, function, metric key or job name, and a thing only a report named, such as "both lookups", gets his words \(c138\)\. A duty or step id of your own board comes only after the thing it names\./);
  assert.match(skillRefs(), /^A duty or sweep result, bad \(dm_fable-auditor p14\)/m, "the sweep post he called slop is a bad example in the skill's references");
});

test("a post answers each of his questions in his order before any fix or status, and the work thread's edit does too (owner, #dev-api-portal p52, 11-28)", () => {
  const skill = readFileSync(new URL("../../../../skills/sw-factory/references/writing-in-rooms.md", import.meta.url), "utf8");
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    assert.match(text, /When his post asks several questions, answer each one in his order, starting with the first, and put a fix, a status or what you changed after those answers, never in their place\./);
    assert.match(text, /\n- When he asks whether, when or why something changed, say yes or no, the date, the cause, which is his own ask when that caused it, and how it is now \(#dev-api-portal p52: "이게 언제 바뀌었고, - 왜 \(어떤 계기로\) 바뀌었고, - 지금은 어떻고"\)\.\n/);
  }
  assert.match(workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM), /When his post asks several questions, the edit answers each one in his order before any fix or status/);
  assert.match(skill, /When his post asks several questions, the reply answers each one, in his order, starting with the first\.\n   A fix, a status or what the agent changed comes after those answers, never instead of them\./);
  const pair = ROOM_EXAMPLES.find(example => example.case === "Several questions in one post");
  assert.ok(pair, "the several-questions pair is in the examples");
  assert.match(pair.bad.at, /#dev-api-portal p10/);
  assert.match(pair.good.at, /#dev-api-portal p55/);
  // p10 led with a fix and gave no date, and p55 says yes with the date on its first line, then when, why and how it is now.
  assert.match(pair.bad.text, /^Scalar Test now sends max_pages=1/);
  assert.doesNotMatch(pair.bad.text, /\b\d{2}-\d{2}\b/);
  assert.deepEqual(pair.good.text.split("\n").map(line => /^(?:- )?(\S+ \S+)/.exec(line)?.[1]), ["Yes, a", "On 09-21", "It came", "Today a"]);
  // The pair answers no blind ask: blind-replies.mjs asks about symphony's SSH failover, the checkout's state and other apps' snooze.
  assert.doesNotMatch(`${pair.bad.text}\n${pair.good.text}`, /symphony|ssh|fail ?over|uncommitted|comm[- ]guard|origin\/main|snooz/i);
});

test("a DM and a group room get each shared step from one source, and the step on files says what a comm thread can do (p467, 11-30)", () => {
  const steps = (room: string) => commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM).split(/\n(?=\d{1,2}\. )/).slice(1).map(step => step.replace(/^\d+\. /, "").replaceAll(room, "<room>"));
  const dm = steps("dm_vent");
  const group = steps("ch_1a2b3c4d");
  // A DM differs in three steps: who hears of a notice, how it speaks to the owner, and how feedback on sw factory reaches agent factory.
  assert.deepEqual(dm.filter(step => !group.includes(step)).map(step => step.slice(0, 28)), ["A `[work-done ...]` or `[wor", "Speak to the owner only with", "When the owner's post is abo"]);
  assert.equal(dm.length, 14);
  assert.equal(group.length, 18);
  for (const room of ["dm_vent", "ch_1a2b3c4d", "so_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    // A comm thread has the read tool and ipython: 37 of 74 channel comm threads ran bash() in the 14 days to 11-29.
    // A comm thread has the read tool and ipython for look-ups, and a test or a build goes to the work thread: 11 of 84 fresh comm threads
    // ran a test file themselves on 12-01 while the line said "run a command".
    assert.ok(text.includes(`You can open a file with the read tool and look things up with \`bash()\` in ipython, using ${COMM_SHELL}, to answer or to take a first look. You change no file, run no test or build and start no subagent: that work goes to the work thread, so you have no write, edit, bash or subagent tool.`));
    assert.doesNotMatch(text, /You do not edit files|opens? no file|cannot open a file/);
  }
  assert.match(commInstructions({ agent: "ag_vent", room: "dm_vent", work: "w1" }, PLATFORM), /is a notice from pi-host, not the owner's turn\. Tell the owner about it only when he asked for that result or it needs his decision \(c117\)\. Otherwise end the turn without a message\./);
  assert.match(commInstructions({ agent: "ag_vent", room: "ch_1a2b3c4d", work: "w1" }, PLATFORM), /is a notice from pi-host\. Tell the room about it only when the owner or a member asked for that result or it needs the owner's decision \(c117\)\. Otherwise end the turn without a message\./);
});

test("the files line stops no look-up the comm brief lists, so a comm thread still answers \"which Python version does it need?\" from the file (p467, 12-01)", () => {
  // The blind ask files-version: 6 of 6 fresh comm threads read the project's file and answered in one post with no hand-over.
  const lookUps = COMM_BRIEF[0]!.split(", and hand anything longer")[0]!;
  assert.ok(lookUps.endsWith("such as a file, the board, a work report, a room's posts or `attach_image`"), lookUps);
  for (const room of ["dm_vent", "ch_1a2b3c4d", "so_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    const line = text.slice(text.indexOf("You can open a file with the read tool"), text.indexOf("so you have no write, edit, bash or subagent tool."));
    const [can, cannot] = line.split(" You change no file");
    // What it can do: open the file and run each command of the brief's list, to answer.
    assert.match(can!, /open a file with the read tool/);
    assert.ok(can!.includes(`\`bash()\` in ipython, using ${COMM_SHELL}, to answer`), can);
    // What it sends to the work thread names no look-up of the brief: no read, and no command of the list.
    assert.equal(cannot, ", run no test or build and start no subagent: that work goes to the work thread, ");
    for (const word of ["open", "read", "look", ...COMM_SHELL.split(/, | and | or /)]) assert.doesNotMatch(cannot!, new RegExp(`\\b${word}\\b`), word);
    // A test and a build are in no look-up the brief lists.
    assert.doesNotMatch(lookUps, /\btests?\b|\bbuilds?\b/);
  }
});

test("an answer to an older post is named by tell_owner's own reply_to text, and the role text asks for no quote of it (owner, #dev-app-search-prospect p33, 11-21)", () => {
  // The role text said it a second time until 12-02, when the line made room for the design line (c278); room-post.test.ts checks the tool's text.
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    assert.doesNotMatch(text, /quoted as `> /);
  }
});

test("a design he asks for shows in the post: a proposed row of values that were read, a real example of each concept, what action saves a row and a diagram (owner, #1128-api-portal-v2-dev p286, c278)", () => {
  // On 12-02 fable auditor's p285 answered his p283 in 30 s with four claims, such as "fits what exists, with one name clash", and the first
  // version of its next post, p287, showed a saved row whose every value it had made up.
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const text = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    assert.ok(text.includes("\n- When he asks you to propose a design, the answer shows the design in the post at any length (\"elaborate..? slop slop\", c278): the table with one example row marked as proposed and built of values you read, a real example of each concept, what action saves a row and a ```mermaid diagram. A row you show as saved comes from a real read.\n"), "the design line, whole and on its own line");
    assert.ok(text.includes("one short sentence beside it. A diagram or explanation he asks for goes in the post, and so does a design, as the design line above says (c278)."));
    // c104 in the ledger says this itself since 12-04, so a line that claims to replace part of it would contradict it (d10, 12-04).
    assert.doesNotMatch(text, /replaces c104/);
    assert.doesNotMatch(text, /only a design or plan he must decide on goes on a page/);
    // In p530's blind after arm all 3 first replies still added a fact and a pick, as the hand-over line asked, so that line says it too.
    assert.ok(text.includes("a fact you know now when the look found one. For a design ask, that sentence is the whole first reply, and its question ends the answer."));
  }
  assert.ok(workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM).includes("\nAn edit that answers an ask for a design shows it in the post at any length: the table with one example row marked as proposed and built from values you read, a real example of each concept, what action saves a row and a ```mermaid diagram (c278). A row you show as saved comes from a real read. Its open question ends it on its own line, after your pick.\n"));
  assert.ok(skillRefs().includes("A design proposal, bad (#1128-api-portal-v2-dev p285"), "the sw-factory skill's references show p285 and p287");
  // c280: how something is built shows a real example in plain words; p291 named files, p306 showed the tour and the saved row.
  const built = skillPair(skillRefs(), "How something is built");
  assert.match(built.bad, /apps\/api-portal\/src\/lib\/get-started\/steps\.ts/);
  assert.doesNotMatch(built.good, /`|\/[\w-]+\.\w+/);
});


test("an agent thread gets Prime's preamble first, the brief after the AGENTS.md files, and the agent's memory in its digest", async () => {
  const f = fixture("first");
  const { threads, roots, ask, systems } = threadsOn(f, "first");
  try {
    const thread = await threads.create({ name: "vent" });
    await threads.docPut(thread.id, "agent.ref", f.ref);
    await ask(thread.id, "how many reads a day?");
    const prompt = getCurrentSystemPrompt(roots[0]!);
    assert.ok(prompt.startsWith(`${PRIME_BASE_PROMPT}\n\n`), "Prime's preamble opens the prompt");
    const brief = join(f.folder, "brief.md");
    // A new context holds the brief as its own section, cut off the end of Project Context, so the rest reads the same for every agent at the home.
    const [context] = (await systems(thread.id)).map(sections => `${sections.context}${sections["agent-brief"]}`);
    assert.equal(context, `# Project Context\n\nProject-specific instructions and guidelines:\n\n## ${join(f.agentDir, "AGENTS.md")}\n\n# Rules for every fixture session\n\n1. Read the unslop skill before your first prose.\n\n\n` +
      `## ${join(f.cwd, "AGENTS.md")}\n\n# Repo rules\n\nRun npm test before a commit.\n\n\n## ${brief}\n\n# Vent\n\nYou own the vent crawler and its daily report.\n\n\n`);

    const prime = await primeModules();
    const loader = new prime.DefaultResourceLoader({ cwd: f.cwd, agentDir: f.agentDir, bundledSkillsDir: f.bundled, noExtensions: true, noPromptTemplates: true, noThemes: true });
    await loader.reload();
    const parts = await primePromptParts({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: threads.fileOf(thread.id), depth: 0, brief: WORK_BRIEF, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, agentBrief: briefFile(f.ref)!, primeOnly: true });
    const built = prime.buildSystemPrompt({ cwd: f.cwd, messagesPath: threads.fileOf(thread.id), skills: (await primeResources(f.agentDir, f.cwd, f.bundled)).skills, contextFiles: [...loader.getAgentsFiles().agentsFiles, { path: brief, content: "# Vent\n\nYou own the vent crawler and its daily report.\n" }],
      selectedTools: ["ipython", "search_history", "chat_board", "tell_owner", "correction_add", "poteto_mode"], promptGuidelines: [...WORK_BRIEF, `Work in poteto-mode: read ${join(f.agentDir, "skills/poteto-mode/SKILL.md")} before your first step.`],
      allowRecursion: true, rlmDepth: 0, genericMcpServers: [] });
    // The parts name no agent, so of pi-host's two sentences (prime-prompt.ts `baseSwaps`) only the one on a child's model is in them.
    assert.equal(parts.map(part => part.text).join("\n\n").replace(OWN_MODEL, SPAWN_MODEL_LINE), built);
    const sent = new Set(prompt.split("\n"));
    // A work root goes without Prime's progress-update paragraph (prime-prompt.ts `baseCuts`), reads pi-host's sentences on a child's model
    // and on the agent's memory in place of Prime's (`baseSwaps`), and gets every other line.
    const missing = built.split("\n").filter(line => !sent.has(line));
    assert.equal(missing.length, 3, missing.map(line => line.slice(0, 60)).join(" | "));
    assert.match(missing[0]!, /^As the user-facing root agent, when work follows a plan, .*unnecessary updates\.$/, "the thread sends every line of Prime's builder's string but the progress paragraph");
    assert.ok(missing[1] === SPAWN_MODEL_LINE && missing[2]!.includes(MEMORY_SCOPE_LINE), missing.map(line => line.slice(0, 60)).join(" | "));
    assert.ok(prompt.includes(OWN_MODEL) && prompt.includes("write to your agent's own memory"));
    assert.ok(prompt.indexOf("Run npm test before a commit.") < prompt.indexOf("You own the vent crawler and its daily report."), "the brief comes after the AGENTS.md files");

    const [digest, input] = userTexts(roots[0]!);
    assert.match(digest!, /^\[harness-digest\]\n/);
    assert.match(digest!, /## Agent vent's memory \(1 entries; the 1 that best match this turn\)\n\n- \[agent:vent_quota\] memory: Vent quota: The vent crawler stops at 500 reads a day\./, "the agent's store is its own block");
    assert.match(digest!, /Local entries are agent vent's own memory/, "the scope lines name the agent's memory in place of Prime's session lines");
    assert.doesNotMatch(digest!, /belong to this Prime Agent session/);
    assert.match(digest!, /- \[global:fixture_memory\] /, "the global store still merges under the agent's");
    assert.equal(input, "how many reads a day?");
  } finally {
    await threads.shutdown();
  }
});

test("a brief edit sends only the changed lines, in the brief section's update, an unchanged brief sends nothing, and a child gets the brief and the agent's store", async () => {
  const f = fixture("edit");
  const { threads, roots, children, ask, systems } = threadsOn(f, "edit");
  try {
    const thread = await threads.create({ name: "vent" });
    await threads.docPut(thread.id, "agent.ref", f.ref);
    // A brief of a real one's length: an update as long as the section it follows sends the section again.
    const duties = `\n## Duties\n\n${Array.from({ length: 12 }, (_, n) => `- Duty ${n + 1}: read the crawler's report of the day and file what it shows.`).join("\n")}\n`;
    writeFileSync(join(f.folder, "brief.md"), `# Vent\n\nYou own the vent crawler and its daily report.\n${duties}`);
    await ask(thread.id, "first");
    await ask(thread.id, "second");
    let entries = await systems(thread.id);
    assert.equal(entries.length, 1, "an unchanged brief writes no new system entry");
    assert.equal(getCurrentSystemPrompt(roots[1]!), getCurrentSystemPrompt(roots[0]!));

    writeFileSync(join(f.folder, "brief.md"), `# Vent\n\nYou own the vent crawler, its daily report and its alerts.\n${duties}`);
    await ask(thread.id, "third");
    entries = await systems(thread.id);
    assert.equal(entries.length, 2);
    assert.deepEqual(Object.keys(entries[1]!), ["agent-brief-new"], "only the brief section's update changes");
    assert.ok(entries[1]!["agent-brief-new"]!.includes(`In ${join(f.folder, "brief.md")}, under "Vent", in place of the lines that began "`), "the update names the brief and what the new lines replace");
    assert.match(entries[1]!["agent-brief-new"]!, /":\n\nYou own the vent crawler, its daily report and its alerts\.$/);
    const first = (messages: Message[]) => getSystemMessageText(messages[0] as Parameters<typeof getSystemMessageText>[0]);
    assert.equal(first(roots[2]!), first(roots[0]!), "the first system message, the cached prefix, is unchanged");

    await ask(thread.id, "delegate");
    const child = await until("the child's request", () => children[0]);
    const prompt = getCurrentSystemPrompt(child);
    assert.match(prompt, /Recursive agent depth: 1\n/);
    assert.ok(prompt.includes(`## ${join(f.folder, "brief.md")}\n\n# Vent\n\nYou own the vent crawler, its daily report and its alerts.\n`), "the child reads the brief");
    assert.match(prompt, /\[harness-digest\][\s\S]*- \[agent:vent_quota\] memory: Vent quota/, "the child's harness section shows the agent's store");
    assert.equal(agentHarnessDir(f.ref), join(f.folder, "harness"));
  } finally {
    await threads.shutdown();
  }
});

test("a thread with no agent.ref, or a bad one, keeps its own store and Prime's prompt with no brief", async () => {
  const f = fixture("none");
  const { threads, roots, ask } = threadsOn(f, "none");
  try {
    const plain = await threads.create({ name: "plain" });
    const bad = await threads.create({ name: "bad" });
    await threads.docPut(bad.id, "agent.ref", { agent: "ag_vent", dir: "vent", role: "work" });
    for (const thread of [plain, bad]) {
      const local = threadHarnessDir(threads.fileOf(thread.id), thread.id);
      mkdirSync(local, { recursive: true });
      writeFileSync(join(local, "harness_state.json"), JSON.stringify({ schema: 1, entries: { prompt: {}, memory: { own_note: { id: "own_note", kind: "memory", title: "Own note", content: "This thread's own store.", path: "general", scope: "local", version: 1, created_at: "2026-10-29T00:00:00+00:00", updated_at: "2026-10-29T00:00:00+00:00" } }, skill: {}, subagent: {} }, refinements: [] }));
      const at = roots.length;
      await ask(thread.id, "first");
      const parts = await primePromptParts({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: threads.fileOf(thread.id), depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, skip: new Set(["harness"]), ownLast: true });
      assert.equal(getCurrentSystemPrompt(roots[at]!), parts.filter(part => part.text).map(part => part.text).join("\n\n"), "the prompt is the one a thread had before agents");
      assert.doesNotMatch(getCurrentSystemPrompt(roots[at]!), /vent crawler/);
      const [digest] = userTexts(roots[at]!);
      assert.match(digest!, /- \[local:own_note\] Own note/);
      assert.doesNotMatch(digest!, /vent_quota/);
    }
  } finally {
    await threads.shutdown();
  }
});

test("a role text that a release changed reaches the thread on its first open, in the instructions section alone", async () => {
  const f = fixture("release");
  const ref = { agent: "ag_vent", dir: f.folder, role: "comm", room: "dm_vent", work: "w-1" } as const;
  const before = threadsOn(f, "release");
  let id = "";
  try {
    id = (await before.threads.create({ name: "vent comm" })).id;
    await before.threads.docPut(id, "agent.ref", ref);
    const open = await before.threads.thread(id);
    await open.harness.commit(async tx => {
      (await tx.doc(AgentDoc, ROOT_CONVERSATION_ID) as AgentState).instructions = "the role text of an older release";
      (await tx.doc(AgentRoleDoc, ROOT_CONVERSATION_ID) as AppliedRole).instructions = "the role text of an older release";
    }, BACKGROUND_CONTEXT);
    await before.ask(id, "first");
    assert.ok(getCurrentSystemPrompt(before.roots[0]!).includes("the role text of an older release"), "the old release sent its own role text");
  } finally {
    await before.threads.shutdown();
  }

  const after = threadsOn(f, "release");
  try {
    const entries = await after.systems(id);
    await after.ask(id, "second");
    const prompt = getCurrentSystemPrompt(after.roots[0]!);
    assert.ok(prompt.includes(commInstructions(ref, PLATFORM)), "the request carries this release's role text");
    assert.doesNotMatch(prompt, /older release/);
    const added = (await after.systems(id)).slice(entries.length);
    assert.deepEqual(added.map(sections => Object.keys(sections)), [["instructions"]], "only the role section changes");
    assert.equal(added[0]!.instructions, `<instructions>\n${commInstructions(ref, PLATFORM)}\n</instructions>`);
    const first = (messages: Message[]) => getSystemMessageText(messages[0] as Parameters<typeof getSystemMessageText>[0]);
    assert.equal(first(after.roots[0]!), first(before.roots[0]!), "the first system message, the cached prefix, is unchanged");
    const open = await after.threads.thread(id);
    assert.equal((await open.harness.snapshot(AgentRoleDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))?.instructions, commInstructions(ref, PLATFORM));
  } finally {
    await after.threads.shutdown();
  }

  const again = threadsOn(f, "release");
  try {
    const entries = await again.systems(id);
    await again.ask(id, "third");
    assert.equal((await again.systems(id)).length, entries.length, "an unchanged role sends no new system entry");
  } finally {
    await again.threads.shutdown();
  }
});


test("a thing he was never told about gets his words, and a fault an edit names keeps its fix and where that stands (owner, #dev-app-search-prospect p92, 12-02, c138)", () => {
  // Crawler guy's work thread edited p89 into "Both chat lookups today timed out ...", a count only its job's report held, and the edit
  // hold for job status took out its only line about the fix; he answered "slop slop slop wdtm “Both” chat lookups? how fix the search thing".
  const work = workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM);
  assert.ok(work.includes('a thing only a report named, such as "both lookups", gets his words (c138).'));
  assert.ok(work.includes('never a status of your jobs or plans (c234), but a fault it names keeps what fixes it and where that stands, such as "the fix is built and waits on your go".'));
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    assert.ok(commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM).includes('a thing he was not told about gets his words, as in "the two creator searches your chat sent at 16:22", never "both lookups" (c138).'));
  }
});

test("a work edit and a comm post name an address as where to see a change only after a session loaded it there, and else say what was opened (p613, c205)", () => {
  const work = workInstructions({ agent: "ag_studio", comm: "c1" }, PLATFORM);
  assert.match(work, /names an address as the place to see a change only when a session of yours loaded it there after the change[^\n]*\(c205\)[^\n]*says what was opened instead/);
  assert.ok(COMM_BRIEF.some((line) => /Name an address as the place to see a change only when a session of yours loaded it there after the change, and otherwise say what was opened instead \(c205\)/.test(line)));
});
