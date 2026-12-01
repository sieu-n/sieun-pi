/**
 * A durable thread gets a path-scoped `.claude/rules` file the first time one of its conversations touches a matching path
 * (`scoped-rules.ts`, board step p467). Before it pi-host loaded only the unscoped files: in the 14 days to 11-29, 695 jobs touched
 * apps/crawler-v3 in auto-sns-agent and none got app-crawler-v3.md (~/work/p467-prompt-slop/rule-files/use.md).
 *
 * The fixture repo holds one unscoped rule, one rule scoped to the .ts files under src and one scoped to the big folder that is 45 KB,
 * near the 50 KB pi-durable keeps of a result's output.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, ROOT_CONVERSATION_ID, type ConversationId, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { AGENT_REF_DOC } from "../../src/durable/agent-profile.ts";
import { ChatDoc } from "../../src/durable/chat-doc.ts";
import { primePromptParts } from "../../src/durable/prime-prompt.ts";
import { threadEnv, threadRegistry } from "../../src/durable/registry.ts";
import { DurableRlm, type RlmThread } from "../../src/durable/rlm.ts";
import { DurableRules } from "../../src/durable/rules.ts";
import { ScopedRulesDoc } from "../../src/durable/scoped-rules.ts";
import { MODEL, textOf } from "./crash-scenario.ts";
import { call, cell, context, results, rlmOptions, say, until } from "./rlm-rig.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-scoped-rules-")));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
process.env.GLOBAL_RULES_LOG = join(dir, "global-rules.log");
process.env.AGENT_CHAT_DATA_DIR = join(dir, "chat");
for (const key of ["GLOBAL_RULES", "GLOBAL_RULES_GUARD", "OWNER_OK", "RLM_SESSION_DIR"]) delete process.env[key];
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
mkdirSync(join(dir, "threads"));
mkdirSync(join(dir, "bundled"));

const BIG_RULE = `${"Never read a platform without the paid proxy. ".repeat(1000)}End of the big rule.`;

/** A repo with an unscoped rule, a rule for the .ts files under src, a 45 KB rule for the big folder and files those globs match or miss. */
function repo(name: string): string {
  const cwd = join(dir, name);
  for (const folder of [".claude/rules", ".git", "src", "docs", "big"]) mkdirSync(join(cwd, folder), { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Repo rules\n\nRun npm test before a commit.\n");
  writeFileSync(join(cwd, ".claude/rules/always.md"), "Always name the file you changed.\n");
  writeFileSync(join(cwd, ".claude/rules/ts.md"), "---\npaths:\n  - 'src/**/*.ts'\n---\n\nUse strict types.\n");
  writeFileSync(join(cwd, ".claude/rules/big.md"), `---\npaths: big/**\n---\n\n${BIG_RULE}\n`);
  writeFileSync(join(cwd, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(cwd, "src/b.ts"), "export const b = 2;\n");
  writeFileSync(join(cwd, "docs/readme.md"), "# Fixture\n");
  writeFileSync(join(cwd, "big/data.txt"), `${"0123456789".repeat(7)}\n`.repeat(300));
  return cwd;
}

const ruleText = (cwd: string, file: string, glob: string, body: string) =>
  `Contents of ${join(cwd, ".claude/rules", file)} (rule from .claude/rules, loaded because this session touched a file matching ${glob}). Follow it:\n\n${body}`;
const tsRule = (cwd: string, body = "Use strict types.") => `<harness>\n[info] ${ruleText(cwd, "ts.md", "src/**/*.ts", body)}\n</harness>`;
const rulesIn = (text: string) => text.split("(rule from .claude/rules").length - 1;

let rules: DurableRules;
before(async () => { rules = await DurableRules.load(); });
after(() => rmSync(dir, { recursive: true, force: true }));

type Step = (messages: readonly Message[]) => ReturnType<typeof say> | undefined;
const sectionsOf = (messages: readonly Message[]) => (messages[0] as { sections?: Record<string, string | null> }).sections ?? {};

/**
 * One thread at `cwd` with Prime's prompt and the rules extension. `steps` answer the root's requests in order and `child` every request of
 * a child conversation, whose task is "child task". `requests` holds each root request's messages as the model got them.
 */
async function thread(id: string, cwd: string, steps: Step[], options: { child?: Step[]; rlm?: DurableRlm; ref?: object; threadCwd?: string } = {}) {
  let harness: Harness | undefined;
  const file = join(dir, "threads", `${id}.sqlite`);
  const at = options.threadCwd ?? cwd;
  const requests: Message[][] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  let step = 0;
  let childStep = 0;
  faux.setResponses(Array.from({ length: 60 }, () => ({ messages }: { messages: Message[] }) => {
    if (textOf(messages.find(m => m.role === "user")?.content ?? "") === "child task") return options.child?.[childStep++]?.(messages) ?? say("child done");
    requests.push(structuredClone(messages));
    return steps[step++]?.(messages) ?? say("done");
  }));
  models.setProvider(faux.provider);
  const name = () => `thread ${id}`;
  const rlmThread: RlmThread = { id, file, name, cwd: at, harness: () => harness };
  const registry = threadRegistry(
    { agentDir: join(dir, "agent"), bundledSkillsDir: join(dir, "bundled"), ledgerDir: join(dir, "agent", "browser-chat"), thread: { id, file, name, cwd: at, harness: () => harness } },
    undefined,
    { thread: { id, file }, ...(options.rlm ? { rlm: options.rlm.extension(rlmThread) } : {}), rules: rules.extension({ id, file, name, cwd: () => at, harness: () => harness }) },
  );
  harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry, env: threadEnv(id, () => at) }, context);
  const open = harness;
  const root = await open.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: at } });
  if (options.ref) await open.commit(async tx => { (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = options.ref as never; }, context);
  open.resume();
  const entries = async (conversation: number = ROOT_CONVERSATION_ID as unknown as number): Promise<EntryRecord[]> => {
    const conv = await open.conversation(conversation as unknown as ConversationId, context);
    return conv ? [...(await conv.entries({ order: "ascending" }, 2000, undefined, context)).items] : [];
  };
  const ask = async (text: string) => {
    assert.equal((await (await root.submit({ type: "input", content: text }, context)).wait(context)).status, "done");
    return results(await entries());
  };
  const held = async (conversation: number = ROOT_CONVERSATION_ID as unknown as number) =>
    ((await open.snapshot(ScopedRulesDoc, conversation as unknown as ConversationId, context))?.held ?? []).map(rule => rule.file.split("/").at(-1));
  return { harness: open, root, requests, ask, entries, held };
}

test("a read of a matching path adds the scoped rule to that result once, a second read adds nothing, and the request after it sends the same system message and the same earlier messages", async () => {
  const cwd = repo("once");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a1", cwd, [
    () => call("read", { path: "docs/readme.md" }),
    () => call("read", { path: "src/a.ts" }),
    () => call("read", { path: join(cwd, "src/b.ts") }),
    () => call("bash", { command: "wc -l src/a.ts" }),
  ]);
  const out = await t.ask("go");
  assert.equal(out.length, 4);
  assert.equal(rulesIn(out[0]!.text), 0, "a path no scoped rule matches adds nothing");
  assert.equal(out[1]!.text, `export const a = 1;\n${tsRule(cwd)}`, "the rule follows the file's text, as claude-rules renders it, in the harness's own tags");
  assert.equal(rulesIn(out[2]!.text) + rulesIn(out[3]!.text), 0, "a second read and a bash command that names a matching file add nothing");
  assert.deepEqual(await t.held(), ["ts.md"]);

  const [, before, afterwards, last] = t.requests as [Message[], Message[], Message[], Message[]];
  const system = JSON.stringify(sectionsOf(before));
  assert.match(sectionsOf(before).rules!, /Always name the file you changed\./, "the unscoped rule is in the rules section");
  assert.doesNotMatch(system, /Use strict types\./, "and the scoped one is in no section");
  for (const request of [afterwards, last]) assert.equal(JSON.stringify(sectionsOf(request)), system, "the request after the rule sends the same system sections");
  assert.equal(JSON.stringify(afterwards.slice(0, before.length)), JSON.stringify(before), "every earlier message is byte for byte the same");
  assert.equal(JSON.stringify(last.slice(0, afterwards.length)), JSON.stringify(afterwards), "and the result that carries the rule stays the same in later requests");
  assert.equal((await t.entries()).filter(entry => entry.kind === "pi.system").length, 1, "no system entry was written for the rule");
  await t.harness.close(context);
});

test("two calls of one round that match the same file carry the rule once between them", async () => {
  const cwd = repo("round");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a2", cwd, [
    () => fauxAssistantMessage([fauxToolCall("read", { path: "src/a.ts" }), fauxToolCall("read", { path: "src/b.ts" }), fauxToolCall("bash", { command: "cat src/a.ts" })], { stopReason: "toolUse" }),
  ]);
  const out = await t.ask("go");
  assert.equal(out.length, 3);
  assert.equal(out.reduce((sum, result) => sum + rulesIn(result.text), 0), 1, out.map(result => result.text).join("\n---\n"));
  assert.deepEqual(await t.held(), ["ts.md"]);
  await t.harness.close(context);
});

test("a rule of 45 KB reaches the model whole beside a file read of 21 KB, and the file's text stays whole", async () => {
  const cwd = repo("big");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a3", cwd, [() => call("read", { path: "big/data.txt" })]);
  const [result] = await t.ask("go");
  assert.ok(result!.text.startsWith(`${"0123456789".repeat(7)}\n`.repeat(300)), "the file's 21,300 bytes come first, uncut");
  assert.ok(result!.text.endsWith(`${ruleText(cwd, "big.md", "big/**", BIG_RULE)}\n</harness>`), "the 45 KB rule follows to its last line");
  assert.doesNotMatch(result!.text, /Output truncated/);
  await t.harness.close(context);
});

test("another conversation of the same thread gets the rule on its own first read", async () => {
  const cwd = repo("child");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a4", cwd, [
    () => call("read", { path: "src/a.ts" }),
    () => call("subagent", { task: "child task" }),
  ], { child: [() => call("read", { path: "src/a.ts" }), () => call("read", { path: "src/b.ts" })] });
  await t.ask("go");
  const childId = await until("the child's two reads", async () => {
    const conversations = await t.harness.commit(async tx => (await tx.scanConversations({}, 10)).items, context);
    const id = conversations.find(conversation => conversation.id !== ROOT_CONVERSATION_ID)?.id as number | undefined;
    return id !== undefined && results(await t.entries(id)).length === 2 ? id : undefined;
  });
  const child = results(await t.entries(childId));
  assert.equal(child[0]!.text, `export const a = 1;\n${tsRule(cwd)}`, "the child holds no rule the root loaded");
  assert.equal(rulesIn(child[1]!.text), 0);
  assert.deepEqual([await t.held(), await t.held(childId)], [["ts.md"], ["ts.md"]], "each conversation keeps its own list");
  await until("the root's turn for the child's answer", async () => t.requests.length >= 4);
  await t.harness.close(context);
});

test("after a compaction the rule loads again on the next matching read", async () => {
  const cwd = repo("compaction");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a5", cwd, [
    () => call("read", { path: "src/a.ts" }),
    () => say("done"),
    () => call("read", { path: "src/b.ts" }),
    () => call("read", { path: "src/a.ts" }),
  ]);
  await t.ask("go");
  await t.harness.commit(async tx => {
    await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: Date.now() }] } as never);
  }, context);
  const out = await t.ask("again");
  assert.equal(out.length, 3);
  assert.equal(out[1]!.text, `export const b = 2;\n${tsRule(cwd)}`, "the new context no longer holds the first result, so the rule comes again");
  assert.equal(rulesIn(out[2]!.text), 0);
  assert.deepEqual(await t.held(), ["ts.md"], "the entry from before the compaction is gone from the list");
  await t.harness.close(context);
});

test("a comm thread's root gets no scoped rule, as it gets no rules section", async () => {
  const cwd = repo("comm");
  const ref = { agent: "ag_vent", dir: join(dir, "agents", "vent"), role: "comm", room: "ch_1a2b3c4d", work: "w1" };
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a6", cwd, [() => call("read", { path: "src/a.ts" })], { ref });
  const out = await t.ask("go");
  assert.equal(out[0]!.text, "export const a = 1;\n");
  assert.equal(sectionsOf(t.requests[0]!).rules ?? "", "");
  assert.deepEqual(await t.held(), []);
  await t.harness.close(context);
});

test("an edited rule file reaches the next context without a restart, and a running context gets the changed line alone", async () => {
  const cwd = repo("edit");
  const always = (seventh: string) => `# Always\n\n${Array.from({ length: 12 }, (_, at) => `${at + 1}. ${at === 6 ? seventh : `Fixture rule ${at + 1} says to keep step ${at + 1} of the release list as the list has it.`}`).join("\n")}\n`;
  writeFileSync(join(cwd, ".claude/rules/always.md"), always("Always name the file you changed."));
  const input = { agentDir: join(dir, "agent"), cwd, bundledSkillsDir: join(dir, "bundled"), ledgerDir: join(dir, "agent", "browser-chat"), depth: 0, messagesPath: "/threads/one.sqlite" };
  const rulesOf = async () => (await primePromptParts(input)).find(part => part.key === "rules")!.text;
  assert.match(await rulesOf(), /Always name the file you changed\./);
  const first = await thread("5c0ed000-0000-4000-8000-0000000000a7", cwd, [() => call("read", { path: "src/a.ts" })]);
  assert.equal((await first.ask("go"))[0]!.text, `export const a = 1;\n${tsRule(cwd)}`);

  writeFileSync(join(cwd, ".claude/rules/always.md"), always("Always name the file and the line you changed."));
  writeFileSync(join(cwd, ".claude/rules/ts.md"), "---\npaths:\n  - 'src/**/*.ts'\n---\n\nUse strict types and no enum.\n");
  writeFileSync(join(cwd, ".claude/rules/docs.md"), "---\npaths: docs/**\n---\n\nKeep docs short.\n");
  const text = await rulesOf();
  assert.match(text, /Always name the file and the line you changed\./);
  assert.doesNotMatch(text, /Always name the file you changed\./);
  // The context that began before the edit keeps its rules section and gets the changed line in the update section (`section-updates.ts`).
  await first.ask("again");
  const systems = (await first.entries()).filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Record<string, string | null> }).sections ?? {});
  assert.equal(systems.length, 2);
  assert.deepEqual(Object.keys(systems[1]!), ["rules-new"]);
  assert.match(systems[1]!["rules-new"]!, /Always name the file and the line you changed\./);
  assert.doesNotMatch(systems[1]!["rules-new"]!, /Fixture rule 6 /, "the rules that did not change are not sent again");
  await first.harness.close(context);
  const second = await thread("5c0ed000-0000-4000-8000-0000000000a8", cwd, [() => call("read", { path: "src/a.ts" }), () => call("read", { path: "docs/readme.md" })]);
  const out = await second.ask("go");
  assert.equal(out[0]!.text, `export const a = 1;\n${tsRule(cwd, "Use strict types and no enum.")}`);
  assert.equal(out[1]!.text, `# Fixture\n<harness>\n[info] ${ruleText(cwd, "docs.md", "docs/**", "Keep docs short.")}\n</harness>`, "a rule file added while the host runs loads too");
  await second.harness.close(context);
});

test("an ipython cell's relative path is read in the kernel's cwd, and a thread at home outside the repo gets the repo's unscoped rule with it", async () => {
  await testPython();
  const rlm = await DurableRlm.load(rlmOptions(dir));
  const cwd = repo("kernel");
  const id = "5c0ed000-0000-4000-8000-0000000000a9";
  try {
    const t = await thread(id, cwd, [
      () => cell("x = 'src/a.ts'\nprint('no file here')"),
      () => cell(`import os\nos.chdir(${JSON.stringify(cwd)})\nprint('moved')`),
      () => cell("print(open('src/a.ts').read())"),
    ], { rlm, threadCwd: dir });
    const out = await t.ask("go");
    assert.equal(out.length, 3);
    assert.equal(rulesIn(out[0]!.text), 0, "src/a.ts is no file in the thread's cwd, where the kernel started");
    assert.equal(rulesIn(out[1]!.text), 0, out[1]!.text);
    assert.match(out[2]!.text, /export const a = 1;/);
    assert.ok(out[2]!.text.includes(`[info] ${ruleText(cwd, "ts.md", "src/**/*.ts", "Use strict types.")}`), out[2]!.text);
    assert.ok(out[2]!.text.includes(`[info] Contents of ${join(cwd, ".claude/rules/always.md")} (rule from .claude/rules). Follow it:\n\nAlways name the file you changed.`), "the repo's unscoped rule, which this thread's rules section lacks");
    assert.deepEqual((await t.held()).sort(), ["always.md", "ts.md"]);
    await t.harness.close(context);
  } finally {
    await rlm.closeThread(id, "idle");
    await rlm.shutdown();
  }
});
