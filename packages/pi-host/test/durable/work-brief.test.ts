/**
 * An agent's work thread reads the work brief (`work-brief.ts`), the chat brief with the lines about tell_owner and a first reply rewritten
 * for a thread that has neither (board step p467):
 * 1. The work brief follows the chat brief bullet by bullet. A bullet the chat brief gains or loses, and a change to a bullet the work
 *    brief rewrites, fail here, so a rule added to the chat brief cannot miss work threads unseen.
 * 2. It names no tool or reply a work thread lacks, and keeps the lines a work thread acts on.
 * 3. A rule the work brief no longer cites prints in a work thread's corrections block.
 * 4. A work thread that began with the chat brief gets the work brief alone at its next request, and keeps its block until its next
 *    compaction. Until 12-06 it kept the chat brief too, and on 12-06 the work threads of 5 of the 17 agents still read it, which tells
 *    them to reach the owner through a tell_owner tool they lack (d10, ~/work/d10-261206/work-product-analytics-bot.md).
 *
 * On 11-29 the chat brief was 6,387 tokens of a work thread's first request and named tell_owner 6 times
 * (~/work/p467-prompt-slop/work/REPORT.md).
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { BRIEF_CORRECTIONS, CHAT_BRIEF } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { preApprovalText, releaseGo } from "../../../../legacy/prime/user-history/src/shared/release-go.ts";
import { roleFields, workInstructions, type AgentRef } from "../../src/durable/agent-profile.ts";
import { TELL_OWNER_TOOL } from "../../src/durable/prime-chat.ts";
import { conversationPromptInput, NEW_CORRECTIONS_SECTION, primePromptParts } from "../../src/durable/prime-prompt.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { WORK_BRIEF, WORK_BRIEF_CORRECTIONS, WORK_CHANGES, workBrief } from "../../src/durable/work-brief.ts";
import { MODEL } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-work-brief-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

const sha8 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);
const WHERE = "legacy/prime/user-history/src/chat-brief.ts CHAT_BRIEF against packages/pi-host/src/durable/work-brief.ts WORK_CHANGES";

/** How each bullet of the chat brief starts, as read when the work brief was last checked against it. */
const CHAT_STARTS = [
  "This session is a chat. The owner is the",
  "Mark a step done or a feature live only ",
  "Reach the owner only through tell_owner,",
  "Every tell_owner message, For you todo a",
  "A design or plan the owner must decide o",
  "Do only minute-long read-only look-ups y",
  "Name every job and thread like the owner",
  "Start a job with `rlm.spawn(brief, name=",
  "One job takes one goal (c10). Map each g",
  "Act directly and ship; invent no waiting",
  "Never be the blocker (c62). When the own",
  "Flag a goal days or weeks away or blocke",
  "Track a goal and its target with their p",
  "In your first reply to a new request, an",
  "Agents decide the control flow, not code",
  "The plan holds only tasks that finish. E",
  "Before you tell the owner who has a task",
  "A progress percent counts verified done ",
  "Answer the question the owner asked firs",
  "Answer a performance or experience quest",
  "When he asks what something is or how da",
  "When he asks whether something works, is",
  "End state: every open step is done, move",
  "When the owner corrects how you work, ap",
  "Read on demand from `~/.prime/agent/skil",
];
/** The chat brief's text of each bullet the work brief replaces with its own, as a hash: a change there reaches no work thread on its own. */
const REPLACED: Record<string, string> = {
  "Reach the owner only through tell_owner": "2ea9a5ff",
  "A design or plan the owner must decide on": "0130b17e",
  "In your first reply to a new request": "9c08e2d0",
};

/** What differs between `chat`, a chat brief, and the one the work brief was last read against; empty when nothing does. */
function briefDrift(chat: readonly string[]): string[] {
  const out: string[] = [];
  const starts = chat.map(line => line.slice(0, 40));
  for (const start of starts) if (!CHAT_STARTS.includes(start)) out.push(`The chat brief gained or renamed the bullet "${start}...". It reaches a work thread as it is: decide whether a work thread can act on it, then add it to CHAT_STARTS.`);
  for (const start of CHAT_STARTS) if (!starts.includes(start)) out.push(`The chat brief lost the bullet "${start}...". Take it out of CHAT_STARTS, and out of WORK_CHANGES if it is named there.`);
  if (!out.length && starts.join("\n") !== CHAT_STARTS.join("\n")) out.push("The chat brief's bullets changed order; put CHAT_STARTS in the same order.");
  for (const change of WORK_CHANGES) {
    const hits = chat.filter(line => line.startsWith(change.chat));
    if (hits.length !== 1) { out.push(`"${change.chat}" starts ${hits.length} bullets of the chat brief, and WORK_CHANGES names it.`); continue; }
    const [line] = hits as [string];
    if (change.work === "own") {
      if (sha8(line) !== REPLACED[change.chat]) out.push(`The chat brief changed the bullet "${change.chat}...", which the work brief replaces with its own text. Carry what a work thread acts on into the work line, then set REPLACED to ${sha8(line)}.`);
    } else {
      for (const [from] of change.swaps) if (line.split(from).length - 1 !== 1) out.push(`The chat brief no longer holds "${from}" once in the bullet "${change.chat}...", which the work brief swaps.`);
    }
  }
  return out.map(problem => `${problem} (${WHERE})`);
}

test("the work brief follows the chat brief bullet by bullet, and a bullet the chat brief gains, loses or changes under a rewrite fails here", () => {
  assert.deepEqual(briefDrift(CHAT_BRIEF), []);
  assert.equal(WORK_BRIEF.length, CHAT_BRIEF.length);
  assert.deepEqual(Object.keys(REPLACED).sort(), WORK_CHANGES.filter(change => change.work === "own").map(change => change.chat).sort());
  for (const change of WORK_CHANGES) {
    const index = CHAT_BRIEF.findIndex(line => line.startsWith(change.chat));
    if (change.work === "own") assert.equal(WORK_BRIEF[index], change.line);
    else for (const [from, by] of change.swaps) assert.ok(WORK_BRIEF[index]!.includes(by) && !WORK_BRIEF[index]!.includes(from), by);
  }
  // Every other bullet is the chat's own string, so an edit there reaches work threads with no edit here.
  const changed = new Set(WORK_CHANGES.map(change => CHAT_BRIEF.findIndex(line => line.startsWith(change.chat))));
  CHAT_BRIEF.forEach((line, index) => assert.equal(WORK_BRIEF[index] === line, !changed.has(index), line.slice(0, 40)));
  assert.equal(changed.size, 9);

  // The check fails on each kind of change to the chat brief, and names the bullet.
  const edit = (start: string, change: (line: string) => string) => CHAT_BRIEF.map(line => line.startsWith(start) ? change(line) : line);
  const gained = briefDrift([...CHAT_BRIEF, "A rule the owner gave after this file was written (c999)."]);
  assert.equal(gained.length, 1);
  assert.match(gained[0]!, /gained or renamed the bullet "A rule the owner gave after this file wa\.\.\."/);
  assert.equal(workBrief([...CHAT_BRIEF, "A rule the owner gave after this file was written (c999)."]).at(-1), "A rule the owner gave after this file was written (c999).", "and until someone reads it, the new bullet goes through as it is");
  assert.match(briefDrift(CHAT_BRIEF.filter(line => !line.startsWith("Flag a goal days or weeks")))[0]!, /lost the bullet "Flag a goal days or weeks/);
  assert.match(briefDrift(edit("Reach the owner only through tell_owner", line => `${line} A new rule about wakes (c998).`))[0]!, /changed the bullet "Reach the owner only through tell_owner\.\.\.", which the work brief replaces/);
  assert.match(briefDrift(edit("Start a job with `rlm.spawn(", line => line.replace("the model of this chat and every job", "the model of every job")))[0]!, /no longer holds "Start a job with `rlm\.spawn\(/);
  assert.match(briefDrift([...CHAT_BRIEF].reverse())[0]!, /changed order/);
  // A change inside a bullet the work brief keeps or swaps, outside the swapped words, reaches a work thread and is no drift.
  const reworded = edit("Mark a step done", line => `${line} Name the screen.`);
  assert.deepEqual(briefDrift(reworded), []);
  assert.ok(workBrief(reworded)[1]!.endsWith(" Name the screen."));
});

test("the work brief names no tool or reply a work thread lacks, and keeps the lines a work thread acts on", () => {
  assert.match(JSON.stringify(roleFields({ agent: "ag_vent", dir: "/a/vent", role: "work" }, PLATFORM).tools), new RegExp(`"remove":\\[[^\\]]*"${TELL_OWNER_TOOL}"`), "a work root has no tell_owner");
  const text = WORK_BRIEF.join("\n");
  assert.doesNotMatch(text, /tell_owner|This session is a chat|first reply|the fold he opens|reply_to/);
  // What reaches the owner from a work thread, and when a report goes to a comm thread (c117).
  assert.match(text, /After the work, update the board, rewrite your working memory file if the turn changed what is open or waiting, and end the turn with no text, or a few words on what you changed, never a status recap or a reminder of an open For you todo, because the todo already waits on For you \(c117\)\./);
  // Prime's progress paragraph is cut out of a work root's base prompt (prime-prompt.ts `baseCuts`); its final-answer line stays.
  assert.match(text, /This replaces the base prompt's final answer\./);
  assert.doesNotMatch(text, /progress updates/);
  assert.match(text, /You reach him through your agent's comm threads: report a handed task as your role text says, and send a report no comm thread asked for only for a goal he asked for that finished, with its result, a decision only he can make, a blocker only he can clear, or the answer to a question he asked \(c117\)\./);
  assert.match(text, /Every For you todo and choice, plan step title and note, edit of a post and report a comm thread posts follows the unslop skill/);
  // A design shows in the edit, as the role text's design line says (c278, which the role text cites); until 12-04 this brief sent it
  // and its diagram to a page (d10).
  assert.match(text, /A design or plan the owner must decide on shows the thing itself in your edit or report, as your role text's design line says, and so does a diagram he asks for\. Its longer form and research he asks for go on a wiki page a job writes as a plan step \(c14, c83, c104\)\./);
  assert.doesNotMatch(text, /The diagram lives on the page/);
  assert.match(text, /Any real task goes to a job\. When the task holds a question of his that a number or fact you read in that minute answers, [^.]*, report that answer to the comm thread first; a report that only says a job will find out is no answer \(c52\)\./);
  // The sentence cap of a Prime chat's tell_owner is gone, and the room's shape rules are in the role text.
  assert.doesNotMatch(text, /25 words/);
  // Jobs: the model line as c31 reads after the owner's own model changes, and a brief that opens with his words.
  assert.match(text, /Start a job with `rlm\.spawn\(brief, name=\.\.\., model="anthropic\/claude-opus-5-5", thinking="high"\)`: every agent's threads and jobs run on Opus 5\.5 with high thinking \(c31\)\. A thread the owner moved to another model himself keeps his pick, and its jobs take the model its agent's brief or memory names\./);
  assert.match(text, /A brief, in English, opens with `Owner's words \(verbatim\):`[^.]*, then `My read:`, a `Split:` line, the task and the reply line\./);
  assert.match(text, /One job takes one goal \(c10\)\./);
  // Global rule 8 of config/AGENTS.md, which a work thread loads, holds the release and staging rule, so since 12-02 (duty d10) the brief repeats it nowhere.
  assert.ok(releaseGo.preapproval && !text.includes(preApprovalText(releaseGo.preapproval)) && !text.includes("Staging lands and deploys"), "no release rule (c269, c74, c50)");
  // Outside sends (c37), vendor support (c79) and host moves (c128, c131) are global rule 8 of config/AGENTS.md, which a work thread loads,
  // so since 12-02 (duty d10) the brief repeats none of them; c37 stays named where the c62 bullet says what may wait.
  assert.match(text, /Only an outside send \(c37\) and a prod release of the product/);
  assert.doesNotMatch(text, /Never ask a vendor's support|move-thread-host|\(c79\)|\(c128, c131\)/);
  // The board, duties and the skill references.
  assert.match(text, /Your one goal is to drive every board item to done\./);
  assert.match(text, /add a For you todo with 2 to 4 choices, your pick first, and report the question to the comm thread that handed you the task/);
  assert.match(text, /references\/check-ins\.md for check-ins and duties; references\/git\.md before a sieun-pi commit, release, merge or push/);
  // His words stay where a rewritten bullet carried them.
  for (const words of ["이딴거 마구 쳐 보내지마", "siwpe layout, 직접 만들어보라니까 이런건?", "slop yuck disgusting again", "make me a page about where our CI time goes, something i can share w the team", "빨리 옮기라니까"]) {
    assert.ok(text.includes(`"${words}"`), words);
  }
});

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
  const ledgerDir = join(agentDir, "browser-chat");
  // c97 is a rule the chat brief cites and the work brief does not, and c117 one both cite.
  const file = join(ledgerDir, "corrections.json");
  const ledger = JSON.parse(readFileSync(file, "utf8")) as { corrections: unknown[] };
  // c905 is one the agent's brief cites, and ROLE_ID one the role text cites that neither brief does.
  writeFileSync(join(folder, "brief.md"), "Keep the crawler running (c905).\n");
  for (const [id, rule] of [["c97", "A reply may split into two messages."], ["c117", "Message the owner only with what he needs."], ["c905", "Keep the crawler up."], [ROLE_ID, "Keep the working memory short."]]) {
    ledger.corrections.push({ id, at: "2026-10-18T00:00:00.000Z", chat: { id: "fixture", name: "fixture chat" }, words: "do it this way", rule, enforcedBy: "brief", ref: "", status: "active", theme: ["fixture"], repeats: [] });
  }
  writeFileSync(file, JSON.stringify(ledger));
  return { root, agentDir, cwd, bundled, folder, ledgerDir };
}
/** An id the work role text cites and neither brief does, so only the role text hides it from a work root's block. */
const ROLE_ID = [...workInstructions({ agent: "ag_vent", dir: "/a/vent" }, PLATFORM).matchAll(/\bc\d+\b/g)].map(match => match[0]).find(id => !BRIEF_CORRECTIONS.has(id) && !WORK_BRIEF_CORRECTIONS.has(id))!;
const persona = (agentDir: string) => `Work in poteto-mode: read ${join(agentDir, "skills/poteto-mode/SKILL.md")} before your first step.`;
const guidance = (lines: readonly string[]) => `# Additional Guidance\n\n${lines.map(line => `- ${line}`).join("\n")}`;

test("a rule the work brief no longer cites prints in a work root's corrections block, and a root with no agent reads the chat brief and its block", async () => {
  const moved = [...BRIEF_CORRECTIONS].filter(id => !WORK_BRIEF_CORRECTIONS.has(id)).sort();
  // c97 is the tell_owner rule on splitting a reply, and c221 the retired Fable pin the chat's model line names.
  assert.deepEqual(moved, ["c221", "c97"], "the ids that leave the brief for the block; list each with the block's line when this changes");
  assert.deepEqual([...WORK_BRIEF_CORRECTIONS].filter(id => !BRIEF_CORRECTIONS.has(id)), [], "the work brief cites no rule the chat brief does not");

  const f = fixture("block");
  const options = { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const text = async (agent?: AgentRef) => Object.fromEntries((await primePromptParts(conversationPromptInput(options,
    { conversationId: ROOT_CONVERSATION_ID, cwd: f.cwd, thread: { id: "t1", file: join(dir, "t1.sqlite"), name: "keeper" }, ...(agent ? { agent } : {}),
      // A work root's agent holds its role text (`applyAgentRole`), which the request reads as `roleText`.
      ...(agent?.role === "work" ? { roleText: workInstructions(agent, PLATFORM) } : {}) }))).map(part => [part.key, part.text]));
  const work = await text({ agent: "ag_vent", dir: f.folder, role: "work" });
  assert.equal(work.guidance, guidance([...WORK_BRIEF, persona(f.agentDir)]));
  assert.match(work.corrections!, /^- c97 A reply may split into two messages\.$/m, "the block prints the rule the work brief stopped citing");
  assert.doesNotMatch(work.corrections!, /^- c117 /m, "and still leaves out a rule the work brief holds");
  assert.ok(ROLE_ID, "the role text cites a rule neither brief does");
  assert.doesNotMatch(work.corrections!, new RegExp(`^- (?:c905|${ROLE_ID}) `, "m"), "and a rule its agent's brief or its role text cites");
  const plain = await text();
  assert.equal(plain.guidance, guidance([...CHAT_BRIEF, persona(f.agentDir)]));
  assert.doesNotMatch(plain.corrections!, /^- c(?:97|117) /m, "the chat brief holds both");
  for (const id of ["c905", ROLE_ID]) assert.match(plain.corrections!, new RegExp(`^- ${id} `, "m"), `a thread with no agent reads neither text, so its block shows ${id}`);
});

type Sections = Record<string, string | null>;
const sectionsOf = (entries: readonly EntryRecord[]): Sections[] =>
  entries.filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Sections }).sections ?? {});

test("a work thread that began with the chat brief gets the work brief at its next request and keeps its block until its next compaction", async () => {
  const f = fixture("pinned");
  const requests: Message[][] = [];
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(f.root, "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 12 }, () => ({ messages }: { messages: Message[] }) => {
        requests.push(messages);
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
  const ask = async (id: string, text: string): Promise<Sections[]> => {
    const { submission } = await threads.submit(id, { text });
    assert.equal((await threads.wait(id, submission)).status, "done");
    return sectionsOf((await threads.entries(id, { after: 0, limit: 500 })).entries);
  };
  const chatGuidance = guidance([...CHAT_BRIEF, persona(f.agentDir)]);
  const workGuidance = guidance([...WORK_BRIEF, persona(f.agentDir)]);
  try {
    // A context from before this change: it holds the chat brief and the chat's block, which hides c97.
    const old = await threads.create({ name: "vent" });
    let systems = await ask(old.id, "first");
    assert.equal(systems[0]!.guidance, chatGuidance);
    assert.doesNotMatch(systems[0]!.corrections!, /^- c97 /m);
    const block = systems[0]!.corrections;

    // It reads as a work thread from here on, as every running work thread does at the install. Its next request sends the work brief
    // alone, and the one after it the rule that brief stopped citing, beside the block it began with (`WORK_REBUILT`).
    await threads.docPut(old.id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    const before = systems.length;
    systems = await ask(old.id, "second");
    assert.equal(systems.length, before + 1);
    assert.equal(systems.at(-1)!.guidance, workGuidance);
    assert.ok(!("corrections" in systems.at(-1)!), "the block stays as the context began");
    systems = await ask(old.id, "third");
    assert.deepEqual(Object.keys(systems.at(-1)!), [NEW_CORRECTIONS_SECTION]);
    assert.match(systems.at(-1)![NEW_CORRECTIONS_SECTION]!, /\n- c97 A reply may split into two messages\.$/);
    const running = getCurrentSystemPrompt(requests.at(-1)!);
    assert.ok(running.includes(workGuidance), "the work brief");
    assert.doesNotMatch(running, /tell_owner, on every kind of turn/);
    assert.ok(running.includes(block!), "and the block it began with");

    // Its next compaction starts a context with the work brief, and the block then prints the rule that brief does not cite.
    const open = await threads.thread(old.id);
    await open.harness.commit(async tx => {
      await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: Date.now() }] } as never);
    }, BACKGROUND_CONTEXT);
    systems = await ask(old.id, "fourth");
    const baseline = systems.at(-1)!;
    assert.equal(baseline.guidance, workGuidance);
    assert.match(baseline.corrections!, /^- c97 A reply may split into two messages\.$/m);
    assert.equal(baseline[NEW_CORRECTIONS_SECTION], "");
    const count = systems.length;
    systems = await ask(old.id, "fifth");
    assert.equal(systems.length, count, "and the request after it sends nothing");
    // A change to that rule now reaches the context as a new correction, since its brief no longer holds the rule.
    const file = join(f.ledgerDir, "corrections.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("A reply may split into two messages.", "A reply may split into three messages."));
    systems = await ask(old.id, "sixth");
    assert.deepEqual(Object.keys(systems.at(-1)!), [NEW_CORRECTIONS_SECTION]);
    assert.match(systems.at(-1)![NEW_CORRECTIONS_SECTION]!, /\n- c97 A reply may split into three messages\.$/);

    // A work thread made after the change reads the work brief from its first request.
    const fresh = await threads.create({ name: "vent two" });
    await threads.docPut(fresh.id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    systems = await ask(fresh.id, "first");
    assert.equal(systems[0]!.guidance, workGuidance);
    assert.match(systems[0]!.corrections!, /^- c97 /m);
    assert.doesNotMatch(getCurrentSystemPrompt(requests.at(-1)!), /tell_owner, on every kind of turn/);
    // A change to a rule its agent's brief or role text cites brings no new-corrections line, as the block left the rule out.
    writeFileSync(file, readFileSync(file, "utf8").replace("Keep the crawler up.", "Keep the crawler up all day.").replace("Keep the working memory short.", "Keep the working memory shorter."));
    systems = await ask(fresh.id, "second");
    assert.ok(!systems.some(sections => new RegExp(`- (?:c905|${ROLE_ID}) `).test(sections[NEW_CORRECTIONS_SECTION] ?? "")), "no corrections-new line for a rule the brief or role text cites");
  } finally {
    await threads.shutdown();
  }
});
