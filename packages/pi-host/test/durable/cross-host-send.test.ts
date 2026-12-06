/**
 * A thread's root reaches a thread root on another box with agent_message.send (rlm.ts `sendAcross`), driven through a real kernel cell:
 * 1. A sibling name or id this pi-host does not run goes to apps/chat's `POST /api/threads/:id/agent-message`, with the shared wire header
 *    that names the sender's full id, and the receipt names the target thread, its box and `crossHost`.
 * 2. A thread on a box that is away comes back queued, as apps/chat keeps it until the box is back (p615): the receipt reads
 *    `deliveryStatus: "queued"` with a `waiting` line, and `agent_message.waiting()` lists it from GET /api/threads/:id/agent-messages.
 *    An apps/chat from before p615 still answers 503, which stays the send's error.
 * 3. A name no box runs gives "No sibling matches" with apps/chat's 404 text.
 * 4. A local thread's name never reaches apps/chat.
 * 5. A try with no answer, the relay's 502 for a link that closed under it, or its 503 with no live link goes again with the same requestId
 *    until apps/chat answers; tries that never get an answer end in an error that says the message may have arrived, never "No sibling
 *    matches". On 12-03 a send from the Mac arrived while its sender got "did not answer", and another got "the link to the chat server
 *    closed" and was lost, while the Mac's link to apps/chat dropped and came back (~/work/mac-link-drops).
 * On 11-25 a send from metal to 5180 designer's work thread on the Mac failed with "No sibling matches", because only this box's roots listed.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, lastText, results, rlmOptions, say } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-cross-host-send-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const MAC_WORK = "4f9dad47-ee36-446b-a689-7611335e0354";
const AWAY = "4f9dad47-0000-4000-8000-000000000002";
/** A thread on a box that is away, as an apps/chat from before p615 answers it. */
const AWAY_OLD = "4f9dad47-0000-4000-8000-000000000007";
/** Targets whose first try fails as the 12-03 sends did, then answer: no answer at all, the relay's 502 and its 503. */
const FLAKY = { "no answer": "4f9dad47-0000-4000-8000-000000000003", "link closed": "4f9dad47-0000-4000-8000-000000000004", "no live link": "4f9dad47-0000-4000-8000-000000000005" };
/** A target whose tries never get an answer. */
const LOST = "4f9dad47-0000-4000-8000-000000000006";

const posts: { thread: string; body: Record<string, unknown> }[] = [];
let chat: Server;
let rlm: DurableRlm;

before(async () => {
  await testPython();
  chat = createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const listed = /^\/api\/threads\/([^/]+)\/agent-messages$/.exec(req.url ?? "");
    if (req.method === "GET" && listed) {
      const from = decodeURIComponent(listed[1]!);
      return reply(200, { waiting: posts.filter(p => p.thread === from && p.body.to === AWAY).map(p => ({ requestId: p.body.requestId, to: AWAY, name: "vent", box: "mac", away: true })) });
    }
    const route = /^\/api\/threads\/([^/]+)\/agent-message$/.exec(req.url ?? "");
    if (req.method !== "POST" || !route) return reply(404, { error: `No endpoint ${req.method} ${req.url}.` });
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      posts.push({ thread: decodeURIComponent(route[1]!), body });
      const flaky = Object.entries(FLAKY).find(([, id]) => id === body.to);
      if (body.to === LOST || (flaky && posts.filter(p => p.body.to === body.to).length === 1)) {
        if (body.to === LOST || flaky![0] === "no answer") return void req.socket.destroy();
        return flaky![0] === "link closed" ? reply(502, { error: "the link to the chat server closed" }) : reply(503, { error: "the relay has no live link to the chat server" });
      }
      if (flaky) return reply(200, { thread: flaky[1], name: flaky[0], box: "mac", submission: 9 });
      if (body.to === MAC_WORK || body.to === "5180 designer") return reply(200, { thread: MAC_WORK, name: "5180 designer", box: "mac", submission: 7 });
      if (body.to === AWAY) return reply(200, { thread: AWAY, name: "vent", box: "mac", queued: "queued: mac is away; it goes out when the box is back." });
      if (body.to === AWAY_OLD) return reply(503, { error: `vent (${AWAY_OLD}) on mac is away now, so the message was not sent; send it again once mac is back.` });
      reply(404, { error: `No thread on any box has the id or name ${JSON.stringify(body.to)}.` });
    });
  });
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: `http://127.0.0.1:${(chat.address() as { port: number }).port}`, agentMessageWaitMs: 2_500 });
});

after(async () => {
  await rlm?.shutdown();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

const CODE = `
import json
async def attempt(name):
    try:
        r = await agent_message.send("hello from metal", receiver_role="sibling", receiver_name=name)
        out = {"ok": r["target"]["sessionId"], "name": r["target"]["sessionName"], "host": r.get("host"), "crossHost": r.get("crossHost")}
        if r.get("waiting"):
            out["status"] = r["deliveryStatus"]
            out["waiting"] = r["waiting"]
        return out
    except Exception as e:
        return {"error": str(e)}
out = {}
for name in ["${MAC_WORK}", "5180 designer", "${AWAY}", "${AWAY_OLD}", "nobody", "local", ${Object.values(FLAKY).map(id => `"${id}"`).join(", ")}, "${LOST}"]:
    out[name] = await attempt(name)
out["listed"] = [row["requestId"] for row in await agent_message.waiting()]
print(json.dumps(out))
`;

test("a sibling send to a thread on another box goes through apps/chat to that box, and an away box or unknown name says why", async () => {
  const threads = new DurableThreads({
    dir: join(dir, "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 8 }, () => ({ messages }: { messages: Message[] }) => {
        if (messages.at(-1)?.role === "toolResult") return say("done");
        return lastText(messages) === "go" ? cell(CODE) : say("ok");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
  });
  const sender = await threads.create({ name: "agent factory" });
  const local = await threads.create({ name: "local" });
  const submitted = await threads.submit(sender.id, { text: "go" });
  await threads.wait(sender.id, submitted.submission);
  const { entries } = await threads.entries(sender.id, { conversation: 1, limit: 200 });
  await threads.shutdown();
  const cellOut = results(entries).find(r => r.name === "ipython");
  assert.ok(cellOut && !cellOut.isError, cellOut?.text);
  const { listed, ...out } = JSON.parse(cellOut.text.trim().split("\n").at(-1)!) as
    { listed: string[] } & Record<string, { ok?: string; name?: string; host?: string; crossHost?: boolean; status?: string; waiting?: string; error?: string }>;

  assert.deepEqual(out[MAC_WORK], { ok: MAC_WORK, name: "5180 designer", host: "mac", crossHost: true });
  assert.deepEqual(out["5180 designer"], { ok: MAC_WORK, name: "5180 designer", host: "mac", crossHost: true });
  assert.deepEqual(out[AWAY], {
    ok: AWAY, name: "vent", host: "mac", crossHost: true, status: "queued",
    waiting: "queued: mac is away; it goes out when the box is back. agent_message.waiting() lists what still waits.",
  });
  assert.deepEqual(listed, posts.filter(p => p.body.to === AWAY).map(p => p.body.requestId));
  assert.equal(listed.length, 1);
  assert.match(out[AWAY_OLD]!.error!, /on mac is away now, so the message was not sent/);
  assert.match(out.nobody!.error!, /No sibling matches "nobody" \(No thread on any box has the id or name "nobody"\.\)/);
  assert.equal(out.local!.ok, local.id);
  assert.equal(out.local!.crossHost, null);

  const header = `[agent-message from sibling:agent factory (${sender.id}, a pi-host thread); answer with agent_message.send(text, receiver_role="sibling", receiver_name="${sender.id}")]`;
  for (const [why, id] of Object.entries(FLAKY)) {
    assert.deepEqual(out[id], { ok: id, name: why, host: "mac", crossHost: true }, why);
    const tries = posts.filter(p => p.body.to === id);
    assert.equal(tries.length, 2, why);
    assert.equal(tries[0]!.body.requestId, tries[1]!.body.requestId, why);
  }
  assert.match(out[LOST]!.error!, /^The message to "4f9dad47-0000-4000-8000-000000000006" is not confirmed: 2 tries over \d+ s got no answer .* It may have arrived/);
  assert.equal(new Set(posts.filter(p => p.body.to === LOST).map(p => p.body.requestId)).size, 1);
  assert.equal(posts.filter(p => p.body.to === AWAY_OLD).length, 2);

  assert.deepEqual(posts.filter(p => p.body.to !== AWAY_OLD || p === posts.find(q => q.body.to === AWAY_OLD)).slice(0, 5).map(p => [p.thread, p.body.to, p.body.text, p.body.whenBusy]), [
    [sender.id, MAC_WORK, `${header}\n\nhello from metal`, "steer"],
    [sender.id, "5180 designer", `${header}\n\nhello from metal`, "steer"],
    [sender.id, AWAY, `${header}\n\nhello from metal`, "steer"],
    [sender.id, AWAY_OLD, `${header}\n\nhello from metal`, "steer"],
    [sender.id, "nobody", `${header}\n\nhello from metal`, "steer"],
  ]);
  for (const post of posts) assert.match(String(post.body.requestId), /^agentmsg:/);
});
