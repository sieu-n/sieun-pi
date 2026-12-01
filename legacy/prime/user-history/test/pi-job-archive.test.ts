// p481 (12-01): nothing archived a pi-host job thread at its end. On 11-30, 708 of the 849 unarchived job threads on us-metal02 had sat idle
// over 24 h, and the job thread c3ee453c kept a test server on every address for 15.7 h. The orphan reaper's run now archives them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { archiveEndedJobThreads, endedJobThreads, IDLE_MS, stepOwners, type JobThreadSource } from "../src/pi-job-archive.ts";
import type { PiJobState } from "../src/pi-job.ts";

const NOW = 100 * IDLE_MS;
const ago = (hours: number): number => NOW - hours * 3_600_000;

/** A box with one thread of each case; `wakes` are the `<thread>:<conversation>` the chat holds a wake for. */
function box(wakes: string[] = [], failing: string[] = [], owners = stepOwners([])) {
  const states: Record<string, PiJobState | null> = {
    "job-old": { state: "ended", at: ago(30), why: "the job thread has no task left" },
    "job-older": { state: "ended", at: ago(400), why: "the job thread has no task left" },
    "job-recent": { state: "ended", at: ago(23), why: "the job thread has no task left" },
    "job-working": { state: "live", why: "its conversation 4 has a rlm.deliver task that is not over" },
    "job-waking": { state: "ended", at: ago(50), why: "the job thread has no task left" },
    "job-moved": { state: "ended", at: ago(50), why: "the job thread has no task left" },
    "work-thread": null,
  };
  const read: string[] = [];
  const archived: string[] = [];
  const source: JobThreadSource = {
    threads: () => [...Object.keys(states).map(id => ({ id, name: `name of ${id}`, updatedAt: id === "job-moved" ? ago(1) : ago(60) })), { id: "unread", name: "unread", updatedAt: ago(60) }],
    openStepOwners: async () => { if (wakes.includes("no boards")) throw new Error("the chat answered 503"); return owners; },
    state: id => { read.push(id); if (id === "unread") throw new Error("database is locked"); return states[id] ?? null; },
    conversations: () => [1, 7],
    waking: async (thread, conversation) => { if (thread === "job-older" && wakes.includes("down")) throw new Error("the chat answered 503"); return wakes.includes(`${thread}:${conversation}`); },
    archive: async id => { if (failing.includes(id)) throw new Error("the chat answered 500"); archived.push(id); },
  };
  return { source, read, archived };
}

test("a job thread is picked when it has no task, no wake and no entry for 24 h, and no other thread is", async () => {
  const { source, read } = box(["job-waking:7"]);
  assert.deepEqual(await endedJobThreads(source, NOW), [{ id: "job-older", endedAt: ago(400) }, { id: "job-old", endedAt: ago(30) }]);
  assert.ok(!read.includes("job-moved"), "a thread whose row moved within the day is not opened");
  assert.deepEqual((await endedJobThreads(box().source, NOW)).map(thread => thread.id), ["job-older", "job-waking", "job-old"], "with no wake held, the waking one goes too");
  assert.deepEqual((await endedJobThreads(box(["down"]).source, NOW)).map(thread => thread.id), ["job-waking", "job-old"], "a thread whose wakes the chat does not say is left for a later run");
});

test("a dry run archives nothing, and a real one archives each thread and names the ones that failed", async () => {
  const dry = box();
  const counted = await archiveEndedJobThreads(dry.source, NOW, { dry: true });
  assert.equal(counted.ended.length, 3);
  assert.deepEqual([counted.archived, counted.failed, dry.archived], [[], [], []]);
  const real = box([], ["job-waking"]);
  const done = await archiveEndedJobThreads(real.source, NOW);
  assert.deepEqual(done.archived, ["job-older", "job-old"]);
  assert.deepEqual(done.failed, [{ id: "job-waking", why: "the chat answered 500" }]);
  assert.deepEqual(real.archived, ["job-older", "job-old"]);
});

test("a job thread that an open board step names, by session or by job name, is kept, and a done step keeps none", async () => {
  const plans = [[
    { status: "doing", sessionId: "job-old", children: [{ status: "todo", job: " name of job-waking " }, { status: "done", sessionId: "job-older" }] },
    { status: "dropped", job: "name of job-older" },
    { status: "done", children: [{ status: "blocked", sessionId: "aaaaaaaa-0000-4000-8000-000000000001:12" }] },
  ]];
  const owners = stepOwners(plans);
  assert.deepEqual([[...owners.sessions], [...owners.jobs]], [["job-old", "aaaaaaaa-0000-4000-8000-000000000001"], ["name of job-waking"]]);
  assert.deepEqual((await endedJobThreads(box([], [], owners).source, NOW)).map(thread => thread.id), ["job-older"]);
  await assert.rejects(archiveEndedJobThreads(box(["no boards"]).source, NOW), /503/, "with no board read, a run archives nothing");
});
