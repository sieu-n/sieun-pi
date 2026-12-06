/**
 * pi-history on every box reads `~/.pi/agent/chat/private-tool-threads.json` there to keep the tool rows of each agent with `privateTools`
 * out of search, and only the chat's box has a chat server that writes it. On 12-03 the Mac's pi-history put "is missing, so the tool rows
 * of private agents may show" in every answer. The chat writes its own text on every other box through the relay (box-private-tools.ts):
 * after a flag change, and when the box's link comes up after it missed one.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/private-tools-other-box.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { App } from "../../server/app.ts";
import { writeCommand } from "../../server/box-private-tools.ts";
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
let macHome: string;
let config: Config;
let relay: FakeRelay;
let running: { app: App; remote: RelayHost; server: ReturnType<typeof serve>; base: string } | undefined;

const ownCopy = () => join(dataDir, "private-tool-threads.json");
const macCopy = () => join(macHome, ".pi", "agent", "chat", "private-tool-threads.json");
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "(missing)");
const logs: string[] = [];

async function call<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(running!.base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as T };
}

async function flagged(name: string): Promise<string> {
  const made = await call<AgentSummary>("POST", "/api/agents", { name, brief: `The brief of ${name}.` });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal((await call("PUT", `/api/agents/${made.body.id}/private-tools`, { privateTools: true })).status, 200);
  return made.body.id;
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-private-tools-box-"));
  macHome = join(dataDir, "mac-home");
  mkdirSync(macHome);
  config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  const local = new FixtureHost();
  local.wordMs = 0;
  seedFixture(local, dataDir);
  relay = new FakeRelay("mac", TOKEN);
  relay.checkHome = macHome;
  await relay.listening;
  const remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 20 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  const app = new App(config, host, line => logs.push(line));
  await app.start();
  const server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  running = { app, remote, server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  await until(async () => remote.state().state, state => state === "up");
});

after(async () => {
  if (running) {
    running.server.closeAllConnections();
    running.server.close();
    await running.app.stop();
  }
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("a flag change writes the chat's private-tool-threads.json on the Mac, byte for byte", async () => {
  const id = await flagged("vault keeper");
  const own = await until(async () => read(ownCopy()), text => text.includes(id));
  await until(async () => read(macCopy()), text => text === own);
  assert.deepEqual(logs.filter(line => line.startsWith("private tools:")), []);
  assert.deepEqual(Object.keys(JSON.parse(read(macCopy())!).agents), [id]);
});

test("a Mac that was away when the list changed gets the current list once its link is up again", async () => {
  relay.drop(true);
  await until(async () => running!.remote.state().state, state => state === "away");
  const id = await flagged("key holder");
  const own = await until(async () => read(ownCopy()), text => text.includes(id));
  assert.ok(!read(macCopy()).includes(id), "an away Mac cannot have the new list yet");
  relay.down = false;
  await until(async () => read(macCopy()), text => text === own);
});

test("the write command keeps any text whole through sh, quotes included", () => {
  const home = mkdtempSync(join(tmpdir(), "apps-chat-private-tools-sh-"));
  try {
    const text = `{"v": 1, "agents": {"ag_it's": ["a$b", "\`c\`", "d\\"e"]}}\n`;
    execFileSync("sh", ["-c", writeCommand(text)], { cwd: home, env: { ...process.env, HOME: home } });
    assert.equal(readFileSync(join(home, ".pi", "agent", "chat", "private-tool-threads.json"), "utf8"), text);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
