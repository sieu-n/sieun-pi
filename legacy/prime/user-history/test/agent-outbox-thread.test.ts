// Guards the 11-30 loop of m-cdbe678a. The alert bridge queued four tells for devops guy's pi-host thread (76b58e4d) in the agent outbox,
// whose daemon knows no pi-host thread (c93), and the outbox tried the bundle 1,098 times from 11-26 04:12Z on, a log line per try, with
// "Session 76b58e4d is not on this box, and another box has not listed its sessions yet." while the Mac was away and "no session file for
// root 76b58e4d" once it had listed. Three more tells looped the same way for vent (6,943 tries from 11-03), API portal and Crawler guy, and a
// "continue" for the Mac session 01a05c09, which no daemon can open, had 4,415 tries from 11-13.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AgentOutbox, type AgentOutboxDeps, MAX_MISSES, spentText } from "../src/agent-outbox.ts";
import type { Stored } from "../src/outbox.ts";

const THREAD = "76b58e4d-b23b-49f9-aa73-625b4bbcdd64";
const NOWHERE = "01a05c09-c392-75d5-975c-003a9b1b30d8";
const NOW = Date.parse("2026-11-30T15:56:00Z");
const unplaced = (id: string) => `Session ${id.slice(0, 8)} is not on this box, and another box has not listed its sessions yet.`;

async function setup(t: TestContext, change: Partial<AgentOutboxDeps> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "outbox-thread-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  const toThread: { session: string; text: string; entry: string }[] = [];
  const spent: { id: string; reason: string }[] = [];
  const deps: AgentOutboxDeps = { log: line => { lines.push(line); }, now: () => NOW, sleep: () => new Promise(done => setImmediate(done)),
    // The daemon as it answered on 11-30: the id is on no box's list, so no client opens for it.
    send: async session => { throw new Error(unplaced(session)); },
    target: async () => null, fileOf: async () => null,
    startRoot: async root => { throw new Error(`no session file for root ${root.slice(0, 8)}`); },
    thread: async (session, text, entry) => { if (session !== THREAD) return false; toThread.push({ session, text, entry }); return true; },
    spent: (entry, reason) => { spent.push({ id: entry.id, reason }); },
    ...change };
  const start = () => { const outbox = new AgentOutbox(join(dir, "agent-outbox"), deps); t.after(() => outbox.close()); return outbox; };
  const stored = async (id: string) => JSON.parse(await readFile(join(dir, "agent-outbox", `${id}.json`), "utf8")) as Stored;
  /** An entry as the outbox of 11-30 kept it: queued, tried `attempts` times, with no count of failed tries. */
  const keep = async (id: string, session: string, text: string, attempts: number) => {
    await mkdir(join(dir, "agent-outbox"), { recursive: true });
    await writeFile(join(dir, "agent-outbox", `${id}.json`), JSON.stringify({ id, threadId: session, text, images: [], mode: "steer", fingerprint: `${session}\n${text}`,
      kind: "message", root: session, imageCount: 0, state: "queued", at: NOW - 4 * 24 * 3_600_000, attempts }));
  };
  return { dir, start, stored, keep, lines, toThread, spent };
}

test("11-30: a message for a pi-host thread that the daemon does not have goes through pi-host once, keyed by its entry id", async t => {
  const f = await setup(t);
  await f.keep("m-cdbe678a", THREAD, "[alert] 6 Grafana rules you own are firing.", 1098);
  const outbox = f.start();
  await outbox.outbox.idle();
  assert.deepEqual(f.toThread.map(send => [send.session, send.entry]), [[THREAD, "m-cdbe678a"]]);
  assert.match(f.toThread[0]!.text, /^\[queued 96\.0 h ago at 11-26 15:56Z; .*\]\n\n\[alert\] 6 Grafana rules you own are firing\.$/s, "it goes with its age over it, as any held message");
  assert.equal((await f.stored("m-cdbe678a")).state, "delivered");
  assert.ok(f.lines.some(line => line.includes("m-cdbe678a went through pi-host")), f.lines.join("\n"));
  assert.deepEqual(f.spent, []);
});

test("a new message for a pi-host thread lands on its first try, and one for a Prime session never asks pi-host", async t => {
  const sent: string[] = [];
  const asked: string[] = [];
  const f = await setup(t, { send: async session => { if (session === THREAD) throw new Error(unplaced(session)); sent.push(session); return "sent"; },
    thread: async session => { asked.push(session); return session === THREAD; } });
  const outbox = f.start();
  await outbox.deliver(THREAD, "[alert-escalation] A rule has nobody working its fire.", THREAD);
  await outbox.deliver("01a11d24-ac9b-757d-ac51-9b2b7598782f", "[wake] It is time.");
  await outbox.outbox.idle();
  assert.deepEqual([asked, sent], [[THREAD], ["01a11d24-ac9b-757d-ac51-9b2b7598782f"]]);
});

test("while pi-host does not answer the message keeps its failure and goes again, and lands once pi-host lists the thread", async t => {
  let down = 2;
  const f = await setup(t, { thread: async session => { if (down-- > 0) throw new Error("pi-host did not answer"); return session === THREAD; } });
  const outbox = f.start();
  await outbox.deliver(THREAD, "[uptime] crawler.virev.ai is down.", THREAD);
  await outbox.outbox.idle();
  const [entry] = await outbox.outbox.waiting(THREAD);
  assert.equal(entry, undefined, "nothing waits");
  assert.equal(f.lines.filter(line => / try \d+: /.test(line)).length, 2, f.lines.join("\n"));
  assert.ok(f.lines.some(line => line.includes("went through pi-host")));
});

test(`11-30: a message whose target no box has ends as failed at ${MAX_MISSES} failed tries, and the outbox says so once`, async t => {
  const f = await setup(t);
  await f.keep("m-3ff81c1d", NOWHERE, "continue", 4415);
  await f.keep("m-young", NOWHERE.replace("01a05c09", "01a05c0a"), "continue", MAX_MISSES - 3);
  const outbox = f.start();
  await outbox.outbox.idle();
  const ended = await f.stored("m-3ff81c1d");
  assert.deepEqual([ended.state, ended.error], ["failed", `4416 tries failed, and the last said: ${unplaced(NOWHERE)}`]);
  assert.deepEqual(f.spent.map(end => end.id), ["m-3ff81c1d", "m-young"], "the younger one ends 2 tries later, at the same count");
  assert.equal((await f.stored("m-young")).misses, MAX_MISSES);
  assert.equal(f.lines.filter(line => line.includes("m-3ff81c1d")).length, 1, f.lines.join("\n"));
  assert.match(spentText(ended, ended.error!), /^\[outbox\] The chat service's agent outbox ended message m-3ff81c1d to 01a05c09-c392-75d5-975c-003a9b1b30d8 as failed, and nothing sends it again: 4416 tries failed, .* It was queued at 2026-11-26T15:56Z and starts "continue"\./);
});

test("a wait the outbox logs itself is no failed try: a target that is full keeps its message and its count", async t => {
  let refused = false, reads = 0;
  const sent: string[] = [];
  const f = await setup(t, { send: async session => {
    if (!refused) { refused = true; throw new Error("Target session has too many pending messages: 21 unfinished, limit is 20"); }
    sent.push(session);
    return "sent";
  }, target: async () => ({ queued: [], busy: true, unfinished: ++reads > 5 ? 0 : 20 }) });
  const outbox = f.start();
  await outbox.deliver(NOWHERE, "[wake] It is time.");
  await outbox.outbox.idle();
  assert.deepEqual(sent, [NOWHERE]);
  const [file] = await readdir(join(f.dir, "agent-outbox"));
  const entry = JSON.parse(await readFile(join(f.dir, "agent-outbox", file!), "utf8")) as Stored;
  assert.deepEqual([entry.state, entry.misses], ["delivered", 0], `it took ${entry.attempts} tries, none of them a failed one`);
  assert.ok(entry.attempts > 1);
});
