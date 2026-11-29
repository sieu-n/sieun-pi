/**
 * `GET /api/agents/:id/config` on the fixture host: identity and purpose, where it runs, its board, memory, instructions and swarm, and the
 * DM rule (one DM per agent; work threads, duty threads and jobs sit under their agent).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-config.test.ts
 */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentConfig, AgentJobList, ConversationSummary, Sidebar } from "../../web/src/lib/api/types.ts";
import { readPreamble } from "../../server/agent-config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { UsageSums } from "../../server/usage-store.ts";
import type { Wake } from "../../server/wakes.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
});
after(async () => {
  await s.close();
});

const config = (id: string) => s.get<AgentConfig>(`/api/agents/${encodeURIComponent(id)}/config`);
const jobsOf = async (id: string) => (await s.get<AgentJobList>(`/api/agents/${encodeURIComponent(id)}/jobs`)).jobs;

test("a chat's config names its purpose, host, cwd, board, memory, instructions and swarm", async () => {
  const c = await config(agents.harness);
  assert.equal(c.agent.id, agents.harness);
  assert.equal(c.agent.room, "dm_ai-harness-developer-environment-vp");
  assert.equal(c.agent.home, join(s.app.config.dataDir, "work", "harness"));
  assert.equal(c.identity.purpose?.text, "What still blocks the migration to pi-host?");
  assert.equal(c.identity.purpose?.from.id, "owner");
  assert.equal(c.identity.duty, null);

  assert.equal(c.runs.host, "test-box");
  assert.equal(c.runs.hostKind, "fixture");
  assert.equal(c.runs.cwd, join(s.app.config.dataDir, "work", "harness"));
  assert.equal(c.runs.cwdExists, true);
  assert.equal(c.runs.thread, ids.harness);
  assert.equal(c.runs.conversation, 1);
  assert.equal(c.runs.threadFile, null, "the fixture host keeps threads in memory");
  assert.equal(c.runs.socket, s.app.config.socket);

  assert.ok(c.board);
  assert.equal(c.board.chat, agents.harness);
  assert.equal(c.board.own, true);
  assert.equal(c.board.doc, "chat.board");
  assert.equal("goals" in c.board, false, "the Board tab draws the goals from the board itself");
  assert.deepEqual(c.board.steps, { open: 5, done: 1, total: 6 });
  assert.equal(c.board.awaitingGo, (await s.get(`/api/agents/${agents.harness}/board`)).awaitingGo.length);
  assert.deepEqual(c.board.openTodos.map(t => t.id).sort(), ["t1", "t2"]);

  assert.equal(c.folder?.agent, agents.harness);
  assert.equal(c.folder?.dir, join(s.app.config.agentsDir, "ai-harness-developer-environment-vp"));
  const whole = await s.get<{ memory: { entries: unknown[] } }>(`/api/agents/${agents.harness}/folder`);
  assert.equal(c.folder?.memory.count, whole.memory.entries.length, "the config counts the entries the folder route lists");
  assert.equal("entries" in (c.folder?.memory ?? {}), false, "the config sends no memory entries");
  assert.equal(c.memory.kind, "agent");
  assert.ok(c.memory.kind === "agent" && /store in its agent's folder \(memory\.sqlite/.test(c.memory.note));
  const harness = c.memory.related.find(f => f.path.endsWith("harness_state.json"));
  assert.equal(harness?.path, join(s.app.config.dataDir, "prime-agent", "harness", "harness_state.json"));
  assert.equal(harness?.count, 2);
  assert.equal(harness?.loaded, true, "pi-host's digest merges Prime's global store");
  assert.match(harness?.preview ?? "", /pi-pool slots free up/);
  assert.ok(c.swarm.dutyStates.some(f => f.label === "duty d1 helper state" && f.exists && /downMinutes/.test(f.preview ?? "")));
  assert.ok(!c.memory.related.some(f => f.label.endsWith("helper state")), "the Duties tab lists them, not Knowledge");

  const paths = c.instructions.files.map(f => f.path);
  assert.equal(paths[0], join(s.app.config.dataDir, "work", "harness", "AGENTS.md"), "the cwd's AGENTS.md comes first");
  assert.ok(paths.includes(join(s.app.config.dataDir, "work", "AGENTS.md")));
  assert.equal(paths.at(-1), join(s.app.config.dataDir, "prime-agent", "AGENTS.md"));
  assert.ok(c.instructions.files.every(f => f.loaded === true && f.exists && (f.size ?? 0) > 0), "pi-host loads them through Prime's resource loader");
  assert.match(c.instructions.files[0]!.preview ?? "", /Ask the owner before a deploy/);

  const listed = await jobsOf(agents.harness);
  const jobs = new Map(listed.map(j => [j.id, j]));
  assert.equal(jobs.get(ids.uptimeDuty)?.kind, "duty");
  assert.equal(jobs.get(ids.cutover)?.kind, "root job");
  assert.ok(listed.some(j => j.kind === "job" && j.id.startsWith(`${ids.harness}:`) && j.status === "working"));
  assert.deepEqual(c.swarm.rooms, [{ id: "ch_cutover", kind: "channel", name: "pi-cutover", wakeOn: "all" }]);
  assert.equal("duties" in c.swarm || "checkIn" in c.swarm, false, "the Duties tab reads the duties and the check-in from their own routes");
  assert.equal(c.swarm.dutiesFile?.path, join(s.app.config.dataDir, "agents", agents.harness, "duties.json"));
  assert.equal(c.swarm.dutiesOf, null);
  assert.ok(c.usage && c.usage.days === 7);
});

test("the Duties tab's files leave out a helper state that holds nothing", async () => {
  const dir = join(s.app.config.dataDir, "agents", agents.harness, "duties");
  // Each launch starts the state as `{}`, and a helper that keeps no state leaves it so (`launchHelper`).
  writeFileSync(join(dir, "d2.state.json"), "{}");
  writeFileSync(join(dir, "d3.state.json"), "{ }\n");
  writeFileSync(join(dir, "d4.state.json"), '{"n":1}');
  try {
    assert.deepEqual((await config(agents.harness)).swarm.dutyStates.map(f => f.label), ["duty d1 helper state", "duty d4 helper state"]);
  } finally {
    for (const id of ["d2", "d3", "d4"]) rmSync(join(dir, `${id}.state.json`), { force: true });
  }
});

test("a duty thread names its duty and the brief it was given, and shares its chat's board", async () => {
  const c = await config(ids.uptimeDuty);
  assert.equal(c.agent.kind, "job");
  assert.deepEqual(c.identity.duty, { chat: agents.harness, id: "d1", name: "Relay uptime" });
  assert.equal(c.identity.purpose?.from.id, agents.harness);
  assert.equal(c.identity.purpose?.via, "duty d1");
  assert.match(c.identity.purpose?.text ?? "", /^# The Relay uptime duty of AI harness developer environment VP\n/);
  assert.equal(c.board?.chat, agents.harness);
  assert.equal(c.board?.own, false);
  assert.deepEqual(c.swarm.dutiesOf, { id: agents.harness, name: "AI harness developer environment VP" }, "the Duties tab links the agent that holds them");
  assert.equal(c.swarm.parent?.id, agents.harness);
  assert.equal(c.folder?.agent, agents.harness, "a duty thread shares its agent's folder");
  assert.equal(c.memory.kind, "agent");
});

test("a job inside a thread reads its task as its purpose and its thread's board", async () => {
  const job = (await s.get<ConversationSummary[]>("/api/conversations")).find(c => c.id.startsWith(`${ids.vent}:`))!;
  const c = await config(job.id);
  assert.match(c.identity.purpose?.text ?? "", /Read the canary logs/);
  assert.equal(c.runs.thread, ids.vent);
  assert.notEqual(c.runs.conversation, 1);
  assert.equal(c.board?.chat, agents.vent);
  assert.equal(c.board?.own, false);
});

test("an imported thread's harness digest and tagged notices before the first message are not its purpose", async () => {
  const made = (await s.send("POST", "/api/agents", { name: "imported", cwd: join(s.app.config.dataDir, "work", "harness") })).body as { id: string; thread: string };
  const host = s.host as FixtureHost;
  const thread = host.threadsById.get(made.thread)!;
  const user = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() });
  host.append(thread, 1, { kind: "prime.custom", model: [user("[harness-digest]\n\nThe persistent memories produced across this session so far:")] });
  host.append(thread, 1, { kind: "pi.user", model: [user("[check-in] Read your board.")] });
  host.append(thread, 1, { kind: "pi.user", model: [user('<skill name="poteto-mode" location="/x/SKILL.md">\nPoteto mode text.\n</skill>\n\nOwn the relay page.')] });
  const c = await config(made.id);
  assert.equal(c.identity.purpose?.text, "Own the relay page.");
  await s.send("PATCH", `/api/c/dm_imported`, { archived: true });
});

test("a second config read takes its first input and ping from the first, and its usage is the Usage page's 7 days of every thread of the agent", async () => {
  const calls: string[] = [];
  const host = s.app.host as unknown as Record<string, (...args: unknown[]) => unknown>;
  const originals = { entries: host.entries!, ping: host.ping! };
  host.entries = (...args) => (calls.push("entries"), originals.entries.apply(s.app.host, args));
  host.ping = (...args) => (calls.push("ping"), originals.ping.apply(s.app.host, args));
  try {
    await config(agents.harness);
    calls.length = 0;
    const c = await config(agents.harness);
    assert.equal(c.identity.purpose?.text, "What still blocks the migration to pi-host?");
    assert.equal(calls.filter(call => call === "entries").length, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(c.runs.hostVersion, "the kept ping answers");
    const report = await s.get<{ rows: { thread: string; turns: number; cost: { total: number } }[] }>("/api/usage?range=7d&bucket=hour");
    const jobThreads = new Set((await jobsOf(agents.harness)).map(job => job.id.split(":")[0]!));
    const comm = new Set((c.agent.comm ?? []).map(row => row.thread));
    const mine = new Set([ids.harness, ...comm, ...jobThreads]);
    const sum = (keep: (thread: string) => boolean) => {
      const rows = report.rows.filter(row => keep(row.thread));
      return { turns: rows.reduce((n, row) => n + row.turns, 0), cost: rows.reduce((n, row) => n + row.cost.total, 0) };
    };
    const all = sum(thread => mine.has(thread));
    const main = sum(thread => thread === ids.harness);
    const jobs = sum(thread => thread !== ids.harness && !comm.has(thread) && jobThreads.has(thread));
    assert.ok(main.turns > 0 && jobs.turns > 0, "the fixture's harness agent ran turns in its main thread and in a root job thread");
    assert.equal(c.usage?.turns, all.turns, "the 7 days count every thread of the agent");
    assert.ok(Math.abs((c.usage?.cost ?? 0) - all.cost) < 1e-9);
    assert.equal(c.usage?.split.main.turns, main.turns);
    assert.equal(c.usage?.split.jobs.turns, jobs.turns);
    const split = c.usage!.split;
    assert.ok(Math.abs(split.main.cost + split.comm.cost + split.jobs.cost - c.usage!.cost) < 1e-9, "the split adds up to the total");
    assert.match(c.usage!.scope, /^its main thread with the jobs inside it, \d+ comm threads? and \d+ root job threads?$/);
  } finally {
    host.entries = originals.entries;
    host.ping = originals.ping;
  }
});

test("before a new server has read the usage sums, a config read answers at once marked pending, and ?wait=1 waits for the sums", async () => {
  const app = s.app as unknown as { usage: UsageSums };
  const real = app.usage;
  let read = false;
  let land!: () => void;
  const landed = new Promise<void>(resolve => (land = resolve));
  app.usage = {
    ready: () => read,
    usage: async range => {
      await landed;
      return real.usage(range);
    },
  };
  try {
    const timer = new Promise<"waited">(resolve => setTimeout(resolve, 2000, "waited").unref());
    const first = await Promise.race([config(agents.harness), timer]);
    if (first === "waited") assert.fail("the read does not wait for the usage sums");
    assert.equal(first.pending, true);
    assert.equal(first.usage, null);
    assert.equal(first.identity.purpose?.text, "What still blocks the migration to pi-host?", "every other part is in the first answer");
    const waited = s.get<AgentConfig>(`/api/agents/${encodeURIComponent(agents.harness)}/config?wait=1`);
    read = true;
    land();
    const full = await waited;
    assert.equal(full.pending, undefined);
    assert.ok(full.usage && full.usage.turns > 0);
    assert.equal((await config(agents.harness)).pending, undefined, "a server with its sums sends no pending");
  } finally {
    land();
    app.usage = real;
  }
});

/** Takes a wake the test set away again, from the wake folder or chat.sqlite, as APPS_CHAT_DB_KINDS says. */
const dropWake = async (wake: Wake): Promise<void> => {
  for (const kept of s.app.boards.db.wakes.list()) if (kept.wake.session === wake.session && kept.wake.note === wake.note) await s.app.boards.db.wakes.remove(kept.id);
};

test("an agent's wakes list the board.wakes of its main thread and its root jobs, named as the page names them", async () => {
  const at = Date.now() + 3_600_000;
  const made = [
    await s.app.boards.addWake(agents.harness, { on: { kind: "time", at: at + 60_000 }, note: "read the canary again" }),
    await s.app.boards.addWake(ids.cutover, { on: { kind: "time", at }, note: "cutover window" }),
    await s.app.boards.addWake(ids.cutover, { on: { kind: "run", run: 42 }, note: "ci" }),
  ];
  try {
    const c = await config(agents.harness);
    const cutover = (await jobsOf(agents.harness)).find(job => job.id === ids.cutover)!;
    assert.deepEqual(c.swarm.wakes.map(w => [w.id, w.kind, w.name, w.on.kind, w.note]), [
      [ids.cutover, "jobs", cutover.name, "run", "ci"],
      [ids.cutover, "jobs", cutover.name, "time", "cutover window"],
      [ids.harness, "main", "Main thread", "time", "read the canary again"],
    ]);
    assert.deepEqual((await config(agents.vent)).swarm.wakes, [], "another agent's wakes stay off its page");
  } finally {
    for (const { wake } of made) await dropWake(wake);
  }
});

test("an idle job with a pending board.wake reads Waiting and lists under Active, and idle again once the wake is gone", async () => {
  const job = (await jobsOf(agents.harness)).find(j => j.kind !== "job" && j.status === "idle" && !j.archived);
  assert.ok(job, "the fixture's harness agent has an idle root job");
  const made = await s.app.boards.addWake(job.id, { on: { kind: "time", at: Date.now() + 3_600_000 }, note: "waits on CI" });
  try {
    await s.app.threads.refresh();
    assert.equal((await jobsOf(agents.harness)).find(j => j.id === job.id)?.status, "sleeping");
    assert.ok((await config(agents.harness)).swarm.jobs.shown.some(j => j.id === job.id && j.status === "sleeping"), "the list opens on Active with it");
    const listed = (await s.get<{ id: string; status: string }[]>("/api/jobs")).find(j => j.id === job.id);
    assert.equal(listed?.status, "sleeping", "/api/jobs and the agent card count it as the tab does");
  } finally {
    await dropWake(made.wake);
  }
  await s.app.threads.refresh();
  assert.equal((await jobsOf(agents.harness)).find(j => j.id === job.id)?.status, "idle");
});

test("an unknown agent is a 404", async () => {
  const response = await s.send("GET", "/api/agents/no-such-agent/config");
  assert.equal(response.status, 404);
});

test("Direct messages hold one row per agent; work threads, a duty thread, a root job and a job open by link", async () => {
  const sidebar = await s.get<Sidebar>("/api/sidebar");
  assert.deepEqual(sidebar.dms.map(c => c.id).sort(), ["dm_ai-harness-developer-environment-vp", "dm_crawler-vp", "dm_frontend-bro", "dm_vent"]);
  assert.deepEqual(sidebar.solo.map(c => c.id), [ids.soloRoom, ids.closedSolo], "the Solo rooms only, and no root chat no agent holds");
  const all = await s.get<ConversationSummary[]>("/api/conversations");
  const duty = all.find(c => c.id === ids.uptimeDuty);
  assert.equal(duty?.kind, "job");
  assert.equal(duty?.parent, agents.harness);
  assert.equal(all.find(c => c.id === ids.cutover)?.kind, "job");
  assert.equal(all.find(c => c.id === ids.vent)?.kind, "job", "a work thread opens from its agent, not the sidebar");
  const opened = await s.send("POST", "/api/dms", { agent: ids.cutover });
  assert.equal(opened.body.id, "dm_ai-harness-developer-environment-vp", "a root job's DM is its agent's");
  assert.equal((await s.get(`/api/c/${ids.uptimeDuty}`)).summary.kind, "job");
});

test("the preamble parses from pi-family's source", () => {
  // The repo copy is absent from a release folder, where spec-clean runs this file, so the pi-host install's copy comes first, as for the server.
  const got = readPreamble([
    join(process.env.PI_HOST_DIR ?? join(homedir(), ".local/share/pi-host/current"), "packages/pi-family/preamble.ts"),
    join(import.meta.dirname, "../../../../packages/pi-family/preamble.ts"),
  ]);
  assert.match(got.text ?? "", /^You are a general purpose agent/);
  assert.equal(got.text?.split("\n").length, 3);
  assert.equal(readPreamble(["/no/such/file"]).text, null);
});
