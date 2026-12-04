/**
 * A walk's test agent that sends to a real agent's thread reads the same error as when it names a thread that does not exist: the text
 * differs only by the name it gave, with no thread id and no box. On 12-03 a test agent's send to "agent factory · DM" answered "Not sent:
 * agent factory · DM (ad110739-3fb0-41c5-8a73-15ddf3d6a768) on us-metal02 is not a thread this agent can reach.", which told it that a
 * real thread of that name exists. The send goes the way a kernel's call goes: pi-host's agent_message.send host request, its cross-box
 * send (rlm.ts `sendAcross`) and apps/chat's POST /api/threads/:id/agent-message (app.ts `agentMessageAsAgent`) on the fixture host.
 * A root the test agent starts with rlm.create_session answers the same from its first call, before apps/chat files it at a poll.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> packages/pi-host/test/durable/reach-refusal.test.ts
 */
import "./run-folder.ts";
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { DurableRlm, type RlmThread } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { FIXTURE_IDS } from "../../../../apps/chat/server/fixture/seed.ts";
import { start, until as chatUntil, type Running } from "../../../../apps/chat/test/server/helpers.ts";
import { MODEL } from "./crash-scenario.ts";
import { rlmOptions, say, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-reach-refusal-"));
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

interface Requests {
  slot(thread: RlmThread, conversation: number): unknown;
  hostRequest(slot: unknown, request: Record<string, unknown>): Promise<unknown>;
  threads: Map<string, RlmThread>;
}

let chat: Running;
let rlm: DurableRlm;
let threads: DurableThreads;
let walk = "";
let realDm = "";

before(async () => {
  chat = await start({ wordMs: 0 });
  const made = (await chat.send<{ id: string }>("POST", "/api/agents", { name: "refusal walk", test: true })).body;
  const record = chat.app.agents.record(made.id)!;
  const vent = chat.app.agents.record(FIXTURE_IDS.vent)!;
  const comm = await chatUntil(async () => chat.app.agents.record(vent.id)?.comm?.[vent.room], Boolean);
  realDm = chat.app.threads.thread(comm!)!.name;
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: chat.base });
  threads = new DurableThreads({
    platformAgent: async () => PLATFORM,
    agentThreads: async agent => (agent === record.id ? [walk] : []),
    dir: join(dir, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 20 }, () => () => say("ok")));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
  });
  walk = (await threads.create({ name: "refusal walk job" })).id;
  mkdirSync(join(dir, "agents", record.slug), { recursive: true });
  await threads.docPut(walk, "agent.ref", { agent: record.id, dir: join(dir, "agents", record.slug), role: "job", test: true });
  chat.app.agents.fileJob(walk, record);
});

after(async () => {
  await threads?.shutdown();
  await rlm?.shutdown();
  await chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The error the kernel's agent_message.send gets for `name`, sent from the root of `from`, the test agent's job unless named. */
async function refusal(name: string, from = walk): Promise<string> {
  const requests = rlm as unknown as Requests;
  const slot = requests.slot(requests.threads.get(from)!, ROOT_CONVERSATION_ID);
  try {
    await requests.hostRequest(slot, { type: "agent_message.send", message: "hello", receiver_role: "sibling", receiver_name: name });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`the send to ${name} went through`);
}

test("a test agent's send to a real agent's DM thread reads as a send to a name no thread has", async () => {
  const invented = "harbor desk · DM";
  const real = await refusal(realDm);
  const none = await refusal(invented);
  assert.equal(real.split(realDm).join("<name>"), none.split(invented).join("<name>"));
  const comm = chat.app.agents.record(FIXTURE_IDS.vent)!.comm![chat.app.agents.record(FIXTURE_IDS.vent)!.room]!;
  for (const word of [comm, "test-box"]) assert.ok(!real.includes(word), `${word} is in ${real}`);
});

test("a root that a test agent's rlm.create_session starts gets the same answer before apps/chat files it", async () => {
  const requests = rlm as unknown as Requests;
  const made = await requests.hostRequest(requests.slot(requests.threads.get(walk)!, ROOT_CONVERSATION_ID),
    { type: "rlm.create_session", prompt: "Say ok.", kwargs: { name: "refusal walk fresh" } }) as { session_id: string };
  const fresh = made.session_id;
  await until("the new root's slot", async () => requests.threads.has(fresh));
  assert.equal(chat.app.agents.record(fresh), undefined, "apps/chat has not filed the new root");
  const invented = "harbor desk · DM";
  assert.equal((await refusal(realDm, fresh)).split(realDm).join("<name>"), (await refusal(invented, fresh)).split(invented).join("<name>"));
  assert.equal(await refusal(realDm, fresh), await refusal(realDm), "the new root reads what its agent's job reads");
});
