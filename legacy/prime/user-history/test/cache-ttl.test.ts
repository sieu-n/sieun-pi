// PI_CACHE_RETENTION=long writes every Prime prompt cache for 1 h at 2x the input price. In ai_usage.model_calls from 11-23 to 11-30, wiki
// dream writers and other sessions under a duty job or a chat's job called a median 3 to 7 s apart, so a 5 min cache saved $132 a day net of
// the extra misses (~/work/cache-ttl-261201/). This runs the extension's real session_start and before_provider_request hooks.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { shortCache, withShortCache } from "../src/cache-ttl.ts";

const HOUR = { type: "ephemeral", ttl: "1h" };
const payload = () => ({ model: "claude-opus-5-5", system: [{ type: "text", text: "You are Claude Code." }, { type: "text", text: "base", cache_control: HOUR }],
  tools: [{ name: "ipython", input_schema: {}, cache_control: HOUR }],
  messages: [{ role: "user", content: "go" }, { role: "user", content: [{ type: "text", text: "next", cache_control: HOUR }] }] });
const ttls = (body: unknown): unknown[] => JSON.stringify(body).match(/"cache_control":\{[^}]*\}/g) ?? [];

type Handler = (event: unknown, ctx: unknown) => unknown;
type Session = { id: string; parent?: string; chat?: boolean; duty?: boolean };

/** Session files for `chain` (top first) and a job registry with `registered` keys, then one load of the extension as the last session. */
async function requestOf(root: string, chain: Session[], registered: string[], appended: string[] = []): Promise<unknown> {
  const files = chain.map(session => join(root, `${session.id}.jsonl`));
  chain.forEach((session, at) => writeFileSync(files[at]!, [JSON.stringify({ type: "session", id: session.id, timestamp: new Date().toISOString(),
    ...(at > 0 ? { parentSession: files[at - 1] } : {}) }), ...(session.chat ? [JSON.stringify({ type: "custom", customType: "chat_mode", data: { v: 1 } })] : []),
    ...(session.duty ? [JSON.stringify({ type: "custom", customType: "sieun-duty-job", data: { v: 1 } })] : [])].join("\n") + "\n"));
  writeFileSync(join(root, "chat-jobs.json"), JSON.stringify({ jobs: Object.fromEntries(registered.map(key => [key, { chat: "AI harness", at: Date.now(), chatId: "chat-1" }])) }));
  const self = chain.at(-1)!;
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy({}, { get: (_target, key) => {
    if (key === "on") return (name: string, handler: Handler) => handlers.set(name, [...handlers.get(name) ?? [], handler]);
    if (key === "getFlag") return (flag: string) => flag === "agent-chat-data-dir" ? root : undefined;
    if (key === "getActiveTools") return () => ["ipython"];
    if (key === "registerMcpServer") return undefined;
    if (key === "appendEntry") return (customType: string) => appended.push(customType);
    return () => undefined;
  } });
  const { default: historyExtension } = await import(`../extension/index.ts?load=${Math.random()}`);
  historyExtension(pi as never);
  const depth = chain.length - 1;
  const ctx = { model: { provider: "anthropic", id: "claude-opus-5-5" }, sessionManager: { getSessionId: () => self.id, getSessionName: () => "",
    getHeader: () => ({ type: "session", id: self.id, ...(depth > 0 ? { rlmDepth: depth, parentSession: files.at(-2) } : {}) }), getEntries: () => self.duty && depth === 0 ? [{ type: "custom", customType: "sieun-duty-job", data: { v: 1 } }] : [],
    getBranch: () => [], getSessionFile: () => files.at(-1) } };
  for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start" }, ctx);
  for (const handler of handlers.get("before_agent_start") ?? []) await handler({ type: "before_agent_start" }, ctx);
  let current: unknown = payload();
  for (const handler of handlers.get("before_provider_request") ?? []) current = await handler({ type: "before_provider_request", payload: current }, ctx) ?? current;
  return current;
}

test("sessions in a duty job's tree and below a chat's job send 5 min breakpoints; chats, jobs and root jobs keep 1 h", async t => {
  const root = mkdtempSync(join(tmpdir(), "cache-ttl-"));
  const hosts = process.env.SIEUN_PI_HOSTS;
  process.env.SIEUN_PI_HOSTS = join(root, "no-hosts.json");
  t.after(() => { rmSync(root, { recursive: true, force: true }); if (hosts === undefined) delete process.env.SIEUN_PI_HOSTS; else process.env.SIEUN_PI_HOSTS = hosts; });
  const short = [{ type: "ephemeral" }, { type: "ephemeral" }, { type: "ephemeral" }].map(control => `"cache_control":${JSON.stringify(control)}`);
  const long = Array.from({ length: 3 }, () => `"cache_control":${JSON.stringify(HOUR)}`);
  const cases: { name: string; chain: Session[]; registered: string[]; want: string[] }[] = [
    { name: "wiki dream writer under a duty job", chain: [{ id: "duty-1" }, { id: "writer-1" }], registered: ["duty-1"], want: short },
    { name: "writer under a duty job the next run unregistered", chain: [{ id: "duty-2", duty: true }, { id: "writer-2" }], registered: [], want: short },
    { name: "duty job loaded again after the next run unregistered it", chain: [{ id: "duty-2", duty: true }], registered: [], want: short },
    { name: "subagent of a duty job's subagent", chain: [{ id: "duty-1" }, { id: "sub-1" }, { id: "sub-2" }], registered: ["duty-1"], want: short },
    { name: "subagent of a chat's job", chain: [{ id: "chat-1", chat: true }, { id: "job-1" }, { id: "sub-1" }], registered: [], want: short },
    { name: "chat's job", chain: [{ id: "chat-1", chat: true }, { id: "job-1" }], registered: [], want: long },
    { name: "subagent of a root job the registry does not hold by id", chain: [{ id: "root-1" }, { id: "sub-1" }], registered: ["root job name"], want: long },
    { name: "root session", chain: [{ id: "root-1" }], registered: [], want: long },
  ];
  for (const item of cases) assert.deepEqual(ttls(await requestOf(root, item.chain, item.registered)), item.want, item.name);
  const appended: string[] = [];
  assert.deepEqual(ttls(await requestOf(root, [{ id: "duty-3" }], ["duty-3"], appended)), short, "registered duty job");
  assert.deepEqual(appended.filter(type => type === "sieun-duty-job"), ["sieun-duty-job"], "a registered duty job marks its own file once");
});

test("shortCache is true for a duty job and its tree and for depth 2 and below under a chat", () => {
  assert.equal(shortCache({ depth: 0, dutyJob: true, top: null }), true);
  assert.equal(shortCache({ depth: 0, dutyJob: false, top: null }), false);
  assert.equal(shortCache({ depth: 1, dutyJob: false, top: "duty" }), true);
  assert.equal(shortCache({ depth: 1, dutyJob: false, top: "chat" }), false);
  assert.equal(shortCache({ depth: 2, dutyJob: false, top: "chat" }), true);
  assert.equal(shortCache({ depth: 2, dutyJob: false, top: "other" }), false);
});

test("withShortCache drops only a 1h ttl, keeps every other field and returns undefined when nothing changes", () => {
  const body = payload();
  const out = withShortCache(body) as ReturnType<typeof payload>;
  assert.deepEqual(out.system[1]!.cache_control, { type: "ephemeral" });
  assert.deepEqual(out.tools[0]!.cache_control, { type: "ephemeral" });
  assert.deepEqual((out.messages[1]!.content as { cache_control?: unknown }[])[0]!.cache_control, { type: "ephemeral" });
  assert.equal(out.messages[0], body.messages[0]);
  assert.deepEqual(body.system[1]!.cache_control, HOUR, "the input payload is not changed");
  assert.equal(withShortCache(out), undefined);
  assert.equal(withShortCache({ messages: [{ role: "user", content: "go" }] }), undefined);
});
