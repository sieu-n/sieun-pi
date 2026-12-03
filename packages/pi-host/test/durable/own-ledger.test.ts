/**
 * A test agent's correction_add writes its own copy of the corrections ledger, `corrections.json` beside its folder (`own-ledger.ts`), and never
 * the owner's ledger or the file its driver named, which serves many runs. The copy starts as the named file, else the owner's ledger.
 * Every later read by the agent sees the new record: its prompt's corrections block, its fence's file at the owner's ledger path, the
 * board skill's `corrections()` and pi-host's read tool. A second write keeps the file's inode, so a running fence's bind shows it too.
 * A real agent's correction_add writes the owner's ledger as before.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/own-ledger.test.ts
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { applyCorrection, parseCorrectionCall, type Ledger } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";
import type { AgentRef } from "../../src/durable/agent-profile.ts";
import { loadPrimeChat, primeChatTools, type ChatThread, type PrimeChat } from "../../src/durable/prime-chat.ts";
import { conversationPromptInput, primePromptParts } from "../../src/durable/prime-prompt.ts";
import { FencedEnv, fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";

/** The board skill in the checkout, on pi-host's PYTHONPATH here, which a fence shows read-only (fence.ts `homeAllowed`). */
const BOARD_SRC = join(import.meta.dirname, "../../../../skills/board/src");
process.env.PYTHONPATH = BOARD_SRC;

const context = BACKGROUND_CONTEXT;
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-own-ledger-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const home = join(dir, "home");
mkdirSync(home);
process.env.HOME = home;
// No hosts registry, so the extension finds no remote chat host and writes this box's ledger, as on the chat host itself.
process.env.SIEUN_PI_HOSTS = join(dir, "no-hosts.json");
for (const name of ["AGENT_CHAT_SHARED_DIR", "AGENT_CHAT_DATA_DIR", "PI_HOST_THREAD", "CORRECTIONS_LEDGER"]) delete process.env[name];
const agentDir = join(dir, "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;

/** A ledger of two rules, each worded so a test can tell which file a read came from. */
function ledger(tag: string): string {
  const out: Ledger = { corrections: [] };
  for (const [i, theme] of ["deploy staging", "post length"].entries()) {
    const call = parseCorrectionCall({ words: `${tag} words ${i}`, rule: `The ${tag} rule ${i}.`, theme, ref: "pending" });
    applyCorrection(out, call, { id: `chat-${tag}`, name: tag }, `2026-12-0${i + 1}T00:00:00.000Z`);
  }
  return JSON.stringify(out);
}

const ledgerDir = join(home, ".prime", "agent", "browser-chat");
const owners = join(ledgerDir, "corrections.json");
mkdirSync(ledgerDir, { recursive: true });
writeFileSync(owners, ledger("owner"));
const named = join(home, "work", "run-1", "ledger.json");
mkdirSync(join(home, "work", "run-1"), { recursive: true });
writeFileSync(named, ledger("named"));
const hash = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

let chat: PrimeChat;
before(async () => {
  chat = await loadPrimeChat({ agentDir, dataDir: ledgerDir });
});

/** Runs the thread's correction_add as pi-durable does, with `ref` as the thread's agent.ref. */
async function correctionAdd(ref: AgentRef, params: Record<string, unknown>): Promise<string> {
  const thread: ChatThread = { id: `thread-${ref.agent}`, name: () => `thread ${ref.agent}`, file: join(dir, "t.sqlite"), cwd: home, harness: () => undefined };
  const tool = primeChatTools(chat, thread).find(registration => registration.name === "correction_add")!;
  const api = { callId: "call-1", conversationId: ROOT_CONVERSATION_ID, output: () => {}, snapshot: async () => ({ value: ref }) };
  const result = await tool.execute(params as never, api as never, context);
  const text = (result as { output?: { text?: string }[] }).output?.map(part => part.text ?? "").join("") ?? "";
  assert.ok(!(result as { isError?: boolean }).isError, text);
  return text;
}

const NEW = { words: "never ship on fridays", rule: "Ship no release on a Friday.", theme: "friday release ship", ref: "pending" };

/** The corrections sections of the agent's prompt. */
async function block(agent: AgentRef): Promise<string> {
  const bundled = join(dir, "bundled");
  mkdirSync(bundled, { recursive: true });
  const parts = await primePromptParts(conversationPromptInput({ agentDir, bundledSkillsDir: bundled, ledgerDir }, { conversationId: ROOT_CONVERSATION_ID, cwd: home, agent }));
  return parts.filter(part => part.key.startsWith("corrections")).map(part => part.text).join("\n");
}

/** What a fenced shell and the board skill's corrections() in it read at the owner's ledger path. */
function fencedRead(agent: AgentRef): string {
  const argv = fenceArgv(fenceOf(agent, {}, home, "linux"), "linux");
  const script = [`cat ${owners}; echo`, `echo env=$CORRECTIONS_LEDGER`, `python3 -c 'import board; print(board.corrections())'`].join("; ");
  // A kernel's PRIME_AGENT_CODING_AGENT_DIR is pi-host's agent folder, ~/.prime/agent on every box, where the board skill reads the ledger.
  const env = { ...process.env, HOME: home, PYTHONPATH: BOARD_SRC, PRIME_AGENT_CODING_AGENT_DIR: join(home, ".prime", "agent") };
  const run = spawnSync(argv[0]!, [...argv.slice(1), "sh", "-c", script], { encoding: "utf8", env });
  return `${run.stdout}\n${run.stderr}`;
}

for (const [label, source] of [["a named file", named], ["no named file", owners]] as const) {
  test(`a test agent with ${label}: correction_add writes its own copy, leaves both ledgers as they were, and every later read sees the record`, async () => {
    const folder = join(home, "agents", label.replace(/ /g, "-"));
    mkdirSync(folder, { recursive: true });
    const ref: AgentRef = { agent: `ag_${label.replace(/ /g, "-")}`, dir: folder, role: "work", test: true, ...source === named ? { corrections: named } : {} };
    const before = { owners: hash(owners), named: hash(named) };
    const tag = source === named ? "named" : "owner";

    assert.match(await correctionAdd(ref, NEW), /^Recorded c3: Ship no release on a Friday\./);
    assert.deepEqual({ owners: hash(owners), named: hash(named) }, before, "neither the owner's ledger nor the named file changed");
    const own = join(ownFolder(folder), "corrections.json");
    const copy = JSON.parse(readFileSync(own, "utf8")) as Ledger;
    assert.deepEqual(copy.corrections.map(entry => entry.rule), [`The ${tag} rule 0.`, `The ${tag} rule 1.`, "Ship no release on a Friday."]);
    assert.deepEqual(copy.corrections[2]!.chat, { id: `thread-${ref.agent}`, name: `thread ${ref.agent}` });

    const shown = await block(ref);
    assert.match(shown, /- c3 Ship no release on a Friday\./, shown);
    assert.match(shown, new RegExp(`The ${tag} rule 0`), shown);

    const inode = statSync(own).ino;
    assert.match(await correctionAdd(ref, { words: "say times in KST", rule: "Give times in KST.", theme: "time zone kst", ref: "pending" }), /^Recorded c4:/);
    assert.equal(statSync(own).ino, inode, "a write keeps the file, so a running fence's bind shows it");
    assert.deepEqual({ owners: hash(owners), named: hash(named) }, before);

    if (process.platform === "linux") {
      const seen = fencedRead(ref);
      assert.match(seen, /Ship no release on a Friday/, seen);
      assert.match(seen, /^ {2}c4 Give times in KST\./m, seen);
      // The copy sits beside its folder, outside what the fence shows, so the board skill reads it at the owner's path.
      assert.match(seen, /^env=\n/m, seen);
      const fence = fenceOf(ref, {}, home, "linux");
      const read = await new FencedEnv({ cwd: home }, fence).readTextFile(owners, context);
      assert.ok(read.ok && read.value === readFileSync(own, "utf8"), "pi-host's read tool gets the copy at the owner's path");
    }
    const mac = fenceOf(ref, {}, home, "darwin");
    assert.equal(mac.ledger?.file, own);
    assert.ok(mac.hidden.includes(owners));
  });
}

test("a fence made before any write starts the copy, and the first correction_add then writes that copy", async () => {
  const folder = join(home, "agents", "fence-first");
  const ref: AgentRef = { agent: "ag_fence-first", dir: folder, role: "comm", room: "dm_fence-first", work: "w1", test: true, corrections: named };
  const fence = fenceOf(ref, {}, home, "darwin");
  const own = join(ownFolder(folder), "corrections.json");
  assert.equal(fence.ledger?.file, own);
  assert.equal(readFileSync(own, "utf8"), readFileSync(named, "utf8"));
  const inode = statSync(own).ino;
  await correctionAdd(ref, NEW);
  assert.equal(statSync(own).ino, inode);
  assert.match(readFileSync(own, "utf8"), /Ship no release on a Friday/);
  assert.match(readFileSync(named, "utf8"), /^(?!.*Friday)/s);
});

test("a real agent's correction_add writes the owner's ledger as before", async () => {
  const folder = join(home, "agents", "real");
  mkdirSync(folder, { recursive: true });
  const named0 = hash(named);
  assert.match(await correctionAdd({ agent: "ag_real", dir: folder, role: "work" }, NEW), /^Recorded c3: Ship no release on a Friday\./);
  assert.match(readFileSync(owners, "utf8"), /Ship no release on a Friday/);
  assert.equal(existsSync(join(ownFolder(folder), "corrections.json")), false);
  assert.equal(hash(named), named0);
});
