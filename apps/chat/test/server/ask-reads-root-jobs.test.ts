/**
 * The link from an ask to an agent's root job threads (`linkAsk` of `scripts/duties/ask-reads.ts`). On 12-05 the designer's comm and work
 * threads ran on the Mac, and it steered its us-metal02 job 7022d101 with #1128 p401's message id mx9bt4cq; the run read the designer's
 * pair as not measured, with no link to that job (p548).
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { AgentStore } from "../../server/agent-store.ts";
import { linkAsk } from "../../scripts/duties/ask-reads.ts";
import type { Ask } from "../../scripts/duties/open-asks.ts";

const dir = mkdtempSync(join(tmpdir(), "apps-chat-ask-reads-root-jobs-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const data = join(dir, "data");
const threads = join(dir, "threads");
mkdirSync(join(data, "rooms"), { recursive: true });
mkdirSync(threads);

const MIN = 60_000;
const ASKED = Date.UTC(2026, 11, 4, 18, 37);
const MSG = (ASKED + 250).toString(36);

writeFileSync(join(data, "agents.json"), JSON.stringify({ v: 1, aliases: { "w-designer": "ag_designer", "rj-steered": "ag_designer", "rj-other": "ag_designer", "rj-old": "ag_designer" }, agents: [
  { id: "ag_designer", slug: "designer", name: "designer", room: "dm_designer", workThread: "w-designer", host: "mac", home: "/tmp", createdAt: 0, archived: false, comm: { ch_portal: "c-designer" } },
] }));
writeFileSync(join(data, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [
  { id: "ch_portal", kind: "channel", name: "portal", purpose: "", createdAt: 0, archived: false, members: [{ agent: "ag_designer", wakeOn: "all", addedAt: 0 }] },
  { id: "dm_designer", kind: "dm", agent: "ag_designer", createdAt: 0, archived: false },
] }));
const delivery = { target: "ag_designer", state: "delivered", attempts: 1, at: ASKED, requestId: "d:ch_portal:p1:ag_designer", submission: 7, thread: "c-designer" };
const ASK_POST = { room: "ch_portal", id: "p1", seq: 1, author: "owner", text: "new key opens an add popup with an editable name", images: [], mentions: [], at: ASKED, hops: 0, requestId: "r-1", deliveries: [delivery], inputs: [{ thread: "c-designer", at: ASKED + 250 }] };
writeFileSync(join(data, "rooms", "ch_portal.jsonl"), `${JSON.stringify({ t: "post", post: ASK_POST })}\n`);

/** A root job thread file in pi-host's shape: a brief, then the messages that reached it, each with `kind` first as pi-host writes it. */
function thread(id: string, brief: { text: string; at: number }, messages: { text: string; at: number }[]): void {
  const db = new DatabaseSync(join(threads, `${id}.sqlite`));
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL); CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER); CREATE TABLE tasks (id INTEGER PRIMARY KEY, record TEXT); CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)");
  const add = db.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, 1, ?)");
  add.run(10, JSON.stringify({ model: [{ role: "user", content: [{ type: "text", text: brief.text }], timestamp: brief.at }], kind: "pi.user" }));
  messages.forEach((message, at) => add.run(20 + at, JSON.stringify({ kind: "agent.message", data: { from: "designer", via: "job-steer" }, model: [{ role: "user", content: [{ type: "text", text: message.text }], timestamp: message.at }] })));
  db.close();
}
thread("rj-steered", { text: "Build the keys page as a plain list.", at: ASKED - 30 * MIN }, [
  { text: "Scope note: the empty view uses EmptyScreen.", at: ASKED - 20 * MIN },
  { text: `New owner ask on your keys page, p1 (${MSG}): New key opens the shared add popup.`, at: ASKED + MIN },
]);
thread("rj-other", { text: "Shoot the billing page.", at: ASKED - 30 * MIN }, [{ text: "Use the dark theme too.", at: ASKED + 2 * MIN }]);
thread("rj-old", { text: `An old job that quoted ${MSG}.`, at: ASKED - 3 * 60 * MIN }, [{ text: "done", at: ASKED - 2 * 60 * MIN }]);

test("a root job of the agent that got the ask's message id is linked, also when its comm thread runs on another box (p548, 12-05)", () => {
  const store = new AgentStore(data);
  const agent = store.agentOf("ag_designer")!;
  const ask = { key: "ch_portal:p1", room: "ch_portal", roomName: "#portal", post: store.postsOf("ch_portal")[0]!, to: ["ag_designer"], eyes: false, after: [], elsewhere: [], seen: "" } satisfies Ask;
  const link = linkAsk(store, threads, ask, agent, ASKED - 24 * 60 * MIN);
  assert.equal(link.state, "linked", link.note);
  assert.deepEqual(link.jobs.map(job => [job.thread.id, job.conv, job.how]), [["rj-steered", 1, "a message to it holds the ask's message id"]]);
  assert.equal(link.handedOn, true);
  assert.deepEqual(link.pieces, []);
});
