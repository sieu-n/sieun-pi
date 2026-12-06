/**
 * An image a thread on another box embeds by path shows in the post (box-images.ts): POST /api/threads/:id/local-images says which files
 * this server lacks, POST /api/threads/:id/local-image takes their bytes in parts, and GET /api/local-image then draws the path the agent
 * wrote. A thread on this box gets `here` or `missing` for each file, so its send fails on a path with no file.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/box-images.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const TOKEN = "test-token";
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000030806000000", "hex");
let dataDir: string;
let relay: FakeRelay;
let app: App;
let server: ReturnType<typeof serve>;
let base: string;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-box-images-"));
  const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  const local = new FixtureHost();
  local.wordMs = 0;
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
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await app.stop();
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const post = async (path: string, body: unknown) => {
  const response = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};
const image = (path: string) => fetch(`${base}/api/local-image?path=${encodeURIComponent(path)}`);

test("a Mac thread's image path that exists only on the Mac draws in the post once its pi-host sends the bytes in parts", async () => {
  const designer = await relay.host.create({ name: "designer" });
  await until(async () => { await app.threads.refresh(); return app.threads.thread(designer.id); }, row => row?.box === "mac");
  const path = `/Users/nobody-${process.pid}/work/verdict.png`;
  const text = `The verdict:\n\n![before and after](${path})\n\nThe old one was \`/Users/nobody/old.png\`.`;

  assert.equal((await image(path)).status, 404, "this box has no such file");
  const asked = await post(`/api/threads/${designer.id}/local-images`, { text });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.files, [{ path, state: "copy" }], "a path in a code span is no image");

  const mtimeMs = Date.parse("2026-12-01T05:36:00Z");
  const part = (offset: number, bytes: Buffer) => post(`/api/threads/${designer.id}/local-image`, { path, size: PNG.length, mtimeMs, offset, data: bytes.toString("base64") });
  assert.equal((await part(20, PNG.subarray(20))).status, 409, "a part past the bytes held");
  assert.deepEqual((await part(0, PNG.subarray(0, 20))).body, { have: 20, done: false });
  assert.deepEqual((await part(0, PNG.subarray(0, 20))).body, { have: 20, done: false }, "a part sent again lands once");
  assert.deepEqual((await part(20, PNG.subarray(20))).body, { have: PNG.length, done: true });

  const shown = await image(path);
  assert.equal(shown.status, 200);
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), PNG);
  assert.deepEqual((await post(`/api/threads/${designer.id}/local-images`, { text })).body.files, [{ path, state: "copy", have: { size: PNG.length, mtimeMs } }]);

  const wrong = await post(`/api/threads/${designer.id}/local-image`, { path: `/Users/nobody/fake.png`, size: 4, mtimeMs, offset: 0, data: Buffer.from("text").toString("base64") });
  assert.deepEqual([wrong.status, wrong.body.error], [409, "/Users/nobody/fake.png: the file is not the image type its name says."]);
});

test("a thread on the chat server's box gets here or missing for each path, and sends no bytes", async () => {
  const thread = await app.host.create({ name: "agent factory" });
  const file = join(dataDir, "shot.png");
  writeFileSync(file, PNG);
  const answer = await post(`/api/threads/${thread.id}/local-images`, { text: `![a](${file}) and ${join(dataDir, "gone.png")}` });
  assert.deepEqual(answer.body.files, [{ path: file, state: "here" }, { path: join(dataDir, "gone.png"), state: "missing", error: "Image file not found." }]);
  const refused = await post(`/api/threads/${thread.id}/local-image`, { path: file, size: PNG.length, mtimeMs: 1, offset: 0, data: PNG.toString("base64") });
  assert.equal(refused.status, 400);
});
