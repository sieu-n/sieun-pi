/**
 * A todo's answer is the owner's approval of an outside send (c37, legacy/prime/user-history/src/owner-ok.ts reads `answeredBy: "owner"` from
 * GET /api/threads/<id>/board). Until 11-30 a board write that named no actor counted as the owner's from any caller, so a job on the box
 * could answer its own todo with one POST. A live server now saves an answer only from his page, a request tailscale serve passed on from
 * another of his devices; the fixture, which the specs and their pages write over loopback, still takes it from any caller.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/owner-answer.test.ts
 */
import assert from "node:assert/strict";
import { networkInterfaces } from "node:os";
import { after, before, test } from "node:test";
import { OWNER_ANSWER_ERROR, answersTodo } from "../../server/http.ts";
import type { AgentSummary, BoardView } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

let s: Running;
let agent: AgentSummary;
const ask = "May I email GeoNode billing (billing@geonode.com) the invoice dispute draft?";

/** A POST as tailscale serve passes one on: his login, and the address of the device it came from. */
const post = (path: string, body: unknown, from?: string) =>
  fetch(s.base + path, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(from ? { "tailscale-user-login": "owner@example.test", "x-forwarded-for": from } : {}) },
  }).then(async response => ({ status: response.status, body: (await response.json()) as BoardView & { error?: string } }));
const todo = async (id: string) => (await s.get<BoardView>(`/api/agents/${agent.id}/board`)).board!.todos.find(each => each.id === id)!;
const add = async (): Promise<string> => {
  const added = await post(`/api/agents/${agent.id}/board`, { actor: "agent", ops: [{ op: "todo_add", text: ask, choices: ["Send it", "Not yet"] }] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return added.body.board!.todos.at(-1)!.id;
};
/** The fixture server as the live one answers: `fixture` off for the calls inside. */
const asLive = async <T>(run: () => Promise<T>): Promise<T> => {
  s.app.config.fixture = false;
  try { return await run(); } finally { s.app.config.fixture = true; }
};
const HIS_PHONE = "100.101.102.103";
const THIS_BOX = Object.values(networkInterfaces()).flatMap(list => list ?? []).find(one => !one.internal && one.family === "IPv4")?.address;

before(async () => {
  s = await start({ wordMs: 0 });
  agent = (await s.send("POST", "/api/agents", { name: "owner answer" })).body;
  await until(async () => s.app.threads.thread(agent.thread)?.status, status => status !== "running");
});
after(async () => {
  await s.close();
});

test("only a todo_update that writes a reply counts as an answer", () => {
  assert.equal(answersTodo([{ op: "todo_update", id: "t1", reply: "Send it", done: true }]), true);
  assert.equal(answersTodo([{ op: "plan_add", text: "A step" }, { op: "todo_update", id: "t1", reply: "" }]), true);
  assert.equal(answersTodo([{ op: "todo_update", id: "t1", done: true }]), false);
  assert.equal(answersTodo([{ op: "todo_update", id: "t1", reply: null }]), false);
  assert.equal(answersTodo([{ op: "todo_add", text: "A note" }]), false);
  assert.equal(answersTodo("todo_update"), false);
  assert.equal(answersTodo([null]), false);
});

test("a live server refuses an answer from a caller on the box, with or without an actor, and the todo stays unanswered", async () => {
  const id = await add();
  await asLive(async () => {
    const answer = { ops: [{ op: "todo_update", id, reply: "Send it", done: true }] };
    for (const path of [`/api/agents/${agent.id}/board`, `/api/threads/${agent.thread}/board`]) {
      const noActor = await post(path, answer);
      assert.equal(noActor.status, 400);
      assert.equal(noActor.body.error, OWNER_ANSWER_ERROR);
      const namedOwner = await post(path, { ...answer, actor: "owner" });
      assert.equal(namedOwner.status, 400);
      assert.equal(namedOwner.body.error, OWNER_ANSWER_ERROR);
    }
    const asAgent = await post(`/api/agents/${agent.id}/board`, { ...answer, actor: "agent" });
    assert.equal(asAgent.status, 400);
    assert.match(asAgent.body.error ?? "", /Only the owner answers a todo/);
    if (THIS_BOX) {
      const boxBrowser = await post(`/api/agents/${agent.id}/board`, answer, THIS_BOX);
      assert.equal(boxBrowser.status, 400, "a browser on this box that opened the tailnet address is no page of his");
      assert.equal(boxBrowser.body.error, OWNER_ANSWER_ERROR);
    }
  });
  const kept = await todo(id);
  assert.equal(kept.done, false);
  assert.equal(kept.reply, undefined);
  assert.equal(kept.answeredBy, undefined);
});

test("a live server saves his answer from his page, and a caller on the box still writes what is no answer", async () => {
  const id = await add();
  await asLive(async () => {
    const checked = await post(`/api/agents/${agent.id}/board`, { ops: [{ op: "todo_update", id, done: true }] });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    assert.equal((await todo(id)).answeredBy, undefined, "a check with no reply is no answer of his");
    const step = await post(`/api/agents/${agent.id}/board`, { ops: [{ op: "plan_add", text: "A step a walk adds as the owner" }] });
    assert.equal(step.status, 200, JSON.stringify(step.body));
    const answered = await post(`/api/agents/${agent.id}/board`, { ops: [{ op: "todo_update", id, reply: "Send it", done: true }] }, HIS_PHONE);
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
  });
  const kept = await todo(id);
  assert.deepEqual([kept.done, kept.reply, kept.answeredBy], [true, "Send it", "owner"]);
});

test("the fixture takes an answer from any caller, as its specs and their pages write it", async () => {
  const id = await add();
  const answered = await post(`/api/agents/${agent.id}/board`, { ops: [{ op: "todo_update", id, reply: "Not yet", done: true }] });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal((await todo(id)).answeredBy, "owner");
});
