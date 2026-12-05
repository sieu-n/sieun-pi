/**
 * The root conversation of an agent's job thread, such as a duty or check-in job, reads as a job (`prime-prompt.ts` `rootJobGuideline`,
 * `agent-profile.ts` `JOB_REMOVED_TOOLS`; board step p467):
 * 1. It gets a job's report line and corrections block where it got the chat's brief and block, and a work root and a comm root get what
 *    they got before.
 * 2. It goes without the tools that speak to the owner or act on a room's posts, from before its first input.
 * 3. A job thread that already ran as a chat keeps its brief and its block, and a new correction reaches each kind in the lines of the
 *    block it holds, but it loses the same tools at its next request.
 * 4. The rules that cannot be undone are in what it gets: no outside send (c37), no crawl without the paid proxy (c229), no repo copy
 *    (c193) and nothing on the owner's Mac (c237).
 * 5. A child conversation is told its real depth, and one at the depth where the kernel refuses rlm.spawn gets no spawn guide.
 *
 * On 11-29 a duty job's first request was 100,003 tokens, of which the chat's brief was 6,442 and the chat's corrections block 13,287,
 * where a child job gets 958 and 1,600 (~/work/p467-prompt-slop/duty-job/REPORT.md).
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AgentDoc, ROOT_CONVERSATION_ID, type AgentState } from "@earendil-works/pi-durable";
import { jobReplyGuideline, jobWorkLines, PERSONA_TOOL } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { CORRECTION_TOOL } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";
import { AgentRoleDoc, JOB_REMOVED_TOOLS, roleFields, type AgentRef } from "../../src/durable/agent-profile.ts";
import { LIST_SAVED_TOOL, REMIND_ME_TOOL, SAVE_MESSAGE_TOOL } from "../../src/durable/later.ts";
import { PRIME_CHAT_TOOLS, TELL_OWNER_TOOL } from "../../src/durable/prime-chat.ts";
import { conversationPromptInput, NEW_CORRECTIONS_LEAD, primePromptParts, rootJobGuideline, spawnDepthLimit, type PrimePromptInput } from "../../src/durable/prime-prompt.ts";
import { COMM_BRIEF } from "../../src/durable/room-post.ts";
import { SET_ROOM_MEMBER_TOOL } from "../../src/durable/room-members.ts";
import { SET_EMOJI_TOOL } from "../../src/durable/room-tools.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { WORK_BRIEF } from "../../src/durable/work-brief.ts";
import { MODEL } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-root-job-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Repo rules\n\nRun npm test before a commit.\n");
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  const folder = join(root, "agents", "vent");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "brief.md"), "Keep the crawler running.\n");
  return { agentDir, cwd, bundled, ledgerDir: join(agentDir, "browser-chat"), folder };
}

const persona = (agentDir: string) => `Work in poteto-mode: read ${join(agentDir, "skills/poteto-mode/SKILL.md")} before your first step.`;
const guidance = (lines: readonly string[]) => `# Additional Guidance\n\n${lines.map(line => `- ${line}`).join("\n")}`;
const JOB_BLOCK = "[corrections] The owner's corrections that bind jobs, live from the ledger; every other correction holds in this job too. " +
  "Before an outside action, such as an email, a ticket or support reply, a customer message or a post outside our rooms, get the owner's ok on a For you todo (c37). " +
  "Never ask a vendor's support for help, and never ask the owner to approve that (c79). Read one in full with board.corrections(\"c12\") in Python, or all with board.corrections().";
const CHAT_BLOCK = "[corrections] The owner's corrections in force, live from the ledger. Read one in full with board.corrections(\"c12\") in Python, or all with board.corrections().";

type Row = { id: string; at: string; rule: string; [key: string]: unknown };
function addCorrection(ledgerDir: string, id: string, at: string, rule: string): void {
  const file = join(ledgerDir, "corrections.json");
  const ledger = JSON.parse(readFileSync(file, "utf8")) as { corrections: Row[] };
  ledger.corrections.push({ id, at, chat: { id: "fixture", name: "fixture chat" }, words: "do it this way", rule, enforcedBy: "brief", ref: "", status: "active", theme: ["fixture"], repeats: [] });
  writeFileSync(file, JSON.stringify(ledger));
}

test("the root of an agent's job thread is built as a job, and a work root and a comm root as before", async () => {
  const f = fixture("input");
  const options = { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const thread = { id: "t1", file: join(dir, "t1.sqlite"), name: "Uptime duty 261130-040541" };
  const at = (agent: AgentRef) => ({ conversationId: 1 as never, cwd: f.cwd, thread, agent });
  const text = async (input: PrimePromptInput) => Object.fromEntries((await primePromptParts(input)).map(part => [part.key, part.text]));

  const job = conversationPromptInput(options, { ...at({ agent: "ag_vent", dir: f.folder, role: "job" }), task: "# The Uptime duty of vent\n\nCheck the crawler." });
  assert.equal(job.rootJob, true);
  assert.equal(job.depth, 0, "it stays a root for Prime's builder, which lets it start a session and spawn");
  assert.equal(job.session, "t1", "its scratch folder is the one its thread's end deletes (rlm.ts endJob)");
  assert.equal(job.spawns, undefined);
  const jobText = await text(job);
  assert.equal(jobText.guidance, guidance([...rootJobGuideline("vent", "t1"), persona(f.agentDir)]));
  assert.equal(jobText.corrections, `${JOB_BLOCK}\n- c31 Jobs run on the chat's model.`, "a job's block: the rules that bind jobs, c31 of the fixture's two");
  assert.match(jobText.preamble!, /Recursive agent depth: 0\n/);
  assert.match(Object.values(jobText).join("\n"), /Keep the crawler running\./, "the agent's brief stays");
  assert.doesNotMatch(jobText.guidance!, /This session is a chat|tell_owner/);

  // Every sentence of the report line is about a job in its own thread, and the rest is what a child job reads.
  const [line, ...rest] = rootJobGuideline("vent", "t1");
  assert.ok(line.startsWith("You are a job of the agent vent, in a thread of your own. No conversation is your parent, so `receiver_role=\"parent\"` reaches nobody. "));
  assert.match(line, /A duty or check-in brief asks for send_message: the chat server passes each message you send with it, in any turn, to the agent's work thread, and your final text stays in this job\./);
  assert.match(line, /reports to the thread its brief names, with `await agent_message\.send\(report, receiver_role="sibling", receiver_name=<that thread's name>\)`\./);
  assert.match(line, /Do not message the owner from this job: put what needs him in your report or on a For you todo\.$/);
  assert.deepEqual(rest, jobWorkLines("t1"), "both kinds of job share the lines after the report line");
  assert.deepEqual(jobReplyGuideline({ chat: "c", root: false }, "t1").slice(1), jobWorkLines("t1"));
  assert.match(jobWorkLines("t1")[0]!, /under ~\/scratch\/t1\/, your own folder/);
  assert.doesNotMatch(line, /job of the chat|send your report first with/);

  // A work root and a comm root: the input a root got before, each with the brief of its kind (work-brief.test.ts, room-post.test.ts).
  const work = conversationPromptInput(options, at({ agent: "ag_vent", dir: f.folder, role: "work" }));
  assert.ok(!("rootJob" in work) && !("spawns" in work));
  const workText = await text(work);
  assert.equal(workText.guidance, guidance([...WORK_BRIEF, persona(f.agentDir)]));
  assert.equal(workText.corrections, `${CHAT_BLOCK}\n- c900 Fixture rule nobody holds yet.`);
  const comm = conversationPromptInput(options, at({ agent: "ag_vent", dir: f.folder, role: "comm", room: "dm_vent", work: "w1" }));
  assert.ok(!("rootJob" in comm) && !("spawns" in comm));
  const commText = await text(comm);
  assert.equal(commText.guidance, guidance([...COMM_BRIEF]));
  assert.match(commText.corrections!, /^\[corrections\] The owner's corrections that bind your posts and hand-overs/);
  // Apart from the brief and the block, the job root's sections are the work root's.
  for (const key of Object.keys(workText)) if (key !== "guidance" && key !== "corrections") assert.equal(jobText[key], workText[key], key);
});

test("the rules that cannot be undone are in what a job root gets (c37, c193, c229, c237)", async () => {
  const f = fixture("four");
  // The rules file every box links as <agentDir>/AGENTS.md (components/prime-sync).
  cpSync(join(import.meta.dirname, "../../../../config/AGENTS.md"), join(f.agentDir, "AGENTS.md"));
  const parts = await primePromptParts(conversationPromptInput({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir },
    { conversationId: 1 as never, cwd: f.cwd, agent: { agent: "ag_vent", dir: f.folder, role: "job" } }));
  const text = Object.fromEntries(parts.map(part => [part.key, part.text]));
  assert.match(text.corrections!, /get the owner's ok on a For you todo \(c37\)/, "no outside send, in the corrections block");
  assert.match(text.guidance!, /Never copy the repo \(a clone, a `git archive` export, a worktree or a copy of the checkout\) to run a test or check \(c193\)\./, "no repo copy, in the job lines");
  assert.match(text.context!, /No crawl or platform read leaves without a paid proxy[\s\S]*c229, c230\)/, "no crawl without the paid proxy, in config/AGENTS.md rule 9");
  assert.match(text.context!, /Never change the owner's keychain, his login items or his running apps on his Mac over ssh[\s\S]*\(c237\)/, "nothing on his Mac, in config/AGENTS.md rule 6");
});

test("a job thread goes without the tools that speak to the owner from before its first input, and one that already ran keeps its prompt and loses them too", async () => {
  // Each name is a tool some extension registers, so a renamed tool fails here.
  assert.deepEqual([...JOB_REMOVED_TOOLS], [TELL_OWNER_TOOL, CORRECTION_TOOL, PERSONA_TOOL, SET_EMOJI_TOOL, SET_ROOM_MEMBER_TOOL, SAVE_MESSAGE_TOOL, REMIND_ME_TOOL, LIST_SAVED_TOOL]);
  for (const name of [TELL_OWNER_TOOL, CORRECTION_TOOL, PERSONA_TOOL]) assert.ok((PRIME_CHAT_TOOLS as readonly string[]).includes(name), name);
  assert.deepEqual(roleFields({ agent: "ag_vent", dir: "/a/vent", role: "job" }), { tools: { remove: [...JOB_REMOVED_TOOLS] } });
  for (const kept of ["send_message", "chat_board", "search_history", "search_messages", "read_post", "list_for_me_messages", "mark_message", "edit_message", "subagent", "ipython"]) {
    assert.ok(!(JOB_REMOVED_TOOLS as readonly string[]).includes(kept), `${kept} stays: a duty or check-in job called it more than once in 14 days, or its brief asks for it`);
  }

  const f = fixture("thread");
  const roots: Message[][] = [];
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "thread", "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 8 }, () => ({ messages }: { messages: Message[] }) => {
        roots.push(messages);
        return fauxAssistantMessage("ok");
      }));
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
    return getCurrentSystemPrompt(roots.at(-1)!);
  };
  const role = async (id: string) => {
    const open = await threads.thread(id);
    const state = await open.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context) as AgentState;
    return { tools: state.tools, applied: (await open.harness.snapshot(AgentRoleDoc, ROOT_CONVERSATION_ID, context))?.tools ?? null };
  };
  const ref = { agent: "ag_vent", dir: f.folder, role: "job" };
  try {
    // A duty job: apps/chat writes its ref when it makes the thread, before the brief goes in.
    const duty = await threads.create({ name: "Uptime duty 261130-040541" });
    await threads.docPut(duty.id, "agent.ref", ref);
    assert.deepEqual(await role(duty.id), { tools: { remove: [...JOB_REMOVED_TOOLS] }, applied: { remove: [...JOB_REMOVED_TOOLS] } });
    const first = await ask(duty.id, "# The Uptime duty of vent\n\nCheck the crawler.");
    assert.ok(first.includes(guidance([...rootJobGuideline("vent", duty.id), persona(f.agentDir)])), "the job's lines, with its own scratch folder");
    assert.ok(first.includes(`${JOB_BLOCK}\n- c31 Jobs run on the chat's model.`));
    assert.doesNotMatch(first, /This session is a chat|The owner's corrections in force/);
    // A rule that binds jobs reaches it in the update section, and a rule a job's block does not list stays out, as for a child job.
    addCorrection(f.ledgerDir, "c62", "2026-11-30T01:00:00.000Z", "Never be the blocker.");
    addCorrection(f.ledgerDir, "c901", "2026-11-30T02:00:00.000Z", "A rule only a chat's block lists.");
    const second = await ask(duty.id, "The Uptime run of 07:05 KST read:\n- green uptime: 100");
    assert.ok(second.includes(`${NEW_CORRECTIONS_LEAD}\n- c62 Never be the blocker.`));
    assert.doesNotMatch(second, /c901/);
    assert.ok(second.includes(guidance([...rootJobGuideline("vent", duty.id), persona(f.agentDir)])), "its pinned lines stay");

    // A job whose ref came after its first request, as a job thread from before 11-30 did, began as a chat: it keeps the chat's brief and
    // the chat's block, and a new correction reaches it in the chat block's lines, but it loses the eight tools at its next request. Until
    // 12-02 it kept them, and d2's duty job of 11-28 got the wake note that tells it to call tell_owner after its prompt said not to.
    const late = await threads.create({ name: "release hand-over wait" });
    const before = await ask(late.id, "wait for the release");
    assert.match(before, /This session is a chat/);
    await threads.docPut(late.id, "agent.ref", ref);
    assert.deepEqual(await role(late.id), { tools: { remove: [...JOB_REMOVED_TOOLS] }, applied: { remove: [...JOB_REMOVED_TOOLS] } });
    addCorrection(f.ledgerDir, "c902", "2026-11-30T03:00:00.000Z", "A second rule only a chat's block lists.");
    const after = await ask(late.id, "still there?");
    assert.match(after, /This session is a chat/);
    assert.ok(after.includes(`${CHAT_BLOCK}\n- c901 A rule only a chat's block lists.`), "the block it began with, which held c901");
    assert.ok(after.includes(`${NEW_CORRECTIONS_LEAD}\n- c902 A second rule only a chat's block lists.`));
    assert.doesNotMatch(after, /You are a job of the agent/);
    assert.ok(getCurrentTools(roots.at(-1)! as never).some(tool => tool.name === "send_message"), "it keeps send_message for its report");

    // A work thread whose context began with the chat's brief moves to the work brief at its next request, as a comm thread moves to its
    // own (`WORK_REBUILT`). Until 12-06 it kept the chat's brief, which sends it to a tell_owner tool it lacks, until its next compaction.
    const work = await threads.create({ name: "vent" });
    assert.match(await ask(work.id, "start"), /This session is a chat/);
    await threads.docPut(work.id, "agent.ref", { ...ref, role: "work" });
    const moved = await ask(work.id, "a job report");
    assert.ok(moved.includes(guidance([...WORK_BRIEF, persona(f.agentDir)])), "the work brief");
    assert.doesNotMatch(moved, /This session is a chat/);
    assert.equal(await ask(work.id, "a second job report"), moved, "the next request sends nothing new");
  } finally {
    await threads.shutdown();
  }
});

test("a child conversation is told its depth, and one at the depth where the kernel refuses rlm.spawn gets no spawn guide", async () => {
  assert.equal(spawnDepthLimit({}), 2);
  assert.equal(spawnDepthLimit({ RLM_MAX_DEPTH: "3" }), 3);
  assert.equal(spawnDepthLimit({ RLM_MAX_DEPTH: "many" }), 2);
  const f = fixture("depth");
  const options = { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, maxDepth: 2 };
  const thread = { id: "t1", file: join(dir, "t1.sqlite"), name: "keeper" };
  const text = async (input: PrimePromptInput) => Object.fromEntries((await primePromptParts(input)).map(part => [part.key, part.text]));

  const child = conversationPromptInput(options, { conversationId: 4 as never, cwd: f.cwd, thread });
  assert.deepEqual([child.depth, child.spawns], [1, undefined], "a child whose depth nobody read is a job of the root, as before");
  const childText = await text(child);
  assert.match(childText.preamble!, /Recursive agent depth: 1\n/);
  assert.match(childText.preamble!, /`await rlm\.spawn\('sub-task', name='api-reviewer'\)` spawns a child/);
  assert.match(childText.delegation!, /^# Delegating to sub-agents\n/);

  const grandchild = conversationPromptInput(options, { conversationId: 9 as never, cwd: f.cwd, thread, depth: 2 });
  assert.deepEqual([grandchild.depth, grandchild.spawns], [2, false]);
  const grandText = await text(grandchild);
  assert.match(grandText.preamble!, /Recursive agent depth: 2\n/);
  assert.doesNotMatch(grandText.preamble!, /An `rlm` object is already in your global namespace|spawns a child and returns immediately|rlm\.list_subagents/, "Prime's builder leaves its spawn guide out");
  assert.equal(grandText.delegation, undefined, "no section on delegating");
  assert.equal(grandText.guidance, childText.guidance?.replaceAll("t1-4", "t1-9"), "the same job lines");
  assert.deepEqual([conversationPromptInput({ ...options, maxDepth: 3 }, { conversationId: 9 as never, cwd: f.cwd, thread, depth: 2 }).spawns], [undefined]);

  // A job of a job that began as depth 1 keeps that prompt until its next context: its base prompt states the depth it was built with.
  const running = conversationPromptInput(options, { conversationId: 9 as never, cwd: f.cwd, thread, depth: 2, shown: { preamble: childText.preamble } });
  assert.deepEqual([running.depth, running.spawns], [1, undefined]);
  const later = conversationPromptInput(options, { conversationId: 9 as never, cwd: f.cwd, thread, shown: { preamble: grandText.preamble } });
  assert.deepEqual([later.depth, later.spawns], [2, false], "a later request reads the depth from the prompt it shows");

  // The "spawned by" line names the job that spawned a job of a job, and a context keeps the name its base prompt gives.
  const whole = (parts: Record<string, string>) => Object.values(parts).join("\n");
  assert.match(whole(grandText), /You are a child agent spawned by keeper\. /, "with no job named, the thread");
  const named = conversationPromptInput(options, { conversationId: 9 as never, cwd: f.cwd, thread, depth: 2, spawnedBy: "census" });
  assert.match(whole(await text(named)), /You are a child agent spawned by census\. /);
  assert.equal((await text(named)).guidance, grandText.guidance, "the job lines still name the thread, the chat it works for");
  const stated = "You are a child agent spawned by keeper. Task prompts are labeled `[task from parent]`.";
  assert.equal(conversationPromptInput(options, { conversationId: 9 as never, cwd: f.cwd, thread, spawnedBy: "census", shown: { preamble: `Recursive agent depth: 2\n${stated}` } }).spawnedBy, "keeper");
  assert.equal(conversationPromptInput(options, { conversationId: 9 as never, cwd: f.cwd, thread, shown: { preamble: "Recursive agent depth: 2", thread: "You are a child agent spawned by census. Task prompts are labeled `[task from parent]`." } }).spawnedBy, "census");
});
