/**
 * A job that leaves the server's job list leaves a page's too. The list a page holds is `GET /api/jobs`, which leaves archived jobs out,
 * but an archive went to pages as a `job` event with `archived` set, and the page kept the row. On 12-01 a page held 21 such rows that the
 * server no longer listed (~/work/p486-hello/rig7.jsonl 15:39Z), after the orphan reaper's archives; each reconnect's hello then resent the
 * buckets those rows sat in. Here a page holds its lists from a socket as stores.svelte.ts does, a job is archived and brought back, and its
 * job ids must equal the server's after each.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/archived-job-leaves-page.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
});
after(async () => {
  await s.close();
});

/** The job rows a page holds, from its socket's hello and the `job` and `job_removed` events after it. */
function pageJobs(socket: LiveClient): AgentSummary[] {
  let jobs: AgentSummary[] = [];
  let parts: { hello: Extract<LiveEvent, { type: "hello" }>; left: number } | undefined;
  for (const event of socket.events) {
    if (event.type === "hello") {
      parts = event.parts ? { hello: { ...event, jobs: [...event.jobs] }, left: event.parts } : undefined;
      if (!parts) jobs = untimed("jobs", event.jobs, event.times);
    } else if (event.type === "list_part" && parts) {
      parts.hello.jobs.push(...event.jobs);
      if (--parts.left === 0) jobs = untimed("jobs", parts.hello.jobs, parts.hello.times);
    } else if (event.type === "job") jobs = [event.job, ...jobs.filter(j => j.id !== event.job.id)];
    else if (event.type === "job_removed") jobs = jobs.filter(j => j.id !== event.id);
  }
  return jobs;
}

const ids = (rows: readonly AgentSummary[]) => rows.map(row => row.id).sort();

async function sameAsServer(socket: LiveClient, when: string): Promise<void> {
  await s.app.threads.refresh();
  await s.app.threads.refresh();
  await new Promise(resolve => setTimeout(resolve, 100));
  const server = await s.get<AgentSummary[]>("/api/jobs");
  assert.deepEqual(ids(pageJobs(socket)), ids(server), `${when}: the page's job ids differ from GET /api/jobs`);
}

test("a job archived inside a thread, and a root job thread archived, leave the page's job list and come back", async () => {
  const socket = await s.live("?sidebar=rows&times=ids");
  await socket.waitFor(event => event.type === "hello");
  await sameAsServer(socket, "before");
  const listed = await s.get<AgentSummary[]>("/api/jobs");
  const inside = listed.find(job => job.id.includes(":"));
  const root = listed.find(job => !job.id.includes(":"));
  assert.ok(inside, "the fixture has a job inside a thread");
  for (const job of [inside, root]) {
    if (!job) continue;
    const off = await s.send("PATCH", `/api/c/${encodeURIComponent(job.id)}`, { archived: true });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    await sameAsServer(socket, `after ${job.id} was archived`);
    assert.ok(!pageJobs(socket).some(row => row.id === job.id), `${job.id} left the page`);
    const on = await s.send("PATCH", `/api/c/${encodeURIComponent(job.id)}`, { archived: false });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    await sameAsServer(socket, `after ${job.id} came back`);
  }
});
