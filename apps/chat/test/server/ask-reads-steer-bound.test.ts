/**
 * A running job that a steer linked to an ask counts for that ask only from the steer's arrival (scripts/duties/ask-reads.ts, p548): on
 * 12-05 job 310171, started for #1128 p363, read virev-design and frontend-design at 18:00 and 18:05, the p376 steer reached it at 18:09,
 * and the check counted the p363 reads as p376 reads.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { checkPair, linkAsk, parseDefinition } from "../../scripts/duties/ask-reads.ts";
import type { AgentRecord, AgentStore } from "../../server/agent-store.ts";
import type { Ask } from "../../scripts/duties/open-asks.ts";

const DEF = parseDefinition([
  "## ui_build: Build or change a screen",
  "",
  "He wants a screen made or changed.",
  "",
  "Before the answer: the skill `virev-design`.",
  "",
].join("\n"));

const ASK_AT = Date.UTC(2026, 11, 4, 18, 9);
const MSG = ASK_AT.toString(36);
const AGENTMSG = "agentmsg_00000000-0000-4000-8000-000000000001";

const tool = (id: string, name: string, code: string, ts: number) => ({ model: [{ role: "assistant", timestamp: ts, content: [{ type: "toolCall", id, name, arguments: { code } }] }] });
const result = (id: string, text: string, ts: number) => ({ model: [{ role: "toolResult", toolCallId: id, timestamp: ts, content: [{ type: "text", text }] }] });

/** A thread file with the tables and columns ask-reads.ts reads. */
function threadFile(dir: string, id: string, rows: { entries: [number, number, object][]; subs: [number, number, object][]; convs?: [number, number, number][]; tasks?: [number, object][] }): void {
  const db = new DatabaseSync(join(dir, `${id}.sqlite`));
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT); CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT); CREATE TABLE conversations (id INTEGER PRIMARY KEY, owner_conversation_id INTEGER, owner_task_id INTEGER); CREATE TABLE tasks (id INTEGER PRIMARY KEY, record TEXT);");
  for (const [entry, conv, record] of rows.entries) db.prepare("INSERT INTO entries VALUES (?, ?, ?)").run(entry, conv, JSON.stringify(record));
  for (const [sub, conv, record] of rows.subs) db.prepare("INSERT INTO submissions VALUES (?, ?, ?)").run(sub, conv, JSON.stringify(record));
  for (const [conv, owner, task] of rows.convs ?? []) db.prepare("INSERT INTO conversations VALUES (?, ?, ?)").run(conv, owner, task);
  for (const [task, record] of rows.tasks ?? []) db.prepare("INSERT INTO tasks VALUES (?, ?)").run(task, JSON.stringify(record));
  db.close();
}

test("a job a steer linked counts for the ask from the steer's arrival, and its reads for the ask it was started for do not (p548, #1128 p376)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-reads-steer-"));
  try {
    const min = (n: number): number => ASK_AT + n * 60_000;
    threadFile(dir, "comm", {
      subs: [[1, 1, { requestId: "r1", entry: 50, answer: 52 }]],
      entries: [
        [50, 1, { model: [{ role: "user", timestamp: min(0), content: "p376" }] }],
        [51, 1, tool("c1", "ipython", "await agent_message.send('p376 to the work thread')", min(0))],
        [52, 1, result("c1", `sent ${AGENTMSG}`, min(0))],
      ],
    });
    threadFile(dir, "work", {
      subs: [[1, 1, { requestId: `agentmsg:${AGENTMSG}`, entry: 60, answer: 62 }]],
      convs: [[10, 1, 3]],
      tasks: [[3, { startedAt: min(-9), input: { assistant: 3, name: "portal copy", content: "Owner's p363 (mx9agq6r): fix the copy." } }]],
      entries: [
        [11, 10, tool("j1", "bash", "cat ~/auto-sns-agent/.agents/skills/workflows/virev-design/SKILL.md", min(-8))],
        [12, 10, result("j1", "x".repeat(8090), min(-8))],
        [60, 1, { model: [{ role: "user", timestamp: min(0), content: "p376" }] }],
        [61, 1, tool("w1", "ipython", `await agent_message.send("""Owner p376 (${MSG}): one figure and one button.""", receiver_role="child", receiver_name="portal copy", mode="steer")`, min(1))],
        [62, 1, result("w1", "sent", min(1))],
        [70, 10, { kind: "agent.message", data: { from: "work", via: "agent_message" }, model: [{ role: "user", timestamp: min(2), content: [{ type: "text", text: `Owner p376 (${MSG})` }] }] }],
        [71, 10, tool("j2", "bash", "sed -i s/steps/figure/ src/lib/Intro.svelte", min(3))],
        [72, 10, result("j2", "", min(3))],
      ],
    });
    const ask = {
      key: "ch_1:p376", room: "ch_1", roomName: "#1128-api-portal-v2-dev", to: ["ag_portal"],
      post: { id: "p376", at: ASK_AT, inputs: [{ thread: "comm", at: ASK_AT }], deliveries: [{ target: "ag_portal", state: "delivered", thread: "comm", submission: 1, requestId: "r1" }] },
    } as unknown as Ask;
    const agent = { id: "ag_portal", name: "API portal", workThread: "work" } as AgentRecord;
    const store = { postsOf: () => [], aliasedTo: () => [] } as unknown as AgentStore;
    const link = linkAsk(store, dir, ask, agent, min(-60));
    const pair = checkPair(store, DEF, DEF.kinds[0]!, ask, agent, link, min(24 * 60));
    assert.equal(pair.state, "checked");
    assert.deepEqual(pair.missing, ["the skill `virev-design`"], "the virev-design read was made for p363, before the p376 steer arrived");
    assert.deepEqual(link.jobs.map(job => [job.conv, job.how, job.from]), [[10, "a steer message to it holds the ask's message id", 70]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
