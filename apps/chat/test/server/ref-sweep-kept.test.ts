/**
 * The agent.ref sweep after each thread list read builds its list of wanted refs once per change of the agents, and a thread that holds
 * its ref takes no turn of the write queue (server/agents.ts `wantedRefs`, `sweepRefs`). Until 11-29 each 2 s sweep built every ref and
 * queued a write check per thread: on live, with 1,919 agents and 5,325 refs, that was 7 MB of the 19.5 MB a second the server
 * allocated with nobody on a page, and the old space filled from 250 to 700 MB between two major GCs, which paused up to 495 ms.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/ref-sweep-kept.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_REF_DOC } from "../../server/agent-folder.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { start, until } from "./helpers.ts";

test("a sweep with nothing to write builds no ref and queues no write, and a change of an agent is swept as before", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-ref-sweep-"));
  const running = await start({ dataDir });
  try {
    const h = running.host as FixtureHost;
    const agents = running.app.agents;
    await until(async () => h.threadsById.get(ids.vent)?.docs.get(AGENT_REF_DOC), ref => ref !== undefined);
    await agents.sweepRefs();
    const wanted = agents.wantedRefs();
    assert.ok(wanted.size >= 2);
    assert.equal(agents.wantedRefs(), wanted, "the wanted refs are one list while no agent changes");

    // Sweeps with every ref held: no write check is queued and pi-host is asked nothing.
    const inner = agents as unknown as { putRef: (thread: string, ref: unknown) => Promise<boolean> };
    const putRef = inner.putRef.bind(agents);
    const queued: string[] = [];
    inner.putRef = (thread, ref) => { queued.push(thread); return putRef(thread, ref); };
    const get = h.docGet.bind(h);
    let reads = 0;
    h.docGet = async (thread, name) => { if (name === AGENT_REF_DOC) reads += 1; return get(thread, name); };
    for (let i = 0; i < 3; i++) await agents.sweepRefs();
    assert.deepEqual([queued, reads], [[], 0], "three sweeps queued no write and read no ref");

    // A ref that left pi-host and its kept copy is written by the next sweep.
    const vent = h.threadsById.get(ids.vent)!;
    vent.docs.delete(AGENT_REF_DOC);
    (agents as unknown as { refs: Map<string, unknown> }).refs.delete(ids.vent);
    await agents.sweepRefs();
    assert.deepEqual(queued, [ids.vent]);
    assert.ok(vent.docs.get(AGENT_REF_DOC), "the sweep wrote the missing ref");

    // A new agent changes the records: the list is built again and holds its threads.
    const made = await running.send("POST", "/api/agents", { name: "ref sweep probe", test: true });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const record = agents.record((made.body as { id: string }).id)!;
    const next = agents.wantedRefs();
    assert.notEqual(next, wanted);
    assert.equal(next.get(record.workThread)?.role, "work");
    await agents.sweepRefs();
    assert.ok(h.threadsById.get(record.workThread)?.docs.get(AGENT_REF_DOC), "the new agent's work thread holds its ref");
    h.docGet = get;
  } finally {
    await running.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
