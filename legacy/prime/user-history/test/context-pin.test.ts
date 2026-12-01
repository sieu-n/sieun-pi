// 11-16 to 11-30 on us-metal02: a reload or worker start rebuilt a Prime session's system prompt from the files on disk, so one new line in
// ~/.prime/agent/AGENTS.md made the next call write the whole prompt to the cache again (p467). This runs the extension's real hooks.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHAT_FLAG } from "../src/chat-guard.ts";
import { CONTEXT_PIN, followFiles, promptFiles } from "../src/context-pin.ts";

const CHAT = "01a22c09-0000-7000-8000-000000000001";
const FILLER = Array.from({ length: 20 }, (_, i) => `- Line ${i} of a list that every request carries and no edit touches.`).join("\n");
const RULES = (extra: string) => `# Rules\n\n1. Rule one says this.\n2. Rule two says that.${extra}\n\n## Old part\n\nA paragraph that stays.\n\n${FILLER}\n`;
const skill = (name: string, description: string) =>
  `  <skill>\n    <name>${name}</name>\n    <type>markdown</type>\n    <description>${description}</description>\n    <location>/s/${name}/SKILL.md</location>\n  </skill>`;
const SKILLS = (wiki: string) => "\n\nThe following skills provide specialized instructions for specific tasks.\nUse ipython.\n\n<available_skills>\n" +
  [skill("board", "Reads the board."), skill("wiki", wiki), ...["a", "b", "c", "d"].map(name => skill(name, `Skill ${name}, which no edit touches.`))].join("\n") + "\n</available_skills>";
const system = (extra: string, wiki = "Writes wiki pages.") => "You are the base prompt.\n\n# Additional Guidance\n\n- Be plain." +
  `\n\n# Project Context\n\nProject-specific instructions and guidelines:\n\n## /home/sieun/.prime/agent/AGENTS.md\n\n${RULES(extra)}\n\n` + SKILLS(wiki);
const payload = (text: string, messages: unknown[]) => ({ model: "claude-opus-5-5",
  system: [{ type: "text", text: "You are Claude Code." }, { type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } }], messages });

type Entry = { type: string; id: string; parentId: null; timestamp: string; customType?: string; data?: unknown; message?: unknown };
type Handler = (event: unknown, ctx: unknown) => unknown;
let serial = 0;
const at = () => new Date(Date.UTC(2026, 10, 30, 6, 0, serial)).toISOString();
const say = (role: "user" | "assistant", text: string): Entry => ({ type: "message", id: `m${++serial}`, parentId: null, timestamp: at(),
  message: role === "user" ? { role, content: [{ type: "text", text }], timestamp: serial } : { role, content: [{ type: "text", text }], stopReason: "stop", timestamp: serial } });

/** One load of the extension for a chat over `entries`, as a reload or a new worker loads it; `call` runs one model call's hooks. */
async function load(data: string, entries: Entry[], chat = true) {
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy({}, { get: (_target, key) => {
    if (key === "on") return (name: string, handler: Handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]);
    if (key === "appendEntry") return (customType: string, value: unknown) => entries.push({ type: "custom", id: `e${++serial}`, parentId: null, timestamp: at(), customType, data: value });
    if (key === "getFlag") return (flag: string) => flag === "agent-chat-data-dir" ? data : chat && flag === CHAT_FLAG;
    if (key === "getActiveTools") return () => ["ipython"];
    if (key === "registerMcpServer") return undefined;
    return () => undefined;
  } });
  const { default: historyExtension } = await import(`../extension/index.ts?load=${Math.random()}`);
  historyExtension(pi as never);
  let prompt = "";
  const ctx = { model: { provider: "anthropic", id: "claude-opus-5-5" }, getSystemPrompt: () => prompt, sessionManager: { getSessionId: () => CHAT, getSessionName: () => "",
    getHeader: () => ({ type: "session", id: CHAT, rlmDepth: 0 }), getEntries: () => entries, getBranch: () => entries, getSessionFile: () => join(data, `${CHAT}.jsonl`) } };
  for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", reason: "startup" }, ctx);
  return async (systemPrompt: string): Promise<{ system: string; messages: unknown[] }> => {
    prompt = systemPrompt;
    let messages = entries.filter(entry => entry.type === "message").map(entry => entry.message);
    for (const handler of handlers.get("context") ?? []) messages = ((await handler({ type: "context", messages }, ctx)) as { messages?: unknown[] } | undefined)?.messages ?? messages;
    let body: unknown = payload(systemPrompt, messages);
    for (const handler of handlers.get("before_provider_request") ?? []) body = await handler({ type: "before_provider_request", payload: body }, ctx) ?? body;
    const sent = body as ReturnType<typeof payload>;
    return { system: sent.system[1]!.text, messages: sent.messages };
  };
}
const texts = (messages: unknown[]) => messages.map(message => JSON.stringify((message as { content: unknown }).content));

test("a chat reloaded onto an edited AGENTS.md keeps its system prompt and gets only the new line", async t => {
  const root = mkdtempSync(join(tmpdir(), "context-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.SIEUN_PI_HOSTS = join(root, "no-hosts.json");
  const data = join(root, "browser-chat");
  mkdirSync(data, { recursive: true });
  const entries: Entry[] = [say("user", "first ask")];
  const first = await (await load(data, entries))(system(""));
  assert.equal(first.system, system(""), "the first call sends the files as Prime read them");

  entries.push(say("assistant", "first answer"), say("user", "second ask"));
  const reloaded = await load(data, entries);
  const second = await reloaded(system("\n3. A new rule about resends."));
  assert.equal(second.system, first.system, "the system prompt after the reload is the one the cache holds");
  const update = texts(second.messages).find(text => text.includes("[context update]")) ?? "";
  assert.ok(update.includes("3. A new rule about resends."), "the update carries the new line");
  assert.ok(!update.includes("Rule one says this") && !update.includes("A paragraph that stays"), "and none of the lines that stayed");
  assert.deepEqual(texts(second.messages).slice(0, texts(first.messages).length), texts(first.messages), "the messages of the call before come first");

  entries.push(say("assistant", "second answer"), say("user", "third ask"));
  const third = await reloaded(system("\n3. A new rule about resends.", "Writes and reads wiki pages."));
  assert.equal(third.system, first.system, "a changed skill description leaves the system prompt alone too");
  assert.deepEqual(texts(third.messages).slice(0, texts(second.messages).length), texts(second.messages), "the earlier update stays where it was");
  const skills = texts(third.messages).filter(text => text.includes("[skills update]"));
  assert.equal(skills.length, 1);
  assert.ok(skills[0]!.includes("Writes and reads wiki pages.") && !skills[0]!.includes("Reads the board."), "the skills update holds the one changed entry");

  entries.push({ type: "compaction", id: `c${++serial}`, parentId: null, timestamp: at() } as Entry, say("user", "after compaction"));
  const fourth = await reloaded(system("\n3. A new rule about resends.", "Writes and reads wiki pages."));
  assert.equal(fourth.system, system("\n3. A new rule about resends.", "Writes and reads wiki pages."), "a compaction starts from the files");
  assert.ok(!texts(fourth.messages).some(text => text.includes("update]")), "with no update");
});

// 12-01 18:35:48Z: an auto-sns-agent AGENTS.md edit, then worker starts at 18:41 and 18:42, and three roots outside any chat each wrote their
// whole prompt again (261k, 479k and 286k tokens) 15 to 50 min after a warm call, because only chats, jobs and their subagents kept a pin.
test("a root outside any chat reloaded onto an edited AGENTS.md keeps its system prompt too", async t => {
  const root = mkdtempSync(join(tmpdir(), "context-pin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.SIEUN_PI_HOSTS = join(root, "no-hosts.json");
  const data = join(root, "browser-chat");
  mkdirSync(data, { recursive: true });
  const entries: Entry[] = [say("user", "first ask")];
  const first = await (await load(data, entries, false))(system(""));
  assert.equal(first.system, system(""));
  entries.push(say("assistant", "first answer"), say("user", "second ask"));
  const second = await (await load(data, entries, false))(system("\n3. A new rule about resends."));
  assert.equal(second.system, first.system, "the system prompt after the worker start is the one the cache holds");
  const update = texts(second.messages).find(text => text.includes("[context update]")) ?? "";
  assert.ok(update.includes("3. A new rule about resends."), "the update carries the new line");
  assert.ok(!texts(second.messages).some(text => text.includes("c37")), "and no corrections block, which only chats and their jobs get");
});

test("a removed file or an update as long as the section pins the new files", () => {
  const branch: Entry[] = [say("user", "ask")];
  const append = (data: unknown) => branch.push({ type: "custom", id: `e${++serial}`, parentId: null, timestamp: at(), customType: CONTEXT_PIN, data });
  assert.deepEqual(followFiles({ branch: branch as never, system: system(""), append }), []);
  const without = system("").replace(/\n\n# Project Context[\s\S]*?(?=\n\nThe following skills)/, "");
  assert.deepEqual(followFiles({ branch: branch as never, system: without, append }), [], "no Project Context any more");
  assert.equal((branch.at(-1)!.data as { kind: string; context: string }).kind, "pin");
  assert.equal(promptFiles(without).context, "");
});
