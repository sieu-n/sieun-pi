/**
 * A test agent's /tmp on Linux is `.tmp` in the folder beside its agent folder (pi-host fence.ts `OWN_TMP`, own-ledger.ts `ownFolder`), so the image its post embeds as
 * `/tmp/<name>.png` is a file in that folder. The send's check (POST /api/threads/:id/local-images) and the page's read of the post
 * (Item `imageFrom`, GET /api/local-image?from=) read it there; a link from that folder to a file outside it is refused, and a real
 * agent's /tmp path reads the box's own /tmp as before.
 * Run: TMPDIR=/tmp/oti node apps/chat/scripts/spec-clean.mjs --files <changed files> -- node --test --test-force-exit --test-isolation=none apps/chat/test/server/own-tmp-image.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { after, before, describe, test } from "node:test";
import type { AgentSummary, Item } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";
import { ownFolder } from "../../../../packages/pi-host/src/durable/own-ledger.ts";

type Made = AgentSummary & { thread: string; room: string };

/** A whole grey PNG of the given width and height, which the server's size read and its sized copy both take. */
const png = (width: number, height: number): Buffer => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let row = 0; row < height; row++) rows[row * (width + 1)] = 0;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
};

describe("a test agent's /tmp image reads its own /tmp folder", () => {
  let s: Running;
  let walk: Made;
  let walkComm: string;
  let ownTmp: string;
  const name = `own-tmp-shot-${process.pid}`;
  const shot = `/tmp/${name}.png`;
  const boxShot = `/tmp/${name}-box.png`;
  const outside = `/tmp/${name}-outside.png`;
  const leak = `/tmp/${name}-link.png`;

  before(async () => {
    s = await start({ wordMs: 0 });
    walk = (await s.send<Made>("POST", "/api/agents", { name: "own tmp walk", test: true })).body;
    walkComm = (await until(async () => s.app.agents.record(walk.id)?.comm?.[walk.room], Boolean))!;
    ownTmp = join(ownFolder(s.app.agents.folderDirOn(s.app.agents.record(walk.id)!)), ".tmp");
    mkdirSync(ownTmp, { recursive: true, mode: 0o700 });
    writeFileSync(join(ownTmp, `${name}.png`), png(7, 5));
    // The box's own /tmp holds another file at the path of the agent's link, and the file the link leads to.
    writeFileSync(boxShot, png(11, 13));
    writeFileSync(outside, png(3, 3));
    symlinkSync(outside, join(ownTmp, `${name}-link.png`));
  });
  after(async () => {
    await s.close();
    for (const file of [boxShot, outside]) rmSync(file, { force: true });
  });

  const check = (thread: string, text: string) => s.send<{ files: unknown[] }>("POST", `/api/threads/${thread}/local-images`, { text });
  const image = (path: string, from?: string, width?: number) =>
    fetch(`${s.base}/api/local-image?path=${encodeURIComponent(path)}${from ? `&from=${encodeURIComponent(from)}` : ""}${width ? `&w=${width}` : ""}`);

  test("the send's check finds a file the agent wrote at /tmp in its own folder, which the box's /tmp lacks", async () => {
    const asked = await check(walkComm, `The page:\n\n![shot](${shot})`);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.deepEqual(asked.body.files, [{ path: shot, state: "here" }]);
    const work = await check(walk.thread, `![shot](${shot})`);
    assert.deepEqual(work.body.files, [{ path: shot, state: "here" }], "from its work thread too");
  });

  test("its post names the agent, and the page reads the agent's file at that path", async () => {
    const { post } = s.app.agentStore.append({ room: walk.room, author: walk.id, text: `![shot](${shot})`, images: [], at: Date.now(), requestId: `m:${walkComm}:own-tmp` });
    const item = s.app.rooms.item(post) as Extract<Item, { kind: "message" }>;
    assert.equal(item.imageFrom, walk.id);
    assert.deepEqual(item.imageSizes, { [shot]: { width: 7, height: 5 } });
    const shown = await image(shot, walk.id);
    assert.equal(shown.status, 200);
    assert.deepEqual(Buffer.from(await shown.arrayBuffer()), png(7, 5));
    assert.equal((await image(shot, walk.id, 160)).status, 200, "the post's sized read too");
  });

  test("a /tmp path in its post that the box's /tmp holds still reads the agent's own folder", async () => {
    const asked = await check(walkComm, `![shot](${boxShot})`);
    assert.equal(asked.body.files.length, 1);
    assert.equal((asked.body.files[0] as { state: string }).state, "missing", "the agent wrote no such file");
    assert.equal((await image(boxShot, walk.id)).status, 404);
  });

  test("a link from its /tmp to a file outside it is refused", async () => {
    const asked = await check(walkComm, `![shot](${leak})`);
    const [file] = asked.body.files as { path: string; state: string; error?: string }[];
    assert.equal(file?.state, "missing");
    assert.match(file?.error ?? "", /leads out of \/tmp/);
    assert.doesNotMatch(file?.error ?? "", /test|fence|copy|overlay/i);
    assert.equal((await image(leak, walk.id)).status, 403);
    const { post } = s.app.agentStore.append({ room: walk.room, author: walk.id, text: `![shot](${leak})`, images: [], at: Date.now(), requestId: `m:${walkComm}:own-tmp-link` });
    assert.equal((s.app.rooms.item(post) as Extract<Item, { kind: "message" }>).imageSizes, undefined, "no size read through the link");
  });

  test("a real agent's /tmp image reads the box's /tmp as before", async () => {
    const vent = s.app.agents.record(agents.vent)!;
    const asked = await check(vent.workThread, `![shot](${boxShot}) and ![other](${shot})`);
    assert.deepEqual((asked.body.files as { state: string }[]).map(file => file.state), ["here", "missing"]);
    const { post } = s.app.agentStore.append({ room: vent.room, author: vent.id, text: `![shot](${boxShot})`, images: [], at: Date.now(), requestId: "m:vent:own-tmp" });
    const item = s.app.rooms.item(post) as Extract<Item, { kind: "message" }>;
    assert.equal(item.imageFrom, undefined);
    assert.deepEqual(item.imageSizes, { [boxShot]: { width: 11, height: 13 } });
    assert.deepEqual(Buffer.from(await (await image(boxShot)).arrayBuffer()), png(11, 13));
    assert.deepEqual(Buffer.from(await (await image(boxShot, vent.id)).arrayBuffer()), png(11, 13), "a real agent named as from changes nothing");
  });
});
