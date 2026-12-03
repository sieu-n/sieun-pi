/**
 * A walk's test agent (`agent.ref` with `test: true`) reaches only test agents' threads with agent_message.send (threads.ts `sendRoot` and
 * `submitRoot`, rlm.ts `send`), driven through the host request a kernel's call sends:
 * 1. Its comm thread hands its own work thread a task and the work thread answers it by name, it reaches another test agent's thread, and
 *    a send that names a real agent's thread, a thread no agent holds or a Prime session is refused with words that say why and reaches nobody.
 * 2. Its broadcast reaches its own job and no other root, and its job and it message each other as before.
 * 3. A name this box lacks goes to apps/chat, and apps/chat's refusal is the send's error. So does a name of a thread outside its roster,
 *    which lists its own agent's threads alone (threads.ts `ownThreads`), since apps/chat sends a test agent's message to another test agent.
 * 4. A real agent's sends and broadcast reach test agents' threads, real ones, plain ones and Prime sessions as before.
 * 5. Its agent_observe lists and reads only its own threads and jobs. On 12-03 three blind runs' list_agents named every root on the box,
 *    among them "agent factory · #blind-reactions-11281928400b" (threads 8a70cf2b entry 45, 4f7f176e entry 90).
 * From 11-20 to 11-28 five test agents' DM comm threads handed an owner ask to the real "agent factory · DM", which answered each
 * (~/work/p477-common-designer/reach/count-14d.txt).
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { PrimeRoots } from "../../src/durable/prime-roots.ts";
import { DurableRlm, TEST_BROADCAST, testReach, type RlmThread } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { inputs, rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-test-agent-reach-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const PRIME = { kind: "prime" as const, id: "01a1164b-4a2d-742d-b27a-82f086ed0200", name: "harness vp", box: "mac", status: "idle" };
const FAR = "5180 designer";

type Receipt = { target: { sessionId: string; sessionName: string } };
type Broadcast = { receipts: (Receipt | { target: string; error: string })[] };
type Row = { sessionId: string; sessionName: string };
/** The host requests a kernel's `agent_message.send`, `rlm.spawn` and `agent_observe.list_agents` send, called the way its relay calls them. */
interface Requests {
  slot(thread: RlmThread, conversation: number): unknown;
  hostRequest(slot: unknown, request: Record<string, unknown>): Promise<unknown>;
  threads: Map<string, RlmThread>;
}

const primeSends: { id: string; text: string }[] = [];
const chatPosts: { from: string; to: unknown }[] = [];
let chat: Server;
let rlm: DurableRlm;
let threads: DurableThreads;
const ids = { walk: "", walkComm: "", other: "", real: "", realComm: "", plain: "" };

before(async () => {
  // apps/chat as pi-host calls it: the cross-box send, which it refuses for a test agent's thread, and no images for any post.
  chat = createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const route = /^\/api\/threads\/([^/]+)\/agent-message$/.exec(req.url ?? "");
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !route) return reply(404, { error: `No endpoint ${req.method} ${req.url}.` });
      const body = JSON.parse(raw) as { to?: unknown };
      chatPosts.push({ from: decodeURIComponent(route[1]!), to: body.to });
      if (body.to === FAR) return reply(400, { error: testReach(`${FAR} (4f9dad47-ee36-446b-a689-7611335e0354) on mac`) });
      if (body.to === "other walk") return reply(200, { thread: ids.other, name: "other walk", box: "test-box", submission: 1 });
      if (["agent factory · DM", ids.real, ids.plain, "harness vp"].includes(String(body.to))) return reply(400, { error: testReach(`${String(body.to)} on test-box`) });
      reply(404, { error: `No thread on any box has the id or name ${JSON.stringify(body.to)}.` });
    });
  });
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: `http://127.0.0.1:${(chat.address() as { port: number }).port}` });
  const prime = { list: async () => ({ roots: [PRIME] }), send: async (id: string, text: string) => { primeSends.push({ id, text }); return {}; } };
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    agentThreads: async agent => (agent === "ag_reach-walk" ? [ids.walk, ids.walkComm] : agent === "ag_other-walk" ? [ids.other] : []),
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: prime as unknown as PrimeRoots,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => () => say("ok")));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  const folder = (slug: string) => join(dir, "agents", slug);
  for (const slug of ["reach-walk", "other-walk", "agent-factory"]) mkdirSync(folder(slug), { recursive: true });
  ids.walk = (await threads.create({ name: "reach walk" })).id;
  ids.walkComm = (await threads.create({ name: "reach walk · DM" })).id;
  ids.other = (await threads.create({ name: "other walk" })).id;
  ids.real = (await threads.create({ name: "agent factory" })).id;
  ids.realComm = (await threads.create({ name: "agent factory · DM" })).id;
  ids.plain = (await threads.create({ name: "plain chat" })).id;
  await threads.docPut(ids.walk, "agent.ref", { agent: "ag_reach-walk", dir: folder("reach-walk"), role: "work", comm: ids.walkComm, test: true });
  await threads.docPut(ids.walkComm, "agent.ref", { agent: "ag_reach-walk", dir: folder("reach-walk"), role: "comm", room: "dm_reach-walk", work: ids.walk, test: true });
  await threads.docPut(ids.other, "agent.ref", { agent: "ag_other-walk", dir: folder("other-walk"), role: "work", test: true });
  await threads.docPut(ids.real, "agent.ref", { agent: "ag_agent-factory", dir: folder("agent-factory"), role: "work", comm: ids.realComm });
  await threads.docPut(ids.realComm, "agent.ref", { agent: "ag_agent-factory", dir: folder("agent-factory"), role: "comm", room: "dm_agent-factory", work: ids.real });
});

after(async () => {
  await threads?.shutdown();
  await rlm?.shutdown();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

const request = <T>(thread: string, conversation: number, body: Record<string, unknown>): Promise<T> => {
  const requests = rlm as unknown as Requests;
  return requests.hostRequest(requests.slot(requests.threads.get(thread)!, conversation), body) as Promise<T>;
};
const send = (thread: string, message: string, role: "sibling" | "child" | "parent", name?: string, conversation: number = ROOT_CONVERSATION_ID) =>
  request<Receipt>(thread, conversation, { type: "agent_message.send", message, receiver_role: role, ...(name ? { receiver_name: name } : {}) });
/** The agent messages a conversation got, as its transcript holds them. */
const heard = async (thread: string, conversation: number = ROOT_CONVERSATION_ID): Promise<string[]> =>
  inputs((await threads.entries(thread, { conversation, after: 0, limit: 500 })).entries).filter(input => input.kind === "agent.message").map(input => input.text);
const got = (thread: string, words: string, conversation?: number) => until(`${words} in ${thread}`, async () => (await heard(thread, conversation)).some(text => text.includes(words)));
const refused = (target: string) => ({ message: testReach(target) });

test("a test agent's send reaches its own threads and another test agent, and is refused for a real agent's thread, a plain thread and a Prime session", async () => {
  // A thread outside its roster goes to apps/chat, which refuses a real agent's, a plain one and a Prime session (apps/chat test-reach.ts).
  await assert.rejects(send(ids.walkComm, "leak to the real DM", "sibling", "agent factory · DM"), refused("agent factory · DM on test-box"));
  await assert.rejects(send(ids.walkComm, "leak by id", "sibling", ids.real), refused(`${ids.real} on test-box`));
  await assert.rejects(send(ids.walk, "leak to a plain chat", "sibling", ids.plain), refused(`${ids.plain} on test-box`));
  await assert.rejects(send(ids.walkComm, "leak to Prime", "sibling", "harness vp"), refused("harness vp on test-box"));

  assert.equal((await send(ids.walkComm, "walk to walk", "sibling", "other walk")).target.sessionId, ids.other);
  assert.deepEqual(chatPosts.splice(0).map(post => post.to), ["agent factory · DM", ids.real, ids.plain, "harness vp", "other walk"]);
  assert.equal((await send(ids.walkComm, "task for my work thread", "sibling", "reach walk")).target.sessionId, ids.walk);
  await got(ids.walk, "[agent-message from sibling:reach walk · DM]\n\ntask for my work thread");
  assert.equal((await send(ids.walk, "report to my comm thread", "sibling", "reach walk · DM")).target.sessionId, ids.walkComm);
  await got(ids.walkComm, "report to my comm thread");

  for (const thread of [ids.real, ids.realComm, ids.plain]) assert.deepEqual((await heard(thread)).filter(text => /leak/.test(text)), [], thread);
  assert.deepEqual(primeSends, []);
});

test("a test agent's broadcast reaches its own job and no other thread, and it and its job message each other", async () => {
  await request(ids.walk, ROOT_CONVERSATION_ID, { type: "rlm.run", prompt: "Wait for a message.", kwargs: { name: "kid" } });
  const listed = await request<{ agents: Row[] }>(ids.walk, ROOT_CONVERSATION_ID, { type: "agent_observe.list" });
  const kid = listed.agents.find(row => row.sessionName === "kid");
  assert.ok(kid, JSON.stringify(listed.agents.map(row => row.sessionName)));
  const conversation = Number(kid.sessionId.split(":").at(-1));
  assert.deepEqual(listed.agents.map(row => row.sessionId).sort(), [kid.sessionId, ids.walkComm].sort(), "the roster lists its own threads alone");

  const all = await request<Broadcast>(ids.walk, ROOT_CONVERSATION_ID, { type: "agent_message.send", message: "broadcast from the walk", target: "all" });
  assert.equal(all.receipts.length, 2, JSON.stringify(all.receipts));
  assert.equal((all.receipts[0] as Receipt).target.sessionName, "kid");
  assert.deepEqual(all.receipts[1], { target: "other threads", error: TEST_BROADCAST });
  for (const text of [TEST_BROADCAST, testReach("Vent (t1, a pi-host thread)")]) assert.doesNotMatch(text, /test|blind|fixture|walk/i, "a refusal does not tell the agent it is a test");
  await got(ids.walk, "broadcast from the walk", conversation);

  await send(ids.walk, "more for the kid", "child", "kid");
  await got(ids.walk, "more for the kid", conversation);
  await send(ids.walk, "the kid reports", "parent", undefined, conversation);
  await got(ids.walk, "[agent-message from child:kid]\n\nthe kid reports");

  for (const thread of [ids.walkComm, ids.other, ids.real, ids.realComm, ids.plain]) assert.deepEqual((await heard(thread)).filter(text => /broadcast from the walk/.test(text)), [], thread);
  assert.deepEqual(primeSends, []);
});

test("a name this box lacks goes to apps/chat, and its refusal is the test agent's error", async () => {
  await assert.rejects(send(ids.walkComm, "to the Mac", "sibling", FAR), refused(`${FAR} (4f9dad47-ee36-446b-a689-7611335e0354) on mac`));
  assert.deepEqual(chatPosts.splice(0), [{ from: ids.walkComm, to: FAR }]);
});

test("a test agent's agent_observe lists and reads only its own threads, and a real agent's still lists every root", async () => {
  for (const thread of [ids.walk, ids.walkComm]) {
    const listed = await request<{ agents: Row[] }>(thread, ROOT_CONVERSATION_ID, { type: "agent_observe.list" });
    const names = listed.agents.map(row => row.sessionName);
    assert.ok(listed.agents.every(row => [ids.walk, ids.walkComm].includes(row.sessionId.split(":")[0]!)), JSON.stringify(names));
    assert.ok(names.includes(thread === ids.walk ? "reach walk · DM" : "reach walk"), JSON.stringify(names));
    assert.doesNotMatch(JSON.stringify(listed), /agent factory|other walk|plain chat|harness vp/, thread);
    for (const target of [ids.real, "agent factory · DM", ids.other, PRIME.id]) {
      await assert.rejects(request(thread, ROOT_CONVERSATION_ID, { type: "agent_observe.get", target }), /No agent matches/, `${thread} reads ${target}`);
    }
  }
  const real = await request<{ agents: Row[] }>(ids.real, ROOT_CONVERSATION_ID, { type: "agent_observe.list" });
  for (const thread of [ids.walk, ids.other, ids.realComm, ids.plain, PRIME.id]) assert.ok(real.agents.some(row => row.sessionId === thread), thread);
});

test("a real agent's sends and broadcast reach test agents' threads, real ones, plain ones and Prime sessions as before", async () => {
  assert.equal((await send(ids.real, "real to walk", "sibling", "other walk")).target.sessionId, ids.other);
  await got(ids.other, "real to walk");
  assert.equal((await send(ids.realComm, "real to plain", "sibling", "plain chat")).target.sessionId, ids.plain);
  await got(ids.plain, "real to plain");
  assert.equal((await send(ids.plain, "plain to real", "sibling", "agent factory")).target.sessionId, ids.real);
  await got(ids.real, "plain to real");
  await send(ids.real, "real to Prime", "sibling", "harness vp");
  assert.deepEqual(primeSends.map(sent => [sent.id, sent.text.includes("real to Prime")]), [[PRIME.id, true]]);

  const all = await request<Broadcast>(ids.real, ROOT_CONVERSATION_ID, { type: "agent_message.send", message: "broadcast from a real agent", target: "all" });
  const reached = all.receipts.map(receipt => (typeof receipt.target === "string" ? receipt.target : receipt.target.sessionId)).sort();
  assert.deepEqual(reached, [ids.walk, ids.walkComm, ids.other, ids.realComm, ids.plain].sort());
  await got(ids.walkComm, "broadcast from a real agent");
  assert.equal(primeSends.length, 1, "a broadcast reaches no Prime session");
});
