/**
 * p604 (12-06): a durable thread's write and edit tool calls into a shared checkout reach the write journal, under the session id its
 * kernel journals with (PI_HOST_SESSION_ID, `harnessSessionOf`). On 12-05 job 1aa680c1 wrote apps/api-portal outreach.ts with the write
 * tool at 09:48:54Z and the journal held no record of it, so whose.mjs showed the file as unowned. write-journal.test.ts covers the kernel.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { threadEnv, threadRegistry } from "../../src/durable/registry.ts";
import { DurableRules } from "../../src/durable/rules.ts";
import { MODEL } from "./crash-scenario.ts";
import { context, entriesOf, results, say } from "./rlm-rig.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-tool-journal-")));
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

const checkout = join(dir, "checkout");
mkdirSync(join(checkout, "src"), { recursive: true });
spawnSync("git", ["init", "-q", checkout]);
writeFileSync(join(checkout, ".git/agent-shared-checkout"), `${checkout}\n`);
writeFileSync(join(checkout, "src/b.ts"), "export const b = 2;\n");

let rules: DurableRules;
before(async () => { rules = await DurableRules.load(); });
after(() => rmSync(dir, { recursive: true, force: true }));

const journal = () => {
  const folder = join(checkout, ".cache/agent-writes");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).flatMap(day => readdirSync(join(folder, day)).flatMap(name =>
    readFileSync(join(folder, day, name), "utf8").trim().split("\n").filter(Boolean).map(line => ({ file: name, ...JSON.parse(line) }))));
};
const blob = (path: string) => spawnSync("git", ["hash-object", path], { encoding: "utf8" }).stdout.trim();

test("a write and an edit tool call each journal one record under the thread's kernel session, and a failed edit none", async () => {
  const id = "604d0000-0000-4000-8000-000000000001";
  const file = join(dir, "threads", `${id}.sqlite`);
  const calls = [
    fauxToolCall("write", { path: "src/a.ts", content: "export const a = 1;\n" }, { id: "write-1" }),
    fauxToolCall("edit", { path: "src/b.ts", edits: [{ oldText: "b = 2", newText: "b = 3" }] }, { id: "edit-1" }),
    fauxToolCall("edit", { path: "src/b.ts", edits: [{ oldText: "not there", newText: "x" }] }, { id: "edit-2" }),
  ];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  faux.setResponses([...calls.map(one => () => fauxAssistantMessage([one], { stopReason: "toolUse" })), (_: { messages: Message[] }) => say("done")]);
  models.setProvider(faux.provider);
  let harness: Harness | undefined;
  const name = () => `thread ${id}`;
  const registry = threadRegistry(
    { agentDir: join(dir, "agent"), bundledSkillsDir: join(dir, "bundled"), ledgerDir: join(dir, "agent", "browser-chat"), thread: { id, file, name, cwd: checkout, harness: () => harness } },
    undefined,
    { thread: { id, file }, rules: rules.extension({ id, file, name, cwd: () => checkout, harness: () => harness }) },
  );
  harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry, env: threadEnv(id, () => checkout) }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd: checkout } });
  harness.resume();
  assert.equal((await (await root.submit({ type: "input", content: "go" }, context)).wait(context)).status, "done");
  const out = results(await entriesOf(harness, ROOT_CONVERSATION_ID as unknown as number));
  await harness.close(context);
  assert.deepEqual(out.map(r => r.isError === true), [false, false, true], JSON.stringify(out));
  const records = journal().map(({ ts, ...rest }) => (assert.equal(typeof ts, "number"), rest));
  assert.deepEqual(records, [
    { file: `${id}.jsonl`, session_id: id, path: "src/a.ts", tool: "write", blob: blob(join(checkout, "src/a.ts")), tool_use_id: "write-1" },
    { file: `${id}.jsonl`, session_id: id, path: "src/b.ts", tool: "edit", blob: blob(join(checkout, "src/b.ts")), tool_use_id: "edit-1" },
  ]);
});
