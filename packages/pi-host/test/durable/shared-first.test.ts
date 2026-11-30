/**
 * A new context sends what every thread of its kind on the box gets, then what every thread at its home gets, each before a cache
 * breakpoint, and after them the agent's brief, the lines that name the thread and the corrections lines a job's task picked
 * (`prime-prompt.ts` ownLast, `cache-shape.ts` BOX_SECTIONS and HOME_SECTIONS). So a new thread reads the two shared blocks from another
 * thread's cache. A context that began with the lines inside the base prompt keeps its sections and its request as they were.
 *
 * Prime's base prompt holds "Conversation log: <thread file>" at about character 2,300. Of 832 duty and check-in jobs in the 14 days to
 * 11-29, each its own thread file, 0 read more than the tools block from the cache at their first request
 * (~/work/p467-prompt-slop/duty-job/NOTES.md, board step p467).
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, getSystemMessageText, type Message, type Provider, type Tool } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { Harness, ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { BOX_SECTIONS, BRIEF_SECTION, HOME_SECTIONS, PER_CONVERSATION_SECTIONS, stableFirst, THREAD_SECTION, withCacheShape } from "../../src/durable/cache-shape.ts";
import { conversationPromptInput, OWN_SECTIONS, primePromptParts, TASK_CORRECTIONS_LEAD, TASK_CORRECTIONS_SECTION, type PrimePromptInput } from "../../src/durable/prime-prompt.ts";
import { threadRegistry } from "../../src/durable/registry.ts";
import { MODEL } from "./crash-scenario.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-shared-first-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// Prime's loader also reads ~/.agents/skills; an empty home keeps this box's own skills out of the fixture's prompt.
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

/** A copy of the fixture agent dir, two repo homes with their own AGENTS.md and rule, and an empty bundled skills folder. */
function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const home = (folder: string, rule: string): string => {
    const cwd = join(root, folder);
    mkdirSync(join(cwd, ".claude", "rules"), { recursive: true });
    mkdirSync(join(cwd, ".git"));
    writeFileSync(join(cwd, "AGENTS.md"), `# Repo rules\n\n${rule}\n`);
    writeFileSync(join(cwd, ".claude", "rules", "always.md"), "Always name the file you changed.\n");
    return cwd;
  };
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  return { agentDir, cwd: home("repo", "Run npm test before a commit."), otherHome: home("other-repo", "Run cargo test before a commit."), bundled, ledgerDir: join(agentDir, "browser-chat") };
}
/** A task `jobLedgerPrompt` picks the c157 line for, from job-brief-lines.test.ts. */
const COST_TASK = "Owner's words: \"can you give a cost estimate if we ran it now with some model like deepseek flash, Jev, gpt luna.\" (B) per-profile " +
  "cost measured, not guessed: record input text tokens, image tokens, output tokens, latency and failures per model. (C) price: per-model prices, " +
  "batch or cache discounts, then the total to classify the 1k+ creators (65.6M) and all read accounts (179M).";

const briefOf = (agent: string) => ({ path: `/agents/${agent}/brief.md`, content: `# ${agent}\n\nKeep ${agent}'s service running.\n` });
const texts = (parts: { key: string; text: string }[]) => new Map(parts.map(part => [part.key, part.text]));
const sorted = (text: string) => text.split("\n").sort();

test("the builder cuts the thread's lines and the agent's brief out of Prime's parts, keeps every line, and leaves each other part the same for two threads of two agents", async () => {
  const f = fixture("builder");
  const base = { agentDir: f.agentDir, cwd: f.cwd, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, depth: 0 };
  const prime = await primePromptParts({ ...base, messagesPath: "/threads/one.sqlite", agentBrief: briefOf("keeper") });
  const one = await primePromptParts({ ...base, messagesPath: "/threads/one.sqlite", agentBrief: briefOf("keeper"), ownLast: true });
  const two = await primePromptParts({ ...base, messagesPath: "/threads/two.sqlite", agentBrief: briefOf("porter"), ownLast: true });
  assert.deepEqual(one.map(part => part.key), [...prime.map(part => part.key), BRIEF_SECTION, THREAD_SECTION], "the own parts follow every other part");
  const [was, a, b] = [texts(prime), texts(one), texts(two)];

  assert.equal(a.get(THREAD_SECTION), `Working directory: ${f.cwd}\nConversation log: /threads/one.sqlite`);
  assert.equal(b.get(THREAD_SECTION), `Working directory: ${f.cwd}\nConversation log: /threads/two.sqlite`);
  assert.ok(was.get("preamble")!.includes(`\nWorking directory: ${f.cwd}\nConversation log: /threads/one.sqlite\n`), "Prime's layout holds the lines inside the base prompt");
  assert.ok(!a.get("preamble")!.includes("/threads/one.sqlite") && !a.get("preamble")!.includes(f.cwd));
  assert.deepEqual(sorted(`${a.get("preamble")}\n${a.get(THREAD_SECTION)}`), sorted(was.get("preamble")!), "the base prompt keeps every line");

  assert.ok(a.get(BRIEF_SECTION)!.startsWith("## /agents/keeper/brief.md\n\n# keeper\n\nKeep keeper's service running."), a.get(BRIEF_SECTION));
  assert.equal(a.get("context")! + a.get(BRIEF_SECTION)!, was.get("context"), "Project Context and the brief are the text Prime's builder wrote, cut in two");
  assert.ok(a.get("context")!.includes("Run npm test before a commit."), "the AGENTS.md files stay in Project Context");

  for (const key of a.keys()) {
    if (key === THREAD_SECTION || key === BRIEF_SECTION) continue;
    assert.equal(a.get(key), b.get(key), `${key} reads the same for both threads`);
    if (key !== "preamble" && key !== "context") assert.equal(a.get(key), was.get(key), `${key} is as Prime's layout has it`);
  }

  // A thread at another home: the base prompt is still the same text, since the working directory line left it too.
  const away = texts(await primePromptParts({ ...base, cwd: f.otherHome, messagesPath: "/threads/three.sqlite", agentBrief: briefOf("porter"), ownLast: true }));
  for (const key of BOX_SECTIONS) assert.equal(away.get(key), a.get(key), `${key} reads the same at another home`);
  assert.notEqual(away.get("context"), a.get("context"));

  // A job: the line that names the thread that started it leaves the base prompt too, and the corrections lines its task picked leave the block.
  const job = { ...base, depth: 1, session: "t-4", skip: new Set(["harness"] as const) };
  const jobWas = texts(await primePromptParts({ ...job, task: COST_TASK, messagesPath: "/threads/one.sqlite", parentName: "keeper", agentBrief: briefOf("keeper") }));
  const jobA = texts(await primePromptParts({ ...job, task: COST_TASK, messagesPath: "/threads/one.sqlite", parentName: "keeper", agentBrief: briefOf("keeper"), ownLast: true }));
  const jobB = texts(await primePromptParts({ ...job, task: "fix the build", messagesPath: "/threads/two.sqlite", parentName: "Area review duty 261130-040541", agentBrief: briefOf("porter"), ownLast: true }));
  assert.match(jobA.get(THREAD_SECTION)!, /^Working directory: [^\n]+\nConversation log: \/threads\/one\.sqlite\nYou are a child agent spawned by keeper\. [^\n]+$/);
  assert.equal(jobA.get("preamble"), jobB.get("preamble"));
  assert.deepEqual(sorted(`${jobA.get("preamble")}\n${jobA.get(THREAD_SECTION)}`), sorted(jobWas.get("preamble")!));
  assert.match(jobWas.get("corrections")!, /\n- c157 [^\n]+$/, "Prime's layout ends the block with the line the task picked");
  assert.equal(jobA.get("corrections"), jobB.get("corrections"), "the block is the same for a cost task and a build task");
  assert.equal(`${jobA.get("corrections")}\n${jobA.get(TASK_CORRECTIONS_SECTION)!.slice(TASK_CORRECTIONS_LEAD.length + 1)}`, jobWas.get("corrections"), "the block and the picked lines are the lines Prime's layout has");
  assert.ok(jobA.get(TASK_CORRECTIONS_SECTION)!.startsWith(`${TASK_CORRECTIONS_LEAD}\n- c157 `));
  assert.equal(jobB.get(TASK_CORRECTIONS_SECTION), "", "a task that picks no line holds the section's place, empty");
  assert.deepEqual([...jobA.keys()].slice(-OWN_SECTIONS.length), [...OWN_SECTIONS]);

  // A thread with no agent has no brief: the section is there, empty, and Project Context is whole. A root has no picked lines.
  const bare = texts(await primePromptParts({ ...base, messagesPath: "/threads/one.sqlite", ownLast: true }));
  assert.equal(bare.get(BRIEF_SECTION), "");
  assert.equal(bare.get("context"), a.get("context"));
  assert.ok(!bare.has(TASK_CORRECTIONS_SECTION));
});

const tool = (name: string): Tool => ({ name, description: name, parameters: { type: "object", properties: {} } } as unknown as Tool);
type TextBlock = { text: string; cache_control?: unknown };
type Body = { tools: { name: string; cache_control?: unknown }[]; system: TextBlock[]; messages: unknown[] };

/** The body pi-ai's Anthropic provider sends for `messages`, caught by a fetch that answers 400, as cache-shape.test.ts reads it. */
async function wire(provider: Provider, messages: Message[], apiKey: string): Promise<Body> {
  const model = provider.getModels().find(m => {
    const compat = m.compat as { supportsMidConvoSystemMessages?: boolean; supportsMidConvoToolChanges?: boolean } | undefined;
    return compat?.supportsMidConvoSystemMessages && compat.supportsMidConvoToolChanges;
  });
  assert.ok(model, "pi-ai lists a model that takes system updates mid-conversation");
  let body: unknown;
  const fetch = async (_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "test" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  await provider.stream(model, { messages } as never, { apiKey, fetch, cacheRetention: "long", maxRetries: 0 } as never).result();
  return body as Body;
}

type Sections = Record<string, string>;
/** A context's first system message as pi-durable stores it: prime-prompt's parts in their order, then `working`, then `instructions`. */
async function start(input: PrimePromptInput, agent: string, tools: Tool[]): Promise<Message & { sections: Sections }> {
  const parts = await primePromptParts(input);
  const sections = Object.fromEntries([
    ...parts.map(part => [part.key, part.text]),
    ["working", `# Working memory\n\nAgent ${agent}'s working memory.`],
    ...(input.depth === 0 ? [["instructions", `You are ${agent}'s work thread.`]] : []),
  ]);
  return { role: "system", content: "", sections, toolsAdded: tools, timestamp: 0 } as never;
}
/** The request's tools and its system blocks through block `count` of those with a breakpoint: what Anthropic caches there for the next thread. */
function prefix(body: Body, count: number) {
  const marked = body.system.flatMap((block, at) => (block.cache_control ? [at] : []));
  assert.ok(marked.length >= count, `${marked.length} system blocks with a breakpoint`);
  return { tools: body.tools, system: body.system.slice(0, marked[count - 1]! + 1) };
}
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1_800_000_000_000 });
const joined = (sections: Sections, keys: readonly string[]) => keys.map(key => sections[key]).filter(Boolean).join("\n\n");

test("on the wire, two threads of two agents send the same tools and system blocks through the home breakpoint, and through the box breakpoint from two homes, roots and jobs", async () => {
  const f = fixture("wire");
  const inner = anthropicProvider();
  const base = { agentDir: f.agentDir, cwd: f.cwd, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, ownLast: true };
  const rootTools = [tool("ipython"), tool("search_history")];
  const jobTools = [tool("ipython"), tool("job_reply")];
  const root = { ...base, depth: 0, skip: new Set(["harness"] as const) };
  const job = { ...base, depth: 1 };
  const cases = {
    root: [
      await start({ ...root, messagesPath: "/threads/one.sqlite", agentBrief: briefOf("keeper") }, "keeper", rootTools),
      await start({ ...root, messagesPath: "/threads/two.sqlite", agentBrief: briefOf("porter") }, "porter", rootTools),
      await start({ ...root, cwd: f.otherHome, messagesPath: "/threads/three.sqlite", agentBrief: briefOf("porter") }, "porter", rootTools),
    ],
    job: [
      await start({ ...job, messagesPath: "/threads/one.sqlite", parentName: "keeper", session: "one-4", task: COST_TASK, query: COST_TASK, agentBrief: briefOf("keeper") }, "keeper", jobTools),
      await start({ ...job, messagesPath: "/threads/two.sqlite", parentName: "Area review duty 261130-040541", session: "two-9", task: "write the wiki page", query: "write the wiki page", agentBrief: briefOf("porter") }, "porter", jobTools),
      await start({ ...job, cwd: f.otherHome, messagesPath: "/threads/three.sqlite", parentName: "porter", session: "three-2", task: "fix the build", query: "fix the build", agentBrief: briefOf("porter") }, "porter", jobTools),
    ],
  };
  for (const [kind, starts] of Object.entries(cases)) {
    for (const apiKey of ["sk-ant-api-test", "sk-ant-oat01-test"]) {
      const bodies: Body[] = [];
      for (const lead of starts) bodies.push(await wire(withCacheShape(inner, () => 1_800_000_000_000), [lead, user("go")], apiKey));
      const [first, second, away] = bodies as [Body, Body, Body];
      assert.equal(JSON.stringify(prefix(second, 2)), JSON.stringify(prefix(first, 2)), `${kind}, ${apiKey}: a second thread at the home sends the first's bytes through the home breakpoint`);
      assert.equal(JSON.stringify(prefix(away, 1)), JSON.stringify(prefix(first, 1)), `${kind}, ${apiKey}: a thread at another home sends the first's bytes through the box breakpoint`);
      assert.notEqual(JSON.stringify(prefix(away, 2)), JSON.stringify(prefix(first, 2)));

      const sections = starts[0]!.sections;
      const [box, home, own] = first.system.filter(block => block.cache_control).map(block => block.text);
      assert.equal(first.system.at(-1)!.text, own, `${kind}: the system prompt ends with the thread's own block`);
      // What every thread of the kind on the box gets, then what every thread at the home gets, each in the order named.
      const jobOwn = kind === "job" ? ["guidance"] : [];
      assert.equal(box, joined(sections, BOX_SECTIONS.filter(key => !jobOwn.includes(key))), `${kind}: the box block`);
      assert.equal(home, joined(sections, HOME_SECTIONS), `${kind}: the home block`);
      assert.ok(home!.includes("Run npm test before a commit.") && home!.includes(sections.corrections!), `${kind}: the home block holds the repo's AGENTS.md and the corrections block`);
      // The agent's sections, the thread's lines and a job's own sections follow, the agent's first.
      const order = [BRIEF_SECTION, ...(kind === "root" ? ["instructions"] : []), "working", THREAD_SECTION, ...(kind === "job" ? ["guidance", "harness", TASK_CORRECTIONS_SECTION] : [])];
      assert.equal(own, joined(sections, order), `${kind}: the own block holds ${order.join(", ")} in that order`);
      const shared = `${box}\n\n${home}`;
      assert.ok(own!.includes("Conversation log: /threads/one.sqlite") && !shared.includes("/threads/"), `${kind}: the thread's file is named after the breakpoints only`);
      assert.ok(own!.includes("Keep keeper's service running.") && !shared.includes("keeper"), `${kind}: so is the agent`);
      if (kind === "job") assert.ok(own!.includes(`${TASK_CORRECTIONS_LEAD}\n- c157 `) && !shared.includes("- c157 "), "a job's picked corrections line is after the breakpoints only");
      const prompt = first.system.filter(block => !block.text.startsWith("You are Claude Code")).map(block => block.text).join("\n\n");
      assert.equal(prompt.length, getSystemMessageText(starts[0] as never).length, `${kind}: the request sends every section once`);
      // Four breakpoints, Anthropic's limit: the box block, which caches the tools before it, the home block, the own block and the last message.
      assert.ok(first.tools.length > 0 && first.tools.every(entry => !entry.cache_control), `${kind}: no breakpoint on the tools`);
      assert.equal(first.system.filter(block => block.cache_control).length, 3);
      assert.equal(JSON.stringify(first).split('"cache_control"').length - 1, 4, `${kind}, ${apiKey}: four breakpoints`);
    }
  }
});

test("a context that holds the thread's line inside its base prompt sends the request it sent before: every section but guidance, harness and working, then those three", async () => {
  const f = fixture("before");
  const inner = anthropicProvider();
  const input = { agentDir: f.agentDir, cwd: f.cwd, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, depth: 1, messagesPath: "/threads/one.sqlite", parentName: "keeper", session: "one-4", task: COST_TASK, agentBrief: briefOf("keeper") };
  const lead = await start(input, "keeper", [tool("ipython"), tool("job_reply")]);
  const sections = lead.sections;
  assert.ok(!(THREAD_SECTION in sections) && !(TASK_CORRECTIONS_SECTION in sections) && sections.preamble!.includes("Conversation log: /threads/one.sqlite"));
  const keys = Object.keys(sections).filter(key => sections[key]);
  const stable = joined(sections, keys.filter(key => !PER_CONVERSATION_SECTIONS.has(key)));
  const own = joined(sections, keys.filter(key => PER_CONVERSATION_SECTIONS.has(key)));
  assert.deepEqual(keys.filter(key => PER_CONVERSATION_SECTIONS.has(key)), ["guidance", "harness", "working"]);
  for (const apiKey of ["sk-ant-api-test", "sk-ant-oat01-test"]) {
    const body = await wire(withCacheShape(inner, () => 1_800_000_000_000), [lead, user("go")], apiKey);
    assert.deepEqual(body.system.filter(block => !block.text.startsWith("You are Claude Code")).map(block => block.text), [stable, own]);
    assert.deepEqual(body.system.filter(block => block.cache_control).map(block => block.text), [stable, own]);
    assert.ok(body.tools.some(entry => entry.cache_control), "the tools keep their breakpoint");
  }
  assert.ok(stable.includes(sections.corrections!) && sections.corrections!.includes("- c157 ") && stable.includes("Keep keeper's service running."), "the corrections block with its picked line and the brief stay before the breakpoint, where the cache holds them");
  assert.deepEqual(stableFirst([lead]), { messages: [{ ...lead, sections: Object.fromEntries([...keys.filter(key => !PER_CONVERSATION_SECTIONS.has(key)), "guidance", "harness", "working"].map(key => [key, sections[key]])) }], stable });
});

test("a root that reads a job's corrections block keeps its brief lines after the breakpoints, as a job inside a thread does", () => {
  const sections = (extra: Record<string, string>) => ({ preamble: "P", guidance: "G: scratch under ~/scratch/t-1/", context: "C", corrections: "K", writing: "W", [BRIEF_SECTION]: "B", [THREAD_SECTION]: "T", ...extra });
  const lead = (extra: Record<string, string>): Message => ({ role: "system", content: "", sections: sections(extra), timestamp: 0 } as never);
  // A chat's root: its brief is the same text for every root on the box.
  assert.deepEqual(stableFirst([lead({})]), { messages: [{ ...lead({}), sections: { preamble: "P", guidance: "G: scratch under ~/scratch/t-1/", writing: "W", context: "C", corrections: "K", [BRIEF_SECTION]: "B", [THREAD_SECTION]: "T" } }], stable: "P\n\nG: scratch under ~/scratch/t-1/\n\nW\n\nC\n\nK", box: "P\n\nG: scratch under ~/scratch/t-1/\n\nW" });
  // A conversation that holds the picked-lines section, empty or not, reads a job's block and a job's brief lines.
  for (const picked of ["", "[corrections] picked\n- c157 line"]) {
    const shaped = stableFirst([lead({ [TASK_CORRECTIONS_SECTION]: picked })]);
    assert.equal(shaped.box, "P\n\nW");
    assert.equal(shaped.stable, "P\n\nW\n\nC\n\nK");
    assert.deepEqual(Object.keys((shaped.messages[0] as { sections: object }).sections), ["preamble", "writing", "context", "corrections", BRIEF_SECTION, THREAD_SECTION, "guidance", TASK_CORRECTIONS_SECTION]);
  }
});

const systemsOf = (entries: readonly EntryRecord[]) =>
  entries.filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Record<string, string | null> }).sections ?? {});

/** A thread on `file` whose model records each request's leading system message, and `ask`, which runs one turn and returns the stored system entries' sections. */
async function thread(f: ReturnType<typeof fixture>, file: string) {
  const firsts: string[] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 12 }, () => ({ messages }: { messages: Message[] }) => {
    firsts.push(JSON.stringify((messages[0] as { sections?: unknown }).sections));
    return fauxAssistantMessage("ok");
  }));
  models.setProvider(faux.provider);
  const registry = threadRegistry({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, thread: { id: "t", file, name: () => "fixture chat", cwd: f.cwd } });
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: f.cwd } });
  const ask = async (text: string) => {
    const settled = await (await root.submit({ type: "input", content: text }, context)).wait(context);
    assert.equal(settled.status, "done");
    return systemsOf((await root.entries({ order: "ascending" }, 1000, undefined, context)).items);
  };
  return { harness, firsts, ask };
}

test("through pi-durable, a new context stores the thread's lines as their own section, and its next request writes no system entry", async () => {
  const f = fixture("durable-new");
  const file = join(dir, "durable-new.sqlite");
  const { harness, firsts, ask } = await thread(f, file);
  let systems = await ask("first");
  assert.equal(systems.length, 1);
  const keys = Object.keys(systems[0]!);
  assert.deepEqual(keys.slice(keys.indexOf(BRIEF_SECTION)), [BRIEF_SECTION, `${BRIEF_SECTION}-new`, THREAD_SECTION], "they follow the extension's other sections; this thread has no agent, so no working memory or role text");
  assert.ok(keys.indexOf(BRIEF_SECTION) > keys.indexOf("writing"));
  assert.equal(systems[0]![THREAD_SECTION], `Working directory: ${f.cwd}\nConversation log: ${file}`);
  assert.equal(systems[0]![BRIEF_SECTION], "", "a thread with no agent holds the brief's place, empty");
  assert.ok(!systems[0]!.preamble!.includes(file) && !systems[0]!.preamble!.includes(f.cwd));
  systems = await ask("second");
  assert.equal(systems.length, 1);
  assert.equal(firsts[1], firsts[0]);
  await harness.close(context);
});

test("through pi-durable, a context that began with Prime's layout gets no system entry and the same first system message at its next requests, and its next compaction lays it out shared first", async () => {
  const f = fixture("durable-before");
  const file = join(dir, "durable-before.sqlite");
  const { harness, firsts, ask } = await thread(f, file);
  // The context's first system entry as a pi-host from before this layout wrote it: Prime's parts, with the lines inside the base prompt.
  const before = await primePromptParts({ agentDir: f.agentDir, cwd: f.cwd, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, depth: 0, messagesPath: file, parentName: "fixture chat", session: "t-1", skip: new Set(["harness"] as const) });
  const sections = Object.fromEntries(before.map(part => [part.key, part.text]));
  assert.ok(sections.preamble!.includes(`\nWorking directory: ${f.cwd}\nConversation log: ${file}\n`) && !(THREAD_SECTION in sections));
  await harness.commit(async tx => {
    await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.system", model: [{ role: "system", content: "", sections, timestamp: Date.now() }] } as never);
  }, context);

  let systems = await ask("first");
  const added = systems.slice(1).map(entry => Object.fromEntries(Object.entries(entry).map(([key, text]) => [key, text === null ? null : `${text.length} characters`])));
  assert.deepEqual(added, [{}], "the request writes the tools, which the entry above left out, and no section: each is the text the context holds, in its order");
  assert.equal(firsts[0], JSON.stringify(sections), "its first system message is byte for byte the stored one");
  systems = await ask("second");
  assert.equal(systems.length, 2, "and its next request writes no system entry");
  assert.equal(firsts[1], firsts[0]);

  await harness.commit(async tx => {
    await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: Date.now() }] } as never);
  }, context);
  systems = await ask("third");
  const baseline = systems.at(-1)!;
  assert.equal(baseline[THREAD_SECTION], `Working directory: ${f.cwd}\nConversation log: ${file}`);
  assert.ok(!baseline.preamble!.includes(file));
  for (const key of ["delegation", "guidance", "skills", "rules", "corrections", "writing"]) assert.equal(baseline[key], sections[key], `${key} is the text it was`);
  await harness.close(context);
});

test("conversationPromptInput keeps Prime's layout only for a context whose base prompt names the thread's file", () => {
  const thread = { id: "t1", file: join(dir, "t1.sqlite"), name: "keeper" };
  const options = { agentDir: join(dir, "agent-input-dir") };
  const at = { conversationId: ROOT_CONVERSATION_ID, cwd: dir, thread };
  assert.equal(conversationPromptInput(options, at).ownLast, true, "a new context");
  assert.equal(conversationPromptInput(options, { ...at, shown: { preamble: `Working directory: ${dir}\nConversation log: ${thread.file}\nRecursive agent depth: 0` } }).ownLast, false, "a context from before");
  assert.equal(conversationPromptInput(options, { ...at, shown: { preamble: `Working directory: ${dir}\nRecursive agent depth: 0`, [THREAD_SECTION]: `Conversation log: ${thread.file}` } }).ownLast, true, "a context laid out shared first");
  assert.equal(conversationPromptInput(options, { ...at, shown: { context: "an update a compaction kept" } }).ownLast, true, "a context that starts after a compaction");
});
