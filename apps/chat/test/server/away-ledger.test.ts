/**
 * A test agent on another box than the chat server's, such as the Mac, keeps its own corrections copy in its folder there (pi-host
 * own-ledger.ts), which its correction_add writes. GET /api/corrections from its fenced command answers with that copy, read through the
 * box's relay, and never with the owner's ledger on the chat server's box. Until this, the route read the Mac agent's folder path on the
 * chat server's disk, found no copy there, and answered with the owner's ledger.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/away-ledger.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";
import { ownFolder } from "../../../../packages/pi-host/src/durable/own-ledger.ts";

const TOKEN = "test-token";
const ledger = (ids: string[]): string => JSON.stringify({ corrections: ids.map(id => ({ id, rule: `Rule ${id}.` })) });
const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-away-ledger-"));
const shared = join(dataDir, "browser-chat");
mkdirSync(shared);
writeFileSync(join(shared, "corrections.json"), ledger(["c1", "c2", "c3"]));

describe("a test agent on another box reads its own corrections copy", () => {
  let app: App;
  let relay: FakeRelay;
  let server: ReturnType<typeof serve>;
  let base: string;
  let made: AgentSummary;

  before(async () => {
    const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json"), sharedDir: shared };
    const local = new FixtureHost();
    local.wordMs = 0;
    seedFixture(local, dataDir);
    relay = new FakeRelay("mac", TOKEN);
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
    const answer = await fetch(`${base}/api/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "away ledger walk", host: "mac", test: true }) });
    assert.equal(answer.status, 200, await answer.clone().text());
    made = (await answer.json()) as AgentSummary;
  });
  after(async () => {
    server.closeAllConnections();
    server.close();
    await app.stop();
    await relay.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const ids = async (headers: Record<string, string>): Promise<string[]> =>
    ((await (await fetch(`${base}/api/corrections`, { headers })).json()) as { corrections: { id: string }[] }).corrections.map(entry => entry.id);

  test("its fenced reads get the copy on its box, an empty ledger before the copy exists, and others the owner's ledger", async () => {
    const record = app.agents.record(made.id)!;
    assert.equal(record.host, "mac");
    const fenced = { [FENCE_AGENT_HEADER]: made.id };
    assert.deepEqual(await ids(fenced), [], "no copy on its box yet reads as an empty ledger, never as the owner's");
    relay.files.set(join(ownFolder(join(record.agentsDir!, record.slug)), "corrections.json"), ledger(["c1", "c4"]));
    assert.deepEqual(await ids(fenced), ["c1", "c4"]);
    assert.deepEqual(await ids({}), ["c1", "c2", "c3"]);
  });
});
