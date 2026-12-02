// Prime's system prompt names the session's own id in its "Conversation log:" line and a chat job's scratch folder lines, so two sibling
// sessions on one account cached different system blocks and each first call wrote the whole system prompt again. From 12-01 19:39Z to
// 12-02 19:39Z, 808 Prime first calls read only the 1.6k-token tools prefix and wrote 21.2M cache tokens (prod ai_usage.model_calls).
// This runs the extension's real before_provider_request hook for two siblings and checks that every block up to the last breakpoint
// in the system prompt is byte-identical.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SESSION_LINES_HEADING, withSessionLinesLast } from "../src/session-lines.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Block = { type: string; text: string; cache_control?: unknown };
type Body = { system: Block[]; tools: unknown[]; messages: unknown[] };

const CACHED = { type: "ephemeral" };
const systemOf = (id: string): Block[] => [{ type: "text", text: "You are Claude Code.", cache_control: CACHED },
  { type: "text", cache_control: CACHED, text: ["Working directory: /home/sieun/src/sieun-pi", `Conversation log: /home/sieun/.prime/agent/sessions/${id}.jsonl`,
    "Recursive agent depth: 1", "# Additional Guidance", `- Put every scratch tree under ~/scratch/${id}/, your own folder.`, "- Work in English."].join("\n") }];
const payloadOf = (id: string): Body => ({ system: systemOf(id), tools: [{ name: "ipython", input_schema: {}, cache_control: CACHED }],
  messages: [{ role: "user", content: [{ type: "text", text: "go", cache_control: CACHED }] }] });

async function requestOf(root: string, parent: string, id: string): Promise<Body> {
  const files = [parent, id].map(session => join(root, `${session}.jsonl`));
  [parent, id].forEach((session, at) => writeFileSync(files[at]!, `${JSON.stringify({ type: "session", id: session, timestamp: new Date().toISOString(),
    ...(at > 0 ? { parentSession: files[0] } : {}) })}\n`));
  writeFileSync(join(root, "chat-jobs.json"), JSON.stringify({ jobs: {} }));
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy({}, { get: (_target, key) => {
    if (key === "on") return (name: string, handler: Handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]);
    if (key === "getFlag") return (flag: string) => flag === "agent-chat-data-dir" ? root : undefined;
    if (key === "getActiveTools") return () => ["ipython"];
    return () => undefined;
  } });
  const { default: historyExtension } = await import(`../extension/index.ts?load=${Math.random()}`);
  historyExtension(pi as never);
  const ctx = { model: { provider: "anthropic", id: "claude-opus-5-5" }, sessionManager: { getSessionId: () => id, getSessionName: () => "",
    getHeader: () => ({ type: "session", id, rlmDepth: 1, parentSession: files[0] }), getEntries: () => [], getBranch: () => [], getSessionFile: () => files[1] } };
  for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
  for (const handler of handlers.get("before_agent_start") ?? []) await handler({ type: "before_agent_start" }, ctx);
  let current: unknown = payloadOf(id);
  for (const handler of handlers.get("before_provider_request") ?? []) current = await handler({ type: "before_provider_request", payload: current }, ctx) ?? current;
  return current as Body;
}

/** The system blocks up to and including the last one with a breakpoint: the part Anthropic caches at the system prompt. */
const cachedSystem = (body: Body): string => {
  const last = body.system.findLastIndex(block => block.cache_control !== undefined);
  return JSON.stringify(body.system.slice(0, last + 1));
};

test("two sibling sessions send the same cached system prompt and their own id lines after it", async t => {
  const root = mkdtempSync(join(tmpdir(), "session-lines-"));
  const hosts = process.env.SIEUN_PI_HOSTS;
  process.env.SIEUN_PI_HOSTS = join(root, "no-hosts.json");
  t.after(() => { rmSync(root, { recursive: true, force: true }); if (hosts === undefined) delete process.env.SIEUN_PI_HOSTS; else process.env.SIEUN_PI_HOSTS = hosts; });
  const one = await requestOf(root, "01a23759-parent", "01a23840-86f3-751a-89e2-cc0fd83392f5");
  const two = await requestOf(root, "01a23759-parent", "01a23840-1c92-7547-92df-d3e2e153f8c2");
  assert.equal(cachedSystem(one), cachedSystem(two));
  assert.ok(!cachedSystem(one).includes("01a23840"), "no cached system block names the session");
  const tail = one.system.at(-1)!;
  assert.equal(tail.cache_control, undefined);
  assert.equal(tail.text, `${SESSION_LINES_HEADING}\n\nConversation log: /home/sieun/.prime/agent/sessions/01a23840-86f3-751a-89e2-cc0fd83392f5.jsonl\n`
    + "- Put every scratch tree under ~/scratch/01a23840-86f3-751a-89e2-cc0fd83392f5/, your own folder.");
});

test("withSessionLinesLast keeps every other line in place, runs once and leaves a payload with no such line alone", () => {
  const id = "01a23840-86f3-751a-89e2-cc0fd83392f5";
  const body = payloadOf(id);
  const out = withSessionLinesLast(body, id) as Body;
  assert.equal(out.system[1]!.text, "Working directory: /home/sieun/src/sieun-pi\nRecursive agent depth: 1\n# Additional Guidance\n- Work in English.");
  assert.deepEqual(out.system[1]!.cache_control, CACHED);
  assert.equal(out.system.length, 3);
  assert.equal(out.tools, body.tools);
  assert.equal(out.messages, body.messages);
  assert.ok(body.system[1]!.text.includes(id), "the input payload is not changed");
  assert.equal(withSessionLinesLast(out, id), undefined);
  assert.equal(withSessionLinesLast(payloadOf("other-session-id"), id), undefined);
  assert.equal(withSessionLinesLast(body, ""), undefined, "an empty id matches no line");
});
