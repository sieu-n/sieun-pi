/**
 * The owner posts with images that a hand-over or a job brief names, with their files' paths (server/post-images.ts and
 * POST /api/threads/:id/post-images), which pi-host adds to the text as one line per post, and one such file's bytes as base64
 * (GET /api/threads/:id/post-image), which pi-host on another box copies to its own disk.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/post-images.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ImageRef } from "../../web/src/lib/api/types.ts";
import type { RoomPost } from "../../server/agent-store.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { namedImages, type ImageRoom, type PostImages } from "../../server/post-images.ts";
import { start, until, type Running } from "./helpers.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
const png = (name: string): ImageRef => ({ url: `/api/uploads/${name}.png`, mimeType: "image/png" });
const pathOf = (ref: ImageRef) => `/data/images/${ref.url.split("/").pop()}`;
const COMM = "comm-thread";
const at = (id: string) => parseInt(id, 36);

function post(room: string, seq: number, images: ImageRef[], more: Partial<RoomPost> = {}): RoomPost {
  return { id: `p${seq}`, seq, room: room as RoomPost["room"], author: "owner", text: `post ${seq}`, images, at: 1000 * seq, requestId: `r${room}${seq}`, ...more };
}

const rooms: ImageRoom[] = [
  {
    id: "dm_vent" as ImageRoom["id"], posts: [
      post("dm_vent", 3, [png("dm3")], { inputs: [{ thread: COMM, at: at("mx22aaaa") }] }),
      post("dm_vent", 4, []),
      post("dm_vent", 5, [png("dm5a"), png("dm5b")], { inputs: [{ thread: "other-comm", at: at("mx22bbbb") }] }),
      post("dm_vent", 6, [png("agent")], { author: "ag_vent" as RoomPost["author"] }),
    ],
  },
  {
    id: "ch_1a2b3c4d" as ImageRoom["id"], channel: "dev", posts: [
      post("ch_1a2b3c4d", 12, [png("ch12")]),
      post("ch_1a2b3c4d", 14, [png("ch14"), { url: "/api/uploads/paste.tiff", mimeType: "image/tiff" }]),
      post("ch_1a2b3c4d", 15, [png("ch15")]),
    ],
  },
  { id: "ch_99999999" as ImageRoom["id"], channel: "dev-api-portal", posts: [post("ch_99999999", 12, [png("portal12")])] },
];
const named = (text: string, ids: string[] = [], thread = COMM) => namedImages({ text, ids, thread }, rooms, pathOf).map(row => `${row.room}/${row.post}`);

describe("the posts a text names", () => {
  test("a room id or a channel's #name with post ids right after it names those posts, and a bare post id names none", () => {
    assert.deepEqual(named("His post is dm_vent/p3."), ["dm_vent/p3"]);
    assert.deepEqual(named("see dm_vent p5 for the screen"), ["dm_vent/p5"]);
    assert.deepEqual(named("Owner's words, #dev p12 (mx22nth3, c259), p14 and p15: fix it"), ["ch_1a2b3c4d/p12", "ch_1a2b3c4d/p14", "ch_1a2b3c4d/p15"]);
    assert.deepEqual(named("ch_1a2b3c4d/p14"), ["ch_1a2b3c4d/p14"]);
    assert.deepEqual(named("#dev-api-portal p12 has the shot"), ["ch_99999999/p12"], "#dev does not match inside #dev-api-portal");
    assert.deepEqual(named("Board step p12 and p3 are open, and #dev is quiet."), []);
    assert.deepEqual(named("dm_vent/p4 has no image and dm_vent/p6 is the agent's own post"), []);
  });

  test("a message id in the text names the post it entered a thread under, whichever thread that was", () => {
    assert.deepEqual(named("His ask (message id mx22aaaa): what is wrong with this screen?"), ["dm_vent/p3"]);
    assert.deepEqual(named("p66 (mx22bbbb, c259)"), ["dm_vent/p5"]);
    assert.deepEqual(named("mx22cccc names no post, and amx22aaaa is another word"), []);
  });

  test("a message id of the calling thread's own run names the post by its input, or by the delivery that spans it, with its bundle", () => {
    assert.deepEqual(named("look at his screen", ["mx22aaaa"]), ["dm_vent/p3"]);
    const waiting: ImageRoom[] = [{
      id: "dm_vent" as ImageRoom["id"], posts: [
        post("dm_vent", 1, [png("old")], { delivery: { target: "ag_vent", state: "delivered", attempts: 1, at: 1500, requestId: "d1", thread: COMM } as RoomPost["delivery"] }),
        post("dm_vent", 2, [png("a")], { at: 2000, delivery: { target: "ag_vent", state: "delivered", attempts: 1, at: 3500, requestId: "d2", thread: COMM, bundle: { requestId: "b", members: ["p2", "p3"] } } as RoomPost["delivery"] }),
        post("dm_vent", 3, [png("b")], { at: 3000, delivery: { target: "ag_vent", state: "delivered", attempts: 1, at: 3500, requestId: "d3", thread: COMM, bundle: { requestId: "b", members: ["p2", "p3"] } } as RoomPost["delivery"] }),
      ],
    }];
    const own = (thread: string) => namedImages({ text: "", ids: [(2500).toString(36)], thread }, waiting, pathOf).map(row => row.post);
    assert.deepEqual(own(COMM), ["p2", "p3"], "the input at 2500 lies in p2's delivery, and p3 went in the same bundle");
    assert.deepEqual(own("another-thread"), [], "a delivery to another thread names nothing");
  });

  test("a row holds the room's name as an agent reads it and the paths of the images a model reads, in post order", () => {
    assert.deepEqual(namedImages({ text: "#dev p14, dm_vent/p5", ids: [], thread: COMM }, rooms, pathOf), [
      { room: "dm_vent", post: "p5", where: "dm_vent", paths: ["/data/images/dm5a.png", "/data/images/dm5b.png"] },
      { room: "ch_1a2b3c4d", post: "p14", where: "#dev", paths: ["/data/images/ch14.png"] },
    ] satisfies PostImages[]);
    assert.deepEqual(namedImages({ text: "dm_vent/p3", ids: [], thread: COMM }, rooms, () => undefined), [], "an image that is no file on this box gives no row");
  });
});

describe("POST /api/threads/:id/post-images", () => {
  let s: Running;
  before(async () => {
    s = await start({ wordMs: 0 });
  });
  after(async () => {
    await s.close();
  });
  const ask = async (thread: string, body: Record<string, unknown>) => (await s.send<{ posts: PostImages[] }>("POST", `/api/threads/${thread}/post-images`, body)).body.posts;

  test("the comm thread's run and a job brief of the work thread both get the file of the owner's image, and a post with no image gets none", async () => {
    const upload = await fetch(`${s.base}/api/uploads?name=screen.png`, { method: "POST", headers: { "content-type": "image/png" }, body: new Uint8Array(PNG) });
    const ref = await upload.json() as ImageRef;
    const record = s.app.agents.record(agents.vent)!;
    const comm = record.comm![record.room]!;
    const sent = async (requestId: string, text: string, images: ImageRef[]) => {
      const answer = await s.send("POST", "/api/c/dm_vent/send", { text, images, requestId });
      assert.equal(answer.status, 200, answer.body.error);
      return until(async () => s.app.agentStore.byRequestId(record.room, requestId), p => !!p?.inputs?.some(i => i.thread === comm));
    };
    const shot = await sent(`shot-${Date.now()}`, "what is wrong with this screen?", [ref]);
    const bare = await sent(`plain-${Date.now()}`, "and what about the footer?", []);
    const id = (p: RoomPost) => p.inputs!.find(i => i.thread === comm)!.at.toString(36);

    const fromRun = await ask(comm, { text: "He asks what is wrong with a screen.", ids: [id(shot!)] });
    assert.deepEqual(fromRun.map(row => [row.room, row.post, row.where, row.paths.length, row.box]), [["dm_vent", shot!.id, "dm_vent", 1, undefined]]);
    assert.deepEqual(readFileSync(fromRun[0]!.paths[0]!), PNG, "the path is the uploaded file on this box");

    // A thread on another box reads the file's bytes by the name its path ends in, as JSON the relay's chat proxy carries.
    const file = basename(fromRun[0]!.paths[0]!);
    const bytes = await s.send<{ file: string; data: string }>("GET", `/api/threads/${comm}/post-image?file=${file}`);
    assert.deepEqual([bytes.status, bytes.body.file, Buffer.from(bytes.body.data, "base64")], [200, file, PNG]);
    assert.equal((await s.send("GET", `/api/threads/${comm}/post-image?file=no-such.png`)).status, 404);
    assert.equal((await s.send("GET", `/api/threads/${comm}/post-image?file=../chat.sqlite`)).status, 404, "only a file of the uploads folder");

    assert.deepEqual(await ask(comm, { text: "He asks about the footer.", ids: [id(bare!)] }), [], "a post with no image");
    assert.deepEqual((await ask(record.workThread, { text: `Owner's words, dm_vent/${shot!.id} (${id(shot!)}): "what is wrong with this screen?"`, ids: [] })).map(row => row.paths), [fromRun[0]!.paths]);
    assert.deepEqual(await ask(record.workThread, { text: "Price the move of the census table.", ids: [] }), [], "a brief that names no post");
    assert.deepEqual(await ask("no-such-thread", { text: `dm_vent/${shot!.id}`, ids: [] }), [], "a thread of no agent");
  });
});
