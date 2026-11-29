/**
 * A job's corrections block reads the job's task, as a Prime chat's job block does, and a thread whose cwd repo hides its skills from
 * Prime's list still gets them in a `repo-skills` section.
 *
 * On 11-30 the owner wrote of API portal's MCP page "it's absolute slop" and asked "why does he suck so bad at design?"
 * (#1128-api-portal-v2-dev p48, mx210zk0). `prime-prompt.ts` called `jobLedgerPrompt(ledger)` with no brief, so 0 of that agent's 51 UI job
 * prompts held the c48 line that names the frontend skill, and auto-sns-agent's `.prime/agent/settings.json` hides its 19 repo skills, so
 * none of the 51 listed one (~/work/designer-question/B.md). No UI brief gets a c48 line since 11-30: the app repo's design skills are listed
 * in every session through config/settings.shared.json, and blind jobs opened them from that list alone (~/work/p453-frontend-skills-auto/).
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { HEAVY_COMPUTE_RULE_LINE, TOKEN_COST_RULE_LINE } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";
import { primePromptParts, primeSystemPrompt } from "../../src/durable/prime-prompt.ts";
import { threadRegistry } from "../../src/durable/registry.ts";
import { MODEL, textOf } from "./crash-scenario.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-job-brief-"));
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

// From frontend bro's 'dashboard first run' brief, 10-19, which got the c48 line until 11-30. No UI brief gets a line now: the app repo's design
// skills are in every session's skill list.
const DASHBOARD_FIRST_RUN = "My read: work on Staging's Dashboards Home (home/dashboard-final) for two cases. Rules: one long-lived builder per part (the to-do card, " +
  "the bare-bones layout and empty states, the live stream). Shared components (c78), the shared motion kit ($lib/ui/motion), and blue only for main " +
  "actions (c95). Where things run: localhost:5180 is pm2 virev-demo. Take shots in an Aside tab with the aside-browser skill.";
// Cut from API portal's 'section mcp' brief, 11-29. A portal brief gets no line of its own: the frontend skill is in every session's skill list.
const MCP_SECTION = "Owner's words (verbatim): #1128-api-portal-v2-dev p19, with a screenshot of the dev portal /dashboard/keys page: \"and redesign EACH " +
  "section one-by-one each with subagent to follow Virev style guidelines\". My read: you own ONE dashboard section of api.virev.ai (apps/api-portal). " +
  "Before you write a card, table, empty state, page header or button, look for it in packages/ui and reuse it. Your section: MCP.";
// From legacy/prime/user-history/test/token-cost-c157.test.ts and heavy-compute-d1.test.ts.
const CLASSIFY_COST = "Owner's words: \"can you give a cost estimate if we ran it now with some model like deepseek flash, Jev, gpt luna.\" (B) per-profile " +
  "cost measured, not guessed: record input text tokens, image tokens, output tokens, latency and failures per model. (C) price: per-model prices, " +
  "batch or cache discounts, then the total to classify the 1k+ creators (65.6M) and all read accounts (179M).";
const T5_BRIEF = "Your unit: SEQ2SEQ flan-t5. Models: google/flan-t5-small, then flan-t5-base. 1. While the data job runs, set up the Mac venv and " +
  "measure batch generation throughput on MPS (batch 64 to 256, real input length, greedy decoding) with the base checkpoint, holding the GPU timing lock.";
const BACKEND = "Task: price moving the census table to the main drive: the disk cost per TB, the copy time and the B2 bill for a month.";

test("a job's corrections block takes the c157 and d1 lines its task calls for, and a backend task, a UI task and a root get none", async () => {
  const f = fixture("lines");
  const base = { agentDir: f.agentDir, cwd: f.cwd, depth: 1, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, skip: new Set(["harness"] as const) };
  const corrections = async (task?: string, depth = 1) =>
    (await primePromptParts({ ...base, depth, ...(task ? { task } : {}) })).find(part => part.key === "corrections")!.text;
  assert.ok((await corrections(`[task from parent]\n\n${CLASSIFY_COST}`)).split("\n").includes(TOKEN_COST_RULE_LINE));
  assert.ok((await corrections(`[task from parent]\n\n${T5_BRIEF}`)).split("\n").includes(HEAVY_COMPUTE_RULE_LINE));
  const ui = [MCP_SECTION, DASHBOARD_FIRST_RUN].map(brief => corrections(`[task from parent]\n\n${brief}`));
  for (const text of [await corrections(BACKEND), await corrections(), ...await Promise.all(ui), await corrections(CLASSIFY_COST, 0)]) {
    assert.doesNotMatch(text, /^- (?:c48|c157|d1) /m);
  }
});

test("a subagent started with a cost task reads the c157 line in its first prompt, and the thread's root does not", async () => {
  const f = fixture("thread");
  const file = join(dir, "thread.sqlite");
  const rootPrompts: string[] = [];
  const childPrompts: string[] = [];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses(Array.from({ length: 6 }, () => ({ messages }: { messages: Message[] }) => {
    const user = textOf(messages.find(m => m.role === "user")?.content ?? "");
    if (user.includes("can you give a cost estimate")) {
      childPrompts.push(getCurrentSystemPrompt(messages));
      return fauxAssistantMessage("child answer");
    }
    rootPrompts.push(getCurrentSystemPrompt(messages));
    // The child's answer comes back to the root as an input, so only the owner's ask starts a subagent.
    const last = messages.at(-1);
    const asked = last?.role === "user" && textOf(last.content) === "delegate";
    return asked ? fauxAssistantMessage([fauxToolCall("subagent", { task: CLASSIFY_COST })], { stopReason: "toolUse" }) : fauxAssistantMessage("ok");
  }));
  models.setProvider(faux.provider);
  // The registry reads a job's task through the thread's harness, as threads.ts wires it.
  let opened: Harness | undefined;
  const registry = threadRegistry({ agentDir: f.agentDir, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir, thread: { id: "t", file, name: () => "fixture chat", cwd: f.cwd, harness: () => opened } });
  const harness = opened = await Harness.open(await openNodeSqliteStorage(file), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: f.cwd } });
  const settled = await (await root.submit({ type: "input", content: "delegate" }, context)).wait(context);
  assert.equal(settled.status, "done");
  for (let i = 0; i < 200 && !childPrompts.length; i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(childPrompts.length, 1);
  assert.match(childPrompts[0]!, /Recursive agent depth: 1\n/);
  assert.ok(childPrompts[0]!.split("\n").includes(TOKEN_COST_RULE_LINE), "the job's corrections block holds the token cost line");
  assert.ok(!rootPrompts[0]!.split("\n").includes(TOKEN_COST_RULE_LINE));
  await harness.close(context);
});

const skillFile = (name: string, description: string) => `---\nname: ${name}\ndescription: '${description}'\n---\n\n# ${name}\n`;

test("a repo that hides its skills from Prime's list gets them in the repo-skills section of a work root and a job, and not of a comm root", async () => {
  const f = fixture("repo-skills");
  const skills = join(f.cwd, ".agents", "skills");
  mkdirSync(join(skills, "workflows", "frontend-implementation"), { recursive: true });
  mkdirSync(join(skills, "stack", "convex"), { recursive: true });
  mkdirSync(join(skills, "repo", "manual-only"), { recursive: true });
  writeFileSync(join(skills, "workflows", "frontend-implementation", "SKILL.md"), skillFile("frontend-implementation", "Use at plan time for any UI design, redesign or build in a repo app."));
  writeFileSync(join(skills, "stack", "convex", "SKILL.md"), skillFile("convex", "Use when designing or changing anything under convex/."));
  writeFileSync(join(skills, "repo", "manual-only", "SKILL.md"), "---\nname: manual-only\ndescription: 'Run by hand.'\ndisable-model-invocation: true\n---\n");
  const input = { agentDir: f.agentDir, cwd: join(f.cwd, "apps"), depth: 0, bundledSkillsDir: f.bundled, ledgerDir: f.ledgerDir };
  mkdirSync(input.cwd);
  const keys = async (extra: object = {}) => new Map((await primePromptParts({ ...input, ...extra })).map(part => [part.key, part.text]));

  // Listed by Prime's own loader: the skills sit in Prime's list and no second list follows.
  const open = await keys();
  assert.match(open.get("skills")!, /<name>frontend-implementation<\/name>/);
  assert.equal(open.has("repo-skills"), false);

  // Hidden by the repo's Prime settings, as in auto-sns-agent: Prime's part is the same as with no repo skills, and the section lists them.
  mkdirSync(join(input.cwd, ".prime", "agent"), { recursive: true });
  writeFileSync(join(input.cwd, ".prime", "agent", "settings.json"), JSON.stringify({ skills: ["!../../../.agents/skills/**"] }));
  // The loaded resources are kept until a watched file changes; the new settings file sits under the watched `.prime` folder.
  const hidden = await keys();
  assert.doesNotMatch(hidden.get("skills")!, /frontend-implementation/);
  const section = hidden.get("repo-skills")!;
  assert.ok(section.startsWith(`# Repo skills\n\nThe skills of the repo at ${f.cwd}, listed like the skills above.`));
  assert.match(section, new RegExp(`<name>frontend-implementation</name>\\n {4}<type>markdown</type>\\n {4}<description>Use at plan time for any UI design, redesign or build in a repo app\\.</description>\\n {4}<location>${join(skills, "workflows/frontend-implementation/SKILL.md")}</location>`));
  assert.match(section, /<name>convex<\/name>/);
  assert.doesNotMatch(section, /manual-only/);
  assert.deepEqual([...hidden.keys()].slice(-5), ["skills", "repo-skills", "harness", "corrections", "writing"]);
  assert.doesNotMatch(await primeSystemPrompt(input), /Repo skills|frontend-implementation/, "Prime's own part stays Prime's");
  assert.ok((await keys({ depth: 1 })).has("repo-skills"), "a job gets it too");
  assert.equal((await keys({ comm: true })).has("repo-skills"), false, "a comm root opens no file");
});
