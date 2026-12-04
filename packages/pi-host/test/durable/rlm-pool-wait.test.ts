/**
 * A child whose turn waits for pi-pool lists to its parent as Prime lists it (p574, 12-05): `rlm.list_subagents` and `rlm.collect` give
 * status running, activity kind "waiting" with waiting_for, waiting_since and resume_at, and collect says not settled. Until 12-05 rlm.ts
 * sent `activity: null` for every child, and pi-rlm's dataclasses had no `resume_at` and no `RLMChildResult.activity` to carry it: on 12-05
 * at 19:02Z 135 jobs on us-metal02 waited in pi-pool's turn queue and each listed as running with no activity.
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DurableRlm } from "../../src/durable/rlm.ts";
import type { PoolWait } from "../../src/durable/pool-wait.ts";
import { cell, context, entriesOf, firstUser, lastText, openThread, results, rlmOptions, say, until } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-rlm-pool-wait-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
mkdirSync(join(dir, "threads"));
const agentDir = join(dir, "home", ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

let rlm: DurableRlm;
before(async () => {
  delete process.env.PI_RLM_PYTHON;
  rlm = await DurableRlm.load({ ...rlmOptions(dir), agentDir });
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

const READ = [
  "import json",
  "rows = {r.session_name: r for r in await rlm.list_subagents()}",
  "got = {r.session_name: r for r in await rlm.collect()}",
  "def act(a): return a and {'kind': a.kind, 'waiting_for': a.waiting_for, 'waiting_since': a.waiting_since, 'resume_at': a.resume_at}",
  "print('VIEW ' + json.dumps({n: {'status': rows[n].status, 'activity': act(rows[n].activity), 'collect': got[n].status, 'settled': got[n].settled, 'collect_activity': act(got[n].activity)} for n in sorted(rows)}))",
].join("\n");

test("a child that waits for a pi-pool slot lists as running and waiting in list_subagents and collect, and a working child has no activity", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => (release = resolve));
  const opened = await openThread(join(dir, "threads", "wait.sqlite"), "wait", rlm, async ({ messages }) => {
    const first = firstUser(messages);
    const last = lastText(messages);
    if (first.startsWith("[task from parent]")) {
      await gate;
      return say("done");
    }
    if (last === "spawn") return cell(`await rlm.spawn("wait for the pool", name="waiter")\nawait rlm.spawn("work", name="worker")\nprint("spawned")`);
    if (last.includes("spawned")) return say("both spawned");
    if (last === "read") return cell(READ);
    if (last.includes("VIEW ")) return say("read");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  const { harness, root, thread } = opened;
  const wait: PoolWait = { waitingFor: "a pi-pool account slot", since: 1_796_410_807_816, resumeAt: 1_796_411_000_000 };
  let waiter: number | undefined;
  thread.poolWait = async conversation => (conversation === waiter ? wait : undefined);
  assert.equal((await (await root.submit({ type: "input", content: "spawn" }, context)).wait(context)).status, "done");
  const children = await until("both children", async () => {
    const items = (await harness.commit(async tx => (await tx.scanConversations({ ownerConversationId: 1 as never }, 10)).items, context)).filter(c => c.id !== 1);
    return items.length === 2 ? items : undefined;
  });
  waiter = Math.min(...children.map(c => c.id));
  assert.equal((await (await root.submit({ type: "input", content: "read", whenBusy: "steer" }, context)).wait(context)).status, "done");
  const out = results(await entriesOf(harness)).find(r => r.text.includes("VIEW "));
  assert.ok(out, "the read cell ran");
  const view = JSON.parse(out.text.slice(out.text.indexOf("VIEW ") + 5).split("\n")[0]!) as Record<string, unknown>;
  const waiting = { kind: "waiting", waiting_for: "a pi-pool account slot", waiting_since: 1_796_410_807_816, resume_at: 1_796_411_000_000 };
  assert.deepEqual(view, {
    waiter: { status: "running", activity: waiting, collect: "running", settled: false, collect_activity: waiting },
    worker: { status: "running", activity: null, collect: "running", settled: false, collect_activity: null },
  });
  release();
  await harness.close(context);
  await rlm.closeThread("wait", "idle");
});
