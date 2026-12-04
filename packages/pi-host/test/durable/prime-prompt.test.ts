/**
 * A durable thread's system prompt is a Prime chat's: built from a fixture agent dir, its sections come in Prime's order, the Prime part is
 * byte for byte what prime-agent's own `buildSystemPrompt` returns for the same skills, AGENTS.md files and guidelines, a turn with unchanged
 * files sends no new system entry, a changed AGENTS.md sends only its section while the pinned brief and corrections stay, and a thread's
 * root conversation gets the harness digest as a message before its input, as Prime sends it, and no `harness` section.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, opendirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { Harness, ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CHAT_BRIEF, jobReplyGuideline } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { PRIME_BASE_PROMPT } from "@sieun-pi/pi-family/preamble";
import { baseCuts, baseSwaps, conversationPromptInput, cutBase, EXTRA_SECTIONS, JOB_UNITS_LINE, MEMORY_SCOPE_LINE, PRIME_SECTIONS, primeModules, primePromptParts, primeSystemPrompt, SPAWN_MODEL_LINE, swapBase } from "../../src/durable/prime-prompt.ts";
import { workInstructions } from "../../src/durable/agent-profile.ts";
import { COMM_BRIEF } from "../../src/durable/room-post.ts";
import { threadRegistry } from "../../src/durable/registry.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL, textOf } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-prime-prompt-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// Prime's loader also reads ~/.agents/skills; an empty home keeps this box's own skills out of the fixture's prompt.
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

/** A copy of the fixture agent dir, a repo cwd with its own AGENTS.md and an unscoped .claude rule, and an empty bundled skills folder. */
function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".claude", "rules"), { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Repo rules\n\nRun npm test before a commit.\n");
  writeFileSync(join(cwd, ".claude", "rules", "always.md"), "Always name the file you changed.\n");
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  return { agentDir, cwd, bundled, ledgerDir: join(agentDir, "browser-chat") };
}

/** The fixture's skills in directory order, the order a Prime (Bun) binary lists them in. */
function directoryOrder(skillsDir: string): string[] {
  const handle = opendirSync(skillsDir);
  const names: string[] = [];
  for (let entry = handle.readSync(); entry; entry = handle.readSync()) names.push(entry.name);
  handle.closeSync();
  return names.map(name => join(skillsDir, name, "SKILL.md"));
}

test("the sections come in Prime's order, each with its source's text", async () => {
  const f = fixture("order");
  const parts = await primePromptParts({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir });
  // The fixture repo hides no skills, so it has no `repo-skills` part (job-brief-lines.test.ts covers one that does).
  // No thread gets Prime's MCP section, although the fixture's settings.json names an `aside` server.
  assert.deepEqual(parts.map(part => part.key), [...PRIME_SECTIONS.filter(key => key !== "mcp"), ...EXTRA_SECTIONS.filter(key => key !== "repo-skills")]);
  const text = Object.fromEntries(parts.map(part => [part.key, part.text]));
  assert.ok(text.preamble!.startsWith(`${PRIME_BASE_PROMPT}\n\n`), "Prime's preamble opens the prompt, as Anthropic needs for a subscription token");
  assert.match(text.preamble!, new RegExp(`Working directory: ${f.cwd}\nConversation log: /threads/t.sqlite\nRecursive agent depth: 0\n`));
  assert.match(text.preamble!, /As the user-facing root agent/);
  assert.match(text.delegation!, /^# Delegating to sub-agents\n/);
  assert.ok(text.preamble!.includes(OWN_MODEL_LINE), "a child's model is the host's job default, the fixture's fallback");
  assert.ok(!text.preamble!.includes(SPAWN_MODEL_LINE));
  assert.equal(text.guidance, `# Additional Guidance\n\n${[...CHAT_BRIEF, `Work in poteto-mode: read ${join(f.agentDir, "skills/poteto-mode/SKILL.md")} before your first step.`].map(line => `- ${line}`).join("\n")}`);
  assert.equal(text.context, `# Project Context\n\nProject-specific instructions and guidelines:\n\n## ${join(f.agentDir, "AGENTS.md")}\n\n# Rules for every fixture session\n\n1. Read the unslop skill before your first prose.\n\n\n` +
    `## ${join(f.cwd, "AGENTS.md")}\n\n# Repo rules\n\nRun npm test before a commit.\n\n\n`);
  assert.match(text.skills!, /^The following skills provide specialized instructions for specific tasks\./);
  assert.match(text.skills!, /<name>pyskill<\/name>\n {4}<type>python<\/type>\n {4}<python_import>pyskill<\/python_import>/);
  assert.doesNotMatch(text.skills!, /<name>hidden<\/name>/);
  assert.match(text.rules!, /^Project rules from .*\.claude\/rules that apply to all work in this repo:\n\n[\s\S]*Always name the file you changed\./);
  assert.match(text.harness!, /^\[harness-digest\]\n\n[\s\S]*- \[global:fixture_memory\] Fixture memory \(memories\/fixture\.md, v1\): The fixture repo runs its checks with npm test\.\n[\s\S]*<\/harness_state>$/);
  // c31 is a rule the brief holds, so a chat's block lists only c900, by its first sentence.
  assert.equal(text.corrections, "[corrections] The owner's corrections in force, live from the ledger. Read one in full with board.corrections(\"c12\") in Python, " +
    "or all with board.corrections().\n- c900 Fixture rule nobody holds yet.");
});

test("the Prime sections are byte for byte what prime-agent's buildSystemPrompt returns for the same inputs", async () => {
  const f = fixture("parity");
  const prime = await primeModules();
  const loader = new prime.DefaultResourceLoader({ cwd: f.cwd, agentDir: f.agentDir, bundledSkillsDir: f.bundled, noExtensions: true, noPromptTemplates: true, noThemes: true });
  await loader.reload();
  const order = directoryOrder(join(f.agentDir, "skills"));
  const skills = [...loader.getSkills().skills].sort((a, b) => order.indexOf(a.filePath) - order.indexOf(b.filePath));
  const persona = `Work in poteto-mode: read ${join(f.agentDir, "skills/poteto-mode/SKILL.md")} before your first step.`;
  const common = { cwd: f.cwd, messagesPath: "/threads/t.sqlite", skills, contextFiles: loader.getAgentsFiles().agentsFiles, allowRecursion: true, genericMcpServers: [] };
  // A Prime browser chat: its active tools, the brief and the poteto-mode line as promptGuidelines, depth 0.
  const chat = prime.buildSystemPrompt({ ...common, selectedTools: ["ipython", "search_history", "chat_board", "tell_owner", "correction_add", "poteto_mode"],
    promptGuidelines: [...CHAT_BRIEF, persona], rlmDepth: 0 });
  // pi-host's one change is the sentence on a child's model (`baseSwaps`); a thread with no agent keeps Prime's memory line.
  assert.equal(await primeSystemPrompt({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled }), chat.replace(SPAWN_MODEL_LINE, OWN_MODEL_LINE));
  // A chat's job: a depth 1 child with job_reply and poteto-mode, and pi-host's line on the units and containers its end stops (p481).
  const job = prime.buildSystemPrompt({ ...common, selectedTools: ["ipython", "job_reply", "poteto_mode"], rlmDepth: 1, rlmParentAgent: "fixture chat",
    promptGuidelines: [...jobReplyGuideline({ chat: "fixture chat", root: false }, "t-1"), JOB_UNITS_LINE, persona] });
  assert.equal(await primeSystemPrompt({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 1, parentName: "fixture chat", session: "t-1", bundledSkillsDir: f.bundled }), job.replace(SPAWN_MODEL_LINE, OWN_MODEL_LINE));
  // The pi tool set: Prime's builder leaves out its REPL parts, as for a Prime session without ipython.
  const piTools = prime.buildSystemPrompt({ ...common, selectedTools: ["read", "bash", "edit", "write"], promptGuidelines: [...CHAT_BRIEF, persona], rlmDepth: 0 });
  assert.equal(await primeSystemPrompt({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled, tools: "pi" }), piTools);
  assert.doesNotMatch(piTools, /The `ipython` tool is a persistent Python REPL/);
});

/** The sentence `baseSwaps` puts in place of Prime's SPAWN_MODEL_LINE, for the fixture, whose settings.json names no default model. */
const OWN_MODEL_LINE = "A child starts on this host's job default, `anthropic/claude-opus-5-5` at high thinking, whatever model you run. To start it on " +
  "another model, pass `model` an exact selector from `await rlm.find_models(...)`, and pass `thinking` to change the level. A model the catalog lacks fails spawn.";
const OWN_MEMORY_LINE = "Calls without `global_=True` write to your agent's own memory, which all its threads and jobs read:";

/** Prime's base prompt lines `baseCuts` takes out of an agent's roots, which a Prime chat keeps. */
const FINAL_ANSWER = "When you are done, stop calling tools and state your final answer.";
const PROGRESS = /As the user-facing root agent, when work follows a plan[^\n]*unnecessary updates\./;
const EDIT_LINE = /^For targeted existing-file edits, prefer the pre-imported async `edit` skill/m;
const CREATE_SESSION = /^From a daemon-backed depth-0 session, use `await rlm\.create_session\(/m;
const DELEGATION = /^When delegation is available and useful/m;
const UV_INSTALL = /^Install additional packages with `uv pip install/m;
/** The two lines a comm root keeps with a part cut out: the harness CRUD list and the call contract. */
const TRIMMED = /^(Continual harness state is available as|RLM-native call contract:)/;

/** An `edit` Python skill in the fixture's copy, so Prime's builder writes its line in the base prompt. */
function withEditSkill(agentDir: string): void {
  mkdirSync(join(agentDir, "skills", "edit"), { recursive: true });
  writeFileSync(join(agentDir, "skills", "edit", "SKILL.md"), "---\nname: edit\ndescription: Replace an exact string in a file.\n---\n\n# Edit\n");
  writeFileSync(join(agentDir, "skills", "edit", "pyproject.toml"), "[project]\nname = \"edit\"\nversion = \"0.1.0\"\n");
  mkdirSync(join(agentDir, "skills", "edit", "src", "edit"), { recursive: true });
  writeFileSync(join(agentDir, "skills", "edit", "src", "edit", "__init__.py"), "");
}

test("a comm root gets its own brief with no poteto-mode line, no spawn guide and no MCP section, and a chat root keeps all three", async () => {
  const f = fixture("comm-lean");
  withEditSkill(f.agentDir);
  const base = { agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const keyed = async (input: Parameters<typeof primePromptParts>[0]) => Object.fromEntries((await primePromptParts(input)).map(part => [part.key, part.text]));
  const chat = await keyed(base);
  const comm = await keyed({ ...base, comm: true, brief: COMM_BRIEF });
  const SPAWN_GUIDE = /An `rlm` object is already in your global namespace|rlm\.list_subagents|rlm\.delete_subagent|rlm\.find_models/;
  assert.ok(chat.delegation);
  assert.equal(chat.mcp, undefined);
  assert.match(chat.preamble!, SPAWN_GUIDE);
  assert.match(chat.guidance!, /Work in poteto-mode/);
  assert.equal(comm.delegation, undefined);
  assert.equal(comm.mcp, undefined);
  assert.doesNotMatch(comm.preamble!, SPAWN_GUIDE);
  assert.equal(comm.guidance, `# Additional Guidance\n\n${COMM_BRIEF.map(line => `- ${line}`).join("\n")}`);
  // The chat reads Prime's lines for a user-facing chat that codes; the comm root, which posts, changes no file and starts no thread, goes without them.
  assert.ok(chat.preamble!.includes(FINAL_ANSWER));
  for (const line of [PROGRESS, EDIT_LINE, CREATE_SESSION, DELEGATION, UV_INSTALL]) assert.match(chat.preamble!, line);
  assert.ok(!comm.preamble!.includes(FINAL_ANSWER));
  for (const line of [PROGRESS, EDIT_LINE, CREATE_SESSION, DELEGATION, UV_INSTALL]) assert.doesNotMatch(comm.preamble!, line);
  // The comm root keeps the memory calls and the skill-module contract, and goes without skill, subagent and prompt note writes and the spawn sentence.
  assert.match(chat.preamble!, /`rlm\.harness\.create_skill\(\.\.\.\)`/);
  assert.match(comm.preamble!, /`rlm\.harness\.delete_memory\(\.\.\.\)` and `rlm\.harness\.overview\(\)`/);
  assert.doesNotMatch(comm.preamble!, /create_skill|create_subagent|create_prompt_note|record_refinement|Spawn a reusable delegation spec/);
  assert.match(comm.preamble!, /use `<skill_import> \.\.\.` from shell\. Do not invent non-native wrappers/);
  assert.doesNotMatch(comm.preamble!, /\n\n\n/, "a cut leaves no doubled blank line");
  // Nothing else goes: the comm root's base prompt is the chat's with the spawn guide's lines and the cut lines gone, in the same order.
  const chatLines = chat.preamble!.split("\n");
  let at = 0;
  for (const line of comm.preamble!.split("\n")) {
    if (TRIMMED.test(line)) continue;
    at = chatLines.indexOf(line, at) + 1;
    assert.ok(at > 0, `a line the chat's base prompt lacks: ${line.slice(0, 80)}`);
  }
  const cut = (line: string) => line === FINAL_ANSWER || [PROGRESS, EDIT_LINE, CREATE_SESSION, DELEGATION, UV_INSTALL, TRIMMED].some(pattern => pattern.test(line));
  const gone = chatLines.filter(line => line && !comm.preamble!.includes(line) && !cut(line));
  assert.ok(gone.length > 0 && gone.every(line => /rlm\.spawn|\bchild|children/.test(line)), gone.map(line => line.slice(0, 60)).join(" | "));
});

test("a comm root reads only the global rules it acts on, under their numbers, and a chat root reads the whole file", async () => {
  const f = fixture("comm-rules");
  const global = join(f.agentDir, "AGENTS.md");
  writeFileSync(global, "# Rules\n\n1. Write plainly.\n2. A job runs as a subagent.\n5. Posts render as markdown.\n");
  const base = { agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const context = async (input: Parameters<typeof primePromptParts>[0]) => (await primePromptParts(input)).find(part => part.key === "context")!.text;
  assert.ok((await context(base)).includes(`## ${global}\n\n# Rules\n\n1. Write plainly.\n2. A job runs as a subagent.\n5. Posts render as markdown.\n`));
  const comm = await context({ ...base, comm: true, brief: COMM_BRIEF });
  assert.ok(comm.includes(`## ${global}\n\n# Rules\n\nRule 2 is left out here, because it covers work your work thread does. Read it in ${global}.\n\n` +
    "1. Write plainly.\n5. Posts render as markdown.\n"), comm);
  assert.ok(comm.includes("Run npm test before a commit."), "the repo's AGENTS.md stays whole");
});

test("a work root and a root job go without Prime's progress paragraph and keep its other lines, and a running context that shows the paragraph keeps it", async () => {
  const f = fixture("lean-roots");
  withEditSkill(f.agentDir);
  const base = { agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const preamble = async (input: Parameters<typeof primePromptParts>[0]) => (await primePromptParts(input)).find(part => part.key === "preamble")!.text;
  const chat = await preamble(base);
  for (const lean of [await preamble({ ...base, work: true }), await preamble({ ...base, rootJob: true, agent: "keeper", session: "t-0" })]) {
    assert.doesNotMatch(lean, PROGRESS);
    // The root job names its agent, so its memory line is pi-host's (`baseSwaps`).
    assert.equal(lean.replace(OWN_MEMORY_LINE, MEMORY_SCOPE_LINE), chat.replace(PROGRESS, "").replace("\n\n\n\n", "\n\n"), "only the paragraph and its blank line go");
    assert.ok(lean.includes(FINAL_ANSWER));
    assert.match(lean, EDIT_LINE);
    assert.match(lean, CREATE_SESSION);
  }
  assert.equal(await preamble({ ...base, work: true, keepBase: true }), chat);
  // A shared-first layout cuts the same lines out of both builds it compares, so the thread's own lines still leave the preamble.
  const parts = Object.fromEntries((await primePromptParts({ ...base, work: true, ownLast: true })).map(part => [part.key, part.text]));
  assert.doesNotMatch(parts.preamble!, PROGRESS);
  assert.equal(parts.thread, `Working directory: ${f.cwd}\nConversation log: /threads/t.sqlite`);
  // A job keeps Prime's child prompt, which has no progress paragraph.
  assert.ok((await preamble({ ...base, depth: 1, parentName: "fixture chat", session: "t-1" })).includes(FINAL_ANSWER));
});

test("a cut throws when Prime's words are gone, so a change of Prime's text fails here", () => {
  const at = { tools: ["ipython"], skills: [] };
  const cuts = baseCuts({ depth: 0, comm: true });
  assert.throws(() => cutBase("Use simplified technical English by default.", cuts, at), /no longer holds "When you are done, stop calling tools/);
  assert.throws(() => cutBase(`x\n${FINAL_ANSWER}\n\nUse simplified technical English by default.`, cuts, at), /no longer holds "As the user-facing root agent/);
  assert.deepEqual(baseCuts({ depth: 0 }), [], "a Prime chat keeps every line");
  assert.deepEqual(baseCuts({ depth: 1, comm: true }), []);
  assert.deepEqual(baseCuts({ depth: 0, work: true, keepBase: true }), []);
  assert.equal(baseCuts({ depth: 0, rootJob: true }).length, 1);
  // A warm context keeps a line its base prompt still shows, and loses the lines it was already cut without.
  const warm = baseCuts({ depth: 0, comm: true, shownBase: "x\nWhen delegation is available and useful, assign ...\n" }).map(cut => cut.from);
  assert.ok(!warm.includes("\nWhen delegation is available and useful"));
  assert.equal(warm.length, cuts.length - 1);
});

test("a swap puts pi-host's sentence in place of Prime's false one, throws when Prime's words are gone, and waits in a warm context that shows Prime's", async () => {
  const f = fixture("swaps");
  const base = { agentDir: f.agentDir, cwd: f.cwd, messagesPath: "/threads/t.sqlite", depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const preamble = async (input: Parameters<typeof primePromptParts>[0]) => (await primePromptParts(input)).find(part => part.key === "preamble")!.text;
  const work = await preamble({ ...base, work: true, agent: "keeper" });
  assert.ok(work.includes(OWN_MODEL_LINE) && work.includes(OWN_MEMORY_LINE), "an agent's root reads both of pi-host's sentences");
  assert.ok(!work.includes(SPAWN_MODEL_LINE) && !work.includes(MEMORY_SCOPE_LINE));
  const job = await preamble({ ...base, depth: 1, parentName: "keeper work", session: "t-1", agent: "keeper" });
  assert.ok(job.includes(OWN_MODEL_LINE) && job.includes(OWN_MEMORY_LINE), "and so does its job");
  const comm = await preamble({ ...base, comm: true, brief: COMM_BRIEF, agent: "keeper" });
  assert.ok(comm.includes(OWN_MEMORY_LINE) && !comm.includes("A child starts on"), "a comm root has no spawn paragraph, so only the memory line changes");
  const chat = await preamble(base);
  assert.ok(chat.includes(MEMORY_SCOPE_LINE) && !chat.includes(OWN_MEMORY_LINE), "a thread with no agent keeps Prime's memory line");
  assert.ok(!(await preamble({ ...base, depth: 1, parentName: "x", session: "t-1", spawns: false })).includes("A child starts on"), "a job at the depth limit has no spawn paragraph");
  // A warm context keeps the sentence its base prompt still shows until it moves, and gets one it was already given.
  const warm = baseSwaps({ agentDir: f.agentDir, agent: "keeper", shownBase: `x\n${SPAWN_MODEL_LINE}\n${OWN_MEMORY_LINE}` }, ["ipython"]);
  assert.deepEqual(warm.map(swap => swap.from), [MEMORY_SCOPE_LINE]);
  assert.deepEqual(baseSwaps({ agentDir: f.agentDir, agent: "keeper" }, ["read", "bash"]), [], "Prime writes neither sentence without the REPL");
  assert.throws(() => swapBase("Use simplified technical English by default.", baseSwaps({ agentDir: f.agentDir }, ["ipython"])), /no longer holds "A child inherits your model/);
});

const systemEntries = (entries: readonly EntryRecord[]) => entries.filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Record<string, string | null> }).sections ?? {});

test("a thread sends Prime's prompt, keeps it across turns, and sends only a changed section again", async () => {
  const f = fixture("thread");
  const file = join(dir, "thread.sqlite");
  const prompts: string[] = [];
  const firsts: string[] = [];
  const childPrompts: string[] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 16 }, () => ({ messages }: { messages: Message[] }) => {
    const user = textOf(messages.find(m => m.role === "user")?.content ?? "");
    if (user === "child task") {
      childPrompts.push(getCurrentSystemPrompt(messages));
      return fauxAssistantMessage("child answer");
    }
    prompts.push(getCurrentSystemPrompt(messages));
    firsts.push(getSystemMessageText(messages[0] as Parameters<typeof getSystemMessageText>[0]));
    const last = textOf([...messages].reverse().find(m => m.role === "user")?.content ?? "");
    if (last === "delegate" && messages.at(-1)?.role !== "toolResult") return fauxAssistantMessage([fauxToolCall("subagent", { task: "child task" })], { stopReason: "toolUse" });
    return fauxAssistantMessage("ok");
  }));
  models.setProvider(faux.provider);
  const registry = threadRegistry({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, thread: { id: "t", file, name: () => "fixture chat", cwd: f.cwd } });
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: f.cwd } });
  const ask = async (text: string) => {
    const settled = await (await root.submit({ type: "input", content: text }, context)).wait(context);
    assert.equal(settled.status, "done");
    return [...(await root.entries({ order: "ascending" }, 1000, undefined, context)).items];
  };

  await ask("first");
  // A new context is laid out shared sections first: the lines that name the thread leave Prime's base prompt for the `thread` section (shared-first.test.ts).
  const parts = await primePromptParts({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: file, depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, ownLast: true });
  assert.equal(prompts[0], parts.filter(part => part.key !== "harness" && part.text).map(part => part.text).join("\n\n"), "the model gets every section but the digest, joined as pi-ai joins them");
  const sent = new Set(prompts[0]!.split("\n"));
  const primeLines = (await primeSystemPrompt({ agentDir: f.agentDir, cwd: f.cwd, messagesPath: file, depth: 0, bundledSkillsDir: f.bundled })).split("\n");
  assert.deepEqual(primeLines.filter(line => !sent.has(line)), [], "every line of Prime's prompt reaches the model");

  // Unchanged files: the second turn writes no new system entry, so the cached prefix holds.
  let entries = await ask("second");
  assert.equal(systemEntries(entries).length, 1);
  assert.equal(prompts[1], prompts[0]);

  // A changed AGENTS.md, harness and ledger: only the context section goes again; the corrections stay as first sent.
  writeFileSync(join(f.cwd, "AGENTS.md"), "# Repo rules\n\nRun npm test and npm run lint before a commit.\n");
  writeFileSync(join(f.agentDir, "harness", "harness_state.json"), JSON.stringify({ schema: 1, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} }, refinements: [] }));
  writeFileSync(join(f.ledgerDir, "corrections.json"), JSON.stringify({ corrections: [] }));
  entries = await ask("third");
  const systems = systemEntries(entries);
  assert.equal(systems.length, 2);
  assert.deepEqual(Object.keys(systems[1]!), ["context"]);
  assert.match(systems[1]!.context!, /Run npm test and npm run lint before a commit\./);
  assert.equal(firsts[2], firsts[0], "the first system message, the cached prefix, is unchanged");
  assert.doesNotMatch(prompts[2]!, /\[harness-digest\]/, "the root's digest is a message, never a section");
  assert.match(prompts[2]!, /- c900 Fixture rule/);

  // A subagent's child conversation gets a chat job's prompt: depth 1, spawned by the chat, job_reply and no brief.
  await ask("delegate");
  // The tool returns at once and the child runs on; its harness section ranks on the digest worker, so its request can come after the turn.
  for (let i = 0; i < 200 && !childPrompts.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(childPrompts.length, 1);
  const child = childPrompts[0]!;
  assert.match(child, /Recursive agent depth: 1\n/);
  assert.match(child, /You are a child agent spawned by fixture chat\./);
  assert.match(child, /- You are a job of the chat fixture chat\./);
  assert.doesNotMatch(child, /This session is a chat\./);
  assert.doesNotMatch(child, /As the user-facing root agent/);
  await harness.close(context);
});

test("a comm thread's root goes without claude-rules, CLAUDE.md, the chat's long corrections block and the brief's shape rules, and a thread that showed them drops them", async () => {
  const f = fixture("comm");
  writeFileSync(join(f.cwd, "CLAUDE.md"), "# Coding guide\n\nIndent with two spaces.\n");
  const folder = join(dir, "comm", "agents", "vent");
  mkdirSync(folder, { recursive: true });
  const roots: Message[][] = [];
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "comm", "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 4 }, () => ({ messages }: { messages: Message[] }) => {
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
  };
  try {
    const { id } = await threads.create({ name: "vent comm" });
    await ask(id, "first");
    const before = getCurrentSystemPrompt(roots[0]!);
    assert.match(before, /Always name the file you changed\./, "a thread with no role gets its repo's claude-rules");
    assert.match(before, /Indent with two spaces\./, "and the CLAUDE.md beside the repo's AGENTS.md");
    assert.match(before, /\[corrections\] The owner's corrections in force/, "and the chat's corrections block");
    assert.match(before, /Two points are two calls \(c97\)/, "and the chat brief's tell_owner line with its shape rules");

    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: folder, role: "comm", room: "dm_vent", work: "w-1" });
    await ask(id, "second");
    const comm = getCurrentSystemPrompt(roots.at(-1)!);
    assert.doesNotMatch(comm, /Always name the file you changed\./);
    assert.doesNotMatch(comm, /Indent with two spaces\./);
    assert.match(comm, /Run npm test before a commit\./, "the repo's AGENTS.md stays, as Prime's loader gives it");
    assert.match(comm, /\[corrections\] The owner's corrections that bind your posts and hand-overs/, "the comm thread gets the short block of its rules");
    assert.doesNotMatch(comm, /\[corrections\] The owner's corrections in force/);
    assert.doesNotMatch(comm, /Two points are two calls \(c97\)/, "the pinned brief moves to the comm brief, which leaves shape to the role text");
    assert.match(comm, /# Additional Guidance\n\n- Do only minute-long read-only look-ups yourself, such as a file, the board, a work report/);
    assert.match(before, /# Delegating to sub-agents[\s\S]*Start a job with `rlm\.spawn\([\s\S]*Work in poteto-mode/);
    assert.doesNotMatch(before, /# Generic MCP Connections/);
    assert.doesNotMatch(comm, /# Delegating to sub-agents|# Generic MCP Connections|Start a job with|Work in poteto-mode/, "a thread that showed the chat's job guide drops it");

    // A comm root's first digest has no call contract, which the first thread's digest, sent before it had a role, holds (`formatDigest`).
    const digestOf = (messages: Message[]) => messages.filter(message => message.role === "user").map(message => textOf(message.content)).find(text => text.startsWith("[harness-digest]\n"));
    assert.match(digestOf(roots[0]!) ?? "", /\nCall contract: /);
    const fresh = await threads.create({ name: "vent comm 2" });
    await threads.docPut(fresh.id, "agent.ref", { agent: "ag_vent", dir: folder, role: "comm", room: "dm_vent", work: "w-1" });
    await ask(fresh.id, "third");
    const commDigest = digestOf(roots.at(-1)!);
    assert.match(commDigest ?? "", /^\[harness-digest\]\n/);
    assert.doesNotMatch(commDigest!, /Call contract: |recent refinements: /);
  } finally {
    await threads.shutdown();
  }
});

test("pi-host's threads run with it: the thread file is the conversation log, and the digest before the owner's words is ranked by them", async () => {
  const f = fixture("threads");
  // A second memory that only a question about deploys ranks first: the digest shows six entries a kind, so add enough to cut.
  const state = JSON.parse(readFileSync(join(f.agentDir, "harness", "harness_state.json"), "utf8"));
  for (let i = 0; i < 8; i++) state.entries.memory[`a_filler_${i}`] = { ...state.entries.memory.fixture_memory, id: `a_filler_${i}`, title: `Filler ${i}`, content: "Nothing to see.", path: `memories/a-${i}.md` };
  state.entries.memory.zz_deploys = { ...state.entries.memory.fixture_memory, id: "zz_deploys", title: "Deploys", content: "Staging deploys run from the staging branch.", path: "memories/zz.md" };
  writeFileSync(join(f.agentDir, "harness", "harness_state.json"), JSON.stringify(state));
  let prompt = "";
  let sent: Message[] = [];
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "threads-durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses([({ messages }) => { prompt = getCurrentSystemPrompt(messages); sent = messages; return fauxAssistantMessage("ok"); }]);
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL,
    defaultThinkingLevel: "off",
    defaultCwd: f.cwd,
    prompt: { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir },
  });
  try {
    const thread = await threads.create({ name: "deploy chat" });
    const { submission } = await threads.submit(thread.id, { text: "how do staging deploys run?" });
    assert.equal((await threads.wait(thread.id, submission)).status, "done");
    assert.match(prompt, new RegExp(`\nConversation log: ${threads.fileOf(thread.id)}(\n|$)`));
    assert.doesNotMatch(prompt, /\[harness-digest\]/);
    const users = sent.filter(message => message.role === "user").map(message => textOf(message.content));
    assert.equal(users.length, 2);
    assert.match(users[0]!, /^\[harness-digest\]\n/);
    assert.match(users[0]!, /- \[global:zz_deploys\] Deploys/);
    assert.match(users[0]!, /entries ranked by relevance to the current task/);
    assert.equal(users[1], "how do staging deploys run?");
  } finally {
    await threads.shutdown();
  }
});

test("a thread moved to a new cwd runs its next request there: its tools, its Working directory line and that folder's AGENTS.md chain", async () => {
  const f = fixture("move");
  const home = join(dir, "move", "home-folder");
  mkdirSync(home);
  // A checkout like sieun-pi: an AGENTS.md and no .claude rules or repo skills.
  const project = join(dir, "move", "project");
  mkdirSync(project);
  writeFileSync(join(project, "AGENTS.md"), "# Project rules\n\nCommit only your own files.\n");
  let prompt = "";
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(dir, "move-durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 8 }, () => ({ messages }: { messages: Message[] }) => {
        prompt = getCurrentSystemPrompt(messages);
        const last = textOf([...messages].reverse().find(m => m.role === "user")?.content ?? "");
        if (last === "where are you?" && messages.at(-1)?.role !== "toolResult") return fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], { stopReason: "toolUse" });
        return fauxAssistantMessage("ok");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL,
    defaultThinkingLevel: "off",
    defaultCwd: home,
    prompt: { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir },
  });
  const ask = async (id: string, text: string) => {
    const { submission } = await threads.submit(id, { text });
    assert.equal((await threads.wait(id, submission)).status, "done");
  };
  const all = async (id: string) => (await threads.entries(id, { after: 0, limit: 500 })).entries;
  try {
    const thread = await threads.create({ name: "factory" });
    await ask(thread.id, "first");
    assert.match(prompt, new RegExp(`Working directory: ${home}\n`));
    assert.doesNotMatch(prompt, /Commit only your own files\./);
    const before = systemEntries(await all(thread.id))[0]!;

    await assert.rejects(threads.set(thread.id, { cwd: "relative/repo" }), /absolute path/);
    await assert.rejects(threads.set(thread.id, { cwd: join(project, "missing") }), /not a folder/);
    const moved = await threads.set(thread.id, { cwd: project });
    assert.equal(moved.cwd, project);
    assert.equal(threads.info(thread.id).cwd, project);

    await ask(thread.id, "where are you?");
    let entries = await all(thread.id);
    let systems = systemEntries(entries);
    assert.equal(systems.length, 2, "one patch entry, so the cached prefix up to the changed sections stays");
    // The thread section holds Prime's "Working directory:" line, so it changes with the context section and nothing else does.
    assert.deepEqual(Object.keys(systems[1]!).sort(), ["context", "thread"]);
    assert.equal(systems[1]!.thread, before.thread!.replace(`Working directory: ${home}\n`, `Working directory: ${project}\n`));
    assert.equal(systems[1]!.context, `${before.context}## ${join(project, "AGENTS.md")}\n\n# Project rules\n\nCommit only your own files.\n\n\n`);
    const pwd = entries.map(entry => entry.model?.[0]).find(message => message?.role === "toolResult");
    assert.equal(textOf(pwd!.content).trim(), project, "the bash tool runs in the new cwd");

    // A folder with .claude rules has a rules section, which this context began without. It arrives in the update section after its place,
    // so the order holds and pi-durable sends one patch, not every section again.
    await threads.set(thread.id, { cwd: f.cwd });
    await ask(thread.id, "third");
    entries = await all(thread.id);
    systems = systemEntries(entries);
    assert.match(prompt, /Run npm test before a commit\./);
    assert.match(prompt, /Always name the file you changed\./);
    assert.equal(systems.length, 3, "one more patch entry");
    assert.deepEqual(Object.keys(systems[2]!).sort(), ["context", "rules-new", "thread"]);
    assert.match(systems[2]!["rules-new"]!, /^\[rules update\] This part, the project rules, was added to your prompt after it was sent\.\n\n[\s\S]*Always name the file you changed\./);
  } finally {
    await threads.shutdown();
  }
});

test("conversationPromptInput builds a work root, a comm root and a job of an agent the way a request does, and a root's digest only when asked", () => {
  const agentFolder = join(dir, "agent-input");
  mkdirSync(agentFolder, { recursive: true });
  writeFileSync(join(agentFolder, "brief.md"), "Keep the server running.\n");
  const thread = { id: "t1", file: join(dir, "t1.sqlite"), name: "keeper" };
  const options = { agentDir: join(dir, "agent-input-dir") };
  const roleText = workInstructions({ agent: "ag_keeper", dir: agentFolder }, PLATFORM);
  const work = conversationPromptInput(options, { conversationId: 1, cwd: dir, thread, agent: { agent: "ag_keeper", dir: agentFolder, role: "work" }, roleText });
  assert.equal(work.depth, 0);
  assert.equal(work.agent, "keeper");
  assert.equal(work.agentBrief?.content, "Keep the server running.\n");
  assert.equal(work.harnessDir, join(agentFolder, "harness"));
  assert.equal(work.comm, undefined);
  assert.equal(work.work, true);
  const workRef = { agent: "ag_keeper", dir: agentFolder, role: "work" as const };
  assert.deepEqual(work.cites, ["Keep the server running.\n", roleText], "its block also hides the ids its brief and role text cite, the role text as the root holds it");
  assert.equal(work.keepBase, undefined);
  const running = { conversationId: ROOT_CONVERSATION_ID, cwd: dir, thread, agent: workRef, shown: { preamble: "As the user-facing root agent, when work follows a plan, ..." } };
  assert.equal(conversationPromptInput(options, running).keepBase, true, "a context that shows the paragraph keeps it");
  assert.equal(conversationPromptInput(options, { ...running, moves: true }).keepBase, undefined, "until it moves");
  assert.ok(work.skip?.has("harness"), "a root sends its digest as a message");
  assert.ok(!conversationPromptInput(options, { conversationId: 1, cwd: dir, thread, rootDigest: true }).skip?.has("harness"));
  const comm = conversationPromptInput(options, { conversationId: 1, cwd: dir, thread, agent: { agent: "ag_keeper", dir: agentFolder, role: "comm", room: "dm_keeper", work: "w1" } });
  assert.equal(comm.comm, true);
  assert.deepEqual(comm.brief, COMM_BRIEF);
  const job = conversationPromptInput(options, { conversationId: 4, cwd: dir, thread, agent: { agent: "ag_keeper", dir: agentFolder, role: "work" }, shown: { corrections: "kept" } });
  assert.equal(job.depth, 1);
  assert.equal(job.session, "t1-4");
  assert.equal(job.parentName, "keeper");
  assert.ok(job.skip?.has("corrections") && !job.skip.has("harness"), "a job keeps its pinned corrections and builds its digest");
});
