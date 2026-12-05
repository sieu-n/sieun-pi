/**
 * An agent whose `agent.ref` says `rulesAt: "before-write"` gets a path-scoped rule file before its first write or edit tool call under the
 * rule's paths runs (`scoped-rules.ts` rulesBeforeWrite, board step p604). On 12-05 job 1aa680c1 wrote apps/api-portal outreach.ts in place
 * with the write tool and got app-api-portal.md, which says to use swap-in.mjs, only on that write's result; the portal answered 500 until
 * it put HEAD back 8 s later. The call is held once with the rule and runs when sent again; a write sent again with empty content runs
 * with the held content.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { AGENT_REF_DOC } from "../../src/durable/agent-profile.ts";
import { ChatDoc } from "../../src/durable/chat-doc.ts";
import { threadEnv, threadRegistry } from "../../src/durable/registry.ts";
import { DurableRules } from "../../src/durable/rules.ts";
import { ScopedRulesDoc } from "../../src/durable/scoped-rules.ts";
import { MODEL } from "./crash-scenario.ts";
import { context, entriesOf, results, say } from "./rlm-rig.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-rules-before-write-")));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
process.env.GLOBAL_RULES_LOG = join(dir, "global-rules.log");
process.env.AGENT_CHAT_DATA_DIR = join(dir, "chat");
for (const key of ["GLOBAL_RULES", "GLOBAL_RULES_GUARD", "OWNER_OK", "RLM_SESSION_DIR", "AGENT_WRITES_ROOT"]) delete process.env[key];
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
mkdirSync(join(dir, "threads"));
mkdirSync(join(dir, "bundled"));

/** A repo with a rule for the .ts files under src, one .ts file and one doc. */
function repo(name: string): string {
  const cwd = join(dir, name);
  for (const folder of [".claude/rules", ".git", "src", "docs"]) mkdirSync(join(cwd, folder), { recursive: true });
  writeFileSync(join(cwd, ".claude/rules/ts.md"), "---\npaths:\n  - 'src/**/*.ts'\n---\n\nUse strict types.\n");
  writeFileSync(join(cwd, "src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(cwd, "docs/readme.md"), "# Fixture\n");
  return cwd;
}

const HELD = /^Held once, not written yet, so you can read \.claude\/rules\/ts\.md, which covers (\S+)\. It is below\. Send the same call again and it goes through\./;
const rulesIn = (text: string) => text.split("(rule from .claude/rules").length - 1;
const ref = (at?: string) => ({ agent: "ag_portal", dir: join(dir, "agents", "portal"), role: "job", ...at ? { rulesAt: at } : {} });

// A user rule, as ~/.claude/rules/typescript.md is, for the files under any src/user folder.
mkdirSync(join(process.env.HOME, ".claude/rules"), { recursive: true });
writeFileSync(join(process.env.HOME, ".claude/rules/user.md"), "---\npaths:\n  - '**/src/user/**'\n---\n\nThe user's own rule.\n");

let rules: DurableRules;
before(async () => { rules = await DurableRules.load(); });
after(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `calls` one per round in a thread at `cwd` whose agent ref is `agentRef`, and returns each call's result and the rules held. */
async function run(id: string, cwd: string, agentRef: object, calls: ReturnType<typeof fauxToolCall>[]) {
  const file = join(dir, "threads", `${id}.sqlite`);
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses([...calls.map(one => () => fauxAssistantMessage([one], { stopReason: "toolUse" })), () => say("done")]);
  models.setProvider(faux.provider);
  let harness: Harness | undefined;
  const name = () => `thread ${id}`;
  const registry = threadRegistry(
    { agentDir: join(dir, "agent"), bundledSkillsDir: join(dir, "bundled"), ledgerDir: join(dir, "agent", "browser-chat"), thread: { id, file, name, cwd, harness: () => harness } },
    undefined,
    { thread: { id, file }, rules: rules.extension({ id, file, name, cwd: () => cwd, harness: () => harness }) },
  );
  harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry, env: threadEnv(id, () => cwd) }, context);
  const open = harness;
  const root = await open.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd } });
  await open.commit(async tx => { (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, AGENT_REF_DOC, null)).value = agentRef as never; }, context);
  open.resume();
  assert.equal((await (await root.submit({ type: "input", content: "go" }, context)).wait(context)).status, "done");
  const out = results(await entriesOf(open, ROOT_CONVERSATION_ID as unknown as number));
  const held = ((await open.snapshot(ScopedRulesDoc, ROOT_CONVERSATION_ID as ConversationId, context))?.held ?? []).map(rule => rule.file.split("/").at(-1));
  await open.close(context);
  return { out, held };
}

test("with rulesAt \"before-write\" the first write under a rule's path is held with the rule and the file stays, and the same write sent again runs", async () => {
  const cwd = repo("held-write");
  const write = (content: string) => fauxToolCall("write", { path: "src/a.ts", content });
  const { out, held } = await run("604e0000-0000-4000-8000-000000000001", cwd, ref("before-write"), [
    fauxToolCall("write", { path: "docs/readme.md", content: "# Changed\n" }),
    write("export const a = 2;\n"),
    write("export const a = 2;\n"),
    fauxToolCall("edit", { path: "src/a.ts", edits: [{ oldText: "a = 2", newText: "a = 3" }] }),
  ]);
  assert.equal(out.length, 4);
  assert.ok(!out[0]!.isError && rulesIn(out[0]!.text) === 0, "a write outside the rule's paths runs at once");
  assert.equal(out[1]!.isError, true);
  assert.equal(HELD.exec(out[1]!.text)?.[1], "src/a.ts", out[1]!.text);
  assert.ok(out[1]!.text.includes('To skip repeating the content, send write with the same path and content "".'));
  assert.ok(out[1]!.text.includes("Use strict types.") && rulesIn(out[1]!.text) === 1, out[1]!.text);
  assert.ok(!out[1]!.text.includes("blocked"), out[1]!.text);
  assert.ok(!out[2]!.isError && rulesIn(out[2]!.text) === 0, out[2]!.text);
  assert.ok(!out[3]!.isError && rulesIn(out[3]!.text) === 0, out[3]!.text);
  assert.equal(readFileSync(join(cwd, "src/a.ts"), "utf8"), "export const a = 3;\n");
  assert.deepEqual(held, ["ts.md"]);
});

test("a held edit runs when sent again", async () => {
  const cwd = repo("held-edit");
  const edit = fauxToolCall("edit", { path: join(cwd, "src/a.ts"), edits: [{ oldText: "a = 1", newText: "a = 2" }] });
  const { out } = await run("604e0000-0000-4000-8000-000000000002", cwd, ref("before-write"), [edit, { ...edit, id: "edit-again" }]);
  assert.match(out[0]!.text, HELD);
  assert.ok(!out[0]!.text.includes("To skip repeating"), out[0]!.text);
  assert.ok(!out[1]!.isError, out[1]!.text);
  assert.equal(readFileSync(join(cwd, "src/a.ts"), "utf8"), "export const a = 2;\n");
});

test("a held write sent again with empty content writes the held content once, and a later empty write runs as written", async () => {
  const cwd = repo("held-resend");
  const { out } = await run("604e0000-0000-4000-8000-000000000003", cwd, ref("before-write"), [
    fauxToolCall("write", { path: "src/b.ts", content: "export const b = 2;\n" }),
    fauxToolCall("write", { path: "src/b.ts", content: "" }),
    fauxToolCall("read", { path: "src/b.ts" }),
    fauxToolCall("write", { path: "src/b.ts", content: "" }),
  ]);
  assert.match(out[0]!.text, HELD);
  assert.ok(!out[1]!.isError, out[1]!.text);
  assert.equal(out[2]!.text, "export const b = 2;\n", "the resend wrote the content the held call carried");
  assert.ok(!out[3]!.isError, out[3]!.text);
  assert.equal(readFileSync(join(cwd, "src/b.ts"), "utf8"), "", "a later empty write runs as written");
});

test("a user rule under ~/.claude/rules holds no call: alone it comes on the write's result, and beside the checkout's rule on the resend's result", async () => {
  const cwd = repo("user-rule");
  mkdirSync(join(cwd, "src/user"));
  const alone = await run("604e0000-0000-4000-8000-000000000007", cwd, ref("before-write"), [fauxToolCall("write", { path: "src/user/notes.md", content: "# Notes\n" })]);
  assert.ok(!alone.out[0]!.isError && alone.out[0]!.text.includes("The user's own rule.") && rulesIn(alone.out[0]!.text) === 1, alone.out[0]!.text);
  assert.equal(readFileSync(join(cwd, "src/user/notes.md"), "utf8"), "# Notes\n");
  const write = fauxToolCall("write", { path: "src/user/a.ts", content: "export const a = 1;\n" });
  const { out, held } = await run("604e0000-0000-4000-8000-000000000008", cwd, ref("before-write"), [write, { ...write, id: "write-again" }]);
  assert.match(out[0]!.text, HELD);
  assert.ok(out[0]!.text.includes("Use strict types.") && !out[0]!.text.includes("The user's own rule.") && rulesIn(out[0]!.text) === 1, out[0]!.text);
  assert.ok(!out[1]!.isError && out[1]!.text.includes("The user's own rule.") && rulesIn(out[1]!.text) === 1, out[1]!.text);
  assert.deepEqual(held.sort(), ["ts.md", "user.md"]);
});

test("by default and with rulesAt \"write\" the first write runs and carries the rule on its result", async () => {
  for (const [at, id] of [[undefined, "604e0000-0000-4000-8000-000000000005"], ["write", "604e0000-0000-4000-8000-000000000006"]] as const) {
    const cwd = repo(`default-${at ?? "none"}`);
    const { out } = await run(id, cwd, ref(at), [fauxToolCall("write", { path: "src/a.ts", content: "export const a = 2;\n" })]);
    assert.ok(!out[0]!.isError && rulesIn(out[0]!.text) === 1, out[0]!.text);
    assert.equal(readFileSync(join(cwd, "src/a.ts"), "utf8"), "export const a = 2;\n");
  }
});
