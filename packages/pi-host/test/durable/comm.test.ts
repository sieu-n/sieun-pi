/**
 * An agent's comm thread and work thread (`comm.ts`, `agent-profile.ts`), on DurableThreads with a real kernel and the faux model:
 * 1. An `agent.ref` parses in its three shapes, and writing one sets the root's tools filter and instructions for the role in the same
 *    commit, again with no change, and never clears a value pi-host did not set. Both comm texts ask for 👀 with set_emoji on the post, kept until its work ends, no ✅ on a post they replied to, ✅ only on a quick ask a reply would add nothing to, a later result posted with
 *    reply_to naming its post, and a fitting reaction in place of a post that only acknowledges.
 * 2. While the work thread runs a slow turn, a status turn of the comm thread reads it with agent_observe (status, messages, live rlm
 *    child with its progress note), and the work conversation's entries and inputs do not change; stop_work then ends the work turn.
 * 3. A task the comm thread hands the work thread with agent_message.send that settles with no reply sends the comm thread one
 *    `[work-done: no-reply ...]` input, a task the work thread reported on sends none, a task it answered with an edit of a post in the
 *    comm thread's room sends none, a hand-over cut by a pi-host restart sends its notice once, and hand-overs whose runs end on the same
 *    answer or the same text send one notice. A task whose run starts a job sends no notice when that run ends: the notice comes once
 *    when the job is over, with the text of the run the job's report or message started and never an owner run's, none comes when a later
 *    run reports or edits, a hand-over steered into the run after its job started follows it too, and a restart between the two runs
 *    sends it once.
 * 4. A second comm thread of the agent, for a Solo room, gets the group instructions, hands the same work thread tasks, and gets the notice
 *    of its own hand-over while the DM comm thread gets none; a report the work thread sends it by the name in the task's header counts as
 *    its reply.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { AgentDoc, ROOT_CONVERSATION_ID, type CommitPublication, type EntryRecord } from "@earendil-works/pi-durable";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { AgentRoleDoc, COMM_REMOVED_TOOLS, commInstructions, JOB_REMOVED_TOOLS, parseAgentRef, STOP_WORK_TOOL, WORK_REMOVED_TOOLS, workInstructions } from "../../src/durable/agent-profile.ts";
import { CommHandedDoc, HAND_TASK, noteEdited } from "../../src/durable/comm.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { call, cell, context, inputs, results, rlmOptions, say, textOf, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-comm-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
const folder = join(dir, "agents", "vent");
mkdirSync(folder, { recursive: true });

let rlm: DurableRlm;
before(async () => {
  await testPython();
  rlm = await DurableRlm.load(rlmOptions(dir));
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

/** The newest user message's text and whether a tool result came after it, which is all the faux models answer from. */
function turn(messages: readonly Message[]): { text: string; answered: boolean } {
  const at = messages.findLastIndex(m => m.role === "user");
  return { text: at < 0 ? "" : textOf(messages[at]!.content as never), answered: messages.slice(at + 1).some(m => m.role === "toolResult") };
}

const ids = { work: "", comm: "", room: "" };
/** The file a job's cell waits for, so a test decides when the job ends. */
const gate = { path: "" };
const ROOM_COMM = "vent · Solo relay";

const STATUS_CODE = () => `
import json
row = await agent_observe.get_agent("${ids.work}")
row = row.get("agent", row)
recent = await agent_observe.recent_messages("${ids.work}", limit=3)
listed = await agent_observe.list_agents()
lrow = [a for a in listed["agents"] if a["sessionId"] == "${ids.work}"][0]
print(json.dumps({"row": {k: row.get(k) for k in ("kind", "status", "isStreaming", "messageCount", "firstMessage", "children")}, "recent": len(recent["messages"]), "listed": [lrow.get("status"), lrow.get("messageCount")]}))
`;
const send = (text: string, to: () => string) => cell(`await agent_message.send(${JSON.stringify(text)}, receiver_role="sibling", receiver_name="${to()}")`);

function workModel(messages: Message[]): ReturnType<typeof say> {
  const { text, answered } = turn(messages);
  // A run that starts a job and ends on a line of text, the job that waits for the test's gate file, and the run its end starts.
  if (text.includes("[child-exited: no-reply child:reported part]")) return answered ? say("sent the part report") : send("report: part done", () => ids.comm);
  if (text.includes("[child-exited: no-reply child:edited part]")) return say("edited page built");
  if (text.includes("[child-exited: no-reply child:part]")) return say("page built from the part");
  if (text.includes("part halfway")) return say("the part is halfway");
  // A run that starts a job, then gets a second hand-over steered in while its cell still runs, and ends on one line for both.
  if (text.includes("[child-exited: no-reply child:steered part]")) return say("page built from the steered part");
  if (text.includes("build the steered extra")) return say("I started a job for the page and noted the extra");
  if (text.includes("build the steered page")) {
    return answered ? say("I started a job for the page") : cell(`await rlm.spawn("make the steered part", name="steered part")\nimport asyncio\nawait asyncio.sleep(8)`);
  }
  if (text.includes("make the steered part")) {
    return answered ? say("part made") : cell(`import os, asyncio\nwhile not os.path.exists(${JSON.stringify(gate.path)}):\n    await asyncio.sleep(0.1)`);
  }
  if (text.includes("make the halfway part")) {
    return answered ? say("part made") : cell(`await agent_message.send("part halfway", receiver_role="parent")\nimport os, asyncio\nwhile not os.path.exists(${JSON.stringify(gate.path)}):\n    await asyncio.sleep(0.1)`);
  }
  if (/make the (reported |edited )?part/.test(text)) {
    return answered ? say("part made") : cell(`import os, asyncio\nwhile not os.path.exists(${JSON.stringify(gate.path)}):\n    await asyncio.sleep(0.1)`);
  }
  for (const kind of ["job", "reported", "edited", "halfway"]) {
    const part = kind === "job" ? "part" : `${kind} part`;
    if (text.includes(`build the ${kind} page`)) return answered ? say("I started a job for the page") : cell(`await rlm.spawn("make the ${part}", name="${part}")`);
  }
  if (text.includes("wait a while")) return answered ? say("helper done") : cell(`await rlm.progress_note("halfway")\nimport asyncio\nawait asyncio.sleep(120)`);
  if (text.includes("long task")) return answered ? say("long task ended") : cell(`await rlm.spawn("wait a while", name="helper")\nimport asyncio\nawait asyncio.sleep(120)`);
  if (text.includes("build the slow page")) return answered ? say("slow page built") : cell("import asyncio\nawait asyncio.sleep(3)");
  if (text.includes("build the long page")) return answered ? say("long page built") : cell("import asyncio\nawait asyncio.sleep(10)");
  if (text.includes("build the page")) return say("page built");
  if (text.includes("write the report")) return answered ? say("sent the report") : send("report: written", () => ids.comm);
  if (text.includes("write the room report")) return answered ? say("sent the room report") : send("room report: written", () => /sibling:([^\]]+)\]/.exec(text)![1]!);
  return say("ok");
}

function commModel(messages: Message[]): ReturnType<typeof say> {
  const { text, answered } = turn(messages);
  if (text === "so what is status?") return answered ? say("status read") : cell(STATUS_CODE());
  if (text === "stop it") return answered ? say("stopped") : call(STOP_WORK_TOOL, {});
  if (text === "do the slow page") return answered ? say("handed") : send("build the slow page", () => ids.work);
  if (text === "do the page") return answered ? say("handed") : send("build the page", () => ids.work);
  if (text === "do the long page") return answered ? say("handed") : send("build the long page", () => ids.work);
  if (text === "do the report") return answered ? say("handed") : send("write the report", () => ids.work);
  if (text === "do the room page") return answered ? say("handed") : send("build the room page", () => ids.work);
  if (text === "do the room report") return answered ? say("handed") : send("write the room report", () => ids.work);
  if (text === "do the steered extra") return answered ? say("handed") : send("build the steered extra", () => ids.work);
  for (const kind of ["job", "reported", "edited", "halfway", "steered"]) if (text === `do the ${kind} page`) return answered ? say("handed") : send(`build the ${kind} page`, () => ids.work);
  return say("noted");
}

function threadsIn(name: string): DurableThreads {
  return new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, name),
    models: threadId => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => ({ messages }: { messages: Message[] }) => (threadId === ids.comm || threadId === ids.room ? commModel(messages) : workModel(messages))));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
  });
}

/** A work thread and its comm thread, with both refs written. */
async function pair(threads: DurableThreads): Promise<void> {
  ids.work = (await threads.create({ name: "vent" })).id;
  ids.comm = (await threads.create({ name: "vent · DM" })).id;
  await threads.docPut(ids.work, "agent.ref", { agent: "ag_vent", dir: folder, role: "work", comm: ids.comm });
  await threads.docPut(ids.comm, "agent.ref", { agent: "ag_vent", dir: folder, role: "comm", room: "dm_vent", work: ids.work });
}

const rootEntries = async (threads: DurableThreads, id: string): Promise<EntryRecord[]> => (await threads.entries(id, { after: 0, limit: 500 })).entries;
const notices = async (threads: DurableThreads) => inputs(await rootEntries(threads, ids.comm)).filter(input => /^\[work-(done|failed)/.test(input.text));
async function ask(threads: DurableThreads, id: string, text: string): Promise<void> {
  const { submission } = await threads.submit(id, { text });
  assert.equal((await threads.wait(id, submission)).status, "done");
}
async function handsLive(threads: DurableThreads): Promise<number> {
  const open = await threads.thread(ids.comm);
  return (await open.harness.inspect(context)).tasks.filter(task => task.record.kind === HAND_TASK).length;
}
/** How many hand-overs of the comm thread follow the work thread after a run that started a job (`comm.ts` follow). */
async function followCount(threads: DurableThreads): Promise<number> {
  const open = await threads.thread(ids.comm);
  return (await open.harness.inspect(context)).tasks.filter(task => {
    const state = task.record.state as { status: string; checkpoint?: { phase?: string } };
    return task.record.kind === HAND_TASK && state.checkpoint?.phase === "follow";
  }).length;
}
const following = async (threads: DurableThreads) => (await followCount(threads)) > 0;
const workSaid = async (threads: DurableThreads, words: string) => (await rootEntries(threads, ids.work))
  .some(entry => { const message = entry.model?.[0] as Message | undefined; return message?.role === "assistant" && textOf(message.content as never) === words; });

test("an agent.ref parses as work, work with comm, job or comm, and nothing else", () => {
  const dirAt = "/a/vent";
  assert.deepEqual(parseAgentRef({ agent: "ag_vent", dir: dirAt, role: "work" }), { agent: "ag_vent", dir: dirAt, role: "work" });
  assert.deepEqual(parseAgentRef({ agent: "ag_vent", dir: dirAt, role: "work", comm: "c1" }), { agent: "ag_vent", dir: dirAt, role: "work", comm: "c1" });
  assert.deepEqual(parseAgentRef({ agent: "ag_vent", dir: dirAt, role: "job", room: "dm_vent" }), { agent: "ag_vent", dir: dirAt, role: "job" });
  assert.deepEqual(parseAgentRef({ agent: "ag_vent", dir: dirAt, role: "comm", room: "dm_vent", work: "w1" }), { agent: "ag_vent", dir: dirAt, role: "comm", room: "dm_vent", work: "w1" });
  for (const bad of [
    { agent: "ag_vent", dir: dirAt, role: "work", comm: "" }, { agent: "ag_vent", dir: dirAt, role: "work", comm: 7 },
    { agent: "ag_vent", dir: dirAt, role: "comm", room: "dm_vent" }, { agent: "ag_vent", dir: dirAt, role: "comm", work: "w1" },
    { agent: "ag_vent", dir: "vent", role: "comm", room: "dm_vent", work: "w1" }, { agent: "ag_vent", dir: dirAt, role: "owner" },
  ]) assert.equal(parseAgentRef(bad), undefined, JSON.stringify(bad));
});

test("an agent.ref sets the root's tools and instructions for its role in its commit, once, and leaves a value pi-host did not set", async () => {
  const threads = threadsIn("roles");
  try {
    const thread = await threads.create({ name: "roles" });
    const open = await threads.thread(thread.id);
    const state = async () => ({ ...(await open.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context)) });
    const offered = async () => (await open.root.agent(context)).tools.map(tool => tool.name);
    const changes: string[] = [];
    open.harness.observeCommits({
      advance: (publication: CommitPublication) => {
        for (const change of publication.changes) if (change.type === "document" && change.conversationId === ROOT_CONVERSATION_ID) changes.push(change.record.kind);
      },
      end: () => {},
    });
    assert.ok(!(await offered()).includes(STOP_WORK_TOOL), "a thread with no role is not offered stop_work");

    const comm = { agent: "ag_vent", dir: folder, role: "comm", room: "dm_vent", work: "w-1" } as const;
    await threads.docPut(thread.id, "agent.ref", comm);
    assert.deepEqual((({ tools, modelTools, instructions }) => ({ tools, modelTools, instructions }))(await state()), {
      tools: { remove: ["write", "edit", "bash", "subagent", "list_saved_messages", "poteto_mode", "send_message"] }, modelTools: { add: [STOP_WORK_TOOL] }, instructions: commInstructions(comm, PLATFORM),
    });
    assert.deepEqual(changes.sort(), ["agent.role", "chat.doc", "pi.agent"], "the ref, the agent and pi-host's record change in one commit");
    const tools = await offered();
    for (const name of COMM_REMOVED_TOOLS) assert.ok(!tools.includes(name), name);
    assert.ok(tools.includes(STOP_WORK_TOOL) && tools.includes("read"), tools.join(", "));
    // The role text names stop_work, so that tool stays, and it names none of the tools the filter takes beside the coding tools.
    for (const room of ["dm_vent", "ch_1a2b3c4d"]) assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /list_saved_messages|poteto_mode|send_message/, room);
    assert.match(commInstructions(comm, PLATFORM), /comm thread in room dm_vent[\s\S]*receiver_name="w-1"[\s\S]*stop_work[\s\S]*c117[\s\S]*tell_owner/);
    for (const room of ["dm_vent", "so_1a2b3c4d", "ch_1a2b3c4d"]) {
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /When you hand a task over, name his post's \[message id\] in the task, and post nothing that only reports the hand-over[\s\S]*the one post for his ask: a question the work needs goes at its end/, room);
      // Rule 5 and the comm preamble say these things now, so the role text no longer names what it replaces (d10, 12-02).
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /replaces the base prompt's|replaces rule 5's table|config\/AGENTS\.md rule 5|about 8 nodes/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /put 👀 on it with `set_emoji\(message_id, "eyes", true\)`\. 👀 means its work still runs, so keep it on through a first reply[\s\S]*take it off with `set_emoji\(message_id, "eyes", false\)` when the work ends[\s\S]*A post you answer in full in this turn, such as a quick question, gets the answer and no 👀/, room);
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /also when more work goes on after the reply/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /A follow-up in a thread you already worked on[\s\S]*within a minute from what you already hold[\s\S]*```mermaid block[\s\S]*Keep 👀 on[\s\S]*steer the job that did it if that job still runs, else to start one job that starts from its findings, never a fresh round of research jobs/, room);
      // The work role text says when a page writer starts, so the hand-over does not repeat it in every task.
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /a job that writes a page or report from other jobs' findings/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /take a first look and reply with tell_owner, `reply_to` set to his post \(c224[\s\S]*one plain sentence that shows you got it, with what he wants in your own words[\s\S]*👀 alone is never your first reply:/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /put no ✅ on a post you replied to\. Put ✅ on a post only for a quick ask you did where a reply would add nothing, such as "pin that", and take 👀 off then too\./, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /Then take 👀 off\./, room);
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /white_check_mark|swap 👀 for ✅/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /Keep ✅ and 👀 out of your post text too/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /End on the words, with no sign-off emoji, and say what a JSON or log line shows instead of pasting it\./, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /edit it yourself only if the answer is missing, and post again only for a new question to him\.\n- If your first reply did not go out, post the answer from the report as your one post/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /React to posts with fitting emoji[\s\S]*👍 to acknowledge[\s\S]*When a reaction says it all[\s\S]*react and post nothing\./, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /post nothing that only reports the hand-over: your 👀 already shows it\./, room);
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /in progress/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /rule 5[\s\S]*asks for a diagram[\s\S]*draw it yourself as a ```mermaid block in your post, and one short sentence beside it\. This replaces c104's line that an explanation goes on a wiki page\. A diagram or explanation he asks for goes in the post[\s\S]*\(c278\)/, room);
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /short plain sentences/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /coworker types in Slack[\s\S]*the answer first in a plain sentence[\s\S]*When two of his posts wait for you and each asks its own thing, answer each with its own tell_owner call whose `reply_to` is that post, and merge them only when the second adds to or corrects the first\.[\s\S]*tables unless he asks\.\n- A second group of bullets opens with a full sentence too[\s\S]*Detail goes on a wiki page linked in a sentence of the post/, room);
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /tables, links|diagram, table or link/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /Put the answer on its own line and each further point on its own line or `- ` bullet, never in one paragraph/, room);
      assert.doesNotMatch(commInstructions({ ...comm, room }, PLATFORM), /bullet reports/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), /That first reply is one plain sentence that shows you got it[\s\S]*A checklist lists only results he cares about/, room);
      assert.match(commInstructions({ ...comm, room }, PLATFORM), new RegExp(`last edit of your post, \`edit_message\\("reply:${room}/<his post's \\[message id\\]>", <the whole post>\\)\`, carries the answer and that it posts nothing new, or, if your first reply did not go out, that its report to you leads with the answer\\.`), room);
    }
    for (const room of ["so_1a2b3c4d", "ch_1a2b3c4d"]) {
      const group = commInstructions({ ...comm, room }, PLATFORM);
      assert.match(group, new RegExp(`comm thread in room ${room}, a group chat[\\s\\S]*header[\\s\\S]*concerns your agent[\\s\\S]*without a message[\\s\\S]*tell_owner[\\s\\S]*@<name>[\\s\\S]*why and about[\\s\\S]*receiver_name="w-1"[\\s\\S]*stop_work[\\s\\S]*c117`));
      assert.doesNotMatch(group, /You talk with the owner\./);
    }

    changes.length = 0;
    await threads.docPut(thread.id, "agent.ref", comm);
    assert.deepEqual(changes, [], "a repeated ref commits no change");

    const work = { agent: "ag_vent", dir: folder, role: "work", comm: "c-1" } as const;
    await threads.docPut(thread.id, "agent.ref", work);
    const asWork = await state();
    assert.deepEqual([asWork.tools, asWork.modelTools, asWork.instructions], [{ remove: [...WORK_REMOVED_TOOLS] }, undefined, workInstructions(work, PLATFORM)]);
    assert.match(workInstructions(work, PLATFORM), /work thread[\s\S]*comm thread c-1[\s\S]*comm thread that handed it[\s\S]*no acknowledgment or progress note[\s\S]*sibling:<name>[\s\S]*receiver_name="c-1"/);
    assert.match(workInstructions(work, PLATFORM), /A follow-up on earlier work[\s\S]*steer it with[\s\S]*mode="steer"[\s\S]*else start one job whose brief points at that job's findings/);
    assert.match(workInstructions(work, PLATFORM), /writes a page or report from other jobs' findings only after those jobs have reported/);

    const fresh = { agent: "ag_vent", dir: folder, role: "work" } as const;
    await threads.docPut(thread.id, "agent.ref", fresh);
    const plain = await state();
    assert.deepEqual([plain.tools, plain.modelTools, plain.instructions], [{ remove: [...WORK_REMOVED_TOOLS] }, undefined, workInstructions(fresh, PLATFORM)], "a work ref with no comm yet keeps the work role");

    await open.root.configure({ instructions: "the owner's own words" }, context);
    await threads.docPut(thread.id, "agent.ref", comm);
    const kept = await state();
    assert.equal(kept.instructions, "the owner's own words", "an instruction pi-host did not write stays");
    assert.deepEqual(kept.tools, { remove: [...COMM_REMOVED_TOOLS] });
    await threads.docPut(thread.id, "agent.ref", { agent: "ag_vent", dir: folder, role: "job" });
    const job = await state();
    assert.deepEqual([job.tools, job.modelTools, job.instructions], [{ remove: [...JOB_REMOVED_TOOLS] }, undefined, "the owner's own words"], "a job's filter replaces the comm thread's, which pi-host wrote");
    assert.deepEqual({ ...(await open.harness.snapshot(AgentRoleDoc, ROOT_CONVERSATION_ID, context)) }, { tools: { remove: [...JOB_REMOVED_TOOLS] }, modelTools: null, instructions: null });
  } finally {
    await threads.shutdown();
  }
});

test("a status turn of the comm thread reads the running work thread without changing its entries, and stop_work ends that turn", { timeout: 240_000 }, async () => {
  const threads = threadsIn("status");
  try {
    await pair(threads);
    const long = await threads.submit(ids.work, { text: "long task" });
    await until("the work thread's helper note", async () => (await threads.observe(ids.work, { open: true }))?.children.find(child => child.progressNote === "halfway"), 120_000);
    const before = await rootEntries(threads, ids.work);
    assert.equal((await threads.observe(ids.work))?.running, true);

    await ask(threads, ids.comm, "so what is status?");
    const afterStatus = await rootEntries(threads, ids.work);
    assert.equal(afterStatus.length, before.length, "the work conversation gained no entry");
    assert.deepEqual(inputs(afterStatus), inputs(before));

    const out = results(await rootEntries(threads, ids.comm)).find(result => result.name === "ipython");
    assert.ok(out && !out.isError, out?.text);
    const read = JSON.parse(out.text.trim().split("\n").at(-1)!) as { row: Record<string, unknown>; recent: number; listed: [string, number] };
    assert.equal(read.row.kind, "pi");
    assert.equal(read.row.status, "running");
    assert.equal(read.row.isStreaming, true);
    assert.equal(read.row.firstMessage, "long task");
    assert.ok((read.row.messageCount as number) >= 2, JSON.stringify(read.row));
    const [child, ...more] = read.row.children as { id: string }[];
    assert.deepEqual(more, []);
    assert.match(child!.id, new RegExp(`^${ids.work}:\\d+$`));
    assert.deepEqual({ ...child, id: "" }, { id: "", name: "helper", status: "running", progressNote: "halfway" });
    assert.ok(read.recent >= 2);
    assert.deepEqual(read.listed, ["running", read.row.messageCount], "the listing reads the open work thread too");

    await ask(threads, ids.comm, "stop it");
    const stopped = results(await rootEntries(threads, ids.comm)).find(result => result.name === STOP_WORK_TOOL);
    assert.equal(stopped?.text, `Stopped the work thread ${ids.work}.`);
    assert.equal((await threads.wait(ids.work, long.submission)).status, "unanswered");
    assert.equal((await threads.observe(ids.work))?.running, false);
    assert.equal((await notices(threads)).length, 0, "an input the owner sent the work thread sends no notice");
  } finally {
    await threads.shutdown();
  }
});

test("a handed task that settles with no reply sends the comm thread one work-done notice, and one the work thread reported on sends none", { timeout: 240_000 }, async () => {
  const threads = threadsIn("notice");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the page");
    const [notice] = await until("the work-done notice", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    });
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: page built");
    assert.deepEqual(notice!.data, { from: ids.work, via: "work.done" });
    const handed = inputs(await rootEntries(threads, ids.work)).find(input => input.text.includes("\n\nbuild the page\n\n"));
    assert.deepEqual(handed?.data, { from: ids.comm, via: "agent_message" });
    assert.match(handed!.text, /\n\nbuild the page\n\nHis post \[message id: [0-9a-z]+\], word for word:\n> do the page$/u, "the hand-over carries his post, which it does not quote (p507)");
    const asked = (await rootEntries(threads, ids.comm)).map(entry => entry.model?.[0] as (Message & { timestamp: number }) | undefined)
      .find(message => message?.role === "user" && textOf(message.content as never) === "do the page")!;
    const handedAt = (await (await threads.thread(ids.comm)).harness.snapshot(CommHandedDoc, ROOT_CONVERSATION_ID, context))?.at ?? 0;
    assert.ok(handedAt >= asked.timestamp, `the hand-over is noted in the turn it came from (${handedAt} >= ${asked.timestamp})`);
    await until("the hand-over to end", async () => (await handsLive(threads)) === 0);

    await ask(threads, ids.comm, "do the report");
    await until("the work thread's report", async () => inputs(await rootEntries(threads, ids.comm)).find(input => input.text.endsWith("report: written") && input.data?.from === ids.work));
    await until("the second hand-over to end", async () => (await handsLive(threads)) === 0);
    const settled = await threads.thread(ids.comm);
    await settled.harness.waitForIdle(context);
    assert.equal((await notices(threads)).length, 1, "the reported task sends no notice");
  } finally {
    await threads.shutdown();
  }
});

test("an edit the work thread got through on a post of the comm thread's room counts as its report, so the hand-over sends no notice (p467, 12-01)", { timeout: 240_000 }, async () => {
  // The work thread edits the answer into the comm thread's post, takes 👀 off and sends no report (`workInstructions`). In the 14 days to
  // 11-30, 21 of its 249 one-line reports left in the hand-over's own run, where this notice would now wake the comm thread in their place.
  const threads = threadsIn("edited");
  const edit = async (room: string) => (await threads.thread(ids.work)).harness.commit(tx => noteEdited(tx, room), context);
  const workRequests = async () => (await rootEntries(threads, ids.work)).filter(entry => (entry.model?.[0] as Message | undefined)?.role === "assistant").length;
  try {
    await pair(threads);
    // edit_message counts an edit in the root of the thread that made it (room-tools.ts); the work thread's turn makes one here.
    await ask(threads, ids.comm, "do the long page");
    await until("the work thread's long cell", async () => (await workRequests()) >= 1);
    await edit("dm_vent");
    await until("the hand-over to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.deepEqual(await notices(threads), [], "the task the work thread answered with an edit sends no notice");

    // An edit of a post in another room answers another comm thread, so this hand-over still gets its notice.
    const before = await workRequests();
    await ask(threads, ids.comm, "do the long page");
    await until("the work thread's second long cell", async () => (await workRequests()) > before);
    await edit("ch_1a2b3c4d");
    const [notice] = await until("the work-done notice", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    });
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: long page built");
  } finally {
    await threads.shutdown();
  }
});

test("hand-overs steered into the work thread's runs that end on the same answer or the same text send the comm thread one notice", { timeout: 240_000 }, async () => {
  const threads = threadsIn("steered");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the long page");
    await until("the work thread's long cell", async () => (await rootEntries(threads, ids.work)).some(entry => (entry.model?.[0] as Message | undefined)?.role === "assistant"));
    await ask(threads, ids.comm, "do the page");
    await ask(threads, ids.comm, "do the page");
    await until("the three hand-overs to end", async () => (await handsLive(threads)) === 0, 120_000);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    const found = await notices(threads);
    assert.deepEqual(found.map(notice => notice.text), ["[work-done: no-reply agent:vent]\n\nLast assistant text: page built"]);
  } finally {
    await threads.shutdown();
  }
});

test("a hand-over that a pi-host restart cuts sends its notice once after the restart", { timeout: 240_000 }, async () => {
  let threads = threadsIn("restart");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the slow page");
    await until("the work thread's slow cell", async () => (await rootEntries(threads, ids.work)).some(entry => (entry.model?.[0] as Message | undefined)?.role === "assistant"));
    assert.equal(await handsLive(threads), 1);
    await threads.shutdown();

    threads = threadsIn("restart");
    const reopened = await threads.start();
    assert.ok(reopened.includes(ids.comm), "the comm thread with a live hand-over reopens on start");
    const [notice] = await until("the notice after the restart", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    }, 120_000);
    assert.match(notice!.text, /^\[work-done: no-reply agent:vent\]\n\nLast assistant text: slow page built$/);
    await until("the hand-over to end", async () => (await handsLive(threads)) === 0);
    assert.equal((await notices(threads)).length, 1);
  } finally {
    await threads.shutdown();
  }
});

test("a handed task whose run starts a job and ends on text sends no notice then, and one with the later run's text once the job is over (p467, 12-02)", { timeout: 240_000 }, async () => {
  // On 12-01 three fresh runs ended on "I started four read-only research jobs ..." right after the start, and the notice of that text
  // woke the comm thread for nothing; 261 such notices in 14 days cost $16.20 (~/work/p467-prompt-slop/rows/work-done-notice/REPORT.md).
  const threads = threadsIn("job");
  gate.path = join(dir, "gate-job");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the job page");
    await until("the hand-over to follow the job", () => following(threads));
    assert.ok(await workSaid(threads, "I started a job for the page"), "the run that started the job ended on its line of text");
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.deepEqual(await notices(threads), [], "the run that started the job sends no notice");

    writeFileSync(gate.path, "");
    const [notice] = await until("the notice after the job", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    });
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: page built from the part");
    await until("the hand-over to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.equal((await notices(threads)).length, 1);
  } finally {
    await threads.shutdown();
  }
});

test("a handed task whose run starts a job sends no notice when a later run reports to the comm thread or edits its post (p467, 12-02)", { timeout: 240_000 }, async () => {
  const threads = threadsIn("job-replied");
  try {
    await pair(threads);
    gate.path = join(dir, "gate-reported");
    await ask(threads, ids.comm, "do the reported page");
    await until("the hand-over to follow the reported job", () => following(threads));
    writeFileSync(gate.path, "");
    await until("the work thread's report", async () => inputs(await rootEntries(threads, ids.comm)).find(input => input.text.endsWith("report: part done") && input.data?.from === ids.work));
    await until("the reported hand-over to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.deepEqual(await notices(threads), [], "a later run's report is the reply");

    gate.path = join(dir, "gate-edited");
    await ask(threads, ids.comm, "do the edited page");
    await until("the hand-over to follow the edited job", () => following(threads));
    // edit_message counts an edit in the root of the thread that made it (room-tools.ts); here the edit comes after the run that started the job.
    await (await threads.thread(ids.work)).harness.commit(tx => noteEdited(tx, "dm_vent"), context);
    writeFileSync(gate.path, "");
    await until("the edited job's run", () => workSaid(threads, "edited page built"));
    await until("the edited hand-over to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.deepEqual(await notices(threads), [], "a later edit of the comm thread's post is the reply");
  } finally {
    await threads.shutdown();
  }
});

test("the late notice carries the text of the run a followed job started, never of a later run for an owner input (p467, 12-02)", { timeout: 240_000 }, async () => {
  // The job reports midway with agent_message, so its end sends the work thread no [child-exited ...] and starts no run; an owner input
  // ran after the report, and on 715f7514c the notice carried that run's "page built".
  const threads = threadsIn("job-text");
  gate.path = join(dir, "gate-halfway");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the halfway page");
    await until("the hand-over to follow the job", () => following(threads));
    await until("the run the job's message started", () => workSaid(threads, "the part is halfway"));
    await ask(threads, ids.work, "build the page");
    assert.ok(await workSaid(threads, "page built"), "an owner input ran after the job's message");
    assert.deepEqual(await notices(threads), []);

    writeFileSync(gate.path, "");
    const [notice] = await until("the notice after the job", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    });
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: the part is halfway");
    await until("the hand-over to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.equal((await notices(threads)).length, 1);
  } finally {
    await threads.shutdown();
  }
});

test("a hand-over steered into a run after its job started follows that job too, and the run sends one late notice (p467, 12-03)", { timeout: 240_000 }, async () => {
  // On 12-02 a second hand-over steered into a run whose job already existed found no job made after its own submission and sent the
  // run's first line at once, in 4 runs (~/work/p467-prompt-slop/rows/work-done-notice/after-one-day.md).
  const threads = threadsIn("job-steered");
  gate.path = join(dir, "gate-steered");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the steered page");
    await until("the run's job", async () => (await threads.observe(ids.work, { open: true }))?.children.find(child => child.name === "steered part"));
    await ask(threads, ids.comm, "do the steered extra");
    await until("the run's line for both hand-overs", () => workSaid(threads, "I started a job for the page and noted the extra"));
    await until("both hand-overs to follow the job", async () => (await followCount(threads)) === 2 || (await notices(threads)).length > 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.deepEqual(await notices(threads), [], "neither hand-over sends the run's first line");

    writeFileSync(gate.path, "");
    const [notice] = await until("the notice after the job", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    });
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: page built from the steered part");
    await until("both hand-overs to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.equal((await notices(threads)).length, 1);
  } finally {
    await threads.shutdown();
  }
});

test("a hand-over that follows a job across a pi-host restart sends its notice once, with the later run's text (p467, 12-02)", { timeout: 240_000 }, async () => {
  let threads = threadsIn("job-restart");
  gate.path = join(dir, "gate-restart");
  try {
    await pair(threads);
    await ask(threads, ids.comm, "do the job page");
    await until("the hand-over to follow the job", () => following(threads));
    assert.deepEqual(await notices(threads), []);
    await threads.shutdown();

    threads = threadsIn("job-restart");
    const reopened = await threads.start();
    assert.ok(reopened.includes(ids.comm), "the comm thread with a hand-over that follows a job reopens on start");
    writeFileSync(gate.path, "");
    const [notice] = await until("the notice after the restart", async () => {
      const found = await notices(threads);
      return found.length ? found : undefined;
    }, 120_000);
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: page built from the part");
    await until("the hand-over to end", async () => (await handsLive(threads)) === 0);
    await (await threads.thread(ids.comm)).harness.waitForIdle(context);
    assert.equal((await notices(threads)).length, 1);
  } finally {
    await threads.shutdown();
  }
});

test("a Solo room's comm thread hands the same work thread tasks, gets its own notice, and counts a report sent by its header name", { timeout: 240_000 }, async () => {
  const threads = threadsIn("room");
  try {
    await pair(threads);
    ids.room = (await threads.create({ name: ROOM_COMM })).id;
    const roomRef = { agent: "ag_vent", dir: folder, role: "comm", room: "so_1a2b3c4d", work: ids.work } as const;
    await threads.docPut(ids.room, "agent.ref", roomRef);
    const open = await threads.thread(ids.room);
    assert.equal((await open.harness.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context))?.instructions, commInstructions(roomRef, PLATFORM));
    const roomNotices = async () => inputs(await rootEntries(threads, ids.room)).filter(input => /^\[work-(done|failed)/.test(input.text));
    const roomHands = async () => (await open.harness.inspect(context)).tasks.filter(task => task.record.kind === HAND_TASK).length;

    await ask(threads, ids.room, "do the room page");
    const [notice] = await until("the room's work-done notice", async () => {
      const found = await roomNotices();
      return found.length ? found : undefined;
    });
    assert.equal(notice!.text, "[work-done: no-reply agent:vent]\n\nLast assistant text: ok");
    const handed = inputs(await rootEntries(threads, ids.work)).find(input => input.text.includes("\n\nbuild the room page\n\n"));
    assert.equal(handed?.text.split("\n\nHis post [message id: ")[0], `[agent-message from sibling:${ROOM_COMM}]\n\nbuild the room page`);
    assert.match(handed!.text, /\], word for word:\n> do the room page$/u, "a Solo room's hand-over carries his post too (p507)");
    assert.deepEqual(handed?.data, { from: ids.room, via: "agent_message" });
    await until("the room hand-over to end", async () => (await roomHands()) === 0);

    await ask(threads, ids.room, "do the room report");
    await until("the work thread's room report", async () => inputs(await rootEntries(threads, ids.room)).find(input => input.text.endsWith("room report: written") && input.data?.from === ids.work));
    await until("the second room hand-over to end", async () => (await roomHands()) === 0);
    await open.harness.waitForIdle(context);
    assert.equal((await roomNotices()).length, 1, "the reported task sends no notice");
    assert.equal((await notices(threads)).length, 0, "the DM comm thread hears nothing of the room's tasks");
  } finally {
    await threads.shutdown();
  }
});
