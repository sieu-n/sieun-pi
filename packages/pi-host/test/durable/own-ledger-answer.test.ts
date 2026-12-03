/**
 * A test agent's correction_add answers with what happened to its own ledger copy (`own-ledger.ts`): the record and its id. Nothing refines
 * on that copy, so the answer never says the service refines the global harness, and it names no test, copy, fence or overlay, which a
 * real agent's answer never names either. A real agent's answer still carries the refine line.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/own-ledger-answer.test.ts
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { AUTO_REFINE } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";
import type { AgentRef } from "../../src/durable/agent-profile.ts";
import { loadPrimeChat, primeChatTools, type ChatThread, type PrimeChat } from "../../src/durable/prime-chat.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-own-ledger-answer-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const home = join(dir, "home");
mkdirSync(home);
process.env.HOME = home;
process.env.SIEUN_PI_HOSTS = join(dir, "no-hosts.json");
for (const name of ["AGENT_CHAT_SHARED_DIR", "AGENT_CHAT_DATA_DIR", "PI_HOST_THREAD", "CORRECTIONS_LEDGER"]) delete process.env[name];
const agentDir = join(dir, "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
const ledgerDir = join(home, ".prime", "agent", "browser-chat");
mkdirSync(ledgerDir, { recursive: true });
writeFileSync(join(ledgerDir, "corrections.json"), JSON.stringify({ corrections: [] }));

let chat: PrimeChat;
before(async () => {
  chat = await loadPrimeChat({ agentDir, dataDir: ledgerDir });
});

async function correctionAdd(ref: AgentRef, params: Record<string, unknown>): Promise<string> {
  const thread: ChatThread = { id: `thread-${ref.agent}`, name: () => `thread ${ref.agent}`, file: join(dir, "t.sqlite"), cwd: home, harness: () => undefined };
  const tool = primeChatTools(chat, thread).find(registration => registration.name === "correction_add")!;
  const api = { callId: "call-1", conversationId: ROOT_CONVERSATION_ID, output: () => {}, snapshot: async () => ({ value: ref }) };
  const result = await tool.execute(params as never, api as never, BACKGROUND_CONTEXT);
  const text = (result as { output?: { text?: string }[] }).output?.map(part => part.text ?? "").join("") ?? "";
  assert.ok(!(result as { isError?: boolean }).isError, text);
  return text;
}

const NEW = { words: "never ship on fridays", rule: "Ship no release on a Friday.", theme: "friday release ship", ref: "pending" };
const AGENT_WORDS = /global harness|\/refine|\btest\b|fenc|\bcop(y|ies)\b|overlay|sandbox/i;

test("a test agent's correction_add answers with the record and its id, and no refine line or word about its setup", async () => {
  const folder = join(home, "agents", "walk");
  mkdirSync(folder, { recursive: true });
  const ref: AgentRef = { agent: "ag_walk", dir: folder, role: "work", test: true };
  const added = await correctionAdd(ref, NEW);
  assert.match(added, /^Recorded c1: Ship no release on a Friday\./);
  assert.doesNotMatch(added, AGENT_WORDS, added);
  const repeat = await correctionAdd(ref, { ...NEW, words: "again: no friday ships" });
  assert.match(repeat, /^Repeat of c1 /);
  assert.doesNotMatch(repeat, AGENT_WORDS, repeat);
});

test("a real agent's correction_add answer keeps the refine line", async () => {
  const folder = join(home, "agents", "real");
  mkdirSync(folder, { recursive: true });
  const added = await correctionAdd({ agent: "ag_real", dir: folder, role: "work" }, NEW);
  assert.ok(added.includes(AUTO_REFINE), added);
});
