/**
 * A Mac agent's turn that waits for a model account shows in its room as a metal agent's does (server/turn-waits.ts). Until 12-01 the
 * server read the wait from thread files on its own box only, and a Mac thread's file is on the Mac: at 18:43 KST on 12-01 a Mac test
 * agent's DM slept on pi-pool's account slot and its page showed no wait line (~/work/p491-mac-account-line). The Mac's pi-host now puts
 * the wait on the thread's row, which reaches this server through the box's relay; here a fake relay plays the Mac.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/turn-waits-boxes.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationHeader, WaitingAgent } from "../../web/src/lib/api/types.ts";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const TOKEN = "test-token";
let dataDir: string;
let relay: FakeRelay;
let app: App;
let server: ReturnType<typeof serve>;
let base: string;

const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const response = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: (await response.json()) as T };
};
const waitsOf = async (room: string): Promise<WaitingAgent[]> => (await call<ConversationHeader>("GET", `/api/c/${room}`)).body.waits ?? [];

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-waits-boxes-"));
  const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  mkdirSync(config.projects[0]!, { recursive: true });
  const local = new FixtureHost();
  local.wordMs = 5;
  relay = new FakeRelay("mac", TOKEN);
  // The Mac's pi-host answers word by word, as the fixture's account wait needs.
  relay.host.wordMs = 5;
  await relay.listening;
  const remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  app = new App(config, host, () => {});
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
  rmSync(dataDir, { recursive: true, force: true });
});

test("a Mac agent's DM names it while its turn waits for an account, since when, and drops it when the turn starts", async () => {
  const made = await call<{ id: string; room: string }>("POST", "/api/agents", { name: "p487 image walk", host: "mac", cwd: relay.info.projects[0], test: true });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const agent = made.body;
  const work = app.agents.list().find(record => record.id === agent.id)?.workThread;
  assert.ok(work, "the agent has a work thread");
  await until(async () => { await app.threads.refresh(); return app.threads.thread(work)?.box; }, box => box === "mac");
  const sentAt = Date.now();
  assert.equal((await call("POST", `/api/c/${agent.room}/send`, { text: "account wait 12 min look at this picture", requestId: "mac-wait-1" })).status, 200);
  const waits = await until(() => waitsOf(agent.room), list => list.length > 0, 10_000);
  assert.deepEqual(waits.map(wait => [wait.agent, wait.name, wait.for]), [[agent.id, "p487 image walk", "account"]]);
  assert.ok(Math.abs(sentAt - 12 * 60_000 - waits[0]!.since) < 5_000, `since 12 minutes before the send: ${sentAt - waits[0]!.since} ms`);
  // The fixture's wait ends after 30 s; Stop ends it at once, and so does the line.
  assert.equal((await call("POST", `/api/c/${agent.room}/abort`)).status, 200);
  await until(() => waitsOf(agent.room), list => list.length === 0, 10_000);
});
