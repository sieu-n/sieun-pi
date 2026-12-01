/**
 * A chat server that starts reads another box's link up until that box's relay says hello, when the box answered the server before it
 * within RECENT_CONTACT_MS (server/app.ts). Until 12-01 the Mac's link read away from the start until its hello, so the first hellos of each
 * release hand-over sent every job of the Mac's agents away to pages that held them up: 52 jobs buckets, 0.84 to 0.87 MB, at 14:03Z and
 * 14:15Z on 12-01 (p486, ~/work/p486-hello/rig5.jsonl). A box that answered long ago still reads away at once.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/start-link-hold.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { seedFixture } from "../../server/fixture/seed.ts";

/** A port nobody answers on, so the Mac's relay never says hello. */
async function deadUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise(resolve => server.close(resolve));
  return `ws://127.0.0.1:${port}`;
}

async function macLinkAfterStart(lastContactAgoMs: number): Promise<string> {
  const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-start-link-"));
  try {
    const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
    const local = new FixtureHost();
    seedFixture(local, dataDir);
    const remote = new RelayHost({ box: "mac", url: await deadUrl(), token: "t", dataDir, redialWait: () => 50 });
    const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
      { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
    const app = new App(config, host, () => {});
    // The last answer the server before saved, where the App keeps a relay's cursor (RelayHost `kept`).
    const saved = { feedAfter: 0, lastContactAt: Date.now() - lastContactAgoMs };
    if (remote.kept) await remote.kept.write("relay/mac.json", saved);
    else {
      mkdirSync(join(dataDir, "relay"), { recursive: true });
      writeFileSync(join(dataDir, "relay", "mac.json"), JSON.stringify(saved));
    }
    await app.start();
    await new Promise(resolve => setTimeout(resolve, 300));
    const state = host.link("mac").state;
    await app.stop();
    return state;
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("a box that answered the server before 5 s ago reads up from the start until its relay's hello", async () => {
  assert.equal(await macLinkAfterStart(5_000), "up");
});

test("a box that last answered an hour ago reads away from the start", async () => {
  assert.equal(await macLinkAfterStart(3_600_000), "away");
});
