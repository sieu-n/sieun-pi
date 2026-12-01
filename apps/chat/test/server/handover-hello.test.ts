/**
 * A page that reconnects to the next chat server after a release names the digests of the lists it holds (web/src/lib/api/hello-keep.ts
 * `heldNow`), and with no change between the two servers that hello must carry no bucket. On live on 12-01 a page that held its socket 26
 * and 31 min got a 5.6 MB hello with all 256 jobs buckets after each hand-over, where a reconnect to the same server after 90 min got 84 KB
 * (p486, ~/work/p486-hello/long2.jsonl).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/handover-hello.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { bucketOf, digests, threadTimes, timed, untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { FIXTURE_IDS as ids, seedFixture } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

type Hello = Extract<LiveEvent, { type: "hello" }>;
type Row = { id: string } & Record<string, unknown>;
const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-handover-hello-"));
after(() => rmSync(dataDir, { recursive: true, force: true }));

/** The hello's lists joined from its parts, untimed, as the page holds them. */
async function helloOf(s: Running, query = ""): Promise<{ hello: Hello; jobs: Row[]; conversations: Row[] }> {
  const live = await s.live(query);
  const hello = (await live.waitFor(e => e.type === "hello")) as Hello;
  const jobs = [...hello.jobs] as Row[];
  const conversations = [...hello.conversations] as Row[];
  for (let part = 0; part < (hello.parts ?? 0); part++) {
    const got = live.events.filter(e => e.type === "list_part");
    if (got.length <= part) await live.waitFor(e => e.type === "list_part" && live.events.filter(x => x.type === "list_part").length > part);
    const one = live.events.filter(e => e.type === "list_part")[part] as Extract<LiveEvent, { type: "list_part" }>;
    jobs.push(...(one.jobs as Row[]));
    conversations.push(...(one.conversations as Row[]));
  }
  live.close();
  return { hello, jobs: untimed("jobs", jobs as never, hello.times) as Row[], conversations: untimed("conversations", conversations as never, hello.times) as Row[] };
}

/**
 * A job with a pending board.wake reads sleeping (threads.ts `jobStatus`). The next server read the pending wakes only at its first thread
 * list read, after its first hellos: on a same-build reload of live at 13:18Z on 12-01 its hello sent 28 jobs and 22 conversations as idle
 * that the page held as sleeping, 27 and 21 buckets, 0.57 MB (~/work/p486-hello/rig5.jsonl).
 */
test("a page that held the lists of one server gets no bucket from the next one when nothing changed between them", async () => {
  const host = new FixtureHost();
  seedFixture(host, dataDir);
  const first = await start({ dataDir, host });
  await first.app.boards.addWake(ids.cutover, { on: { kind: "time", at: Date.now() + 3_600_000 }, note: "waits on CI" });
  await first.app.threads.refresh();
  const held = await helloOf(first);
  assert.equal(held.jobs.find(row => row.id === ids.cutover)?.status, "sleeping", "the job with a pending wake reads sleeping");
  await first.close();
  // The next server serves its saved list before its first list read ends, as on live, where pi-host answers that read seconds later.
  const threads = host.threads.bind(host);
  let open = () => {};
  const gate = new Promise<void>(resolve => (open = resolve));
  host.threads = async (...args: Parameters<typeof threads>) => {
    await gate;
    return threads(...args);
  };
  const second = await start({ dataDir, host });
  try {
    const times = threadTimes(held.jobs as never);
    const query = `?jobs=${digests(timed("jobs", held.jobs as never, times))}&conversations=${digests(timed("conversations", held.conversations as never, times))}`;
    const next = await helloOf(second, query);
    const differ = (name: "jobs" | "conversations") => {
      const mine = new Map(held[name].map(row => [row.id, row]));
      return next[name].filter(row => (next.hello.partial?.[name] ?? []).includes(bucketOf(row.id)))
        .map(row => [row.id, Object.keys({ ...row, ...mine.get(row.id) }).filter(k => JSON.stringify(row[k]) !== JSON.stringify(mine.get(row.id)?.[k]))]);
    };
    assert.deepEqual(next.hello.partial, { jobs: [], conversations: [] }, `rows that differ: ${JSON.stringify({ jobs: differ("jobs"), conversations: differ("conversations") })}`);
  } finally {
    open();
    await second.close();
  }
});
