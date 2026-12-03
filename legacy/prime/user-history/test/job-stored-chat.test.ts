// A duty job that its next run unregistered went on working, and on its next load the job registry no longer named it, so it lost job_reply
// and poteto_mode and its whole prompt was written to the cache again: wiki dream 01a23759, 12-03 01:22Z (logs/prompt-breaks.jsonl).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

type Handler = (event: unknown, ctx: unknown) => unknown;

async function load(root: string, id: string, registered: boolean, entries: { type: string; customType?: string; data?: unknown }[]) {
  const file = join(root, `${id}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", id, timestamp: new Date().toISOString() }) + "\n");
  writeFileSync(join(root, "chat-jobs.json"), JSON.stringify({ jobs: registered ? { [id]: { chat: "AI harness", at: Date.now(), chatId: "chat-1" } } : {} }));
  const handlers = new Map<string, Handler[]>();
  const tools: string[] = [];
  const appended: { type: string; data: unknown }[] = [];
  const pi = new Proxy({}, { get: (_target, key) => {
    if (key === "on") return (name: string, handler: Handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]);
    if (key === "getFlag") return (flag: string) => flag === "agent-chat-data-dir" ? root : undefined;
    if (key === "getActiveTools") return () => ["ipython"];
    if (key === "registerTool") return (tool: { name: string }) => tools.push(tool.name);
    if (key === "registerMcpServer") return undefined;
    if (key === "appendEntry") return (type: string, data: unknown) => appended.push({ type, data });
    return () => undefined;
  } });
  const { default: historyExtension } = await import(`../extension/index.ts?load=${Math.random()}`);
  historyExtension(pi as never);
  const ctx = { sessionManager: { getSessionId: () => id, getSessionName: () => "", getHeader: () => ({ type: "session", id }), getEntries: () => entries,
    getBranch: () => entries, getSessionFile: () => file } };
  for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
  return { tools, appended };
}

test("a root job keeps job_reply and poteto_mode after the registry drops it, from the chat its own file recorded", async t => {
  const root = mkdtempSync(join(tmpdir(), "job-stored-chat-"));
  // poteto_mode registers only when the agent dir holds the skill, and release-chat runs this test under a fresh HOME with none (12-03).
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "skills", "poteto-mode"), { recursive: true });
  writeFileSync(join(agentDir, "skills", "poteto-mode", "SKILL.md"), "---\nname: poteto-mode\n---\n");
  const saved = { SIEUN_PI_HOSTS: process.env.SIEUN_PI_HOSTS, PRIME_AGENT_CODING_AGENT_DIR: process.env.PRIME_AGENT_CODING_AGENT_DIR };
  Object.assign(process.env, { SIEUN_PI_HOSTS: join(root, "no-hosts.json"), PRIME_AGENT_CODING_AGENT_DIR: agentDir });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  const first = await load(root, "duty-1", true, []);
  assert.ok(first.tools.includes("job_reply") && first.tools.includes("poteto_mode"), "registered: both tools");
  const record = first.appended.find(item => item.type === "sieun-chat-job");
  assert.deepEqual(record?.data, { chat: "AI harness" }, "the first load records the chat in the job's own file");
  const entries = first.appended.map(item => ({ type: "custom", customType: item.type, data: item.data }));
  const again = await load(root, "duty-1", false, entries);
  assert.ok(again.tools.includes("job_reply") && again.tools.includes("poteto_mode"), "unregistered: the same tools, so the same prompt");
  assert.equal(again.appended.some(item => item.type === "sieun-chat-job"), false, "no second record");
  const stranger = await load(root, "root-2", false, []);
  assert.equal(stranger.tools.includes("job_reply"), false, "a root no chat started gets no job tools");
});
