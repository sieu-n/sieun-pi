/**
 * The copy of an agent's folder on another box than the agent's own (server/folder-copy.ts): a job there gets the brief, its memory write
 * reaches the agent's one store, and with the agent's box away the brief still arrives and the write waits and lands once.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/folder-copy.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentFolder, AgentSummary } from "../../web/src/lib/api/types.ts";
import { closeMemoryStores, getMemory, listMemory, putMemory, deleteMemory } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import type { HarnessEntry } from "../../../../packages/pi-harness/src/core/store.ts";
import { AGENT_REF_DOC, diskFiles, type BoxFiles } from "../../server/agent-folder.ts";
import type { AgentRecord } from "../../server/agent-store.ts";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { COPY_CONFLICTS_FILE, COPY_STATE_FILE, decide, FolderCopies, type CopyRound, type CopyState, type CopyStatus } from "../../server/folder-copy.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const entry = (id: string, content: string, at = "2026-11-30T01:00:00.000000+00:00", version = 1): HarnessEntry => ({
  id, kind: "memory", title: `Title of ${id}`, content, path: "designer/rules", scope: "local", reference: {}, arguments: {}, metadata: {}, source: "refine",
  created_at: "2026-11-26T06:03:00.000000+00:00", updated_at: at, version,
});

test("decide: a side that differs from the base changed, an edit beats a delete, and the later of two edits wins", () => {
  const later = (home: boolean) => () => home;
  assert.deepEqual(decide("a", "a", undefined, later(true)), { move: "none", conflict: false });
  assert.deepEqual(decide(undefined, "a", undefined, later(true)), { move: "toHome", conflict: false }, "an entry only the copy holds is new there");
  assert.deepEqual(decide("a", undefined, undefined, later(true)), { move: "toCopy", conflict: false });
  assert.deepEqual(decide("a", "b", "a", later(true)), { move: "toHome", conflict: false }, "the copy changed");
  assert.deepEqual(decide("b", "a", "a", later(false)), { move: "toCopy", conflict: false }, "the agent's box changed");
  assert.deepEqual(decide("a", undefined, "a", later(true)), { move: "toHome", conflict: false }, "the copy deleted it");
  assert.deepEqual(decide(undefined, "a", "a", later(true)), { move: "toCopy", conflict: false }, "the agent's box deleted it");
  assert.deepEqual(decide(undefined, "b", "a", later(true)), { move: "toHome", conflict: false }, "an edit in the copy beats a delete on the agent's box");
  assert.deepEqual(decide("b", undefined, "a", later(false)), { move: "toCopy", conflict: false });
  assert.deepEqual(decide("b", "c", "a", later(true)), { move: "toCopy", conflict: true });
  assert.deepEqual(decide("b", "c", "a", later(false)), { move: "toHome", conflict: true });
  assert.deepEqual(decide("b", "c", undefined, later(false)), { move: "toHome", conflict: true }, "two different entries under one id and no base");
});

test("a brief rewritten on both boxes since the agreed one: the later file goes to the other box, also to the agent's own, and the earlier is kept in the conflicts file", async () => {
  // 5180 designer on 12-01: the copy's base named the brief read at 10:27 KST, the Mac got a new one at 20:12 KST and then slept, and the
  // work thread wrote a newer one into us-metal02's copy at 00:56 KST.
  const root = mkdtempSync(join(tmpdir(), "apps-chat-folder-copy-brief-"));
  const mac = join(root, "mac", "designer");
  const metal = join(root, "metal", "designer");
  const agent = { id: "ag_designer", slug: "designer", name: "designer", room: "dm_designer", workThread: "W", host: "mac", home: "/Users/test/app", createdAt: 1, archived: false } as AgentRecord;
  const disk = diskFiles();
  const put = (dir: string, text: string, at: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "brief.md"), text);
    utimesSync(join(dir, "brief.md"), new Date(at), new Date(at));
  };
  try {
    put(mac, "The brief of 11-27.\n", "2026-11-26T21:58:17Z");
    put(metal, "The brief of 11-27.\n", "2026-11-26T21:58:17Z");
    const copies = new FolderCopies({
      agentsDir: box => (box === "metal" ? join(root, "metal") : undefined), homeAgentsDir: () => join(root, "mac"), files: () => disk, up: () => true,
      agents: () => [agent], boxes: () => ["metal"], spentTests: () => [], log: () => {},
    });
    assert.deepEqual((await copies.sync(agent, "metal")).conflicts, []);
    put(mac, "The designer brief of 20:12 KST.\n", "2026-11-30T11:12:00Z");
    put(metal, "The designer brief of 00:56 KST, two lines longer.\n", "2026-11-30T15:56:21Z");
    const round = await copies.sync(agent, "metal");
    assert.deepEqual([round.ok, round.toHome, round.toCopy, round.conflicts], [true, ["brief.md"], [], ["brief.md"]]);
    assert.equal(readFileSync(join(mac, "brief.md"), "utf8"), "The designer brief of 00:56 KST, two lines longer.\n");
    assert.equal(readFileSync(join(metal, "brief.md"), "utf8"), "The designer brief of 00:56 KST, two lines longer.\n");
    const lost = JSON.parse(readFileSync(join(metal, COPY_CONFLICTS_FILE), "utf8").trim()) as { item: string; kept: string; lost: string };
    assert.deepEqual([lost.item, lost.kept, lost.lost], ["brief.md", "metal", "The designer brief of 20:12 KST.\n"]);
    assert.deepEqual((await copies.sync(agent, "metal")).toHome, [], "the next round sends nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("a round between two folders on disk", () => {
  let root: string;
  let homeAgents: string;
  let copyAgents: string;
  let macUp = true;
  /** Fails the next put of a path that ends with this, once. */
  let failPut: string | undefined;
  const calls: { box: string; op: string; what: string }[] = [];
  const logs: string[] = [];
  const agent = { id: "ag_designer", slug: "designer", name: "designer", room: "dm_designer", workThread: "W", host: "mac", home: "/Users/test/app", createdAt: 1, archived: false } as AgentRecord;
  let copies: FolderCopies;
  const homeDir = () => join(homeAgents, "designer");
  const copyDir = () => join(copyAgents, "designer");
  const state = (): CopyState => JSON.parse(readFileSync(join(copyDir(), COPY_STATE_FILE), "utf8")) as CopyState;
  const writes = (box: string) => calls.filter(call => call.box === box && call.op !== "get" && call.op !== "page");

  /** A box's files on this disk that record each call, and fail every call while the box is away. */
  const box = (name: string): BoxFiles => {
    const disk = diskFiles();
    const gate = () => {
      if (name === "mac" && !macUp) throw new Error("mac is offline");
    };
    return {
      get: async path => {
        gate();
        calls.push({ box: name, op: "get", what: path });
        return disk.get(path);
      },
      put: async (path, text) => {
        gate();
        if (failPut && path.endsWith(failPut)) {
          failPut = undefined;
          throw new Error("the server stopped here");
        }
        calls.push({ box: name, op: text === null ? "remove" : "put", what: path });
        return disk.put(path, text);
      },
      memory: async (dir, request) => {
        gate();
        calls.push({ box: name, op: request.action, what: request.action === "put" ? request.entries.map(e => e.id).join(",") : request.action === "delete" ? request.ids.join(",") : dir });
        return disk.memory(dir, request);
      },
      removeFolder: async path => {
        gate();
        calls.push({ box: name, op: "removeFolder", what: path });
        return disk.removeFolder(path);
      },
      // Recorded only: the disk's removeScratch works in the box's real ~/scratch.
      removeScratch: async scratch => {
        gate();
        calls.push({ box: name, op: "removeScratch", what: scratch });
        return false;
      },
      removeEgressLog: async agent => {
        gate();
        calls.push({ box: name, op: "removeEgressLog", what: agent });
        return false;
      },
    };
  };

  before(() => {
    root = mkdtempSync(join(tmpdir(), "apps-chat-folder-copy-"));
    homeAgents = join(root, "mac-agents");
    copyAgents = join(root, "metal-agents");
    mkdirSync(homeDir(), { recursive: true });
    writeFileSync(join(homeDir(), "brief.md"), "Design every app's screens.\n");
    writeFileSync(join(homeDir(), "working-memory.md"), "Working on the API portal's Find creators page.\n");
    putMemory(join(homeDir(), "harness"), [entry("frozen_variants", "Fork a frozen variant, never edit it in place."), entry("pin_moves", "5180 port metal moves the pin.")]);
    // What a job on the other box wrote before any round, as 5180 designer's duty jobs did on us-metal02 until 11-30.
    putMemory(join(copyDir(), "harness"), [entry("board_api", "Use httpx.post(json=...) for the board API.")]);
    const files = { mac: box("mac"), metal: box("metal") };
    copies = new FolderCopies({
      agentsDir: name => (name === "metal" ? copyAgents : undefined), homeAgentsDir: () => homeAgents, files: name => files[name as "mac" | "metal"],
      up: name => name !== "mac" || macUp, agents: () => [agent], boxes: () => ["metal"], spentTests: () => [], log: line => logs.push(line),
    });
  });
  after(() => {
    closeMemoryStores();
    rmSync(root, { recursive: true, force: true });
  });

  test("the first round gives the copy the brief, the working memory and the agent's entries, and gives the agent's store the copy's entry whole", async () => {
    const round = await copies.sync(agent, "metal");
    assert.equal(round.ok, true, round.error);
    assert.deepEqual(round.toCopy, ["brief.md", "working-memory.md", "memory frozen_variants", "memory pin_moves"]);
    assert.deepEqual(round.toHome, ["memory board_api"]);
    assert.equal(readFileSync(join(copyDir(), "brief.md"), "utf8"), "Design every app's screens.\n");
    assert.equal(readFileSync(join(copyDir(), "working-memory.md"), "utf8"), "Working on the API portal's Find creators page.\n");
    assert.deepEqual(listMemory(join(homeDir(), "harness")).map(e => e.id).sort(), ["board_api", "frozen_variants", "pin_moves"]);
    assert.deepEqual(getMemory(join(homeDir(), "harness"), "board_api"), entry("board_api", "Use httpx.post(json=...) for the board API."), "its id, dates, source, path and version are the writer's");
    assert.deepEqual(listMemory(join(copyDir(), "harness")), listMemory(join(homeDir(), "harness")));
    assert.equal(Object.keys(state().memory).length, 3);
    assert.equal(copies.dir(agent, "mac"), undefined, "the agent's own box has no copy");
  });

  test("a round with nothing changed writes nothing on either box", async () => {
    calls.length = 0;
    const round = await copies.sync(agent, "metal");
    assert.deepEqual([round.ok, round.toHome, round.toCopy], [true, [], []]);
    assert.deepEqual(writes("mac"), []);
    assert.deepEqual(writes("metal"), []);
  });

  test("an edit on the agent's box reaches the copy, and a job's new entry, edit and delete in the copy reach the agent's store", async () => {
    writeFileSync(join(homeDir(), "working-memory.md"), "Now on the admin screens.\n");
    putMemory(join(copyDir(), "harness"), [entry("walk_brand", "Use a brand the demo has recorded."), entry("pin_moves", "5180 port metal moves the pin, on ask.", "2026-11-30T02:00:00.000000+00:00", 2)]);
    deleteMemory(join(copyDir(), "harness"), ["board_api"]);
    const round = await copies.sync(agent, "metal");
    assert.deepEqual(round.toCopy, ["working-memory.md"]);
    assert.deepEqual(round.toHome.sort(), ["memory board_api (deleted)", "memory pin_moves", "memory walk_brand"]);
    assert.equal(readFileSync(join(copyDir(), "working-memory.md"), "utf8"), "Now on the admin screens.\n");
    assert.deepEqual(listMemory(join(homeDir(), "harness")).map(e => e.id).sort(), ["frozen_variants", "pin_moves", "walk_brand"]);
    assert.equal(getMemory(join(homeDir(), "harness"), "pin_moves")!.version, 2);
  });

  test("with the agent's box away the copy keeps the brief, a write waits in the copy, and it lands once when the box is back", async () => {
    macUp = false;
    calls.length = 0;
    putMemory(join(copyDir(), "harness"), [entry("night_rule", "Written by a duty job at 06:05 while the Mac slept.")]);
    writeFileSync(join(copyDir(), "brief.md"), "Design every app's screens, and the blog's.\n");
    const away = await copies.sync(agent, "metal");
    assert.deepEqual([away.ok, away.error], [false, "mac is away"]);
    assert.deepEqual(calls, [], "an away box gets no call");
    assert.equal(readFileSync(join(copyDir(), "brief.md"), "utf8"), "Design every app's screens, and the blog's.\n");
    assert.equal(getMemory(join(homeDir(), "harness"), "night_rule"), undefined);
    const [status] = await copies.status(agent);
    assert.deepEqual(status!.waiting, ["brief.md", "memory night_rule"]);
    assert.equal(status!.home.up, false);
    assert.ok(logs.some(line => line.includes("rounds fail")), "the first failed round logs");

    macUp = true;
    const back = await copies.sync(agent, "metal");
    assert.deepEqual([back.ok, back.toHome, back.toCopy], [true, ["brief.md", "memory night_rule"], []]);
    assert.equal(readFileSync(join(homeDir(), "brief.md"), "utf8"), "Design every app's screens, and the blog's.\n");
    assert.deepEqual(getMemory(join(homeDir(), "harness"), "night_rule"), entry("night_rule", "Written by a duty job at 06:05 while the Mac slept."));
    for (let i = 0; i < 3; i++) await copies.sync(agent, "metal");
    assert.deepEqual(writes("mac").map(call => `${call.op} ${call.what.split("/").pop()}`), ["put brief.md", "put night_rule"], "three more rounds send nothing again");
    assert.deepEqual((await copies.status(agent))[0]!.waiting, []);
    assert.ok(logs.some(line => line.includes("rounds work again")));
  });

  test("a stop between the write on the agent's box and the save of the base sends nothing twice", async () => {
    putMemory(join(copyDir(), "harness"), [entry("crash_rule", "Written right before the server stopped.")]);
    failPut = COPY_STATE_FILE;
    const stopped = await copies.sync(agent, "metal");
    assert.deepEqual([stopped.ok, stopped.error], [false, "the server stopped here"]);
    assert.ok(getMemory(join(homeDir(), "harness"), "crash_rule"), "the entry reached the agent's store before the stop");
    assert.equal(state().memory.crash_rule, undefined, "and the base does not know it yet");
    calls.length = 0;
    const next = await copies.sync(agent, "metal");
    assert.deepEqual([next.ok, next.toHome, next.toCopy], [true, [], []]);
    assert.deepEqual(writes("mac"), [], "the next round finds both sides equal and writes nothing on the agent's box");
    assert.ok(state().memory.crash_rule);
  });

  test("when both sides changed one entry the later edit is kept on both and the other is in the conflicts file", async () => {
    // The two writers' date forms: Prime's kernel with microseconds and an offset, refine with milliseconds and Z.
    putMemory(join(homeDir(), "harness"), [entry("pin_moves", "Mac edit at 03:00.", "2026-11-30T03:00:00.999999+00:00", 3)]);
    putMemory(join(copyDir(), "harness"), [entry("pin_moves", "Metal edit at 04:00.", "2026-11-30T04:00:00.000Z", 3)]);
    const round = await copies.sync(agent, "metal");
    assert.deepEqual([round.toHome, round.conflicts], [["memory pin_moves"], ["memory pin_moves"]]);
    assert.equal(getMemory(join(homeDir(), "harness"), "pin_moves")!.content, "Metal edit at 04:00.");
    const lost = readFileSync(join(copyDir(), COPY_CONFLICTS_FILE), "utf8").trim().split("\n").map(line => JSON.parse(line) as { item: string; kept: string; lost: HarnessEntry });
    assert.deepEqual(lost.map(line => [line.item, line.kept, line.lost.content]), [["memory pin_moves", "metal", "Mac edit at 03:00."]]);
  });

  test("a store that lists nothing where entries were agreed is filled again, and empties nothing", async () => {
    const before = listMemory(join(copyDir(), "harness"));
    assert.ok(before.length >= 4);
    closeMemoryStores();
    for (const name of ["memory.sqlite", "memory.sqlite-wal", "memory.sqlite-shm"]) rmSync(join(homeDir(), "harness", name), { force: true });
    const round = await copies.sync(agent, "metal");
    assert.equal(round.ok, true, round.error);
    assert.equal(round.toHome.length, before.length);
    assert.deepEqual(round.toCopy, []);
    assert.deepEqual(listMemory(join(homeDir(), "harness")), before);
    assert.deepEqual(listMemory(join(copyDir(), "harness")), before);
  });
});

describe("an agent on another box and its jobs on this one", () => {
  const TOKEN = "test-token";
  let dataDir: string;
  let relay: FakeRelay;
  let remote: RelayHost;
  let local: FixtureHost;
  let app: App;
  let server: ReturnType<typeof serve>;
  let base: string;
  let agent: AgentSummary;
  let job: AgentSummary;
  const logs: string[] = [];
  const MAC_DIR = "/Users/test/.pi/agent/agents/designer";
  const copyDir = () => join(app.config.agentsDir, "designer");
  const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as T };
  };
  const macStore = () => relay.memories.get(`${MAC_DIR}/harness`) ?? new Map<string, { id: string; updated_at: string }>();
  const macPuts = (id: string) => relay.calls.filter(c => c.op === "memory" && (c.args as { request?: { action?: string; entries?: { id: string }[] } }).request?.action === "put"
    && (c.args as { request: { entries: { id: string }[] } }).request.entries.some(e => e.id === id)).length;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "apps-chat-folder-copy-app-"));
    const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
    local = new FixtureHost();
    local.wordMs = 0;
    seedFixture(local, dataDir);
    relay = new FakeRelay("mac", TOKEN);
    await relay.listening;
    remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
    const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
      { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
    app = new App(config, host, line => logs.push(line));
    await app.start();
    server = serve(app, partsWithNoScan(app));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await until(async () => remote.state().state, state => state === "up");
  });
  after(async () => {
    server.closeAllConnections();
    server.close();
    await app.stop();
    await relay.close();
    closeMemoryStores();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("a job on this box gets this box's copy of the folder as its ref dir, and the copy holds the brief", async () => {
    agent = (await call<AgentSummary>("POST", "/api/agents", { name: "designer", host: "mac", brief: "Design every app's screens." })).body;
    assert.equal(agent.host, "mac");
    assert.equal(relay.files.get(`${MAC_DIR}/brief.md`), "Design every app's screens.");
    relay.files.set(`${MAC_DIR}/working-memory.md`, "Working on the API portal.");
    const made = await call<AgentSummary>("POST", "/api/agents", { name: "API portal builder", kind: "job", parent: agent.id, host: "test-box", cwd: app.config.projects[0] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    job = made.body;
    assert.equal(job.host, "test-box");
    assert.equal(await app.agents.refWritten(job.thread), true);
    assert.deepEqual(local.threadsById.get(job.thread)!.docs.get(AGENT_REF_DOC), { agent: agent.id, dir: copyDir(), role: "job" });
    // pi-host reads these two files from the ref's dir on its own box (agent-profile.ts briefFile, working-memory.ts).
    assert.equal(readFileSync(join(copyDir(), "brief.md"), "utf8"), "Design every app's screens.");
    assert.equal(readFileSync(join(copyDir(), "working-memory.md"), "utf8"), "Working on the API portal.", "the round a new job waits for read the Mac's file of that moment");
    assert.equal(app.agents.folderDirOn(app.agents.record(agent.id)!), copyDir(), "a check-in job, made on this box, is pointed at this box's brief");
    const work = await relay.host.docGet(agent.thread, AGENT_REF_DOC) as { dir: string };
    assert.equal(work.dir, MAC_DIR, "the work thread on the Mac keeps the agent's own folder");
  });

  test("a job of the agent on the agent's own box keeps the agent's folder", async () => {
    const mine = (await call<AgentSummary>("POST", "/api/agents", { name: "Mac walk", kind: "job", parent: agent.id, host: "mac" })).body;
    assert.equal(await app.agents.refWritten(mine.thread), true);
    assert.deepEqual(await relay.host.docGet(mine.thread, AGENT_REF_DOC), { agent: agent.id, dir: MAC_DIR, role: "job" });
  });

  test("the job's memory write reaches the agent's store on its box, whole", async () => {
    // The job's kernel writes memory.sqlite in <ref dir>/harness (pi-host rlm.ts RLM_HARNESS_STATE_DIR).
    const written = entry("portal_tables", "A portal table keeps its header on scroll.");
    putMemory(join(copyDir(), "harness"), [written]);
    const rounds = (await call<{ rounds: CopyRound[] }>("POST", `/api/agents/${agent.id}/folder-copy`)).body.rounds;
    assert.deepEqual(rounds.map(round => [round.box, round.ok, round.toHome]), [["test-box", true, ["memory portal_tables"]]]);
    assert.deepEqual(macStore().get("portal_tables"), written);
    // A write on the Mac comes back to the copy, where the job's kernel searches.
    const macEntry = entry("mac_rule", "Written by the work thread on the Mac.");
    relay.memories.get(`${MAC_DIR}/harness`)!.set("mac_rule", macEntry);
    await app.copies.all();
    assert.deepEqual(getMemory(join(copyDir(), "harness"), "mac_rule"), macEntry);
  });

  test("with the Mac away the folder routes answer from the copy, a brief and a memory write wait in it, and both land once when it is back", async () => {
    relay.drop(true);
    await until(async () => remote.state().state, state => state === "away");
    const folder = await call<AgentFolder>("GET", `/api/agents/${agent.id}/folder`);
    assert.equal(folder.status, 200, "it answered 'mac is offline' until 11-30");
    assert.equal(folder.body.brief.text, "Design every app's screens.");
    assert.match(folder.body.brief.note ?? "", /mac is away since .*this box's copy/);
    assert.deepEqual(folder.body.memory.entries.map(e => e.id).sort(), ["mac_rule", "portal_tables"]);

    const put = await call<AgentFolder>("PUT", `/api/agents/${agent.id}/brief`, { text: "Design every app's screens, admin and blog included." });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(readFileSync(join(copyDir(), "brief.md"), "utf8"), "Design every app's screens, admin and blog included.", "a job that starts now reads the new brief");
    assert.equal(relay.files.get(`${MAC_DIR}/brief.md`), "Design every app's screens.");
    const night = entry("night_rule", "Written by a duty job while the Mac slept.");
    putMemory(join(copyDir(), "harness"), [night]);
    const posted = await call("POST", `/api/agents/${agent.id}/memory`, { title: "Away note", content: "Saved from the Agents page while the Mac slept." });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const status = (await call<{ copies: CopyStatus[] }>("GET", `/api/agents/${agent.id}/folder-copy`)).body.copies[0]!;
    assert.deepEqual([status.box, status.home.up, status.waiting.sort()], ["test-box", false, ["brief.md", "memory away_note", "memory night_rule"]]);
    assert.equal(macStore().has("night_rule"), false);

    // A job made while the Mac is away starts without waiting for it, on the copy.
    const nightJob = (await call<AgentSummary>("POST", "/api/agents", { name: "night builder", kind: "job", parent: agent.id, host: "test-box", cwd: app.config.projects[0] })).body;
    assert.equal(await app.agents.refWritten(nightJob.thread), true);
    assert.deepEqual(local.threadsById.get(nightJob.thread)!.docs.get(AGENT_REF_DOC), { agent: agent.id, dir: copyDir(), role: "job" });

    relay.down = false;
    // The link coming up starts a round by itself.
    await until(async () => relay.files.get(`${MAC_DIR}/brief.md`), text => text === "Design every app's screens, admin and blog included.");
    await until(async () => macStore().has("night_rule") && macStore().has("away_note"), Boolean);
    assert.deepEqual(macStore().get("night_rule"), night);
    for (let i = 0; i < 3; i++) await app.copies.all();
    assert.equal(macPuts("night_rule"), 1, "the write went to the Mac's store once");
    assert.equal(macPuts("away_note"), 1);
    assert.deepEqual((await app.copies.status(app.agents.record(agent.id)!))[0]!.waiting, []);
    const back = await call<AgentFolder>("GET", `/api/agents/${agent.id}/folder`);
    assert.equal(back.body.dir, MAC_DIR, "with the Mac back the routes read its folder again");
    assert.doesNotMatch(back.body.brief.note ?? "", /is away/);
  });

  test("a job on the Mac of an agent on this box gets the Mac's copy, which holds the brief, and its memory write reaches this box's store", async () => {
    const own = (await call<AgentSummary>("POST", "/api/agents", { name: "portal", brief: "Keep the API portal working." })).body;
    const record = app.agents.record(own.id)!;
    const macJob = (await call<AgentSummary>("POST", "/api/agents", { name: "portal walk on the Mac", kind: "job", parent: own.id, host: "mac" })).body;
    assert.equal(macJob.host, "mac");
    assert.equal(await app.agents.refWritten(macJob.thread), true);
    const dir = "/Users/test/.pi/agent/agents/portal";
    assert.deepEqual(await relay.host.docGet(macJob.thread, AGENT_REF_DOC), { agent: own.id, dir, role: "job" });
    assert.equal(relay.files.get(`${dir}/brief.md`), "Keep the API portal working.");
    const written = entry("mac_walk_rule", "Written by the job's kernel on the Mac.");
    relay.memories.set(`${dir}/harness`, new Map([[written.id, written]]));
    await app.copies.sync(record, "mac");
    assert.deepEqual(getMemory(join(app.config.agentsDir, "portal", "harness"), "mac_walk_rule"), written);
    assert.equal((local.threadsById.get(own.thread)!.docs.get(AGENT_REF_DOC) as { dir: string }).dir, join(app.config.agentsDir, "portal"), "its work thread keeps its own folder");
  });

  test("an agent whose jobs run on its own box has no copy, the same ref dir as before, and no round", async () => {
    const own = (await call<AgentSummary>("POST", "/api/agents", { name: "local agent", brief: "Keep this box green." })).body;
    const vent = app.agents.record(own.id)!;
    assert.equal(vent.host, "test-box");
    const before = relay.calls.length;
    const made = (await call<AgentSummary>("POST", "/api/agents", { name: "local job", kind: "job", parent: vent.id })).body;
    assert.equal(await app.agents.refWritten(made.thread), true);
    assert.deepEqual(local.threadsById.get(made.thread)!.docs.get(AGENT_REF_DOC), { agent: vent.id, dir: join(app.config.agentsDir, vent.slug), role: "job" });
    assert.equal(app.agents.folderDirOn(vent), join(app.config.agentsDir, vent.slug));
    assert.deepEqual(await app.copies.syncAgent(vent), []);
    assert.deepEqual((await call<{ copies: CopyStatus[] }>("GET", `/api/agents/${vent.id}/folder-copy`)).body.copies, []);
    await app.copies.all();
    assert.equal(existsSync(join(app.config.agentsDir, vent.slug, COPY_STATE_FILE)), false);
    assert.equal(relay.calls.slice(before).filter(c => (c.args as { path?: string; dir?: string }).path?.includes(vent.slug) || (c.args as { dir?: string }).dir?.includes(vent.slug)).length, 0);
  });
});
