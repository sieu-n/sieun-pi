/**
 * A durable thread gets a path-scoped `.claude/rules` file the first time one of its conversations writes a file the rule's paths match, and
 * an agent whose `agent.ref` says `rulesAt: "touch"` gets it at the first call that touches such a path, a read included (`scoped-rules.ts`,
 * board steps p467 and p559). In five builder runs on 12-03 the rule came after the builder had written both files.
 *
 * The fixture repo holds one unscoped rule, one rule scoped to the .ts files under src and one scoped to the big folder that is 45 KB,
 * near the 50 KB pi-durable keeps of a result's output.
 */
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { fenceOf } from "../../src/durable/fence.ts";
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
  // The mark of a shared checkout, where a kernel journals its writes (sieun-rules kernel-journal.py).
  writeFileSync(join(cwd, ".git/agent-shared-checkout"), `${cwd}\n`);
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
const write = (path: string, content: string) => fauxToolCall("write", { path, content });
const edit = (path: string, oldText: string, newText: string) => fauxToolCall("edit", { path, edits: [{ oldText, newText }] });
const round = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
/** The `agent.ref` of a job of an agent whose rule files load at the first touch (`PUT /api/agents/:id/rules-at`), or with `at` another value. */
const touchRef = (name: string, at: unknown = "touch") => ({ agent: `ag_${name}`, dir: join(dir, "agents", name), role: "job", rulesAt: at });

let rules: DurableRules;
before(async () => { rules = await DurableRules.load(); });
after(() => rmSync(dir, { recursive: true, force: true }));

type Step = (messages: readonly Message[]) => ReturnType<typeof say> | undefined;
const sectionsOf = (messages: readonly Message[]) => (messages[0] as { sections?: Record<string, string | null> }).sections ?? {};

/**
 * One thread at `cwd` with Prime's prompt and the rules extension. `steps` answer the root's requests in order and `child` every request of
 * a child conversation, whose task is "child task". `requests` holds each root request's messages as the model got them.
 */
async function thread(id: string, cwd: string, steps: Step[], options: { child?: Step[]; rlm?: DurableRlm; ref?: object; threadCwd?: string; fence?: Parameters<typeof threadEnv>[3] } = {}) {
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
  harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry, env: threadEnv(id, () => at, undefined, options.fence) }, context);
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

test("by default a read, a shell read and a cell's read under a rule's path add nothing, and the first write carries the rule; a ref with rulesAt \"write\" reads the same", async () => {
  await testPython();
  const rlm = await DurableRlm.load(rlmOptions(dir));
  const ids = ["5c0ed000-0000-4000-8000-0000000000ad", "5c0ed000-0000-4000-8000-0000000000ae"];
  try {
    for (const [at, id] of ids.entries()) {
      const cwd = repo(`default-${at}`);
      const t = await thread(id, cwd, [
        () => call("read", { path: "src/a.ts" }),
        () => call("bash", { command: "cat src/b.ts" }),
        () => cell("print(open('src/a.ts').read())"),
        () => round(edit("src/a.ts", "a = 1", "a = 2")),
        () => call("read", { path: "src/b.ts" }),
      ], { rlm, ...at ? { ref: touchRef("default-write", "write") } : {} });
      const out = await t.ask("go");
      assert.equal(out.length, 5);
      assert.equal(out[0]!.text, "export const a = 1;\n", "a read adds nothing");
      assert.equal(rulesIn(out[1]!.text) + rulesIn(out[2]!.text), 0, "nor does a shell read or a cell that opens the file to read it");
      assert.ok(out[3]!.text.endsWith(tsRule(cwd)) && !out[3]!.isError, out[3]!.text);
      assert.equal(rulesIn(out[4]!.text), 0);
      assert.deepEqual(await t.held(), ["ts.md"]);
      await t.harness.close(context);
    }
  } finally {
    for (const id of ids) await rlm.closeThread(id, "idle");
    await rlm.shutdown();
  }
});

test("with rulesAt \"touch\" a read outside the paths adds nothing, the first read under a rule's path adds the rule to that result once, and the request after it sends the same system message and the same earlier messages", async () => {
  const cwd = repo("once");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a1", cwd, [
    () => call("read", { path: "docs/readme.md" }),
    () => call("read", { path: "src/a.ts" }),
    () => call("bash", { command: "wc -l src/a.ts && cat src/b.ts" }),
    () => round(write("docs/notes.md", "# Notes\n")),
    () => round(edit("src/a.ts", "a = 1", "a = 2")),
    () => round(write(join(cwd, "src/c.ts"), "export const c = 3;\n")),
    () => call("bash", { command: "sed -i s/2/4/ src/b.ts" }),
  ], { ref: touchRef("once") });
  const out = await t.ask("go");
  assert.equal(out.length, 7);
  assert.equal(out[0]!.text, "# Fixture\n", "a read no scoped rule matches adds nothing");
  assert.equal(out[1]!.text, `export const a = 1;\n${tsRule(cwd)}`, "the read's result ends with the rule, as claude-rules renders it, in the harness's own tags");
  assert.equal(rulesIn(out[1]!.text), 1);
  assert.equal(out.slice(2).reduce((sum, result) => sum + rulesIn(result.text), 0), 0, "a second read, a shell read and writes under the same rule add nothing");
  assert.equal(readFileSync(join(cwd, "src/b.ts"), "utf8"), "export const b = 4;\n");
  assert.deepEqual(await t.held(), ["ts.md"]);

  const [, before, afterwards, , , , last] = t.requests as Message[][];
  const system = JSON.stringify(sectionsOf(before!));
  assert.match(sectionsOf(before!).rules!, /Always name the file you changed\./, "the unscoped rule is in the rules section");
  assert.doesNotMatch(system, /Use strict types\./, "and the scoped one is in no section");
  for (const request of [afterwards!, last!]) assert.equal(JSON.stringify(sectionsOf(request)), system, "the request after the rule sends the same system sections");
  assert.equal(JSON.stringify(afterwards!.slice(0, before!.length)), JSON.stringify(before), "every earlier message is byte for byte the same");
  assert.equal(JSON.stringify(last!.slice(0, afterwards!.length)), JSON.stringify(afterwards), "and the result that carries the rule stays the same in later requests");
  assert.equal((await t.entries()).filter(entry => entry.kind === "pi.system").length, 1, "no system entry was written for the rule");
  await t.harness.close(context);
});

test("with rulesAt \"touch\" a shell command that reads a file under a rule's path loads the rule, and a second one adds nothing", async () => {
  const cwd = repo("shell-read");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000ab", cwd, [
    () => call("bash", { command: "cat src/a.ts" }),
    () => call("bash", { command: "wc -l src/b.ts" }),
  ], { ref: touchRef("shell-read") });
  const out = await t.ask("go");
  assert.equal(out[0]!.text, `export const a = 1;\n${tsRule(cwd)}`);
  assert.equal(rulesIn(out[1]!.text), 0);
  await t.harness.close(context);
});

test("a shell command that writes a new file it names, with no touch before, loads the rule", async () => {
  const cwd = repo("shell");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000aa", cwd, [
    () => call("bash", { command: "printf 'export const d = 4;\\n' > src/d.ts" }),
  ]);
  const out = await t.ask("go");
  assert.equal(out[0]!.text, tsRule(cwd), "a redirect into a new file under src");
  await t.harness.close(context);
});

test("a write to a swap-in copy outside the checkout carries the rule of the checkout path the copy stands for, read from the folder's .swap-in.json", async () => {
  const cwd = repo("swap");
  const swap = join(dir, "scratch-swap", "swap");
  mkdirSync(join(swap, "src"), { recursive: true });
  writeFileSync(join(swap, ".swap-in.json"), `${JSON.stringify({ repo: cwd, base: { "src/a.ts": "0".repeat(40) } }, null, 1)}\n`);
  writeFileSync(join(swap, "src/a.ts"), "export const a = 1;\n");
  const loose = join(dir, "scratch-swap", "loose", "src");
  mkdirSync(loose, { recursive: true });
  const t = await thread("5c0ed000-0000-4000-8000-0000000000c1", cwd, [
    () => call("write", { path: join(loose, "a.ts"), content: "export const a = 3;\n" }),
    () => round(edit(join(swap, "src/a.ts"), "a = 1", "a = 2")),
  ]);
  const out = await t.ask("go");
  assert.ok(!out[0]!.text.includes(join(cwd, ".claude/rules")), `a folder with no .swap-in.json stands for no checkout: ${out[0]!.text}`);
  assert.ok(out[1]!.text.includes(ruleText(cwd, "ts.md", "src/**/*.ts", "Use strict types.")) && !out[1]!.isError, out[1]!.text);
  assert.ok((await t.held()).includes("ts.md"));
  await t.harness.close(context);
});

test("two calls of one round that write under the same rule carry it once between them", async () => {
  const cwd = repo("round");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a2", cwd, [
    () => round(edit("src/a.ts", "a = 1", "a = 2"), write("src/c.ts", "export const c = 3;\n"), fauxToolCall("bash", { command: "sed -i s/2/5/ src/b.ts" })),
  ]);
  const out = await t.ask("go");
  assert.equal(out.length, 3);
  assert.equal(out.reduce((sum, result) => sum + rulesIn(result.text), 0), 1, out.map(result => result.text).join("\n---\n"));
  assert.deepEqual(await t.held(), ["ts.md"]);
  await t.harness.close(context);
});

test("a rule of 45 KB reaches the model whole beside 21 KB of the command's own output, and that output stays whole", async () => {
  const cwd = repo("big");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a3", cwd, [() => call("bash", { command: "cp big/data.txt big/copy.txt && cat big/copy.txt" })]);
  const [result] = await t.ask("go");
  assert.ok(result!.text.startsWith(`${"0123456789".repeat(7)}\n`.repeat(300)), "the command's 21,300 bytes come first, uncut");
  assert.ok(result!.text.endsWith(`${ruleText(cwd, "big.md", "big/**", BIG_RULE)}\n</harness>`), "the 45 KB rule follows to its last line");
  assert.doesNotMatch(result!.text, /Output truncated/);
  await t.harness.close(context);
});

test("with rulesAt \"touch\" another conversation of the same thread gets the rule on its own first touch", async () => {
  const cwd = repo("child");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a4", cwd, [
    () => round(edit("src/a.ts", "a = 1", "a = 2")),
    () => call("subagent", { task: "child task" }),
  ], { ref: touchRef("child"), child: [() => call("read", { path: "src/a.ts" }), () => round(edit("src/b.ts", "b = 2", "b = 3"))] });
  await t.ask("go");
  const childId = await until("the child's two calls", async () => {
    const conversations = await t.harness.commit(async tx => (await tx.scanConversations({}, 10)).items, context);
    const id = conversations.find(conversation => conversation.id !== ROOT_CONVERSATION_ID)?.id as number | undefined;
    return id !== undefined && results(await t.entries(id)).length === 2 ? id : undefined;
  });
  const child = results(await t.entries(childId));
  assert.equal(child[0]!.text, `export const a = 2;\n${tsRule(cwd)}`, "the child's read loads the rule the root already holds");
  assert.equal(rulesIn(child[1]!.text), 0, "and its write adds nothing more");
  assert.deepEqual([await t.held(), await t.held(childId)], [["ts.md"], ["ts.md"]], "each conversation keeps its own list");
  await until("the root's turn for the child's answer", async () => t.requests.length >= 4);
  await t.harness.close(context);
});

test("after a compaction the rule loads again on the next matching write", async () => {
  const cwd = repo("compaction");
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a5", cwd, [
    () => round(edit("src/a.ts", "a = 1", "a = 2")),
    () => say("done"),
    () => round(edit("src/b.ts", "b = 2", "b = 3")),
    () => round(edit("src/a.ts", "a = 2", "a = 3")),
  ]);
  await t.ask("go");
  await t.harness.commit(async tx => {
    await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: Date.now() }] } as never);
  }, context);
  const out = await t.ask("again");
  assert.equal(out.length, 3);
  assert.ok(out[1]!.text.endsWith(`${tsRule(cwd)}`), "the new context no longer holds the first result, so the rule comes again");
  assert.equal(rulesIn(out[2]!.text), 0);
  assert.deepEqual(await t.held(), ["ts.md"], "the entry from before the compaction is gone from the list");
  await t.harness.close(context);
});

test("a comm thread's root gets no scoped rule, as it gets no rules section", async () => {
  const cwd = repo("comm");
  const ref = { agent: "ag_vent", dir: join(dir, "agents", "vent"), role: "comm", room: "ch_1a2b3c4d", work: "w1" };
  const t = await thread("5c0ed000-0000-4000-8000-0000000000a6", cwd, [() => round(edit("src/a.ts", "a = 1", "a = 2"))], { ref });
  const out = await t.ask("go");
  assert.equal(out[0]!.isError, false, out[0]!.text);
  assert.equal(rulesIn(out[0]!.text), 0);
  assert.equal(sectionsOf(t.requests[0]!).rules ?? "", "");
  assert.deepEqual(await t.held(), []);
  await t.harness.close(context);
});

test("a test agent with a checkout copy gets the copy's scoped rule, named by the real path, and never the real checkout's", { skip: process.platform !== "linux" }, async () => {
  // The fence shows the driver's copy at the real checkout's path (fence.ts `Overlay`), so the agent's writes land in the copy.
  const real = repo("overlay-real");
  const copy = join(process.env.HOME!, "work", "overlay-copy");
  cpSync(real, copy, { recursive: true });
  writeFileSync(join(copy, ".claude/rules/ts.md"), "---\npaths:\n  - 'src/**/*.ts'\n---\n\nCopy rule p525.\n");
  writeFileSync(join(copy, ".git/agent-shared-checkout"), `${copy}\n`);
  const ref = { agent: "ag_overlay", dir: join(dir, "agents", "overlay"), role: "job", test: true, overlays: [{ real, copy }] };
  const t = await thread("5c0ed000-0000-4000-8000-0000000000b1", real, [
    () => round(write("src/c.ts", "export const c = 3;\n")),
    () => call("bash", { command: "echo 'export const d = 4;' > src/d.ts" }),
  ], { ref, fence: async scope => fenceOf(ref, { cwd: scope.cwd }, process.env.HOME!, "linux") });
  const out = await t.ask("go");
  assert.equal(out.length, 2);
  assert.equal(out[0]!.isError, false, out[0]!.text);
  assert.ok(out[0]!.text.endsWith(tsRule(real, "Copy rule p525.")), out[0]!.text);
  assert.equal(rulesIn(out[1]!.text), 0, "the rule loads once");
  assert.doesNotMatch(out.map(o => o.text).join("\n"), /Use strict types|overlay-copy/);
  for (const name of ["c.ts", "d.ts"]) {
    assert.ok(existsSync(join(copy, "src", name)), `${name} is in the copy`);
    assert.ok(!existsSync(join(real, "src", name)), `${name} is not in the real checkout`);
  }
  await t.harness.close(context);
});

test("a test agent's write tool write into a swap-in copy in its own ~/scratch carries the copy's rule at once", { skip: process.platform !== "linux" }, async () => {
  // As a live test agent's thread, the fence gets the thread and conversation (threads.ts `testFence`), so ~/scratch is the agent's own
  // folder (fence.ts `PrivateScratch`) and swap-in.mjs start, run in its kernel, wrote the copy and its manifest there.
  const real = repo("swap-own-real");
  const copy = join(process.env.HOME!, "work", "swap-own-copy");
  cpSync(real, copy, { recursive: true });
  writeFileSync(join(copy, ".claude/rules/ts.md"), "---\npaths:\n  - 'src/**/*.ts'\n---\n\nCopy rule p604.\n");
  writeFileSync(join(copy, ".git/agent-shared-checkout"), `${copy}\n`);
  const id = "5c0ed000-0000-4000-8000-0000000000b2";
  const ref = { agent: "ag_swap_own", dir: join(dir, "agents", "swap-own"), role: "job", test: true, overlays: [{ real, copy }] };
  const fence = async (scope: { cwd: string; conversationId?: number }) =>
    fenceOf(ref, { thread: id, cwd: scope.cwd, ...(scope.conversationId === undefined ? {} : { conversation: scope.conversationId }) }, process.env.HOME!, "linux");
  await fence({ cwd: real });
  const shown = join(process.env.HOME!, "scratch", `${id}-1`, "swap");
  const own = join(dir, "agents", ".swap-own", ".scratch", `${id}-1`, "swap");
  mkdirSync(join(own, "src"), { recursive: true });
  writeFileSync(join(own, ".swap-in.json"), `${JSON.stringify({ repo: real, base: { "src/e.ts": null } }, null, 1)}\n`);
  assert.ok(!existsSync(shown), "the copy is in the agent's own folder, not at the real ~/scratch");
  const t = await thread(id, real, [() => round(write(join(shown, "src/e.ts"), "export const e = 5;\n"))], { ref, fence });
  const out = await t.ask("go");
  assert.equal(out[0]!.isError, false, out[0]!.text);
  assert.ok(existsSync(join(own, "src/e.ts")), "the write tool wrote the copy in the agent's own ~/scratch");
  assert.ok(out[0]!.text.endsWith(tsRule(real, "Copy rule p604.")), out[0]!.text);
  assert.deepEqual(await t.held(), ["ts.md"]);
  await t.harness.close(context);
});

test("an edited rule file reaches the next context without a restart, and a running context gets the changed line alone", async () => {
  const cwd = repo("edit");
  const always = (seventh: string) => `# Always\n\n${Array.from({ length: 12 }, (_, at) => `${at + 1}. ${at === 6 ? seventh : `Fixture rule ${at + 1} says to keep step ${at + 1} of the release list as the list has it.`}`).join("\n")}\n`;
  writeFileSync(join(cwd, ".claude/rules/always.md"), always("Always name the file you changed."));
  const input = { agentDir: join(dir, "agent"), cwd, bundledSkillsDir: join(dir, "bundled"), ledgerDir: join(dir, "agent", "browser-chat"), depth: 0, messagesPath: "/threads/one.sqlite" };
  const rulesOf = async () => (await primePromptParts(input)).find(part => part.key === "rules")!.text;
  assert.match(await rulesOf(), /Always name the file you changed\./);
  const first = await thread("5c0ed000-0000-4000-8000-0000000000a7", cwd, [() => round(edit("src/a.ts", "a = 1", "a = 2"))]);
  assert.ok((await first.ask("go"))[0]!.text.endsWith(`${tsRule(cwd)}`));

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
  const second = await thread("5c0ed000-0000-4000-8000-0000000000a8", cwd, [() => round(edit("src/a.ts", "a = 2", "a = 3")), () => round(write("docs/readme.md", "# Fixture, shorter\n"))]);
  const out = await second.ask("go");
  assert.ok(out[0]!.text.endsWith(`${tsRule(cwd, "Use strict types and no enum.")}`), out[0]!.text);
  assert.ok(out[1]!.text.endsWith(`<harness>\n[info] ${ruleText(cwd, "docs.md", "docs/**", "Keep docs short.")}\n</harness>`), "a rule file added while the host runs loads too");
  await second.harness.close(context);
});

test("with rulesAt \"touch\" an ipython cell that opens a file under a rule's path loads the rule; by default one that writes through a name an earlier cell set loads it from the kernel's write journal, and a thread at home outside the repo gets the repo's unscoped rule with it", async () => {
  await testPython();
  const rlm = await DurableRlm.load(rlmOptions(dir));
  const cwd = repo("kernel");
  const reader = "5c0ed000-0000-4000-8000-0000000000ac";
  const id = "5c0ed000-0000-4000-8000-0000000000a9";
  try {
    const r = await thread(reader, cwd, [
      () => cell("print(open('src/a.ts').read())"),
      () => cell("print(open('src/b.ts').read())"),
    ], { rlm, ref: touchRef("kernel") });
    const read = await r.ask("go");
    assert.equal(read.length, 2);
    assert.ok(read[0]!.text.includes("export const a = 1;") && read[0]!.text.includes(`[info] ${ruleText(cwd, "ts.md", "src/**/*.ts", "Use strict types.")}`), read[0]!.text);
    assert.equal(rulesIn(read[1]!.text), 0, "a second cell that reads under the same rule adds nothing");
    assert.deepEqual(await r.held(), ["ts.md"]);
    await r.harness.close(context);

    const t = await thread(id, cwd, [
      () => cell(`import os\nos.chdir(${JSON.stringify(cwd)})\ntarget = os.path.join('src', 'b' + '.ts')\nprint(open('docs/readme.md').read())`),
      () => cell("print(len(open('.claude/rules/ts.md').read()))"),
      () => cell("open(target, 'w').write('export const b = 3;\\n')\nprint('wrote')"),
      () => cell("open('src/a.ts', 'w').write('export const a = 9;\\n')\nprint('wrote again')"),
    ], { rlm, threadCwd: dir });
    const out = await t.ask("go");
    assert.equal(out.length, 4);
    assert.equal(rulesIn(out[0]!.text) + rulesIn(out[1]!.text), 0, "two cells that read repo files");
    assert.equal(readFileSync(join(cwd, "src/b.ts"), "utf8"), "export const b = 3;\n");
    assert.ok(out[2]!.text.includes(`[info] ${ruleText(cwd, "ts.md", "src/**/*.ts", "Use strict types.")}`), out[2]!.text);
    assert.ok(out[2]!.text.includes(`[info] Contents of ${join(cwd, ".claude/rules/always.md")} (rule from .claude/rules). Follow it:\n\nAlways name the file you changed.`), "the repo's unscoped rule, which this thread's rules section lacks");
    assert.equal(rulesIn(out[2]!.text), 2);
    assert.equal(rulesIn(out[3]!.text), 0, "a later write the cell spells adds nothing more");
    assert.deepEqual((await t.held()).sort(), ["always.md", "ts.md"]);
    await t.harness.close(context);
  } finally {
    await rlm.closeThread(reader, "idle");
    await rlm.closeThread(id, "idle");
    await rlm.shutdown();
  }
});
