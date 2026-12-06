/**
 * An archived test agent of another box loses its folder there (folder-copy.ts `dropSpent`), as one of this box loses its folder here
 * (agents.ts `dropTestFolder`). Until p521 (12-02) a test agent made on the Mac kept /Users/sieunpark/.pi/agent/agents/<slug> after its
 * archive. With the box away the folder stays until the first round that reaches it, a restart in between included, and a real agent keeps
 * its folder. The relay's `folder_remove` op removes only one folder directly under the agents dir.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/test-folder-other-box.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { folderRemove } from "../../../../components/prime-relay/agents/ops.ts";
import { closeMemoryStores } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig, type Config } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const TOKEN = "test-token";
const MAC_AGENTS = "/Users/test/.pi/agent/agents";
let dataDir: string;
let config: Config;
let relay: FakeRelay;
let local: FixtureHost;
let running: { app: App; remote: RelayHost; server: ReturnType<typeof serve>; base: string } | undefined;
const logs: string[] = [];

async function startApp(): Promise<NonNullable<typeof running>> {
  const remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  const app = new App(config, host, line => logs.push(line));
  await app.start();
  const server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { app, remote, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function stopApp(): Promise<void> {
  if (!running) return;
  running.server.closeAllConnections();
  running.server.close();
  await running.app.stop();
  running = undefined;
}

async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(running!.base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as T };
}

/** Every path the fake Mac holds under the agent's folder: its files and its memory stores. */
const onMac = (slug: string) => [...relay.files.keys(), ...relay.memories.keys()].filter(path => path.startsWith(`${MAC_AGENTS}/${slug}/`));
const removeCalls = () => relay.calls.filter(c => c.op === "folder_remove" && (c.args as { path?: string }).path).map(c => (c.args as { path: string }).path);

async function makeOnMac(name: string, test: boolean): Promise<AgentSummary> {
  const made = await call<AgentSummary>("POST", "/api/agents", { name, host: "mac", brief: `The brief of ${name}.`, ...(test ? { test: true } : {}) });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const record = running!.app.agents.record(made.body.id)!;
  // What the agent's threads write there: working memory and a memory store.
  relay.files.set(`${MAC_AGENTS}/${record.slug}/working-memory.md`, "Nothing open.");
  relay.memories.set(`${MAC_AGENTS}/${record.slug}/harness`, new Map([["note", { id: "note", updated_at: "2026-12-02T01:00:00Z" }]]));
  return made.body;
}

async function archive(agent: AgentSummary): Promise<void> {
  const res = await call("PATCH", `/api/c/${agent.thread}`, { archived: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await until(async () => {
    await running!.app.threads.refresh();
    return running!.app.agents.record(agent.id)!.archived;
  }, Boolean);
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-test-folder-other-box-"));
  config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  local = new FixtureHost();
  local.wordMs = 0;
  seedFixture(local, dataDir);
  relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  running = await startApp();
  await until(async () => running!.remote.state().state, state => state === "up");
});

after(async () => {
  await stopApp();
  await relay.close();
  closeMemoryStores();
  rmSync(dataDir, { recursive: true, force: true });
});

test("an archived test agent of the Mac loses its folder there, and a real agent and a live test agent keep theirs", async () => {
  const walk = await makeOnMac("mac walk", true);
  const live = await makeOnMac("mac live walk", true);
  const real = await makeOnMac("mac designer", false);
  assert.ok(onMac("mac-walk").length >= 3, "brief, working memory and memory store are on the Mac");

  await archive(walk);
  await archive(real);
  await running!.app.copies.all();
  assert.deepEqual(onMac("mac-walk"), [], "the test agent's folder is gone on the Mac");
  assert.deepEqual(removeCalls(), [`${MAC_AGENTS}/mac-walk`, `${MAC_AGENTS}/.mac-walk`], "the archived test agent's folder and the folder of its own files beside it only");
  assert.ok(onMac("mac-live-walk").length >= 3, "a test agent that is not archived keeps its folder");
  assert.ok(onMac("mac-designer").length >= 3, "an archived real agent keeps its folder");
  assert.ok(logs.some(line => line.includes(`removed archived test agent ${walk.id}'s folder`)));

  // A turn that ends after the archive writes the folder again, and the next round removes it again.
  relay.files.set(`${MAC_AGENTS}/mac-walk/working-memory.md`, "Written after the archive.");
  await running!.app.copies.all();
  assert.deepEqual(onMac("mac-walk"), []);
});

test("an archived test agent's work and comm threads lose their own ~/scratch folders on its box and here, by exact name only", async () => {
  // On 12-02 a Mac walk agent's work thread kept ~/scratch/<thread>-1 there after its archive (c273).
  const walk = await makeOnMac("mac scratch walk", true);
  const real = await makeOnMac("mac scratch designer", false);
  const record = running!.app.agents.record(walk.id)!;
  record.comm = { ...record.comm, dm_mac_scratch_walk: "0a1b2c3d-0000-4000-8000-00000000c0aa" };
  const own = [`${record.workThread}-1`, "0a1b2c3d-0000-4000-8000-00000000c0aa-1"];
  const kept = [`${record.workThread}-2`, `${running!.app.agents.record(real.id)!.workThread}-1`, `${record.workThread}-1-copy`];
  for (const name of [...own, ...kept]) relay.scratch.add(name);
  // A local test agent's folders sit in this box's own ~/scratch, the folder above the agents dir in a test.
  const here = await call<AgentSummary>("POST", "/api/agents", { name: "local scratch walk", test: true });
  const hereThread = running!.app.agents.record(here.body.id)!.workThread;
  const scratch = join(dataDir, "scratch");
  for (const name of [`${hereThread}-1`, `${hereThread}-2`, `${hereThread}-1.bak`]) mkdirSync(join(scratch, name), { recursive: true });

  await archive(walk);
  await archive(real);
  await archive(here.body);
  await running!.app.copies.all();
  await running!.app.agents.dropped();
  assert.deepEqual([...relay.scratch].sort(), [...kept].sort(), "only the archived test agent's own work and comm folders go on the Mac");
  assert.ok(own.every(name => relay.scratchRemoved.includes(name)));
  assert.equal(existsSync(join(scratch, `${hereThread}-1`)), false, "the local test agent's work thread folder goes here");
  assert.ok(existsSync(join(scratch, `${hereThread}-2`)) && existsSync(join(scratch, `${hereThread}-1.bak`)), "no other name goes");
});

test("with the Mac away the folder stays, also over a restart, and the first round after the Mac is back removes it", async () => {
  const walk = await makeOnMac("mac night walk", true);
  await archive(walk);
  relay.drop(true);
  await until(async () => running!.remote.state().state, state => state === "away");
  // The folder is written again before the round, as a turn that ends after the archive does.
  relay.files.set(`${MAC_AGENTS}/mac-night-walk/working-memory.md`, "Written after the archive.");
  const before = removeCalls().length;
  await running!.app.copies.all();
  assert.equal(removeCalls().length, before, "an away box gets no call");
  assert.ok(onMac("mac-night-walk").length > 0);

  await stopApp();
  running = await startApp();
  await running.app.copies.all();
  assert.ok(onMac("mac-night-walk").length > 0, "the Mac is still away after the restart");

  relay.down = false;
  // The link coming up starts the round by itself.
  await until(async () => onMac("mac-night-walk").length, count => count === 0);
  assert.ok(removeCalls().includes(`${MAC_AGENTS}/mac-night-walk`), removeCalls().join(" "));
});

test("a relay without folder_remove logs once and each round asks again", async () => {
  const walk = await makeOnMac("mac old relay walk", true);
  relay.noFolderRemove = true;
  try {
    await archive(walk);
    const tries = () => removeCalls().filter(path => path.endsWith("/mac-old-relay-walk")).length;
    await until(async () => {
      await running!.app.copies.all();
      return tries();
    }, count => count >= 2);
    assert.equal(logs.filter(line => line.includes(`could not remove archived test agent ${walk.id}'s folder`)).length, 1);
    assert.ok(onMac("mac-old-relay-walk").length > 0);
  } finally {
    relay.noFolderRemove = false;
  }
  await running!.app.copies.all();
  assert.deepEqual(onMac("mac-old-relay-walk"), []);
  assert.ok(logs.some(line => line === "removing archived test agent folders on mac works again"));
});

test("the relay's folder_remove removes one agent folder directly under the agents dir and refuses any other path", async () => {
  const root = mkdtempSync(join(tmpdir(), "apps-chat-folder-remove-"));
  const agentsDir = join(root, "agents");
  try {
    mkdirSync(join(agentsDir, "walk", "harness"), { recursive: true });
    writeFileSync(join(agentsDir, "walk", "harness", "memory.sqlite"), "x");
    mkdirSync(join(root, "checkout"));
    symlinkSync(join(root, "checkout"), join(agentsDir, "link"));
    assert.deepEqual(await folderRemove({ path: join(agentsDir, "walk") }, agentsDir), { removed: true });
    assert.equal(existsSync(join(agentsDir, "walk")), false);
    assert.deepEqual(await folderRemove({ path: join(agentsDir, "walk") }, agentsDir), { removed: false });
    await assert.rejects(folderRemove({ path: agentsDir }, agentsDir), /directly under/);
    mkdirSync(join(agentsDir, "keep", "harness"), { recursive: true });
    await assert.rejects(folderRemove({ path: join(agentsDir, "keep", "harness") }, agentsDir), /directly under/);
    await assert.rejects(folderRemove({ path: join(root, "checkout") }, agentsDir), /outside/);
    await assert.rejects(folderRemove({ path: join(agentsDir, "link") }, agentsDir), /outside/, "a symlink out of the agents dir is refused");
    assert.ok(existsSync(join(agentsDir, "keep", "harness")) && existsSync(join(root, "checkout")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the relay's folder_remove with scratch removes one ~/scratch folder by its exact <thread>-<conversation> name and refuses any other", async () => {
  const home = mkdtempSync(join(tmpdir(), "apps-chat-scratch-remove-"));
  const was = process.env.HOME;
  process.env.HOME = home;
  const name = "7a53d0e1-415b-4e8e-9892-30cc4cc4792e-1";
  try {
    for (const dir of [name, `${name}2`, "keep"]) mkdirSync(join(home, "scratch", dir, "inner"), { recursive: true });
    assert.deepEqual(await folderRemove({ scratch: name }, join(home, "agents")), { removed: true });
    assert.equal(existsSync(join(home, "scratch", name)), false);
    assert.deepEqual(await folderRemove({ scratch: name }, join(home, "agents")), { removed: false });
    for (const bad of ["keep", "..", "", `${name}/inner`, `../${name}`, "7a53d0e1-415b-4e8e-9892-30cc4cc4792e-0", "*", 7]) {
      await assert.rejects(folderRemove({ scratch: bad }, join(home, "agents")), /scratch takes one/, String(bad));
    }
    assert.ok(existsSync(join(home, "scratch", `${name}2`)) && existsSync(join(home, "scratch", "keep")));
  } finally {
    process.env.HOME = was;
    rmSync(home, { recursive: true, force: true });
  }
});
