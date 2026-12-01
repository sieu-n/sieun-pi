/**
 * An agent whose work thread holds a pending board.wake reads idle once its run ends, in its card and in the status event the run's end
 * sends alike. A pending wake makes a job read sleeping (threads.ts `jobStatus`, wake-status-event.test.ts), and from c02791d2f on the
 * status event gave an agent's work thread that label too while its card said idle. The page then showed the agent Waiting, under the
 * sidebar's Working section, until a card of it came: 33 times on 9 agents in 952 s on live on 12-01 from 14:15Z, up to 358 s at a
 * time, with 15 of 17 agents holding such a wake (~/work/p445-agents-reds/flips/after5-wake-label.txt).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-wake-status.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread } from "../../server/host/types.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

type Status = Extract<LiveEvent, { type: "status" }>;
let s: Running;
let live: LiveClient;
let host: FixtureHost;
before(async () => {
  s = await start();
  host = s.host as FixtureHost;
  live = await s.live();
});
after(async () => {
  live.close();
  await s.close();
});

test("an agent's run that ends with a board.wake pending on its work thread sends idle, as its card says", async () => {
  const made = await s.send<AgentSummary>("POST", "/api/agents", { name: "holds a check wake" });
  assert.equal(made.status, 200);
  const agent = made.body;
  /** What pi-host does when the work thread's run starts or ends: the row takes the status and each watcher hears of it. */
  const setStatus = (status: DurableThread["status"]): void => host["setStatus"](host.threadsById.get(agent.thread)!, status);
  const card = async (): Promise<string | undefined> => (await s.get<AgentSummary[]>("/api/agents")).find(a => a.id === agent.id)?.status;
  // pi-host sends a thread's status only to a server that watches it, as each page makes the server do for every agent's work thread.
  live.watch(agent.thread);
  await live.waitFor(e => e.type === "status" && e.conversation === agent.thread);
  // The wake a check-in leaves: set by the work thread's own conversation, due in an hour.
  const wake = await s.app.boards.addWake(agent.thread, { on: { kind: "time", at: Date.now() + 3_600_000 }, note: "look at the release" });
  try {
    await s.app.threads.refresh();
    assert.ok((s.app.threads["waking"] as ReadonlySet<string>).has(wake.wake.session), "the server holds the wake as pending for the work thread's own conversation");
    const from = live.events.length;
    const statuses = () => live.events.slice(from).filter((e): e is Status => e.type === "status" && e.conversation === agent.thread).map(e => e.status);
    setStatus("running");
    const working = await live.waitFor(e => live.events.indexOf(e) >= from && e.type === "status" && e.conversation === agent.thread && e.status === "working");
    setStatus("idle");
    // The status after the working one: the thread's first status to every page can still be on its way when `from` is taken.
    await live.waitFor(e => live.events.indexOf(e) > live.events.indexOf(working) && e.type === "status" && e.conversation === agent.thread);
    await s.app.threads.refresh();
    assert.equal(await card(), "idle", "the card reads the row, which is idle");
    assert.equal(statuses().at(-1), "idle", `the run's end sent ${JSON.stringify(statuses())}`);
  } finally {
    for (const kept of s.app.boards.db.wakes.list()) if (kept.wake.session === wake.wake.session && kept.wake.note === wake.wake.note) await s.app.boards.db.wakes.remove(kept.id);
  }
});
