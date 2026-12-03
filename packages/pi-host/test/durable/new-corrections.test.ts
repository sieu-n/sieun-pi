/**
 * A correction the owner records while a conversation runs reaches it at its next request, in the `corrections-new` section, and the pinned
 * corrections block stays as first sent (`prime-prompt.ts`, board step p462).
 *
 * On 11-30 the owner's c259 of 16:47Z was missing from fable auditor's work thread at its 17:05Z request: its block was from its 16:28Z
 * compaction, and a pinned block is built only once per context.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { Harness, ROOT_CONVERSATION_ID, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CHANGED_CORRECTIONS_LEAD, NEW_CORRECTIONS_LEAD, NEW_CORRECTIONS_SECTION, newCorrectionLines, newCorrectionsText } from "../../src/durable/prime-prompt.ts";
import { threadRegistry } from "../../src/durable/registry.ts";
import { MODEL, textOf } from "./crash-scenario.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-new-corrections-"));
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
  return { agentDir, cwd, bundled, ledgerDir: join(agentDir, "browser-chat") };
}

type Row = { id: string; at: string; rule: string; [key: string]: unknown };
/** Changes the fixture's ledger file the way the chat service does: the whole file, replaced. */
function editLedger(ledgerDir: string, change: (rows: Row[]) => Row[]): void {
  const file = join(ledgerDir, "corrections.json");
  const ledger = JSON.parse(readFileSync(file, "utf8")) as { corrections: Row[] };
  writeFileSync(file, JSON.stringify({ corrections: change(ledger.corrections) }));
}
const correction = (id: string, at: string, rule: string): Row =>
  ({ id, at, chat: { id: "fixture", name: "fixture chat" }, words: "do it this way", rule, enforcedBy: "brief", ref: "", status: "active", theme: ["fixture"], repeats: [] });

const sectionsOf = (entries: readonly EntryRecord[]) =>
  entries.filter(entry => entry.kind === "pi.system").map(entry => (entry.model?.[0] as { sections?: Record<string, string | null> }).sections ?? {});
const count = (text: string, part: string) => text.split(part).length - 1;

test("the new lines are the rule lines the held block lacks, under one lead sentence, and nothing when the block holds them all", () => {
  const held = "[corrections] header\n- c2 Second rule.\n- c1 First rule.";
  assert.deepEqual(newCorrectionLines(held, "[corrections] header, reworded\n- c3 Third rule.\n- c2 Second rule.\n- c1 First rule."), ["- c3 Third rule."]);
  // A reworded line says it replaces the line with its id, apart from the new ones.
  assert.equal(newCorrectionsText(held, "[corrections] header\n- c3 Third rule.\n- c1 First rule, reworded."), `${NEW_CORRECTIONS_LEAD}\n- c3 Third rule.\n${CHANGED_CORRECTIONS_LEAD}\n- c1 First rule, reworded.`);
  assert.equal(newCorrectionsText(held, "[corrections] header\n- c1 First rule, reworded."), `${CHANGED_CORRECTIONS_LEAD}\n- c1 First rule, reworded.`);
  assert.equal(newCorrectionsText(held, held), "");
  assert.equal(newCorrectionsText(held, "[corrections] header\n- c1 First rule."), "", "a retired rule sends nothing");
  assert.equal(newCorrectionsText(held, ""), "");
});

test("a root gets a correction recorded after its block once at its next request, the block and the first system message stay, and a compaction does not send it twice", async () => {
  const f = fixture("root");
  const file = join(dir, "root.sqlite");
  const prompts: string[] = [];
  const firsts: string[] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 12 }, () => ({ messages }: { messages: Message[] }) => {
    prompts.push(getCurrentSystemPrompt(messages));
    firsts.push(getSystemMessageText(messages[0] as Parameters<typeof getSystemMessageText>[0]));
    return fauxAssistantMessage("ok");
  }));
  models.setProvider(faux.provider);
  const registry = threadRegistry({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, thread: { id: "t", file, name: () => "fixture chat", cwd: f.cwd } });
  const harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: f.cwd } });
  const ask = async (text: string) => {
    const settled = await (await root.submit({ type: "input", content: text }, context)).wait(context);
    assert.equal(settled.status, "done");
    return sectionsOf((await root.entries({ order: "ascending" }, 1000, undefined, context)).items);
  };

  // The first request of the context sends the block and the section, empty, right after it; an empty section adds nothing to the prompt.
  let systems = await ask("first");
  assert.equal(systems.length, 1);
  const keys = Object.keys(systems[0]!);
  assert.equal(keys[keys.indexOf("corrections") + 1], NEW_CORRECTIONS_SECTION);
  assert.equal(systems[0]![NEW_CORRECTIONS_SECTION], "");
  const block = systems[0]!.corrections!;
  assert.match(block, /^- c900 Fixture rule nobody holds yet\.$/m);
  assert.doesNotMatch(prompts[0]!, /corrections update/);

  // An unchanged ledger sends nothing.
  systems = await ask("second");
  assert.equal(systems.length, 1);

  // A new correction: one system entry with only the section, which holds the lead and the one line in the block's line form.
  editLedger(f.ledgerDir, rows => [...rows, correction("c901", "2026-11-29T16:47:00.000Z", "Read the frontend skills on your own. A second sentence the line leaves out.")]);
  systems = await ask("third");
  assert.equal(systems.length, 2);
  assert.deepEqual(systems[1], { [NEW_CORRECTIONS_SECTION]: `${NEW_CORRECTIONS_LEAD}\n- c901 Read the frontend skills on your own.` });
  assert.equal(firsts[2], firsts[0], "the first system message, the cached prefix, is unchanged");
  assert.equal(count(prompts[2]!, "- c901 "), 1);
  assert.ok(prompts[2]!.includes(`${block}\n\n${NEW_CORRECTIONS_LEAD}\n- c901 `), "the line follows the block, which is as first sent");

  // The next request, with no ledger change, sends nothing again.
  systems = await ask("fourth");
  assert.equal(systems.length, 2);
  assert.equal(count(prompts[3]!, "- c901 "), 1);

  // A second correction before the next compaction: the section goes once more, with both lines.
  editLedger(f.ledgerDir, rows => [...rows, correction("c902", "2026-11-29T17:10:00.000Z", "Measure our own side first.")]);
  systems = await ask("fifth");
  assert.equal(systems.length, 3);
  assert.deepEqual(systems[2], { [NEW_CORRECTIONS_SECTION]: `${NEW_CORRECTIONS_LEAD}\n- c902 Measure our own side first.\n- c901 Read the frontend skills on your own.` });

  // A compaction starts a new context: its block holds both lines, the section is empty again, and each line is in the prompt once.
  await harness.commit(async tx => {
    await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "summary of the earlier turns", timestamp: Date.now() }] } as never);
  }, context);
  systems = await ask("sixth");
  const baseline = systems.at(-1)!;
  assert.match(baseline.corrections!, /^- c902 Measure our own side first\.\n- c901 Read the frontend skills on your own\.$/m);
  assert.equal(baseline[NEW_CORRECTIONS_SECTION], "");
  assert.equal(count(prompts.at(-1)!, "- c901 "), 1);
  assert.doesNotMatch(prompts.at(-1)!, /corrections update/);
  const after = systems.length;
  systems = await ask("seventh");
  assert.equal(systems.length, after, "and the request after the compaction sends nothing");
  await harness.close(context);
});

test("a job gets a changed job rule at its next request, and a correction no job reads sends it nothing", async () => {
  const f = fixture("job");
  const file = join(dir, "job.sqlite");
  const childPrompts: string[] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 12 }, () => ({ messages }: { messages: Message[] }) => {
    const user = textOf(messages.find(m => m.role === "user")?.content ?? "");
    if (user.includes("child task")) {
      childPrompts.push(getCurrentSystemPrompt(messages));
      // Between the job's requests the ledger changes: first a rule no job reads, then the model rule a job's block holds (c31).
      if (childPrompts.length === 1) {
        editLedger(f.ledgerDir, rows => [...rows, correction("c901", "2026-11-29T16:47:00.000Z", "Read the frontend skills on your own.")]);
        return fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" });
      }
      if (childPrompts.length === 2) {
        editLedger(f.ledgerDir, rows => rows.map(row => (row.id === "c31" ? { ...row, rule: "Jobs run on Opus with high thinking." } : row)));
        return fauxAssistantMessage([fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage("child answer");
    }
    const last = messages.at(-1);
    const asked = last?.role === "user" && textOf(last.content) === "delegate";
    return asked ? fauxAssistantMessage([fauxToolCall("subagent", { task: "child task" })], { stopReason: "toolUse" }) : fauxAssistantMessage("ok");
  }));
  models.setProvider(faux.provider);
  let opened: Harness | undefined;
  const registry = threadRegistry({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, thread: { id: "t", file, name: () => "fixture chat", cwd: f.cwd, harness: () => opened } });
  const harness = opened = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: f.cwd } });
  const settled = await (await root.submit({ type: "input", content: "delegate" }, context)).wait(context);
  assert.equal(settled.status, "done");
  for (let i = 0; i < 200 && childPrompts.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(childPrompts.length, 3);
  assert.match(childPrompts[0]!, /^- c31 Jobs run on the chat's model\.$/m);
  assert.doesNotMatch(childPrompts[0]!, /corrections update/);
  assert.doesNotMatch(childPrompts[1]!, /corrections update|c901/, "a job's block holds only the job rules, so c901 sends it nothing");
  assert.ok(childPrompts[2]!.includes(`${CHANGED_CORRECTIONS_LEAD}\n- c31 Jobs run on Opus with high thinking.`), "a reworded rule says it replaces the line with its id");
  assert.match(childPrompts[2]!, /^- c31 Jobs run on the chat's model\.$/m, "the block is as first sent");
  await harness.close(context);
});
