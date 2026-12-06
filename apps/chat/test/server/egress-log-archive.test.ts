/**
 * An archived test agent loses its egress log (pi-host fence-log.ts, ~/.prime/agent/pi-host/fence/<agent>.jsonl) here (agents.ts
 * `dropTestFolder`) and on its other box (folder-copy.ts `dropSpent`, prime-relay `folder_remove {egress}`), while a real agent and a live
 * test agent keep theirs. The relay's op removes only the one file of an `ag_<slug>` id.
 * Run: TMPDIR=/tmp/egress node apps/chat/scripts/spec-clean.mjs --files <changed files> -- node --test --test-force-exit --test-isolation=none apps/chat/test/server/egress-log-archive.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { folderRemove } from "../../../../components/prime-relay/agents/ops.ts";
import { egressLogPath } from "../../../../packages/pi-host/src/durable/fence-log.ts";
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
let dataDir: string;
let config: Config;
let relay: FakeRelay;
let running: { app: App; server: ReturnType<typeof serve>; base: string };

async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(running.base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as T };
}

async function make(name: string, test: boolean, host?: string): Promise<AgentSummary> {
  const made = await call<AgentSummary>("POST", "/api/agents", { name, brief: `The brief of ${name}.`, ...host ? { host } : {}, ...test ? { test: true } : {} });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body;
}

async function archive(agent: AgentSummary): Promise<void> {
  const res = await call("PATCH", `/api/c/${agent.thread}`, { archived: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await until(async () => {
    await running.app.threads.refresh();
    return running.app.agents.record(agent.id)!.archived;
  }, Boolean);
}

/** An egress log on this box, under the home above the agents dir, as a test server reads it. */
function writeLog(agent: string): string {
  const path = egressLogPath(agent, dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `{"agent":"${agent}"}\n`);
  return path;
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-egress-log-"));
  config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  const local = new FixtureHost();
  local.wordMs = 0;
  seedFixture(local, dataDir);
  relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  const remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  const app = new App(config, host, () => {});
  await app.start();
  const server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  running = { app, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  await until(async () => remote.state().state, state => state === "up");
});

after(async () => {
  running.server.closeAllConnections();
  running.server.close();
  await running.app.stop();
  await relay.close();
  closeMemoryStores();
  rmSync(dataDir, { recursive: true, force: true });
});

test("an archived test agent's egress log goes here and on its other box, and a real agent's and a live test agent's stay", async () => {
  const walk = await make("egress walk", true);
  const live = await make("egress live walk", true);
  const real = await make("egress designer", false);
  const [walkLog, liveLog, realLog] = [walk, live, real].map(agent => writeLog(agent.id));
  const macWalk = await make("mac egress walk", true, "mac");
  const macReal = await make("mac egress designer", false, "mac");
  relay.egress.add(macWalk.id);
  relay.egress.add(macReal.id);

  for (const agent of [walk, real, macWalk, macReal]) await archive(agent);
  await running.app.copies.all();
  await running.app.agents.dropped();
  assert.equal(existsSync(walkLog!), false, "the archived test agent's log is gone here");
  assert.ok(existsSync(liveLog!) && existsSync(realLog!), "a live test agent and an archived real agent keep theirs");
  assert.deepEqual([...relay.egress], [macReal.id], "on the Mac only the archived test agent's log goes");

  // A proxy line that lands after the archive writes the file again, and the next thread list read removes it again.
  writeLog(walk.id);
  await running.app.threads.refresh();
  await call("GET", "/api/agents");
  await running.app.agents.dropped();
  assert.equal(existsSync(walkLog!), false);
});

test("the relay's folder_remove with egress removes one agent's log by its exact path and refuses any other name", async () => {
  const home = mkdtempSync(join(tmpdir(), "apps-chat-egress-remove-"));
  const was = process.env.HOME;
  process.env.HOME = home;
  try {
    const path = egressLogPath("ag_walk", home);
    mkdirSync(dirname(path), { recursive: true });
    for (const name of ["ag_walk.jsonl", "ag_walk2.jsonl", "keep.txt"]) writeFileSync(join(dirname(path), name), "x");
    assert.deepEqual(await folderRemove({ egress: "ag_walk" }, join(home, "agents")), { removed: true });
    assert.equal(existsSync(path), false);
    assert.deepEqual(await folderRemove({ egress: "ag_walk" }, join(home, "agents")), { removed: false });
    for (const bad of ["", "walk", "ag_a/b", "../ag_walk2", "ag_*", 7]) {
      await assert.rejects(folderRemove({ egress: bad }, join(home, "agents")), /one agent id/, String(bad));
    }
    assert.ok(existsSync(join(dirname(path), "ag_walk2.jsonl")) && existsSync(join(dirname(path), "keep.txt")));
  } finally {
    process.env.HOME = was;
    rmSync(home, { recursive: true, force: true });
  }
});
