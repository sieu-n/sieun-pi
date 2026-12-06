/**
 * The chat server over several boxes (server/host/relay-host.ts, server/host/multi-host.ts and the waiting deliveries in server/rooms.ts),
 * against a fake agent relay whose pi-host is a FixtureHost (test/server/fake-relay.ts).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/relay-host.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import type { AgentHostList, AgentSummary, ConversationHeader, HostsReport, Item, Room, SearchResult, TimelinePage } from "../../web/src/lib/api/types.ts";
import { App } from "../../server/app.ts";
import { drained } from "../../server/disk.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { LIVENESS_MS, RelayHost } from "../../server/host/relay-host.ts";
import { HostAway, type EntryRecord } from "../../server/host/types.ts";
import { serve } from "../../server/http.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const TOKEN = "test-token";
const fast = () => 20;
/** `until` on real timers alone, for a test that moves Date by hand: `until` reads Date for its 20 s end, which a held Date never reaches. */
const untilOnTimers = async <T>(read: () => T, ok: (value: T) => boolean, timeoutMs = 20_000): Promise<T> => {
  let late = false;
  const timer = setTimeout(() => (late = true), timeoutMs);
  try {
    for (;;) {
      const value = read();
      if (ok(value)) return value;
      if (late) throw new Error(`condition not met in ${timeoutMs} ms: ${JSON.stringify(value)}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } finally {
    clearTimeout(timer);
  }
};
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `apps-chat-relay-${name}-`));
const inputs = (host: FixtureHost, thread: string): EntryRecord[] =>
  host.threadsById.get(thread)?.entries.filter(e => e.conversationId === 1 && (e.kind === "pi.user" || e.kind === "agent.message")) ?? [];
const textOf = (entry: EntryRecord): string => JSON.stringify(entry.model?.[0]?.content);

describe("RelayHost", () => {
  let relay: FakeRelay;
  let dir: string;
  let client: RelayHost;
  before(async () => {
    relay = new FakeRelay("mac", TOKEN);
    await relay.listening;
    dir = tmp("unit");
  });
  after(async () => {
    await client?.close();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("it answers hello with welcome from the saved cursor, then serves calls", async () => {
    mkdirSync(join(dir, "relay"), { recursive: true });
    writeFileSync(join(dir, "relay", "mac.json"), JSON.stringify({ feedAfter: 7 }));
    client = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir: dir, redialWait: fast });
    const links: string[] = [];
    client.onLink(link => links.push(link.state));
    client.start();
    await until(async () => client.state().state, state => state === "up");
    // The link reads up as soon as the client wrote its welcome, and the relay reads that frame a loop turn later.
    await until(async () => relay.welcomes, sent => sent.length > 0);
    assert.deepEqual(relay.welcomes, [7]);
    assert.deepEqual(links, ["up"]);
    assert.equal(client.info?.home, "/Users/test");
    const made = await client.create({ name: "remote one", cwd: "/Users/test/src/sieun-pi", box: "mac" });
    assert.equal(relay.calls.at(-1)!.args.box, undefined, "the box is the chat server's routing, not a pi-host field");
    assert.equal((await client.threads()).some(t => t.id === made.id), true);
    const sent = await client.submit(made.id, { text: "hello mac", requestId: "r-1" });
    assert.equal(typeof sent.submission, "number");
    assert.deepEqual((await client.ping()).ok, true);
    await client.filePut("/Users/test/.pi/agent/agents/x/brief.md", "brief");
    assert.deepEqual(await client.fileGet("/Users/test/.pi/agent/agents/x/brief.md"), { exists: true, text: "brief", size: 5, modifiedAt: 1 });
    assert.equal((await client.check("true", 1000)).ok, true);
  });

  test("a link that stops answering pings reads as away, as a Mac that went to sleep, and comes back up after it wakes", async () => {
    const sleepy = new FakeRelay("sleepy", TOKEN);
    await sleepy.listening;
    mock.timers.enable({ apis: ["setInterval"] });
    const sleeper = new RelayHost({ box: "sleepy", url: sleepy.url, token: TOKEN, dataDir: dir, redialWait: fast });
    try {
      const links: string[] = [];
      sleeper.onLink(link => links.push(link.state));
      sleeper.start();
      await until(async () => sleeper.state().state, state => state === "up");
      sleepy.down = true;
      sleepy.freeze();
      mock.timers.tick(LIVENESS_MS);
      mock.timers.tick(LIVENESS_MS);
      await until(async () => sleeper.state().state, state => state === "away");
      await assert.rejects(sleeper.threads(), HostAway);
      assert.equal(await sleeper.whenUp(50), false);
      sleepy.down = false;
      assert.equal(await sleeper.whenUp(5000), true);
      assert.deepEqual(links, ["up", "away", "up"]);
    } finally {
      mock.timers.reset();
      await sleeper.close();
      await sleepy.close();
    }
  });

  test("a link that brings frames but no pong stays up, as a Mac whose pong waits behind its other frames, and drops once nothing comes", async () => {
    // On 12-03 at 05:59:27Z the Mac's link was dropped for a late pong while it brought 330 KB in the 15 s before (~/work/mac-link-drops).
    const busy = new FakeRelay("busy", TOKEN);
    await busy.listening;
    mock.timers.enable({ apis: ["setInterval"] });
    const said: string[] = [];
    const talker = new RelayHost({ box: "busy", url: busy.url, token: TOKEN, dataDir: dir, redialWait: fast, log: line => said.push(line) });
    try {
      const links: string[] = [];
      talker.onLink(link => links.push(link.state));
      talker.start();
      await until(async () => talker.state().state, state => state === "up");
      busy.holdPongs = true;
      for (let interval = 0; interval < 4; interval++) {
        mock.timers.tick(LIVENESS_MS);
        await talker.threads();
      }
      mock.timers.tick(LIVENESS_MS);
      assert.equal(talker.state().state, "up");
      assert.deepEqual(links, ["up"]);
      mock.timers.tick(LIVENESS_MS);
      await until(async () => links.length, length => length > 1);
      assert.deepEqual(links.slice(0, 2), ["up", "away"]);
      assert.ok(said.some(line => /^relay busy: no byte and no pong in 15 s \(last byte \d+\.\d s ago\), dropping the link$/.test(line)), said.join(" | "));
    } finally {
      mock.timers.reset();
      await talker.close();
      await busy.close();
    }
  });

  test("an away link reads as away since the box last answered, and a new client on the same data dir keeps that time", async () => {
    const quiet = new FakeRelay("quiet", TOKEN);
    await quiet.listening;
    // Date moves only with a tick here, so each time below is a tick count: the hello at 0, the pong one tick later, the drop at the third.
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    const first = new RelayHost({ box: "quiet", url: quiet.url, token: TOKEN, dataDir: dir, redialWait: fast });
    try {
      first.start();
      await untilOnTimers(() => first.state().state, state => state === "up");
      mock.timers.tick(LIVENESS_MS);
      await untilOnTimers(() => first.lastPongAt, at => at !== undefined);
      quiet.down = true;
      quiet.freeze();
      const froze = Date.now();
      mock.timers.tick(LIVENESS_MS);
      mock.timers.tick(LIVENESS_MS);
      await untilOnTimers(() => first.state().state, state => state === "away");
      const since = first.state().since;
      assert.ok(since <= froze && since > froze - 150, `away since the last pong (${froze - since} ms before the freeze), not since the drop was seen`);
      assert.equal(first.lastPongAt !== undefined && first.lastPongAt <= since, true);
      await first.close();
      await drained();
      const saved = JSON.parse(readFileSync(join(dir, "relay", "quiet.json"), "utf8")) as { lastContactAt: number; away?: true };
      assert.deepEqual({ lastContactAt: saved.lastContactAt, away: saved.away }, { lastContactAt: since, away: true }, "the file says the link read away, which the next start reads (`wasUpWithin`)");
      const second = new RelayHost({ box: "quiet", url: quiet.url, token: TOKEN, dataDir: dir, redialWait: fast });
      second.start();
      await new Promise(resolve => setTimeout(resolve, 150));
      assert.deepEqual(second.state(), { state: "away", since }, "a restarted server reads the box as away since its last contact, not since its own start");
      assert.equal(second.wasUpWithin(3_600_000), false, "a restarted server does not presume the box up");
      await assert.rejects(second.threads(), (error: unknown) => error instanceof HostAway && error.since === since);
      assert.match((await second.ping() as { error: string }).error, new RegExp(`offline since ${new Date(since).toISOString()}`));
      await second.close();
    } finally {
      mock.timers.reset();
      await first.close();
      await quiet.close();
    }
  });

  test("a watch gets its events, and after a reconnect it opens again from the newest entry it saw", async () => {
    const thread = (await client.create({ name: "watched" })).id;
    const seen: number[] = [];
    const stop = await client.watch(thread, { conversation: 1 }, event => {
      if (event.type !== "events") return;
      for (const e of event.events) if (e.type === "entry_appended") seen.push(e.entry.id);
    });
    await client.submit(thread, { text: "one", requestId: "w-1" });
    await until(async () => seen.length, n => n > 0);
    const newest = Math.max(...seen);
    relay.drop();
    await until(async () => client.state().state, state => state === "up");
    const rewatch = await until(async () => relay.calls.filter(c => c.op === "watch" && c.args.thread === thread), calls => calls.length === 2);
    assert.ok((rewatch[1]!.args.fromEntry as number) >= newest, "the second watch starts from the newest entry seen");
    await stop();
  });

  test("a submit in flight when the link drops goes again after the reconnect, and pi-host keeps it once", async () => {
    const thread = (await client.create({ name: "drop mid-submit" })).id;
    let dropped = false;
    relay.onCall = call => {
      if (call.op === "durable_submit" && !dropped) {
        dropped = true;
        return "drop";
      }
    };
    const sent = await client.submit(thread, { text: "only once please", requestId: "d:p1:ag_x" });
    relay.onCall = undefined;
    assert.ok(dropped);
    assert.equal(relay.calls.filter(c => c.op === "durable_submit" && c.args.requestId === "d:p1:ag_x").length, 2, "sent twice over two links");
    assert.equal(inputs(relay.host, thread).filter(e => textOf(e).includes("only once please")).length, 1, "pi-host keeps one input per requestId");
    assert.equal(typeof sent.submission, "number");
  });

  test("a call that could act twice fails as away when the link drops under it, and every call fails at once while the box is away", async () => {
    const thread = (await client.create({ name: "no key" })).id;
    relay.onCall = call => (call.op === "durable_submit" ? "drop" : undefined);
    await assert.rejects(client.submit(thread, { text: "no requestId" }), (error: unknown) => error instanceof HostAway && error.box === "mac");
    relay.onCall = undefined;
    relay.drop(true);
    await until(async () => client.state().state, state => state === "away");
    const started = Date.now();
    await assert.rejects(client.threads(), (error: unknown) => error instanceof HostAway && error.message === "mac is offline");
    assert.ok(Date.now() - started < 100, "no wait for a box that is away");
    assert.equal((await client.ping()).ok, false);
    relay.down = false;
    await until(async () => client.state().state, state => state === "up");
  });

  test("a feed row is acked only after the handler finished, and the cursor is saved for the next welcome", async () => {
    const order: string[] = [];
    client.onFeed = async row => {
      await new Promise(resolve => setTimeout(resolve, 50));
      order.push(`read ${row.seq}`);
    };
    const row = (seq: number) => ({ seq, thread: "t", conversation: 1, entry: seq, toolCallId: `c${seq}`, toolName: "send_message", requestId: `m:t:c${seq}`, text: "x", at: 1 });
    relay.feed(row(8));
    relay.feed(row(9));
    await until(async () => relay.acks, acks => acks.includes(9));
    assert.deepEqual(order, ["read 8", "read 9"]);
    assert.deepEqual(relay.acks.slice(-2), [8, 9]);
    await drained();
    assert.equal(JSON.parse(readFileSync(join(dir, "relay", "mac.json"), "utf8")).feedAfter, 9);
    relay.feed(row(9));
    await until(async () => relay.acks.filter(a => a === 9).length, n => n === 2);
    assert.deepEqual(order, ["read 8", "read 9"], "a row at or below the cursor is acked without a second read");
    const welcomes = relay.welcomes.length;
    relay.drop();
    await until(async () => relay.welcomes.length, n => n > welcomes);
    assert.equal(relay.welcomes.at(-1), 9);
  });
});

/** The chat server on a fixture box of its own and a fake relay for the box "mac". */
async function startTwoBoxes(name: string) {
  const dataDir = tmp(name);
  const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  const local = new FixtureHost();
  local.wordMs = 0;
  seedFixture(local, dataDir);
  const relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  const remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: fast });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  const app = new App(config, host, () => {});
  app.rooms.backoff = () => 20;
  await app.start();
  const server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as T };
  };
  await until(async () => remote.state().state, state => state === "up");
  return {
    app, relay, remote, call, dataDir,
    posts: async (room: string) => ((await call<TimelinePage>("GET", `/api/c/${room}/items?limit=200`)).body.items as Extract<Item, { kind: "message" }>[]),
    async close() {
      server.closeAllConnections();
      server.close();
      await app.stop();
      await relay.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

describe("agents on another box", () => {
  let s: Awaited<ReturnType<typeof startTwoBoxes>>;
  let agent: AgentSummary;
  before(async () => {
    s = await startTwoBoxes("rooms");
  });
  after(async () => {
    await s.close();
  });

  test("GET /api/agent-hosts lists both boxes, and an agent made on the Mac runs there", async () => {
    const hosts = (await s.call<AgentHostList>("GET", "/api/agent-hosts")).body.hosts;
    assert.deepEqual(hosts.map(h => [h.box, h.label, h.self, h.state]), [["test-box", "metal", true, "up"], ["mac", "Mac", false, "up"]]);
    assert.deepEqual(hosts[1]!.projects, ["/Users/test/src/sieun-pi"]);
    const refused = await s.call("POST", "/api/agents", { name: "Mac agent", host: "mac", cwd: "/Users/test" });
    assert.equal(refused.status, 400, "the Mac's home folder is no project");
    const outside = await s.call("POST", "/api/agents", { name: "Mac agent", host: "mac", cwd: "/opt/elsewhere" });
    assert.equal(outside.status, 400);
    const made = await s.call<AgentSummary>("POST", "/api/agents", { name: "Mac agent", host: "mac" });
    assert.equal(made.status, 200);
    agent = made.body;
    assert.equal(agent.host, "mac");
    assert.equal(agent.hostState, "up");
    assert.ok(s.relay.host.threadsById.has(agent.thread), "the work thread is on the Mac's pi-host");
    const record = s.app.agents.record(agent.id)!;
    assert.equal(record.agentsDir, "/Users/test/.pi/agent/agents");
    // The answer does not wait for the work thread's first agent.ref; a send into it does (outbox.ts).
    await s.app.agents.refWritten(agent.thread);
    const ref = await s.relay.host.docGet(agent.thread, "agent.ref") as { dir: string };
    assert.equal(ref.dir, "/Users/test/.pi/agent/agents/mac-agent");
  });

  test("its brief and memory are read and written through the Mac's relay", async () => {
    const put = await s.call("PUT", `/api/agents/${agent.id}/brief`, { text: "Keep the Mac's crawler green." });
    assert.equal(put.status, 200);
    assert.equal(put.body.brief.text, "Keep the Mac's crawler green.");
    assert.equal(s.relay.files.get("/Users/test/.pi/agent/agents/mac-agent/brief.md"), "Keep the Mac's crawler green.");
    const memory = await s.call("POST", `/api/agents/${agent.id}/memory`, { title: "Mac sleeps", content: "The Mac sleeps at night." });
    assert.equal(memory.status, 200);
    assert.equal(memory.body.memory.count, 1);
    // The entry goes into the Mac's memory.sqlite through the relay's memory op, one row, never as a rewrite of a file.
    const store = s.relay.memories.get("/Users/test/.pi/agent/agents/mac-agent/harness")!;
    assert.equal((store.get("mac_sleeps") as { title?: string } | undefined)?.title, "Mac sleeps");
    const found = await s.call("GET", `/api/agents/${agent.id}/memory?q=sleeps`);
    assert.deepEqual(found.body.entries.map((e: { id: string }) => e.id), ["mac_sleeps"]);
  });

  test("on a box whose relay predates the memory op, memory is read and written in its harness_state.json, and nothing moves out", async () => {
    const file = "/Users/test/.pi/agent/agents/mac-agent/harness/harness_state.json";
    const kept = s.relay.files.get(file);
    const old = { id: "old_rule", kind: "memory", title: "Old rule", content: "Written by the old pi-host.", path: "general", scope: "local", reference: {}, arguments: {}, metadata: {}, source: "agent", created_at: "2026-11-20T00:00:00.000000+00:00", updated_at: "2026-11-20T00:00:00.000000+00:00", version: 1 };
    s.relay.files.set(file, JSON.stringify({ schema: 1, entries: { prompt: {}, memory: { old_rule: old }, skill: {}, subagent: {} }, refinements: [] }));
    s.relay.noMemoryOp = true;
    try {
      const folder = await s.call("GET", `/api/agents/${agent.id}/folder`);
      assert.equal(folder.status, 200, JSON.stringify(folder.body));
      assert.equal(folder.body.memory.memoryCount, 1);
      assert.ok(folder.body.memory.entries.some((e: { id: string }) => e.id === "old_rule"), "the Memory tab lists the file's entry");
      const made = await s.call("POST", `/api/agents/${agent.id}/memory`, { title: "Mac wakes", content: "The Mac wakes at 07:00." });
      assert.equal(made.status, 200);
      const store = JSON.parse(s.relay.files.get(file)!);
      assert.deepEqual(Object.keys(store.entries.memory).sort(), ["mac_wakes", "old_rule"]);
      const found = await s.call("GET", `/api/agents/${agent.id}/memory?q=wakes`);
      assert.deepEqual(found.body.entries.map((e: { id: string }) => e.id), ["mac_wakes"]);
      const page = await s.call("GET", `/api/agents/${agent.id}/memory`);
      assert.deepEqual([page.body.count, page.body.entries.length], [2, 2]);
      assert.equal((await s.call("DELETE", `/api/agents/${agent.id}/memory/mac_wakes`)).status, 200);
      assert.deepEqual(Object.keys(JSON.parse(s.relay.files.get(file)!).entries.memory), ["old_rule"]);
    } finally {
      s.relay.noMemoryOp = false;
      if (kept === undefined) s.relay.files.delete(file);
      else s.relay.files.set(file, kept);
    }
  });

  test("its instruction files on the Agents page are read on the Mac through its relay", async () => {
    s.relay.files.set("/Users/test/src/sieun-pi/AGENTS.md", "Mac-only rule");
    const config = (await s.call("GET", `/api/agents/${agent.id}/config`)).body;
    assert.equal(config.runs.cwd, "/Users/test/src/sieun-pi");
    assert.equal(config.runs.cwdExists, true, "the cwd exists on the Mac, though not on this box");
    assert.deepEqual(config.instructions.files.map((f: { path: string; preview?: string }) => [f.path, f.preview]), [["/Users/test/src/sieun-pi/AGENTS.md", "Mac-only rule"]]);
    s.relay.files.delete("/Users/test/src/sieun-pi/AGENTS.md");
  });

  test("a DM post goes to a comm thread made on the Mac, and a feed row from the relay is read and acked", async () => {
    const room = agent.room!;
    const sent = await s.call("POST", `/api/c/${room}/send`, { text: "hi from metal", requestId: "mac-1" });
    assert.equal(sent.status, 200);
    await until(() => s.posts(room), page => page.find(p => p.text === "hi from metal")?.send === "sent");
    const comm = s.app.agents.record(agent.id)!.comm![room]!;
    assert.ok(s.relay.host.threadsById.has(comm), "the comm thread is on the Mac");
    assert.equal(inputs(s.relay.host, comm).filter(e => textOf(e).includes("hi from metal")).length, 1);
    s.relay.feed({ seq: 1, thread: comm, conversation: 1, entry: 1, toolCallId: "c1", toolName: "send_message", requestId: `m:${comm}:c1`, text: "x", at: Date.now() });
    await until(async () => s.relay.acks, acks => acks.includes(1));
    await until(() => s.posts(room), page => page.some(p => p.author.id === agent.id));
  });

  test("search finds a word that only a thread on the Mac holds, and keeps finding it with a note while the Mac is away", async () => {
    // This test checks what the index holds, not how fast Meilisearch answers. A search it does not answer in 1 s comes from memory without
    // the indexed entries, total 0 and partial: a Meilisearch slowed to 1.5 s fails this case so, as 2 of 14 runs at load ~500 did on 12-03.
    s.app.searchEngine.meiliWaitMs = 60_000;
    await s.relay.host.submit(agent.thread, { text: "zebracorn lives only on the mac", requestId: "search-mac-1" });
    // The Mac's rows reach the one index with its next read, which `settled` makes now.
    await s.app.searchEngine.settled();
    const found = (await s.call<SearchResult>("GET", "/api/search?q=zebracorn")).body;
    assert.ok(found.total >= 1);
    assert.equal(found.hits.length, found.total);
    assert.ok(found.hits.every(hit => hit.conversation.id === agent.thread), "every hit is in the Mac agent's work thread");
    assert.equal(found.missing, undefined);
    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    const away = (await s.call<SearchResult>("GET", "/api/search?q=zebracorn")).body;
    assert.deepEqual([away.total, away.hits.map(hit => hit.id)], [found.total, found.hits.map(hit => hit.id)]);
    assert.deepEqual(away.missing?.map(m => m.box), ["mac"]);
    // The moment is a time value the page prints in the viewer's clock, never a UTC clock string in the note.
    assert.deepEqual(away.missing![0], { box: "mac", since: s.remote.state().since, note: "mac is offline, so its threads show what it wrote before that." });
    s.relay.down = false;
    await until(async () => s.remote.state().state, state => state === "up");
  });

  test("while the Mac is away, posts read as queued and wait with no retries; back, they go as one bundled input with their ages", async () => {
    const room = agent.room!;
    const comm = s.app.agents.record(agent.id)!.comm![room]!;
    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    const before = s.relay.calls.length;
    const texts = ["first while away", "second while away", "third while away"];
    for (const [i, text] of texts.entries()) assert.equal((await s.call("POST", `/api/c/${room}/send`, { text, requestId: `away-${i}` })).status, 200);
    const queued = await until(() => s.posts(room), page => texts.every(t => page.find(p => p.text === t)?.sendError === "queued, mac is offline"));
    for (const text of texts) {
      const post = queued.find(p => p.text === text)!;
      assert.equal(post.send, "sending");
      assert.equal(post.deliveries[0]!.state, "queued");
    }
    const listed = await until(async () => (await s.call<AgentSummary[]>("GET", "/api/agents")).body.find(a => a.id === agent.id), a => a?.hostState === "away");
    assert.equal(listed!.host, "mac", "the agent stays listed from the Mac's last thread list");
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(s.relay.calls.length, before, "nothing reaches the relay while the box is away");
    const stored = s.app.agentStore.postsOf(room).filter(p => texts.includes(p.text));
    assert.ok(stored.every(p => p.delivery!.attempts === 0), "an away box costs no delivery attempt");

    s.relay.down = false;
    await until(() => s.posts(room), page => texts.every(t => page.find(p => p.text === t)?.send === "sent"));
    const bundles = inputs(s.relay.host, comm).filter(e => textOf(e).includes("while away"));
    assert.equal(bundles.length, 1, "one input for the three posts");
    const text = (bundles[0]!.model![0]!.content as { text: string }[])[0]!.text;
    assert.match(text, /^\[3 posts the owner wrote while mac was offline go together in this one input, oldest first\]/);
    for (const [i, t] of texts.entries()) assert.match(text, new RegExp(`\\[${i + 1} of 3, written \\d+ min ago at \\d\\d:\\d\\dZ\\]\\n\\n${t}`));
    const first = stored[0]!;
    const submits = s.relay.calls.filter(c => c.op === "durable_submit" && String(c.args.requestId).startsWith("b:"));
    assert.deepEqual(submits.map(c => c.args.requestId), [`b:${first.id}:${agent.id}`]);
    for (const post of stored) assert.deepEqual(post.delivery!.bundle, { requestId: `b:${first.id}:${agent.id}`, members: stored.map(p => p.id) });
  });

  test("a run on the Mac reads away, never working, on every list while the Mac is away, and works again by itself once it is back", async () => {
    const agents = async () => (await s.call<AgentSummary[]>("GET", "/api/agents")).body.find(a => a.id === agent.id);
    const macRuns = async () => (await s.call<HostsReport>("GET", "/api/hosts?box=mac&threads=all")).body.hosts.find(h => h.name === "mac")!;
    const row = s.relay.host.threadsById.get(agent.thread)!.row;
    row.status = "running";
    row.updatedAt += 1;
    await until(agents, a => a?.status === "working");
    assert.equal((await macRuns()).counts.real.working, 1);

    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    const seenAt = s.remote.state().since;
    const away = await until(agents, a => a?.status === "away");
    assert.deepEqual([away!.hostState, away!.hostSeenAt], ["away", seenAt], "the agent names when its box last answered");
    const mac = await macRuns();
    assert.deepEqual([mac.counts.real.working, mac.counts.real.away], [0, 1], "Hosts counts the run as paused, not working");
    assert.equal(mac.threads.find(t => t.id === agent.thread)?.status, "away");
    assert.equal((await s.call<ConversationHeader>("GET", `/api/c/${agent.room}`)).body.summary.status, "away", "the DM row reads away too");
    assert.deepEqual((await s.call<ConversationHeader>("GET", `/api/c/${agent.room}`)).body.summary.working, []);

    s.relay.down = false;
    const back = await until(agents, a => a?.status === "working");
    assert.deepEqual([back!.hostState, back!.hostSeenAt], ["up", undefined]);
    row.status = "idle";
    row.updatedAt += 1;
    await until(agents, a => a?.status === "idle");
  });

  test("a Solo room's posts that waited for the Mac go to the agent's comm thread there as one bundled input with their ages", async () => {
    const made = await s.call<Room>("POST", "/api/rooms", { kind: "solo", agenda: "plan on the mac", members: [agent.id] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const room = made.body.id;
    await until(() => s.posts(room), page => page[0]?.deliveries[0]?.state !== "queued");
    const comm = s.app.agents.record(agent.id)!.comm![room]!;
    assert.ok(s.relay.host.threadsById.has(comm), "the room's comm thread is on the Mac");
    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    const texts = ["solo one while away", "solo two while away", "solo three while away"];
    for (const [i, text] of texts.entries()) assert.equal((await s.call("POST", `/api/c/${room}/send`, { text, requestId: `solo-away-${i}` })).status, 200);
    await until(() => s.posts(room), page => texts.every(t => page.find(p => p.text === t)?.deliveries[0]?.error === "queued, mac is offline"));
    const stored = s.app.agentStore.postsOf(room).filter(p => texts.includes(p.text));
    assert.ok(stored.every(p => p.deliveries![0]!.attempts === 0), "an away box costs no delivery attempt");

    s.relay.down = false;
    await until(() => s.posts(room), page => texts.every(t => page.find(p => p.text === t)?.deliveries[0]?.state !== "queued"));
    const got = inputs(s.relay.host, comm).filter(e => textOf(e).includes("while away"));
    assert.equal(got.length, 1, "one input for the three posts");
    const text = (got[0]!.model![0]!.content as { text: string }[])[0]!.text;
    assert.match(text, /^\[3 posts in Solo "plan on the mac" waited while mac was offline and go together in this one input, oldest first\]/);
    for (const [i, post] of stored.entries()) {
      assert.match(text, new RegExp(`\\[${i + 1} of 3, written \\d+ min ago at \\d\\d:\\d\\dZ; the chat server held it while mac was offline\\]\\n\\n\\[Solo "plan on the mac" \\(${room}\\): [^\\n]* · post ${post.seq} from You \\(owner\\) · hops 0\\]\\n\\n${post.text}`));
    }
    const first = stored[0]!;
    const submits = s.relay.calls.filter(c => c.op === "durable_submit" && String(c.args.requestId).startsWith(`b:${room}:`));
    assert.deepEqual(submits.map(c => [c.args.requestId, c.args.ownerTurn]), [[`b:${room}:${first.id}:${agent.id}`, true]]);
    for (const post of stored) {
      assert.deepEqual(post.deliveries![0]!.bundle, { requestId: `b:${room}:${first.id}:${agent.id}`, members: stored.map(p => p.id) });
      assert.equal(post.deliveries![0]!.state, "delivered");
    }
  });

  test("a board put to the Mac while it is away waits for its link with no retries, and lands at once when it is back", async () => {
    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    const puts = mock.method(s.remote, "docPut");
    // The put loop waits on a promise the link's up event settles (Boards.whenBoxUp, RelayHost.upAfter), so its second put starts in the
    // microtasks after that event, before the loop's next turn, which this setImmediate marks. Until 12-03 the test read "at once" as under
    // 1 s on the wall clock from `down = false`, which also timed the redial, the hello and a 100 ms poll, and failed at load 437.
    let putsAtUp: number | undefined;
    const off = s.remote.onLink(link => {
      if (link.state === "up") setImmediate(() => (putsAtUp ??= puts.mock.callCount()));
    });
    try {
      const written = await s.call("POST", `/api/agents/${agent.id}/board`, { actor: "agent", ops: [{ op: "plan_add", text: "Put while the Mac is away." }] });
      assert.equal(written.status, 200, JSON.stringify(written.body));
      // A loop that retried would try again after retryWait, 500 ms and then 1,000 ms (outbox.ts), so 1.5 s holds two of its retries.
      await new Promise(resolve => setTimeout(resolve, 1_500));
      assert.equal(puts.mock.callCount(), 1, "one failed put, then a wait for the link instead of a retry each backoff");
      s.relay.down = false;
      await until(async () => JSON.stringify(await s.relay.host.docGet(agent.thread, "chat.board")), board => board.includes("Put while the Mac is away."));
      assert.equal(putsAtUp, 2, "the put went in the same loop turn as the link's up event, with no timer between");
      assert.equal(puts.mock.callCount(), 2);
    } finally {
      off();
      puts.mock.restore();
    }
  });

  test("a check-in job's report to the Mac while it is away waits for its link with no retry each tick, and goes when it is back", async () => {
    const host = s.app.boards.host;
    const job = await host.create({ name: "check-in Mac agent", box: "mac" });
    const first = await host.submit(job.id, { text: "check in", requestId: "ci-mac-1" });
    await host.wait(job.id, first.submission);
    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    const boards = s.app.boards as unknown as { dutyFile(chat: string): { checkIn?: Record<string, unknown> }; save(chat: string, file: unknown): void };
    const file = boards.dutyFile(agent.id);
    file.checkIn = { everyMs: 3 * 3600_000, pausedUntil: null, ...file.checkIn, lastAt: Date.now(), job: { id: job.id, name: "check-in Mac agent", submission: first.submission } };
    boards.save(agent.id, file);
    const waits = mock.method(s.remote, "wait");
    try {
      for (let i = 0; i < 4; i++) {
        await s.app.boards.tick();
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.equal(waits.mock.callCount(), 1, "one failed try, then a wait for the link instead of a try each tick");
      s.relay.down = false;
      // One input per send_message call of the job (504ca6ea8): the fixture's answer to "check in" is two sends.
      await until(async () => inputs(s.relay.host, agent.thread).filter(e => textOf(e).includes("[check-in] ")).length, n => n === 2);
      // The Mac holds the report before the submit's answer is back on this side, and only then is the job marked.
      await until(async () => (boards.dutyFile(agent.id).checkIn!.job as { reported?: boolean }).reported, reported => reported === true);
      assert.equal((boards.dutyFile(agent.id).checkIn!.job as { reported?: boolean }).reported, true);
    } finally {
      waits.mock.restore();
    }
  });

  test("a waiting post to an agent archived meanwhile is dropped with a note", async () => {
    const room = agent.room!;
    s.relay.drop(true);
    await until(async () => s.remote.state().state, state => state === "away");
    await s.call("POST", `/api/c/${room}/send`, { text: "to an archived agent", requestId: "archived-1" });
    await until(() => s.posts(room), page => page.find(p => p.text === "to an archived agent")?.sendError === "queued, mac is offline");
    // The owner archived it on the Mac meanwhile; the Mac's thread list says so once it is back, before the waiting post goes.
    s.relay.host.threadsById.get(agent.thread)!.row.archived = true;
    s.relay.down = false;
    const page = await until(() => s.posts(room), p => p.find(x => x.text === "to an archived agent")?.send === "failed");
    assert.match(page.find(p => p.text === "to an archived agent")!.sendError!, /^dropped, Mac agent was archived while mac was offline$/);
    assert.equal(inputs(s.relay.host, s.app.agents.record(agent.id)!.comm![room]!).filter(e => textOf(e).includes("to an archived agent")).length, 0);
  });
});

describe("a 6 h offline replay", () => {
  test("posts written over 6 h while the Mac sleeps go as one input with their ages, and a retried bundle keeps its members and key", async () => {
    const s = await startTwoBoxes("replay");
    try {
      const agent = (await s.call<AgentSummary>("POST", "/api/agents", { name: "Sleepy", host: "mac" })).body;
      const room = agent.room!;
      await s.call("POST", `/api/c/${room}/send`, { text: "awake", requestId: "awake" });
      await until(() => s.posts(room), page => page.find(p => p.text === "awake")?.send === "sent");
      const comm = s.app.agents.record(agent.id)!.comm![room]!;

      const start = Date.parse("2026-10-30T13:10:00Z");
      mock.timers.enable({ apis: ["Date"], now: start });
      s.relay.drop(true);
      await until(async () => s.remote.state().state, state => state === "away");
      const hours = [0, 2, 5];
      for (const h of hours) {
        mock.timers.setTime(start + h * 3600_000);
        await s.call("POST", `/api/c/${room}/send`, { text: `night post ${h}`, requestId: `night-${h}` });
      }
      await until(() => s.posts(room), page => hours.every(h => page.find(p => p.text === `night post ${h}`)?.sendError === "queued, mac is offline"));
      const before = s.relay.calls.length;

      // The first try of the bundle meets a pi-host that fails once, so the retry must send the same members under the same key.
      mock.timers.setTime(start + 6 * 3600_000);
      let failed = false;
      s.relay.host.beforeSubmit = (_thread, input) => {
        if (String(input.requestId).startsWith("b:") && !failed) {
          failed = true;
          throw new Error("pi-host restarting");
        }
      };
      s.relay.down = false;
      await until(() => s.posts(room), page => hours.every(h => page.find(p => p.text === `night post ${h}`)?.send === "sent"));
      s.relay.host.beforeSubmit = undefined;
      assert.equal(s.relay.calls.slice(0, before).filter(c => c.op === "durable_submit" && JSON.stringify(c.args).includes("night post")).length, 0, "nothing tried while away");
      const tries = s.relay.calls.filter(c => c.op === "durable_submit" && String(c.args.requestId).startsWith("b:"));
      assert.equal(tries.length, 2, "one failed try and one retry");
      assert.equal(tries[0]!.args.requestId, tries[1]!.args.requestId);
      const got = inputs(s.relay.host, comm).filter(e => textOf(e).includes("night post"));
      assert.equal(got.length, 1);
      const text = (got[0]!.model![0]!.content as { text: string }[])[0]!.text;
      assert.match(text, /\[1 of 3, written 6\.0 h ago at 13:10Z\]\n\nnight post 0/);
      assert.match(text, /\[2 of 3, written 4\.0 h ago at 15:10Z\]\n\nnight post 2/);
      assert.match(text, /\[3 of 3, written 1\.0 h ago at 18:10Z\]\n\nnight post 5/);
    } finally {
      mock.timers.reset();
      await s.close();
    }
  });
});

test("a call made before a starting relay's first hello waits for it, and fails as away when no hello comes in the hold", async () => {
  const late = new FakeRelay("late", TOKEN);
  await late.listening;
  const dir = tmp("hold");
  const client = new RelayHost({ box: "late", url: late.url, token: TOKEN, dataDir: dir, redialWait: fast });
  const none = new RelayHost({ box: "none", url: late.url, token: TOKEN, dataDir: dir, redialWait: fast });
  try {
    late.down = true;
    client.holdCalls(5000);
    client.start();
    assert.equal(client.state().state, "up", "a link in its hold reads as up, so no agent of the box flickers away at a start");
    const read = client.threads();
    await new Promise(resolve => setTimeout(resolve, 150));
    late.down = false;
    assert.ok(Array.isArray(await read), "the call went out once the hello came");
    late.down = true;
    // The hold's 200 ms pass on a clock the test moves 10 ms a step until the call fails, so the wait below is a count of steps.
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const told: string[] = [];
    none.onLink(link => told.push(link.state));
    none.holdCalls(200);
    none.start();
    const began = Date.now();
    let failed = false;
    const refused = assert.rejects(none.threads(), HostAway).finally(() => (failed = true));
    for (let step = 0; !failed && step < 100; step++) {
      mock.timers.tick(10);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(failed, "the call failed within 1 s of the hold's clock");
    await refused;
    assert.ok(Date.now() - began >= 150, "the call waited for the hold before it failed");
    assert.equal(none.state().state, "away");
    assert.deepEqual(told, ["away"], "the hold's end tells the link's listeners once");
  } finally {
    mock.timers.reset();
    await client.close();
    await none.close();
    await late.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
