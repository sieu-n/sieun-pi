/**
 * A file change behind `context`, `skills`, `repo-skills`, `rules` or `writing` reaches a running conversation as the changed parts only, in
 * the update section after that section, which stays as the context first got it (`section-updates.ts`, board step p467).
 *
 * On 11-30 the job in conversation 362058 of thread 72ba1ed2 got the whole 14.8k character skills list four times in 20 minutes, because
 * other jobs edited one skill description each time.
 *
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/section-updates.test.ts
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, getSystemMessageText, type Message, type Provider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { withCacheShape } from "../../src/durable/cache-shape.ts";
import { followed, skillsUpdate, textUpdate, UPDATED_SECTIONS, updateSection } from "../../src/durable/section-updates.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-section-updates-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

const skill = (name: string, description: string, location = `/skills/${name}/SKILL.md`): string =>
  `  <skill>\n    <name>${name}</name>\n    <type>markdown</type>\n    <description>${description}</description>\n    <location>${location}</location>\n  </skill>`;
const list = (...entries: string[]): string => `The following skills provide specialized instructions for specific tasks.\n\n<available_skills>\n${entries.join("\n")}\n</available_skills>`;

test("a skills update holds the entries that changed or are new and names the ones that went, and nothing while the list is the same", () => {
  const held = list(skill("alpha", "Use for A."), skill("beta", "Use for B."), skill("gamma", "Use for C."));
  assert.equal(skillsUpdate("skills", "skills list", held, held), "");

  const reworded = skillsUpdate("skills", "skills list", held, list(skill("alpha", "Use for A."), skill("beta", "Use before any B."), skill("gamma", "Use for C.")));
  assert.equal(reworded, [
    "[skills update] The skills list of your prompt changed after it was sent. An entry below replaces the entry of the same name, or is new.",
    "", "<available_skills>", skill("beta", "Use before any B."), "</available_skills>",
  ].join("\n"));

  const moved = skillsUpdate("skills", "skills list", held, list(skill("delta", "Use for D."), skill("alpha", "Use for A.", "/release-2/alpha/SKILL.md"), skill("gamma", "Use for C.")));
  assert.match(moved, /<name>delta<\/name>[\s\S]*<location>\/release-2\/alpha\/SKILL\.md<\/location>/);
  assert.doesNotMatch(moved, /<name>gamma<\/name>/);
  assert.match(moved, /\n\nNo longer listed: beta\.$/);
  assert.equal(skillsUpdate("skills", "skills list", held, list(skill("gamma", "Use for C."), skill("alpha", "Use for A."), skill("beta", "Use for B."))), "", "another order of the same entries sends nothing");
});

const CONTEXT = { name: "Project Context", file: /^## (\/.+)$/ };
const rulesFile = (rules: string[]): string => [
  "# Project Context", "", "Project-specific instructions and guidelines:", "",
  "## /agent/AGENTS.md", "", "# Rules for every session", "", ...rules, "",
  "## /repo/AGENTS.md", "", "# Repo", "", "## After code changes", "", "- Run the tests of the files you touched.", "- Leave repo-wide suites to CI.", "", "",
].join("\n");

test("a text update holds the changed list item, table row or paragraph under its file and headings, and a line for what went", () => {
  const rules = ["1. Write plainly.", "2. A job runs as a subagent.", "3. Open a new thread only when asked.", "4. Steer a live job by message.", "   - Never spawn a copy of it."];
  const held = rulesFile(rules);
  assert.equal(textUpdate("context", CONTEXT, held, held), "");

  // One numbered rule changes among rules with no blank line between them: only that rule goes, not the run of them.
  const edited = textUpdate("context", CONTEXT, held, rulesFile([rules[0]!, "2. A job runs as a subagent, one per unit of output.", ...rules.slice(2)]));
  assert.equal(edited, [
    "[context update] Parts of the Project Context of your prompt changed after it was sent. Each part below says where it stands and what it replaces, and it holds from now on.",
    "",
    'In /agent/AGENTS.md, under "Rules for every session", in place of the lines that began "2. A job runs as a subagent.":',
    "",
    "2. A job runs as a subagent, one per unit of output.",
  ].join("\n"));

  // A new rule after a blank line, a changed bullet in the other file, and a removed sub-item.
  const more = textUpdate("context", CONTEXT, held, rulesFile([...rules.slice(0, 4), "", "5. Measure our own side first."]).replace("- Leave repo-wide suites to CI.", "- Leave repo-wide suites to GitHub Actions."));
  assert.match(more!, /In \/agent\/AGENTS\.md, under "Rules for every session", in place of the lines that began "- Never spawn a copy of it\.":\n\n5\. Measure our own side first\./);
  assert.match(more!, /In \/repo\/AGENTS\.md, under "Repo > After code changes", in place of the lines that began "- Leave repo-wide suites to CI\.":\n\n- Leave repo-wide suites to GitHub Actions\.$/);
  assert.doesNotMatch(more!, /Write plainly|Run the tests of the files/);
  assert.match(textUpdate("context", CONTEXT, held, rulesFile(rules.slice(0, 3)))!, /In \/agent\/AGENTS\.md, under "Rules for every session", removed: the lines from the one that began "4\. Steer a live job by message\." through the one that began "- Never spawn a copy of it\."\.$/);

  // A paragraph wrapped over lines and a fenced block each go whole.
  const prose = "# Guide\n\nCommit your own files\nwith the wrapper.\n\n```sh\nnode commit.mjs\n\nnode push.mjs\n```\n";
  assert.match(textUpdate("writing", { name: "writing standard" }, prose, prose.replace("with the wrapper.", "with the commit wrapper."))!, /Under "Guide", in place of the lines that began "Commit your own files":\n\nCommit your own files\nwith the commit wrapper\.$/);
  assert.match(textUpdate("writing", { name: "writing standard" }, prose, prose.replace("node push.mjs", "node land.mjs"))!, /:\n\n```sh\nnode commit\.mjs\n\nnode land\.mjs\n```$/);

  // A file that left the section sends no update: the caller sends the section again without it.
  assert.equal(textUpdate("context", CONTEXT, held, held.slice(0, held.indexOf("## /repo/AGENTS.md"))), undefined);
});

test("followed: a first request sends the section and an empty update, a context from before the update sections follows its files whole, and a running one gets the difference", () => {
  const held = list(skill("alpha", "Use for A."), skill("beta", "Use for B."), skill("gamma", "Use for C."));
  const current = held.replace("Use for B.", "Use before any B.");
  // 1. No preamble shown: the context's first request, also when a kept update entry of the context before still shows a section.
  assert.deepEqual(followed("skills", {}, current), { section: current, update: "" });
  assert.deepEqual(followed("skills", { skills: held, "skills-new": "an update of the context before" }, current), { section: current, update: "" });
  assert.deepEqual(followed("repo-skills", {}, undefined), { section: undefined, update: "" }, "a section the thread lacks still holds its update's place");
  // 2. A baseline from before this code has no update section, and adding one mid-order would send every section again.
  assert.deepEqual(followed("skills", { preamble: "P", skills: held }, current), { section: current, update: undefined });
  assert.deepEqual(followed("repo-skills", { preamble: "P", skills: held }, current), { section: current, update: undefined });
  // 3. A running context keeps its section and gets the changed entry.
  const shown = { preamble: "P", skills: held, "skills-new": "" };
  assert.deepEqual(followed("skills", shown, held), { section: held, update: "" });
  const first = followed("skills", shown, current);
  assert.equal(first.section, held);
  assert.match(first.update!, /^\[skills update\][\s\S]*Use before any B\./);
  assert.ok(first.update!.length < held.length);
  assert.deepEqual(followed("skills", { ...shown, "skills-new": first.update! }, current), first, "the same files send the same update, so nothing goes again");
  // A description put back is taken back in words, and that line then stays.
  const back = followed("skills", { ...shown, "skills-new": first.update! }, held);
  assert.deepEqual(back, { section: held, update: "[skills update] The skills list of your prompt holds again as first sent, and the update before this one no longer applies." });
  assert.deepEqual(followed("skills", { ...shown, "skills-new": back.update! }, held), back);
  // A section the context began without arrives whole in the update, and one whose source went is removed.
  const added = followed("repo-skills", { preamble: "P", "repo-skills-new": "" }, held);
  assert.equal(added.section, undefined);
  assert.equal(added.update, `[repo-skills update] This part, the repo skills list, was added to your prompt after it was sent.\n\n${held}`);
  assert.deepEqual(followed("repo-skills", { preamble: "P", "repo-skills-new": added.update! }, held), added);
  assert.deepEqual(followed("repo-skills", { preamble: "P", "repo-skills-new": added.update! }, undefined),
    { section: undefined, update: "[repo-skills update] The part of your prompt that the update before this one added no longer applies." });
  assert.deepEqual(followed("rules", { preamble: "P", rules: "R", "rules-new": "" }, undefined), { section: undefined, update: "" });
  // 4. A rewritten section goes again whole, since the update would be as long.
  const rewritten = list(skill("one", "Use for 1."), skill("two", "Use for 2."), skill("three", "Use for 3."));
  assert.deepEqual(followed("skills", { ...shown, "skills-new": first.update! }, rewritten), { section: rewritten, update: "" });
});

// ---------------------------------------------------------------------------------------------------------------------------
// A real thread.

const RULES = Array.from({ length: 12 }, (_, index) => `${index + 1}. Fixture rule ${index + 1} says to keep step ${index + 1} of the release list as the list has it.`);
const repoRules = (rules: readonly string[]): string => `# Repo rules\n\n${rules.join("\n")}\n\n## After code changes\n\n- Run npm test before a commit.\n`;

function fixture(name: string) {
  const root = join(dir, name);
  const agentDir = join(root, "agent");
  cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), repoRules(RULES));
  const bundled = join(root, "bundled");
  mkdirSync(bundled);
  const folder = join(root, "agents", "vent");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "working-memory.md"), "# Working on\n\n- The relay page.\n");
  return { root, agentDir, cwd, bundled, folder, memory: join(folder, "working-memory.md"), alpha: join(agentDir, "skills", "alpha", "SKILL.md"), py: join(agentDir, "skills", "pyskill", "SKILL.md") };
}
const describe = (file: string, description: string): void => writeFileSync(file, readFileSync(file, "utf8").replace(/^description: .*$/m, `description: ${description}`));

type Sections = Record<string, string | null>;
const sectionsOf = (entries: readonly EntryRecord[]): Sections[] =>
  entries.filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Sections }).sections ?? {});

function threadsOn(f: ReturnType<typeof fixture>) {
  const requests: Message[][] = [];
  const threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    dir: join(f.root, "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 30 }, () => ({ messages }: { messages: Message[] }) => {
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
    prompt: { agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: join(f.agentDir, "browser-chat") },
  });
  const ask = async (id: string, text: string): Promise<Sections[]> => {
    const { submission } = await threads.submit(id, { text });
    assert.equal((await threads.wait(id, submission)).status, "done");
    return sectionsOf((await threads.entries(id, { after: 0, limit: 500 })).entries);
  };
  const append = async (id: string, draft: unknown): Promise<void> => {
    const open = await threads.thread(id);
    await open.harness.commit(async tx => { await tx.appendEntry(ROOT_CONVERSATION_ID, draft as never); }, BACKGROUND_CONTEXT);
  };
  const compact = (id: string) => append(id, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: Date.now() }] });
  return { threads, requests, ask, append, compact };
}

/** The body pi-ai's Anthropic provider sends for `messages`, without its cache markers, caught by a fetch that answers 400 (as `cache-shape.test.ts`). */
async function wire(provider: Provider, messages: Message[]): Promise<{ system: unknown; tools: unknown; messages: unknown[] }> {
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

test("in a work thread, one edited description sends that entry alone, one new rule sends that line alone, the bytes before the tail stay, and a compaction starts from the files", async () => {
  const f = fixture("work");
  const { threads, requests, ask, compact } = threadsOn(f);
  try {
    const { id } = await threads.create({ name: "vent" });
    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });

    // The first request: each followed section the thread has, and every update section, empty, right after its place.
    let systems = await ask(id, "first");
    assert.equal(systems.length, 1);
    const base = systems[0]!;
    const keys = Object.keys(base);
    for (const key of UPDATED_SECTIONS) {
      assert.equal(base[updateSection(key)], "", `${key}'s update starts empty`);
      if (key in base) assert.equal(keys[keys.indexOf(key) + 1], updateSection(key));
    }
    for (const key of ["context", "skills", "writing"]) assert.ok(base[key], `the fixture thread has a ${key} section`);
    assert.doesNotMatch(getCurrentSystemPrompt(requests[0]!), /update\] /, "an empty section adds nothing to the prompt");
    const lead = getSystemMessageText(requests[0]![0] as Parameters<typeof getSystemMessageText>[0]);

    // An unchanged file sends nothing.
    systems = await ask(id, "second");
    assert.equal(systems.length, 1);

    // One skill's description is edited: one entry with one section, which holds that skill's entry and no other.
    describe(f.alpha, "Use before any fixture work.");
    systems = await ask(id, "third");
    assert.equal(systems.length, 2);
    assert.deepEqual(Object.keys(systems[1]!), ["skills-new"]);
    const update = systems[1]!["skills-new"]!;
    assert.match(update, /^\[skills update\] The skills list of your prompt changed after it was sent\./);
    assert.deepEqual([...update.matchAll(/<name>(.*?)<\/name>/g)].map(match => match[1]), ["alpha"]);
    assert.match(update, /<description>Use before any fixture work\.<\/description>/);
    assert.ok(update.length < base.skills!.length / 2, `the update, ${update.length} characters, is under half the list's ${base.skills!.length}`);
    assert.ok(getCurrentSystemPrompt(requests[2]!).includes(`${base.skills}\n\n${update}`), "the update follows the list, which is as first sent");

    // The same files send nothing again.
    systems = await ask(id, "fourth");
    assert.equal(systems.length, 2);

    // A new rule in the repo's AGENTS.md, among rules with no blank line between them: that line alone, with its file and heading.
    writeFileSync(join(f.cwd, "AGENTS.md"), repoRules([...RULES, "13. Measure our own side first."]));
    systems = await ask(id, "fifth");
    assert.equal(systems.length, 3);
    assert.deepEqual(Object.keys(systems[2]!), ["context-new"]);
    assert.equal(systems[2]!["context-new"], [
      "[context update] Parts of the Project Context of your prompt changed after it was sent. Each part below says where it stands and what it replaces, and it holds from now on.",
      "",
      `In ${join(f.cwd, "AGENTS.md")}, under "Repo rules", new:`,
      "",
      "13. Measure our own side first.",
    ].join("\n"));

    // A second description before the next compaction: the update holds both entries, since it is whole against the list the context holds.
    describe(f.py, "Use for fixture Python calls.");
    systems = await ask(id, "sixth");
    assert.equal(systems.length, 4);
    assert.deepEqual(Object.keys(systems[3]!), ["skills-new"]);
    assert.deepEqual([...systems[3]!["skills-new"]!.matchAll(/<name>(.*?)<\/name>/g)].map(match => match[1]).sort(), ["alpha", "pyskill"]);

    // The working memory was rewritten meanwhile, and the work thread, its writer, got no copy.
    writeFileSync(f.memory, "# Working on\n\n- The uptime query.\n");
    systems = await ask(id, "seventh");
    assert.equal(systems.length, 4);

    // c41: every request's leading system message is the first one's, and each request starts with the messages of the one before.
    for (const [index, messages] of requests.entries()) {
      assert.equal(getSystemMessageText(messages[0] as Parameters<typeof getSystemMessageText>[0]), lead, `request ${index + 1} keeps the first system message`);
      if (index > 0) assert.deepEqual(messages.slice(0, requests[index - 1]!.length), requests[index - 1], `request ${index + 1} starts with request ${index}'s messages`);
    }
    // And on the wire, through the cache shaping and pi-ai's Anthropic provider: the same system blocks and tools, and the same messages up to the tail.
    const inner = anthropicProvider();
    const bodies: Awaited<ReturnType<typeof wire>>[] = [];
    for (const messages of requests) bodies.push(await wire(withCacheShape(inner, () => Date.now()), messages));
    for (let index = 1; index < bodies.length; index++) {
      const [was, now] = [bodies[index - 1]!, bodies[index]!];
      assert.deepEqual(now.system, was.system, `request ${index + 1} keeps the system prompt`);
      assert.deepEqual(now.tools, was.tools, `request ${index + 1} keeps the tool list`);
      const last = was.messages.length - 1;
      assert.deepEqual(now.messages.slice(0, last), was.messages.slice(0, last), `request ${index + 1} starts with request ${index}'s messages`);
    }
    const sent = JSON.stringify(bodies.at(-1)!.messages);
    assert.equal(sent.split("<name>unslop</name>").length - 1, 0, "no later message holds a skill that did not change");
    assert.ok(sent.includes("13. Measure our own side first."));

    // A compaction starts a new context: its sections come from the files, every update is empty again, and the work thread reads its file again.
    await compact(id);
    systems = await ask(id, "eighth");
    const baseline = systems.at(-1)!;
    assert.match(baseline.skills!, /Use before any fixture work\.[\s\S]*Use for fixture Python calls\.|Use for fixture Python calls\.[\s\S]*Use before any fixture work\./);
    assert.match(baseline.context!, /13\. Measure our own side first\./);
    for (const key of UPDATED_SECTIONS) assert.equal(baseline[updateSection(key)], "");
    assert.match(baseline.working!, /The uptime query/);
    assert.doesNotMatch(getCurrentSystemPrompt(requests.at(-1)!), /update\] /);
    const count = systems.length;
    systems = await ask(id, "ninth");
    assert.equal(systems.length, count, "and the request after the compaction sends nothing");
  } finally {
    await threads.shutdown();
  }
});

test("a context whose first entry predates the update sections gets a changed section whole and never the whole prompt again, until its next compaction", async () => {
  const f = fixture("before");
  const { threads, ask, append, compact } = threadsOn(f);
  try {
    const { id } = await threads.create({ name: "vent" });
    await threads.docPut(id, "agent.ref", { agent: "ag_vent", dir: f.folder, role: "work" });
    let systems = await ask(id, "first");
    // The context as a release before this code wrote it: a compaction, then a first entry with every section and no update section.
    const old = Object.fromEntries(Object.entries(systems[0]!).filter(([key]) => ![...UPDATED_SECTIONS].map(updateSection).includes(key)));
    await compact(id);
    await append(id, { kind: "pi.system", model: [{ role: "system", content: "", sections: old, timestamp: Date.now() }] });
    const before = (await ask(id, "second")).length;

    describe(f.alpha, "Use before any fixture work.");
    systems = await ask(id, "third");
    const added = systems.slice(before);
    assert.equal(added.length, 1, "one entry");
    assert.deepEqual(Object.keys(added[0]!), ["skills"], "the list goes again whole, as before, and no other section goes with it");
    assert.match(added[0]!.skills!, /Use before any fixture work\./);

    // Its next compaction moves it to the update sections.
    await compact(id);
    systems = await ask(id, "fourth");
    assert.equal(systems.at(-1)!["skills-new"], "");
    describe(f.alpha, "Use before fixture work of any kind.");
    systems = await ask(id, "fifth");
    assert.deepEqual(Object.keys(systems.at(-1)!), ["skills-new"]);
  } finally {
    await threads.shutdown();
  }
});
