/**
 * The scoped rule check reads an ipython cell's paths from the folder the cell started in. It runs in `afterTool`, when the kernel's cwd
 * report already names where the cell ended, so before the fix a cell with `os.chdir('src')` had the chdir applied a second time and a
 * cell that chdirs at its end had its first part read in the folder it moved to. A 3-day scan of us-metal02's threads on 12-03 found 41
 * such cells in 35 conversations.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness, ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { threadEnv, threadRegistry } from "../../src/durable/registry.ts";
import { DurableRlm, type RlmThread } from "../../src/durable/rlm.ts";
import { DurableRules } from "../../src/durable/rules.ts";
import { ScopedRulesDoc } from "../../src/durable/scoped-rules.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, context, entriesOf, results, rlmOptions, say } from "./rlm-rig.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-cell-start-")));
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

/** A repo with one rule for the .ts files under src and no shared-checkout mark, so no write journal finds the file for the check. */
function repo(name: string): string {
  const cwd = join(dir, name);
  for (const folder of [".claude/rules", ".git", "src/lib"]) mkdirSync(join(cwd, folder), { recursive: true });
  writeFileSync(join(cwd, ".claude/rules/ts.md"), "---\npaths:\n  - 'src/**/*.ts'\n---\n\nUse strict types.\n");
  writeFileSync(join(cwd, "src/lib/a.ts"), "export const a = 1;\n");
  return cwd;
}

let rlm: DurableRlm;
let rules: DurableRules;
before(async () => {
  await testPython();
  rlm = await DurableRlm.load(rlmOptions(dir));
  rules = await DurableRules.load();
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs `code` as the one cell of a thread at `cwd` and returns the rule files its root conversation holds after it. */
async function held(id: string, cwd: string, code: string): Promise<string[]> {
  let harness: Harness | undefined;
  const file = join(dir, "threads", `${id}.sqlite`);
  const name = () => `thread ${id}`;
  const thread: RlmThread = { id, file, name, cwd, harness: () => harness };
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  let step = 0;
  faux.setResponses(Array.from({ length: 5 }, () => () => (step++ === 0 ? cell(code) : say("done"))));
  models.setProvider(faux.provider);
  const registry = threadRegistry(undefined, undefined, { thread: { id, file }, rlm: rlm.extension(thread), rules: rules.extension({ id, file, name, cwd: () => cwd, harness: () => harness }) });
  harness = await Harness.open(await openNodeSqliteStorage(file), { models, registry, env: threadEnv(id, () => cwd) }, context);
  const open = harness;
  try {
    const root = await open.root(context, { agent: { model: MODEL, thinkingLevel: "off", cwd } });
    open.resume();
    await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
    const out = results(await entriesOf(open));
    assert.match(out[0]?.text ?? "", /wrote/, "the cell ran");
    return ((await open.snapshot(ScopedRulesDoc, ROOT_CONVERSATION_ID as unknown as ConversationId, context))?.held ?? []).map(rule => rule.file.split("/").at(-1)!);
  } finally {
    await open.close(context);
    await rlm.closeThread(id, "idle");
  }
}

test("a cell that writes src/lib/a.ts and stays loads the rule for src/**/*.ts", async () => {
  const cwd = repo("no-chdir");
  const code = "open('src/lib/a.ts', 'w').write('export const a = 4;\\n')\nprint('wrote')";
  assert.deepEqual(await held("5c0ed000-0000-4000-8000-0000000000c0", cwd, code), ["ts.md"]);
});

test("a cell's relative os.chdir is applied once: a write to lib/a.ts after os.chdir('src') loads the rule for src/**/*.ts", async () => {
  const cwd = repo("relative-chdir");
  const code = "import os\nos.chdir('src')\nopen('lib/a.ts', 'w').write('export const a = 2;\\n')\nprint('wrote')";
  assert.deepEqual(await held("5c0ed000-0000-4000-8000-0000000000c1", cwd, code), ["ts.md"]);
});

test("a cell that writes src/lib/a.ts and then chdirs away has its write read in the folder it started in", async () => {
  const cwd = repo("chdir-after");
  const code = `import os\nopen('src/lib/a.ts', 'w').write('export const a = 3;\\n')\nos.chdir(${JSON.stringify(dir)})\nprint('wrote')`;
  assert.deepEqual(await held("5c0ed000-0000-4000-8000-0000000000c2", cwd, code), ["ts.md"]);
});
