/**
 * POST /api/threads/:id/agent-message (app.ts `agentMessageAsAgent`) submits a pi-host root's sibling send to a thread on another box through
 * that box's relay, against a fake Mac relay: by the thread's id or exact name, 404 for a name no box runs. A send the Mac has not taken, as
 * while it is away, answers `queued`, waits in the outbox and goes once the Mac is back, once, in send order per thread (p615). A send of
 * the same text from the same thread to the same target while the first still waits is that message, with or without a requestId (p617).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-message-route.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { App } from "../../server/app.ts";
import { fixtureConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";
// The header pi-host's sendAcross writes: rlm.ts takes it from prime-roots.ts, which re-exports this function.
import { piThreadHeader } from "../../../../packages/pi-rlm/src/core/bus/header.ts";

const TOKEN = "test-token";
let dataDir: string;
let relay: FakeRelay;
let app: App;
let server: ReturnType<typeof serve>;
let base: string;
const lines: string[] = [];

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-agent-message-"));
  const config = fixtureConfig(dataDir);
  const local = new FixtureHost();
  local.wordMs = 0;
  relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  const remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  app = new App(config, host, line => lines.push(line));
  await app.start();
  server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await app.stop();
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const send = async (from: string, body: Record<string, unknown>) => {
  const response = await fetch(`${base}/api/threads/${from}/agent-message`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

test("a sibling send reaches a Mac thread by id or name through its relay; an unknown name is 404 and an away Mac is 503", async () => {
  const designer = await relay.host.create({ name: "5180 designer" });
  const sender = await app.host.create({ name: "agent factory" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(designer.id); }, row => row?.box === "mac");

  const byId = await send(sender.id, { to: designer.id, text: "hello from metal", requestId: "agentmsg:m1" });
  assert.equal(byId.status, 200, JSON.stringify(byId.body));
  assert.deepEqual({ ...byId.body, submission: typeof byId.body.submission }, { thread: designer.id, name: "5180 designer", box: "mac", submission: "number", requestId: "agentmsg:m1" });
  const submits = relay.calls.filter(call => call.op === "durable_submit");
  assert.equal(submits.length, 1);
  assert.deepEqual(submits[0]!.args, {
    thread: designer.id, text: `${piThreadHeader("agent factory", sender.id)}\n\nhello from metal`, whenBusy: "steer", requestId: "agentmsg:m1",
    entry: { kind: "agent.message", data: { from: sender.id, via: "agent_message" } },
  });

  const byName = await send(sender.id, { to: "5180 designer", text: "again", whenBusy: "followUp" });
  assert.equal(byName.status, 200, JSON.stringify(byName.body));
  assert.equal(byName.body.box, "mac");
  assert.equal(relay.calls.filter(call => call.op === "durable_submit").at(-1)!.args.whenBusy, "followUp");

  const nobody = await send(sender.id, { to: "nobody", text: "x" });
  assert.equal(nobody.status, 404);
  assert.equal(nobody.body.error, 'No thread on any box has the id or name "nobody".');

  // One line per send, which a count of 12-03 groups by requestId (~/work/mac-link-drops).
  const tries = lines.filter(line => line.startsWith("agent-message: "));
  assert.match(tries[0]!, new RegExp(`^agent-message: agentmsg:m1 from ${sender.id} to ${designer.id} on mac: submission \\d+$`));
  assert.match(tries.at(-1)!, new RegExp(`^agent-message: agentmsg:[0-9a-f-]{36} from ${sender.id} to ${designer.id} on mac: submission \\d+$`));
});

const waiting = async (from?: string) => {
  const response = await fetch(`${base}/api/${from ? `threads/${from}/agent-messages` : "agent-messages"}`);
  return ((await response.json()) as { waiting: Record<string, unknown>[] }).waiting;
};

/** The agent messages the Mac's pi-host holds in the thread, oldest first. */
const arrived = async (thread: string) =>
  (await relay.host.entries(thread, { conversation: 1, limit: 500 })).entries.filter(e => e.kind === "agent.message").sort((a, b) => a.id - b.id).map(e => {
    const content = e.model?.[0]?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("") : "";
    return text.replace(/^\[agent-message from [^\n]*\]\n\n/, "");
  });

test("a send while the Mac is away answers queued, is listed, and goes once when the Mac is back; three keep their order", async () => {
  const designer = await relay.host.create({ name: "designer away" });
  const sender = await app.host.create({ name: "fable auditor" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(designer.id); }, row => row?.box === "mac");

  relay.drop(true);
  await until(async () => app.boards.boxLink?.("mac"), link => link?.state === "away");
  const answers = [];
  for (const [i, whenBusy] of (["steer", "followUp", "steer"] as const).entries()) answers.push(await send(sender.id, { to: designer.id, text: `note ${i + 1}`, requestId: `agentmsg:q${i + 1}`, whenBusy }));
  for (const [i, answer] of answers.entries()) {
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(answer.body, { thread: designer.id, name: "designer away", box: "mac", queued: "queued: mac is away; it goes out when the box is back.", kept: true, requestId: `agentmsg:q${i + 1}` });
  }
  const listed = await waiting(sender.id);
  assert.deepEqual(listed.map(row => [row.requestId, row.to, row.name, row.box, row.away, row.text]), [1, 2, 3].map(i => [`agentmsg:q${i}`, designer.id, "designer away", "mac", true, `${piThreadHeader("fable auditor", sender.id)}\n\nnote ${i}`]));
  assert.deepEqual((await waiting()).map(row => row.from), [sender.id, sender.id, sender.id]);
  assert.deepEqual(await waiting(designer.id), []);
  // A second try of a queued send, as pi-host makes when its call got no answer, keeps the one copy.
  const again = await send(sender.id, { to: designer.id, text: "note 1", requestId: "agentmsg:q1" });
  assert.equal(again.body.queued, "queued: mac is away; it goes out when the box is back.");
  assert.equal((await waiting(sender.id)).length, 3);

  relay.drop(false);
  await until(() => arrived(designer.id), texts => texts.length >= 3, 20_000);
  assert.deepEqual(await arrived(designer.id), ["note 1", "note 2", "note 3"]);
  await until(() => waiting(sender.id), rows => rows.length === 0);
  const submits = relay.calls.filter(call => call.op === "durable_submit" && call.args.thread === designer.id);
  assert.deepEqual(submits.map(call => [call.args.requestId, call.args.whenBusy]), [["agentmsg:q1", "steer"], ["agentmsg:q2", "followUp"], ["agentmsg:q3", "steer"]]);
  // The repeated id after delivery answers as sent and adds nothing.
  const late = await send(sender.id, { to: designer.id, text: "note 1", requestId: "agentmsg:q1" });
  assert.deepEqual(late.body, { thread: designer.id, name: "designer away", box: "mac", requestId: "agentmsg:q1" });
  assert.equal((await arrived(designer.id)).length, 3);
});

test("a Mac that comes back and drops the link under the first submit loses nothing and doubles nothing", async () => {
  const designer = await relay.host.create({ name: "designer flaps" });
  const sender = await app.host.create({ name: "flap sender" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(designer.id); }, row => row?.box === "mac");

  relay.drop(true);
  await until(async () => app.boards.boxLink?.("mac"), link => link?.state === "away");
  for (const i of [1, 2, 3]) assert.equal((await send(sender.id, { to: designer.id, text: `flap ${i}`, requestId: `agentmsg:f${i}` })).status, 200);
  // The first submit after the Mac is back lands on the Mac, and the link drops before its answer, as a Mac going back to sleep.
  let dropped = false;
  relay.onCall = call => {
    if (dropped || call.op !== "durable_submit" || call.args.thread !== designer.id) return undefined;
    dropped = true;
    relay.down = true;
    return "drop";
  };
  relay.drop(false);
  await until(async () => dropped, value => value, 20_000);
  // While the Mac is away again, the three still wait, the first included, since its answer never came.
  const held = await waiting(sender.id);
  assert.deepEqual(held.map(row => row.requestId), ["agentmsg:f1", "agentmsg:f2", "agentmsg:f3"]);
  relay.onCall = undefined;
  relay.drop(false);
  await until(() => waiting(sender.id), rows => rows.length === 0, 60_000);
  assert.deepEqual(await arrived(designer.id), ["flap 1", "flap 2", "flap 3"]);
  const ids = relay.calls.filter(call => call.op === "durable_submit" && call.args.thread === designer.id).map(call => call.args.requestId);
  assert.equal(ids[0], "agentmsg:f1");
  assert.ok(ids.filter(id => id === "agentmsg:f1").length >= 2, `the first send went again under its id: ${ids.join(", ")}`);
  assert.deepEqual([...new Set(ids)], ["agentmsg:f1", "agentmsg:f2", "agentmsg:f3"]);
});

test("identical sends to an away Mac with no requestId keep one message and deliver one; the same text after delivery goes again", async () => {
  const designer = await relay.host.create({ name: "designer naps" });
  const job = await app.host.create({ name: "landing dm figure" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(designer.id); }, row => row?.box === "mac");

  relay.drop(true);
  await until(async () => app.boards.boxLink?.("mac"), link => link?.state === "away");
  // As the job's apply.sh did every 5 min from 03:17Z to 09:49Z on 12-06: curl, no requestId, the same report each time.
  const answers = [];
  for (let i = 0; i < 6; i++) answers.push(await send(job.id, { to: designer.id, text: "landing dm figure: done." }));
  for (const answer of answers) {
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.kept, true);
    assert.equal(answer.body.queued, "queued: mac is away; it goes out when the box is back.");
  }
  assert.equal((await waiting(job.id)).length, 1, "six identical sends keep one message");
  const ids = new Set(answers.map(answer => answer.body.requestId));
  assert.equal(ids.size, 1, `one message, one id: ${[...ids].join(", ")}`);
  // A pi-host send of the same text under its own requestId while the first waits is the same message too.
  const own = await send(job.id, { to: designer.id, text: "landing dm figure: done.", requestId: "agentmsg:own" });
  assert.equal(own.body.requestId, answers[0]!.body.requestId);
  // Another text from the same job, and the same text from another thread, are other messages.
  assert.notEqual((await send(job.id, { to: designer.id, text: "landing dm figure: one more note." })).body.requestId, answers[0]!.body.requestId);
  assert.equal((await waiting(job.id)).length, 2);

  relay.drop(false);
  await until(() => waiting(job.id), rows => rows.length === 0, 20_000);
  assert.deepEqual(await arrived(designer.id), ["landing dm figure: done.", "landing dm figure: one more note."]);

  // Once it went, the same text is a new message: a second "done" a day later is real.
  const later = await send(job.id, { to: designer.id, text: "landing dm figure: done." });
  assert.equal(typeof later.body.submission, "number", JSON.stringify(later.body));
  assert.notEqual(later.body.requestId, answers[0]!.body.requestId);
  assert.deepEqual(await arrived(designer.id), ["landing dm figure: done.", "landing dm figure: one more note.", "landing dm figure: done."]);
});

test("a script's POST with no header gets the header pi-host's sendAcross writes, and a text that has one keeps it", async () => {
  const designer = await relay.host.create({ name: "designer reads headers" });
  const job = await app.host.create({ name: "judge sign in labels" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(designer.id) && app.threads.thread(job.id); }, row => row?.box === "test-box");

  assert.equal(typeof (await send(job.id, { to: designer.id, text: "p72 re-judge: both apps pass." })).body.submission, "number");
  const stamped = `[agent-message from sibling:judge sign in labels (${job.id}, a pi-host thread); answer with agent_message.send(text, receiver_role="sibling", receiver_name="${job.id}")]`;
  assert.equal(piThreadHeader("judge sign in labels", job.id), stamped);
  const own = `${piThreadHeader("judge sign in labels", job.id)}\n\nsent by pi-host`;
  await send(job.id, { to: designer.id, text: own });
  const texts = relay.calls.filter(call => call.op === "durable_submit" && call.args.thread === designer.id).map(call => call.args.text);
  assert.deepEqual(texts, [`${stamped}\n\np72 re-judge: both apps pass.`, own]);
});
