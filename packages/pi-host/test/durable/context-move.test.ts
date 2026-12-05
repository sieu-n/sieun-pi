/**
 * A context that began before the update sections and the shared-first layout moves to both at its first cold request, and at no warm
 * one (`prime-prompt.ts` moves, `cache-shape.ts` coldAt, board step p467).
 *
 * Until then it gets each changed file as the whole section again: in the 1.2 hours after the install of 10:51Z on 11-30 such contexts
 * got 990,004 resent tokens per hour in jobs and 398,979 in work threads (~/work/p467-prompt-slop/live/measure.json). A cold request
 * writes its whole prefix to the cache anyway, so the sections in the new order add no write there.
 *
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/context-move.test.ts
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, type Message, type Provider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { COLD_MS, coldAt, foldPoint, THREAD_SECTION, withCacheShape } from "../../src/durable/cache-shape.ts";
import { conversationPromptInput, NEW_CORRECTIONS_SECTION, primePromptParts, TASK_CORRECTIONS_SECTION } from "../../src/durable/prime-prompt.ts";
import { holdsUpdates, UPDATED_SECTIONS, updateSection } from "../../src/durable/section-updates.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-context-move-"));
after(() => rmSync(dir, { recursive: true, force: true }));
// Prime's loader also reads ~/.agents/skills; an empty home keeps this box's own skills out of the fixture's prompt.
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

const MIN = 60_000;
const RULES = Array.from({ length: 12 }, (_, index) => `${index + 1}. Fixture rule ${index + 1} says to keep step ${index + 1} of the release list as the list has it.`);
const repoRules = (rules: readonly string[]): string => `# Repo rules\n\n${rules.join("\n")}\n`;

function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".claude", "rules"), { recursive: true });
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(cwd, "AGENTS.md"), repoRules(RULES));
  writeFileSync(join(cwd, ".claude", "rules", "always.md"), "Always name the file you changed.\n");
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  const folder = join(root, "agents", "vent");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "working-memory.md"), "# Working on\n\n- The relay page.\n");
  writeFileSync(join(folder, "brief.md"), "# vent\n\nKeep the relay page up.\n");
  return { root, agentDir, cwd, bundled, folder, ledgerDir: join(agentDir, "browser-chat"), alpha: join(agentDir, "skills", "alpha", "SKILL.md") };
}
const describe = (file: string, description: string): void => writeFileSync(file, readFileSync(file, "utf8").replace(/^description: .*$/m, `description: ${description}`));

type Sections = Record<string, string | null>;
type SystemMessage = Extract<Message, { role: "system" }>;
const systemsOf = (entries: readonly EntryRecord[]): SystemMessage[] => entries.filter(entry => entry.kind === "pi.system").map(entry => entry.model![0] as SystemMessage);
const sectionsOf = (message: SystemMessage): Sections => (message.sections ?? {}) as Sections;
const lines = (prompt: string): string[] => prompt.split("\n").filter(line => line.trim()).sort();

/** A work thread of agent vent whose clock the test sets: the move reads it, and each answer carries it as its timestamp. */
function threadsOn(f: ReturnType<typeof fixture>) {
  const time = { now: Date.parse("2026-12-01T00:00:00Z") };
  const requests: { messages: Message[]; at: number }[] = [];
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(f.root, "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 30 }, () => ({ messages }: { messages: Message[] }) => {
        requests.push({ messages, at: time.now });
        return fauxAssistantMessage("ok", { timestamp: time.now });
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL,
    defaultThinkingLevel: "off",
    defaultCwd: f.cwd,
    prompt: { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, now: () => time.now },
  });
  const ask = async (id: string, text: string): Promise<SystemMessage[]> => {
    const { submission } = await threads.submit(id, { text });
    assert.equal((await threads.wait(id, submission)).status, "done");
    return systemsOf((await threads.entries(id, { after: 0, limit: 500 })).entries);
  };
  const append = async (id: string, draft: unknown): Promise<void> => {
    const open = await threads.thread(id);
    await open.harness.commit(async tx => { await tx.appendEntry(ROOT_CONVERSATION_ID, draft as never); }, BACKGROUND_CONTEXT);
  };
  /**
   * Starts the context a pi-host from before both layouts wrote for the thread: a compaction, then a first system entry with Prime's
   * parts in Prime's order, the lines that name the thread inside the base prompt, the brief inside Project Context and no update
   * section. `first` is the thread's first system message under the current code, which gives the tools and the other extensions'
   * sections. The pinned sections get a line of their own, which shows later that the context keeps the text it holds.
   */
  const startOld = async (id: string, first: SystemMessage, options: { newCorrections: boolean }): Promise<Record<string, string>> => {
    const input = conversationPromptInput({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir },
      { conversationId: ROOT_CONVERSATION_ID, cwd: f.cwd, agent: { agent: "ag_vent", dir: f.folder, role: "work" }, thread: { id, file: threads.fileOf(id), name: "vent" } });
    const prime = Object.fromEntries((await primePromptParts({ ...input, ownLast: false })).map(part => [part.key, part.text]));
    const others = Object.entries(sectionsOf(first)).filter(([key]) => !(key in prime) && key !== THREAD_SECTION && !key.endsWith("-new") && key !== "agent-brief");
    const old: Record<string, string> = {};
    for (const [key, text] of [...Object.entries(prime), ...others] as [string, string][]) {
      old[key] = key === "guidance" || key === "corrections" ? `${text}\n- A line only this context's ${key} holds.` : text;
      if (key === "corrections" && options.newCorrections) old[NEW_CORRECTIONS_SECTION] = "";
    }
    await append(id, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: time.now }] });
    await append(id, { kind: "pi.system", model: [{ ...first, sections: old, timestamp: time.now }] });
    return old;
  };
  return { threads, requests, time, ask, startOld };
}

/** The body pi-ai's Anthropic provider sends for `messages`, without its cache markers, caught by a fetch that answers 400 (as `cache-shape.test.ts`). */
async function wire(provider: Provider, messages: Message[]): Promise<{ system: { text: string }[]; tools: unknown; messages: unknown[] }> {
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
  await provider.stream(model, { messages } as never, { apiKey: "sk-ant-api-test", fetch, cacheRetention: "long", maxRetries: 0 } as never).result();
  return JSON.parse(JSON.stringify(body, (key, value) => key === "cache_control" ? undefined : value));
}

test("coldAt: a request is cold COLD_MS after the newest answer, and never before the first one", () => {
  const t0 = 1_000_000;
  const user: Message = { role: "user", content: "hi", timestamp: t0 };
  assert.equal(coldAt([user], t0 + 10 * COLD_MS), false, "nothing was answered, so foldPoint folds nothing either");
  const answered = [user, fauxAssistantMessage("ok", { timestamp: t0 }), { ...user, timestamp: t0 + MIN }];
  assert.equal(coldAt(answered, t0 + COLD_MS - 1), false);
  assert.equal(coldAt(answered, t0 + COLD_MS), true);
  assert.equal(foldPoint(answered, t0 + COLD_MS), answered.length, "the fold and the move read one clock rule");
});

test("a work thread's context from before both layouts keeps its layout while warm, moves at its first cold request, and the next request starts with that request's bytes", async () => {
  const f = fixture("work");
  const { threads, requests, time, ask, startOld } = threadsOn(f);
  try {
    const { id } = await threads.create({ name: "vent" });
    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    const first = (await ask(id, "first"))[0]!;
    const fresh = sectionsOf(first);
    assert.ok(fresh[THREAD_SECTION]!.includes(threads.fileOf(id)) && holdsUpdates(fresh), "the thread's first context has the current layout");
    assert.match(fresh["agent-brief"]!, /Keep the relay page up\./);

    time.now += MIN;
    const old = await startOld(id, first, { newCorrections: true });
    assert.ok(old.preamble!.includes(`\nConversation log: ${threads.fileOf(id)}\n`) && old.context!.includes("Keep the relay page up.") && !(THREAD_SECTION in old) && !holdsUpdates(old));
    for (const key of ["delegation", "skills", "rules", "writing", "working", "instructions"]) assert.equal(old[key], fresh[key], `${key} is the text the current code builds`);
    // A work root rebuilds its brief at each request (`WORK_REBUILT`), so the second request sends the one the current code builds, alone.
    let systems = await ask(id, "second");
    assert.deepEqual(sectionsOf(systems.at(-1)!), { guidance: fresh.guidance });
    let count = systems.length;
    const before = count;

    // Warm, files unchanged: nothing is written, and the context keeps Prime's layout.
    time.now += MIN;
    assert.equal((await ask(id, "third")).length, count);

    // Warm, one skill description and one rule changed: both sections go again whole, as before this code, and nothing else moves.
    describe(f.alpha, "Use before any fixture work.");
    writeFileSync(join(f.cwd, "AGENTS.md"), repoRules([...RULES, "13. Measure our own side first."]));
    time.now += MIN;
    systems = await ask(id, "fourth");
    assert.deepEqual(systems.slice(count).map(message => Object.keys(sectionsOf(message))), [["context", "skills"]]);
    assert.ok(sectionsOf(systems.at(-1)!).skills!.length > fresh.skills!.length / 2, "the whole list, not one entry");
    count = systems.length;
    const warm = getCurrentSystemPrompt(requests.at(-1)!.messages);

    // Cold: 65 minutes after the newest answer. The request stores the move as pi-durable's order change, a removal of every section and
    // then every section in the current order.
    time.now += COLD_MS;
    systems = await ask(id, "fifth");
    const added = systems.slice(count).map(sectionsOf);
    assert.equal(added.length, 2);
    assert.ok(Object.values(added[0]!).every(text => text === null), "the first entry removes each section the context showed");
    const moved = added[1]!;
    assert.deepEqual(Object.keys(moved), Object.keys(fresh), "the sections and their order are a new context's");
    for (const key of UPDATED_SECTIONS) assert.equal(moved[updateSection(key)], "", `${key}'s update starts empty`);
    assert.equal(moved[NEW_CORRECTIONS_SECTION], "");
    for (const key of ["preamble", THREAD_SECTION, "agent-brief", "delegation", "rules", "writing", "working", "instructions"]) assert.equal(moved[key], fresh[key], `${key} is a new context's text`);
    assert.match(moved.skills!, /Use before any fixture work\./);
    assert.match(moved.context!, /13\. Measure our own side first\./);
    assert.ok(!moved.context!.includes("Keep the relay page up."), "the brief left Project Context for its own section");
    // The pinned block keeps the text the context holds, and the brief is the one the second request sent.
    assert.equal(moved.corrections, old.corrections, "corrections is pinned");
    assert.equal(moved.guidance, fresh.guidance);
    assert.match(moved.corrections!, /A line only this context's corrections holds\.$/);
    // The model reads the lines it read before, in another order.
    const cold = getCurrentSystemPrompt(requests.at(-1)!.messages);
    assert.notEqual(cold, warm);
    assert.deepEqual(lines(cold), lines(warm));
    count = systems.length;

    // Warm again: nothing is written, and the next changed description goes out as that one entry.
    time.now += MIN;
    assert.equal((await ask(id, "sixth")).length, count);
    describe(f.alpha, "Use before fixture work of any kind.");
    time.now += MIN;
    systems = await ask(id, "seventh");
    assert.deepEqual(systems.slice(count).map(message => Object.keys(sectionsOf(message))), [["skills-new"]]);
    const update = sectionsOf(systems.at(-1)!)["skills-new"]!;
    assert.deepEqual([...update.matchAll(/<name>(.*?)<\/name>/g)].map(match => match[1]), ["alpha"]);
    assert.ok(update.length < fresh.skills!.length / 2);

    // On the wire, through the cache shaping and pi-ai's Anthropic provider, each at the clock of its request (c41).
    const inner = anthropicProvider();
    const bodies: Awaited<ReturnType<typeof wire>>[] = [];
    for (const request of requests) bodies.push(await wire(withCacheShape(inner, () => request.at), request.messages));
    const [second, third, fourth, fifth, sixth, seventh] = bodies.slice(1);
    const startsWith = (now: typeof fifth, was: typeof fifth, label: string): void => {
      assert.deepEqual(now!.system, was!.system, `${label} keeps the system prompt`);
      assert.deepEqual(now!.tools, was!.tools, `${label} keeps the tool list`);
      const last = was!.messages.length - 1;
      assert.deepEqual(now!.messages.slice(0, last), was!.messages.slice(0, last), `${label} starts with the messages of the request before`);
    };
    // While warm, the context is never moved: the system prompt is the bytes the cache holds, and a changed section is new bytes at the tail.
    startsWith(third, second, "the warm request with no change");
    startsWith(fourth, third, "the warm request with two changed files");
    assert.ok(JSON.stringify(fourth!.messages).includes("13. Measure our own side first."));
    // The cold request sends every section once, in the leading system message: shared sections first, the thread's own lines after them.
    const system = fifth!.system.map(block => block.text).join("\n\n");
    assert.notDeepEqual(fifth!.system, fourth!.system);
    const once = (text: string, part: string): number => text.split(part).length - 1;
    assert.equal(once(JSON.stringify(fifth), "Conversation log: "), 1, "the base prompt goes out once");
    assert.equal(once(JSON.stringify(fifth), "13. Measure our own side first."), 1, "and so does Project Context");
    assert.ok(!JSON.stringify(fifth!.messages).includes("Fixture rule 1 says"), "no message after the leading one holds a section");
    assert.ok(system.indexOf("Conversation log: ") > system.indexOf("Always name the file you changed."), "the thread's lines follow the home's sections");
    assert.ok(system.length < fourth!.system.map(block => block.text).join("\n\n").length + 200, "the moved prompt is no longer than the one before it");
    // The requests after the move start with its bytes.
    startsWith(sixth, fifth, "the request after the move");
    startsWith(seventh, sixth, "the request with the next changed description");
    assert.equal(before, 3, "the old context began with its one system entry, and the brief came after it");
  } finally {
    await threads.shutdown();
  }
});

test("a context with the current layout whose context-new holds text moves at its first cold request and at no warm one, and a cold one that does not lag stays", async () => {
  const f = fixture("lags");
  const { threads, requests, time, ask } = threadsOn(f);
  try {
    const { id } = await threads.create({ name: "vent" });
    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    const first = sectionsOf((await ask(id, "first"))[0]!);
    assert.ok(first[THREAD_SECTION] !== undefined && holdsUpdates(first) && first["context-new"] === "", "the context has the current layout");
    assert.ok(!first.preamble!.includes("As the user-facing root agent"), "a work root goes without Prime's progress paragraph");

    // Warm, one rule changed: the change goes out as context-new alone, and the context keeps its sections.
    writeFileSync(join(f.cwd, "AGENTS.md"), repoRules([...RULES, "13. Measure our own side first."]));
    time.now += MIN;
    let systems = await ask(id, "second");
    let count = systems.length;
    const update = sectionsOf(systems.at(-1)!);
    assert.deepEqual(Object.keys(update), ["context-new"]);
    assert.match(update["context-new"]!, /13\. Measure our own side first\./);

    // Warm again with no change: nothing is written, though context-new holds text.
    time.now += MIN;
    assert.equal((await ask(id, "third")).length, count);

    // Cold: the context lags, so the request moves it. The order stays, so pi-durable stores only the sections that change: the whole
    // context with the rule in it, and an empty update.
    time.now += COLD_MS;
    systems = await ask(id, "fourth");
    assert.deepEqual(systems.slice(count).map(sectionsOf), [{ context: sectionsOf(systems.at(-1)!).context, "context-new": "" }]);
    const moved = sectionsOf(systems.at(-1)!);
    assert.match(moved.context!, /13\. Measure our own side first\./);
    const prompt = getCurrentSystemPrompt(requests.at(-1)!.messages);
    assert.equal(prompt.split("13. Measure our own side first.").length - 1, 1, "the model reads the rule once, in Project Context");
    count = systems.length;

    // Warm after the move: nothing is written. Cold again with nothing that lags: the context stays as it is.
    time.now += MIN;
    assert.equal((await ask(id, "fifth")).length, count);
    time.now += COLD_MS;
    assert.equal((await ask(id, "sixth")).length, count);
  } finally {
    await threads.shutdown();
  }
});

test("an agent root with the current layout that still shows Prime's progress paragraph loses it at its first cold request and at no warm one", async () => {
  const f = fixture("progress");
  const { threads, time, ask } = threadsOn(f);
  try {
    const { id } = await threads.create({ name: "vent" });
    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    const first = (await ask(id, "first"))[0]!;
    const fresh = sectionsOf(first);
    // The base prompt a context that began before the cut shows: the same parts with Prime's paragraph kept.
    const input = conversationPromptInput({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir },
      { conversationId: ROOT_CONVERSATION_ID, cwd: f.cwd, agent: { agent: "ag_vent", dir: f.folder, role: "work" }, thread: { id, file: threads.fileOf(id), name: "vent" } });
    const preamble = (await primePromptParts({ ...input, keepBase: true })).find(part => part.key === "preamble")!.text;
    assert.ok(preamble.includes("As the user-facing root agent") && !fresh.preamble!.includes("As the user-facing root agent"));
    const open = await threads.thread(id);
    await open.harness.commit(async tx => {
      await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary", timestamp: time.now }] } as never);
      await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.system", model: [{ ...first, sections: { ...fresh, preamble }, timestamp: time.now }] } as never);
    }, BACKGROUND_CONTEXT);

    time.now += MIN;
    const count = (await ask(id, "second")).length;
    time.now += MIN;
    assert.equal((await ask(id, "third")).length, count, "warm, the context keeps the paragraph");
    time.now += COLD_MS;
    const systems = await ask(id, "fourth");
    assert.deepEqual(systems.slice(count).map(sectionsOf), [{ preamble: fresh.preamble }], "cold, the base prompt becomes a new context's");
  } finally {
    await threads.shutdown();
  }
});

test("a context from before the corrections update section gets it at the move, and a compaction would have given the same sections", async () => {
  const f = fixture("oldest");
  const { threads, time, ask, startOld } = threadsOn(f);
  try {
    const { id } = await threads.create({ name: "vent" });
    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    const first = (await ask(id, "first"))[0]!;
    time.now += MIN;
    const old = await startOld(id, first, { newCorrections: false });
    assert.ok(!(NEW_CORRECTIONS_SECTION in old));
    const count = (await ask(id, "second")).length;
    time.now += COLD_MS;
    const systems = await ask(id, "third");
    assert.equal(systems.length, count + 2);
    const moved = sectionsOf(systems.at(-1)!);
    assert.deepEqual(Object.keys(moved), Object.keys(sectionsOf(first)));
    assert.equal(moved[NEW_CORRECTIONS_SECTION], "", "the block the context holds has every line of the ledger, so the section starts empty");
    assert.equal(moved.corrections, old.corrections);
  } finally {
    await threads.shutdown();
  }
});

test("a job that moves keeps the depth and the parent its base prompt states, and its pinned digest and corrections block are not built again", async () => {
  const f = fixture("job");
  const options = { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  const thread = { id: "t", file: join(f.root, "t.sqlite"), name: "vent" };
  const at = { conversationId: 4 as never, cwd: f.cwd, thread, depth: 1, spawnedBy: "keeper" };
  // The job's context as a pi-host from before both layouts wrote it: Prime's layout, one corrections block with the lines its task picked.
  const began = await primePromptParts({ ...conversationPromptInput(options, at), ownLast: false });
  const shown = Object.fromEntries(began.map(part => [part.key, part.text]));
  assert.match(shown.preamble!, /\nYou are a child agent spawned by keeper\. /);
  assert.ok(shown.guidance && shown.harness && shown.corrections && !(THREAD_SECTION in shown));

  // The kernel now counts the job one deeper and names another parent: a running context keeps what it states, moved or not.
  const later = { ...at, depth: 2, spawnedBy: "census", shown };
  const kept = conversationPromptInput(options, later);
  assert.deepEqual([kept.ownLast, kept.depth, kept.spawnedBy], [false, 1, "keeper"], "while warm it keeps Prime's layout");
  const input = conversationPromptInput(options, { ...later, moves: true });
  assert.deepEqual([input.ownLast, input.depth, input.spawnedBy], [true, 1, "keeper"]);
  assert.deepEqual([...input.skip!].sort(), ["corrections", "guidance", "harness"]);

  const parts = new Map((await primePromptParts(input)).map(part => [part.key as string, part.text]));
  // `render` returns a pinned section from what the context shows, so the block keeps the lines the job's task picked and no second copy follows it.
  for (const key of ["harness", "corrections", TASK_CORRECTIONS_SECTION]) assert.ok(!parts.has(key), `${key} is not built: the context keeps the text it holds`);
  assert.equal(parts.get("guidance"), shown.guidance, "a job's guidance names its own scratch folder, which the move leaves as it was");
  assert.match(parts.get(THREAD_SECTION)!, new RegExp(`^Working directory: [^\\n]+\\nConversation log: ${thread.file}\\nYou are a child agent spawned by keeper\\. [^\\n]+$`));
  assert.match(parts.get("preamble")!, /^Recursive agent depth: 1$/m);
  assert.deepEqual(lines(`${parts.get("preamble")}\n${parts.get(THREAD_SECTION)}`), lines(shown.preamble!), "the base prompt keeps every line");
  for (const key of ["delegation", "skills", "rules", "writing"]) assert.equal(parts.get(key), shown[key], `${key} is the text it was`);
});
