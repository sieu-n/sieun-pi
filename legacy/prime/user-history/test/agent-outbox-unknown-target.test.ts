// Guards 12-04 on the :5183 canary: a send to vent (230bbdbf) timed out on 11-23 and one to devops guy (76b58e4d) on 12-01, and neither
// target was on any box after that. The look for each copy read "unknown" on every pass, which counted no failed try, so MAX_MISSES never
// ended them, and each look ran a find over 12,435 roots in session-artifacts: 2.3 s of CPU, about 3.4 CPU-hours a day for the two.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentOutbox, MAX_UNKNOWN_MS } from "../src/agent-outbox.ts";

const VENT = "230bbdbf-4d84-475f-95d2-63db2f90ca34";
const NOW = Date.parse("2026-12-04T15:40:00Z");

async function run(sentAt: number) {
  const dir = await mkdtemp(join(tmpdir(), "outbox-unknown-"));
  const id = "m-11674d32-d24a-421d-b759-1689822f6e82";
  await writeFile(join(dir, `${id}.json`), JSON.stringify({ id, threadId: VENT, text: "d1 now reads 4 keys outside Vent, down from 20.", images: [], mode: "steer",
    fingerprint: `${VENT}\nd1 now reads 4 keys outside Vent, down from 20.`, kind: "message", imageCount: 0, state: "queued", at: Date.parse("2026-11-04T13:52:03Z"),
    attempts: 2750, write: { id: `${id}:2750`, supervisor: "2215811:?" }, sentAt }));
  let looks = 0;
  const sent: string[] = [];
  const spent: string[] = [];
  const lines: string[] = [];
  const outbox = new AgentOutbox(dir, {
    log: line => { lines.push(line); },
    now: () => NOW,
    send: async (_session, text) => { sent.push(text); return "sent"; },
    target: async () => { looks++; return null; },
    fileOf: async () => null,
    spent: (entry, reason) => { spent.push(`${entry.id}: ${reason}`); },
    sleep: () => new Promise(done => setImmediate(done)),
  });
  for (let i = 0; i < 500 && !spent.length && looks < 50; i++) await new Promise(done => setTimeout(done, 2));
  await outbox.close();
  const saved = JSON.parse(await readFile(join(dir, `${id}.json`), "utf8")) as { state: string; error?: string };
  return { looks, sent, spent, saved, lines };
}

test("a send whose copy stayed unknown for MAX_UNKNOWN_MS ends as failed with its reason, and its sender is told", async () => {
  const { sent, spent, saved, looks } = await run(NOW - MAX_UNKNOWN_MS);
  assert.equal(spent.length, 1, `the outbox looked ${looks} times and never ended the entry`);
  assert.equal(saved.state, "failed");
  assert.match(saved.error ?? "", /16\.7 h of looks since the send at .*, neither the target's file nor its daemon showed whether it went/);
  assert.deepEqual(sent, []);
});

test("a send whose copy is unknown for less than MAX_UNKNOWN_MS keeps waiting and sends nothing again", async () => {
  const { sent, spent, saved, looks } = await run(NOW - MAX_UNKNOWN_MS + 60_000);
  assert.ok(looks >= 2);
  assert.deepEqual(spent, []);
  assert.equal(saved.state, "queued");
  assert.deepEqual(sent, []);
});
