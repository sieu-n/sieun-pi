/**
 * An archive whose box is away waits for the box (threads.ts `awayChanges`), and a test agent brought back keeps its folder (agents.ts `follow`).
 * On 12-03 at 05:44Z the Mac test agent ag_p525-mac-walk3 was archived while the Mac's link was down: both thread changes failed with
 * "mac is offline", the next list read showed the threads unarchived again, its folder and ~/scratch/<comm>-1 stayed on the Mac, and the
 * folder copy wrote its brief into this box's agents dir each minute after the archive had removed it here.
 * Run: node /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/archive-while-away.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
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

const onMac = (slug: string) => [...relay.files.keys(), ...relay.memories.keys()].filter(path => path.startsWith(`${MAC_AGENTS}/${slug}/`));
const removeCalls = () => relay.calls.filter(c => c.op === "folder_remove" && (c.args as { path?: string }).path).map(c => (c.args as { path: string }).path);
const macRow = async (thread: string) => (await relay.host.threads()).find(row => row.id === thread);

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-archive-away-"));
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

test("an archive while the agent's box is away waits over a restart, and once the box is back its folders go on both boxes by exact path", async () => {
  const made = await call<AgentSummary>("POST", "/api/agents", { name: "mac away walk", host: "mac", brief: "The brief of mac away walk.", test: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.id;
  const record = running!.app.agents.record(id)!;
  const work = record.workThread;
  relay.files.set(`${MAC_AGENTS}/${record.slug}/working-memory.md`, "Nothing open.");
  relay.scratch.add(`${work}-1`);
  relay.scratch.add(`${work}-2`);
  const copy = join(config.agentsDir, record.slug);
  await running!.app.copies.all();
  assert.ok(existsSync(join(copy, "brief.md")), "the folder copy holds the brief here while the agent is live");

  relay.drop(true);
  await until(async () => running!.remote.state().state, state => state === "away");
  const res = await call("PATCH", `/api/c/${made.body.thread}`, { archived: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  // The change to the Mac fails at once; the list reads again after it.
  await until(async () => {
    await running!.app.threads.refresh();
    return logs.some(line => line.startsWith(`change of ${work} `));
  }, Boolean);
  for (let i = 0; i < 3; i++) await running!.app.threads.refresh();
  assert.equal(running!.app.agents.record(id)!.archived, true, "the agent stays archived while its box is away");
  assert.equal(running!.app.threads.thread(work)?.archived, true, "its work thread reads archived");
  assert.equal((await macRow(work))?.archived, false, "the Mac has not taken the archive yet");

  await running!.app.copies.all();
  assert.equal(existsSync(copy), false, "the copy here goes with the archive, and the folder copy writes it no more");
  assert.ok(onMac(record.slug).length > 0, "the Mac's folder waits for the Mac");

  await stopApp();
  running = await startApp();
  for (let i = 0; i < 2; i++) await running.app.threads.refresh();
  await running.app.copies.all();
  assert.equal(running.app.agents.record(id)!.archived, true, "the waiting archive holds over a restart");
  assert.equal(running.app.threads.thread(work)?.archived, true);
  assert.equal(existsSync(copy), false);

  const removesBefore = removeCalls().length;
  relay.down = false;
  // The link coming up sends the waiting archive and removes the folders, with no other call.
  await until(async () => (await macRow(work))?.archived === true && onMac(record.slug).length === 0 && !relay.scratch.has(`${work}-1`), Boolean);
  assert.deepEqual(removeCalls().slice(removesBefore).filter(path => path.includes(record.slug)), [`${MAC_AGENTS}/${record.slug}`, `${MAC_AGENTS}/.${record.slug}`]);
  assert.ok(relay.scratchRemoved.includes(`${work}-1`));
  assert.ok(relay.scratch.has(`${work}-2`), "no other ~/scratch name goes");

  for (let i = 0; i < 2; i++) await running.app.threads.refresh();
  await running.app.copies.all();
  assert.equal(existsSync(copy), false, "the folder copy writes nothing for the archived agent");
  assert.equal(running.app.agents.record(id)!.archived, true);
  const archivedAt = logs.findIndex(line => line.startsWith(`change of ${work} `));
  assert.deepEqual(logs.slice(archivedAt).filter(line => line.startsWith(`folder copy of ${id} `) && line.includes(" to ")), []);
});

test("a test agent brought back after its archive keeps its folder here", async () => {
  const made = await call<AgentSummary>("POST", "/api/agents", { name: "local back walk", test: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const record = running!.app.agents.record(made.body.id)!;
  const folder = join(config.agentsDir, record.slug);
  for (const archived of [true, false]) {
    assert.equal((await call("PATCH", `/api/c/${made.body.thread}`, { archived })).status, 200);
    await until(async () => {
      await running!.app.threads.refresh();
      return running!.app.agents.record(made.body.id)!.archived;
    }, value => value === archived);
  }
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "working-memory.md"), "Back at work.");
  for (let i = 0; i < 3; i++) await running!.app.threads.refresh();
  assert.ok(existsSync(join(folder, "working-memory.md")), "the folder of an agent that is live again stays");
});
