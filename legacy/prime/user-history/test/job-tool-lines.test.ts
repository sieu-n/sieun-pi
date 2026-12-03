// 12-03 on us-metal02: jobs 01a2396b and 01a23982 reloaded after an edit to `jobWorkLines` (chat-brief.ts), and their job_reply bullets came
// back with the new text. The changed system prompt wrote each job's whole cached prompt again (logs/prompt-breaks.jsonl, reloaded:true). An
// edit to the poteto-mode or unslop SKILL.md does the same through poteto_mode. This loads the extension's real hooks for a job twice.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Entry = { type: string; customType?: string; data?: unknown };

async function load(root: string, id: string, entries: Entry[]) {
  writeFileSync(join(root, "chat-jobs.json"), JSON.stringify({ jobs: { [id]: { chat: "AI harness", at: Date.now(), chatId: "chat-1" } } }));
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, string[]>();
  const pi = new Proxy({}, { get: (_target, key) => {
    if (key === "on") return (name: string, handler: Handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]);
    if (key === "getFlag") return (flag: string) => flag === "agent-chat-data-dir" ? root : undefined;
    if (key === "getActiveTools") return () => ["ipython"];
    if (key === "registerTool") return (tool: { name: string; promptGuidelines?: string[] }) => tools.set(tool.name, tool.promptGuidelines ?? []);
    if (key === "registerMcpServer") return undefined;
    if (key === "appendEntry") return (customType: string, data: unknown) => entries.push({ type: "custom", customType, data });
    return () => undefined;
  } });
  const { default: historyExtension } = await import(`../extension/index.ts?load=${Math.random()}`);
  historyExtension(pi as never);
  const file = join(root, `${id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", id, timestamp: new Date().toISOString() }) + "\n");
  const ctx = { sessionManager: { getSessionId: () => id, getSessionName: () => "", getHeader: () => ({ type: "session", id }), getEntries: () => entries,
    getBranch: () => entries, getSessionFile: () => file } };
  const emit = async (name: string) => { for (const handler of handlers.get(name) ?? []) await handler({ type: name }, ctx); };
  await emit("session_start");
  return { tools, emit };
}

test("a reloaded job keeps the job_reply and poteto_mode lines it loaded until it compacts", async t => {
  const root = mkdtempSync(join(tmpdir(), "job-tool-lines-"));
  const agentDir = join(root, "agent");
  const unslop = join(agentDir, "skills", "unslop", "SKILL.md");
  mkdirSync(join(agentDir, "skills", "poteto-mode"), { recursive: true });
  mkdirSync(join(agentDir, "skills", "unslop"), { recursive: true });
  writeFileSync(join(agentDir, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\n---\n");
  writeFileSync(unslop, "---\nname: unslop\n---\nWrite plain text.\n");
  const saved = { SIEUN_PI_HOSTS: process.env.SIEUN_PI_HOSTS, PRIME_AGENT_CODING_AGENT_DIR: process.env.PRIME_AGENT_CODING_AGENT_DIR };
  Object.assign(process.env, { SIEUN_PI_HOSTS: join(root, "no-hosts.json"), PRIME_AGENT_CODING_AGENT_DIR: agentDir });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const entries: Entry[] = [];
  const first = await load(root, "job-1", entries);
  const persona = first.tools.get("poteto_mode");
  assert.ok(persona?.some(line => line.includes("Write plain text.")), "the first load carries the unslop text");
  writeFileSync(unslop, "---\nname: unslop\n---\nWrite plain text, and one more rule.\n");
  const reloaded = await load(root, "job-1", entries);
  assert.deepEqual(reloaded.tools.get("poteto_mode"), persona, "a reload after an unslop edit keeps the poteto_mode lines it loaded");
  // An older build wrote these job_reply lines in the job's own file.
  const pin = entries.find(entry => entry.customType === "sieun-tool-lines" && (entry.data as { tool: string }).tool === "job_reply");
  assert.ok(pin, "the first load pins the job_reply lines");
  pin.data = { tool: "job_reply", lines: ["You are a job of the chat AI harness. The bullets of an older build."] };
  const again = await load(root, "job-1", entries);
  assert.deepEqual(again.tools.get("job_reply"), ["You are a job of the chat AI harness. The bullets of an older build."], "a reload keeps the pinned job_reply lines");
  assert.deepEqual(again.tools.get("poteto_mode"), persona, "a second reload keeps the pinned poteto_mode lines");
  entries.push({ type: "compaction" });
  await again.emit("session_compact");
  assert.ok(again.tools.get("job_reply")?.[0]?.includes("send your report first"), "a compaction registers this build's job_reply lines");
  assert.ok(again.tools.get("poteto_mode")?.some(line => line.includes("one more rule.")), "a compaction registers the unslop text on disk");
  const third = await load(root, "job-1", entries);
  assert.deepEqual(third.tools.get("poteto_mode"), again.tools.get("poteto_mode"), "the lines a compaction pinned hold at the next reload");
});
