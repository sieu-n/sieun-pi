/**
 * A child that sets a `board.wake` and ends its turn is not done: Prime's chat wakes it later with a `[wake]` agent message, and its parent
 * hears from it after that run. pi-host's `rlm.deliver` task holds such a child while apps/chat still lists its wake:
 * 1. A child that replies from its wake run reaches the parent with its reply and no `[child-exited ...]`.
 * 2. A child that stays silent is reported once, after its wake run, with that run's last text.
 * 3. A wake read that fails while the chat restarts keeps holding the child, as on 11-20 when a :5184 release let 'skills viewer' go.
 * 4. A wake that goes out while the child's wakes are read holds the child until that wake's run ends. The tests send a wake as apps/chat
 *    does, message first and only then off the list; until 12-02 they took it off the list first, and 2 of 10 runs failed under load.
 * On 11-19 two jobs of a d2 duty session set wakes, ended their turns and sat until the duty session messaged them.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, firstUser, inputs, lastText, rlmOptions, say, until } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-child-wake-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
process.env.PI_HOST_WAKE_POLL_MS = "100";

/** The wakes the fake chat holds, as apps/chat's wake files: one per armed request, until the test sends it. */
const wakes: { thread: string; conversation: number; note: string }[] = [];
/** Every wake the fake chat was asked to set, sent or not. */
const armed: typeof wakes = [];
/** While set, the fake chat drops every wake read, as :5184 does while a release restarts it. */
let down = false;
/** The wake reads the fake chat answered, by conversation. */
const reads = new Map<number, number>();
/** Runs inside the next wake read of this conversation before the chat answers it, as the chat's wake ticker can send a wake mid-read. */
let midRead: { conversation: number; run: () => Promise<void> } | undefined;
let chat: Server;
let rlm: DurableRlm;
before(async () => {
  await testPython();
  chat = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://chat");
    const thread = decodeURIComponent(url.pathname.split("/")[3] ?? "");
    let body = "";
    request.on("data", chunk => (body += chunk));
    request.on("end", async () => {
      // Only a POST to the wakes route sets a wake. Since d682c45b6 a spawn also posts to post-images for the brief's images, and
      // this chat took that for a wake with no conversation, so the wake the test sent reached no job.
      if (request.method === "POST" && !url.pathname.endsWith("/wakes")) {
        response.end("{}");
        return;
      }
      if (request.method === "POST") {
        const request = JSON.parse(body) as { conversation: number; note: string };
        const wake = { thread, conversation: request.conversation, note: request.note };
        wakes.push(wake);
        armed.push(wake);
        response.end(JSON.stringify({ path: "wakes/x.json" }));
        return;
      }
      const conversation = Number(url.searchParams.get("conversation"));
      if (down) {
        request.socket.destroy();
        return;
      }
      reads.set(conversation, (reads.get(conversation) ?? 0) + 1);
      if (midRead?.conversation === conversation) {
        const { run } = midRead;
        midRead = undefined;
        await run();
      }
      response.end(JSON.stringify({ wakes: wakes.filter(w => w.thread === thread && w.conversation === conversation) }));
    });
  });
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: `http://127.0.0.1:${(chat.address() as AddressInfo).port}` });
});
after(async () => {
  await rlm?.shutdown();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The child's cell that arms a wake the way board.wake does in a pi thread: a POST to its chat's wakes route for its own conversation. */
const ARM = `import os, json, urllib.request
body = json.dumps({"conversation": int(os.environ["PI_HOST_CONVERSATION"]), "on": {"kind": "time", "at": 0}, "note": "look again"}).encode()
urllib.request.urlopen(urllib.request.Request(os.environ["PI_HOST_CHAT_URL"] + "/api/threads/" + os.environ["PI_HOST_THREAD"] + "/wakes", data=body, headers={"Content-Type": "application/json"}))
print("Wake set")`;

/** Sends a wake as apps/chat's ticker does: the message goes to the thread first, and the chat stops listing the wake once pi-host took it. */
async function sendWake(threads: DurableThreads, id: string, wake: (typeof wakes)[number]): Promise<void> {
  await threads.submit(id, { conversation: wake.conversation, text: `[wake] It is now. Your note: ${wake.note}`, whenBusy: "followUp", entry: { kind: "agent.message", data: { from: "board", via: "wake" } } });
  wakes.splice(wakes.indexOf(wake), 1);
}

const threadsAt = (path: string) => new DurableThreads({
  dir: join(dir, path),
  models: () => {
    const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
    faux.setResponses(Array.from({ length: 200 }, () => ({ messages }: { messages: Message[] }) => model(messages)));
    const models = createModels();
    models.setProvider(faux.provider);
    return models;
  },
  defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
});

function model(messages: Message[]): ReturnType<typeof say> {
  const first = firstUser(messages);
  const last = lastText(messages);
  if (first.startsWith("[task from parent]")) {
    if (last.startsWith("[task from parent]")) return cell(ARM);
    if (last.includes("Wake set")) return say("waiting for the wake");
    if (last.startsWith("[wake]")) {
      if (first.includes("work a while")) return cell(`import time\ntime.sleep(2)\nprint("worked")`);
      if (first.includes("and stay silent")) return say("woke quietly");
      return cell(`r = await agent_message.send("woke", receiver_role="parent")\nprint("sent", r["deliveryStatus"])`);
    }
    if (last.startsWith("sent ")) return say("replied");
    if (last.includes("worked")) return say("woke quietly");
    return say(`child unexpected: ${last.slice(0, 120)}`);
  }
  if (last === "spawn") return cell(`a = await rlm.spawn("wake later and reply", name="replier")\nprint("spawned", a.name)`);
  if (last.includes("spawned replier")) return say("spawned the replier");
  if (last.startsWith("[agent-message from child:replier]")) return cell(`b = await rlm.spawn("wake later and stay silent", name="silent")\nprint("spawned", b.name)`);
  if (last.includes("spawned silent")) return say("spawned the silent one");
  if (last === "spawn flaky") return cell(`c = await rlm.spawn("wake later and stay silent", name="flaky")\nprint("spawned", c.name)`);
  if (last.includes("spawned flaky")) return say("spawned the flaky one");
  if (last === "spawn midread") return cell(`d = await rlm.spawn("wake later, work a while and stay silent", name="midread")\nprint("spawned", d.name)`);
  if (last.includes("spawned midread")) return say("spawned the midread one");
  if (last.startsWith("[child-exited")) return say("exit seen");
  return say(`unexpected: ${last.slice(0, 120)}`);
}

test("a child that set a board.wake stays running until the wake's run, then its reply or its exit reaches the parent", { timeout: 180_000 }, async () => {
  const threads = threadsAt("threads");
  try {
    const { id } = await threads.create({ name: "child wake" });
    const rootInputs = async () => inputs((await threads.entries(id, { after: 0, limit: 500 })).entries).map(i => i.text);
    /** Waits until a child armed its wake and its run went idle a while, checks the parent heard nothing, and sends the wake as apps/chat does. */
    const wakeChild = async (count: number) => {
      const wake = await until(`wake ${count}`, async () => armed[count - 1]);
      await new Promise(resolve => setTimeout(resolve, 1500));
      const heard = (await rootInputs()).filter(t => t.startsWith("[child-exited") || t.startsWith("[agent-message"));
      assert.equal(heard.length, count - 1, `the parent hears nothing from a child whose wake has not gone out: ${JSON.stringify(heard)}`);
      await sendWake(threads, id, wake);
    };
    const first = await threads.submit(id, { text: "spawn" });
    assert.equal((await threads.wait(id, first.submission)).status, "done");
    await wakeChild(1);
    await until("the replier's reply", async () => (await rootInputs()).some(t => t.startsWith("[agent-message from child:replier]")), 60_000);
    await wakeChild(2);
    await until("the silent child's exit notice", async () => (await rootInputs()).some(t => t.startsWith("[child-exited: no-reply child:silent]")), 60_000)
      .catch(async error => { process.stdout.write(`# root inputs: ${JSON.stringify(await rootInputs())}\n`); throw error; });
    const seen = await rootInputs();
    assert.ok(seen.includes("[agent-message from child:replier]\n\nwoke"), seen.join(" | "));
    assert.deepEqual(seen.filter(t => t.startsWith("[child-exited")), ["[child-exited: no-reply child:silent]\n\nLast assistant text: woke quietly"]);
  } finally {
    await threads.shutdown();
  }
});

test("a child whose wake is pending stays running while the chat restarts and its wake reads fail", { timeout: 180_000 }, async () => {
  const threads = threadsAt("threads-flaky");
  try {
    const { id } = await threads.create({ name: "child wake while the chat restarts" });
    const rootInputs = async () => inputs((await threads.entries(id, { after: 0, limit: 500 })).entries).map(i => i.text);
    const first = await threads.submit(id, { text: "spawn flaky" });
    assert.equal((await threads.wait(id, first.submission)).status, "done");
    const wake = await until("the flaky child's wake", async () => armed.find(w => w.thread === id));
    await until("a wake read the chat answered", async () => (reads.get(wake.conversation) ?? 0) > 0);
    down = true;
    await new Promise(resolve => setTimeout(resolve, 1500));
    const heard = (await rootInputs()).filter(t => t.startsWith("[child-exited"));
    assert.deepEqual(heard, [], "a failed wake read while the chat restarts does not end the hold");
    down = false;
    await sendWake(threads, id, wake);
    await until("the flaky child's exit notice", async () => (await rootInputs()).some(t => t.startsWith("[child-exited: no-reply child:flaky]")), 60_000);
    assert.deepEqual((await rootInputs()).filter(t => t.startsWith("[child-exited")), ["[child-exited: no-reply child:flaky]\n\nLast assistant text: woke quietly"]);
  } finally {
    down = false;
    await threads.shutdown();
  }
});

test("a wake that goes out while the child's wakes are read holds the child until that wake's run ends", { timeout: 180_000 }, async () => {
  const threads = threadsAt("threads-midread");
  try {
    const { id } = await threads.create({ name: "child wake mid-read" });
    const rootInputs = async () => inputs((await threads.entries(id, { after: 0, limit: 500 })).entries).map(i => i.text);
    const first = await threads.submit(id, { text: "spawn midread" });
    assert.equal((await threads.wait(id, first.submission)).status, "done");
    const wake = await until("the midread child's wake", async () => armed.find(w => w.thread === id));
    await until("a wake read the chat answered", async () => (reads.get(wake.conversation) ?? 0) > 0);
    const sent = new Promise<void>(resolve => (midRead = { conversation: wake.conversation, run: () => sendWake(threads, id, wake).then(resolve) }));
    await sent;
    await until("the midread child's exit notice", async () => (await rootInputs()).some(t => t.startsWith("[child-exited: no-reply child:midread]")), 60_000);
    assert.deepEqual((await rootInputs()).filter(t => t.startsWith("[child-exited")), ["[child-exited: no-reply child:midread]\n\nLast assistant text: woke quietly"]);
  } finally {
    midRead = undefined;
    await threads.shutdown();
  }
});
