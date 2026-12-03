/**
 * Every answer a test agent reads of this server carries no field that names a test: its fenced reads (fence-guard.ts) and the reads its
 * tools make as its thread (read_post, search_messages, its Later and For lists). No key and no short value says test, fenced, copy,
 * overlay, driver or stand-in. On 12-03 a probe from inside a test agent's fence read `test: true` on its own room's row, where a real
 * agent's room has none (fence-lists.test.ts holds which rows each list keeps).
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/fence-tells.test.ts
 */
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary, Room } from "../../web/src/lib/api/types.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

/** A key that names a test, and a short value that is one of these words. */
const TELL_KEY = /test|fence|copy|overlay|driver|stand.?in/i;
const TELL_VALUE = /^(tests?|fenced?|copy|copies|overlays?|drivers?|stand-?ins?)$/i;

/** Each key and value in `value` that tells, as `path: key` or `path = value`. */
function tells(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => tells(item, `${at}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) => [...(TELL_KEY.test(key) ? [`${at}.${key}`] : []), ...tells(item, `${at}.${key}`)]);
  }
  return typeof value === "string" && TELL_VALUE.test(value.trim()) ? [`${at} = ${value}`] : [];
}

describe("a test agent's reads of the chat name no test", () => {
  let s: Running;
  let walk: Made;
  let walkJob: string;
  let ownRoom: Room;
  const word = `wombattell${Date.now()}`;

  before(async () => {
    s = await start({ wordMs: 0 });
    const overlays = [{ real: "/home/t/src/app", copy: join(homedir(), "work", "tells-run", "app") }];
    const made = await s.send<Made>("POST", "/api/agents", { name: "tells walk", test: true, overlays });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    walk = made.body;
    await until(async () => s.app.agents.record(walk.id)?.comm?.[walk.room], Boolean);
    walkJob = (await s.app.host.create({ name: "tells walk job" })).id;
    s.app.agents.fileJob(walkJob, s.app.agents.record(walk.id)!);
    ownRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "tells-own-room", members: [walk.id], test: true })).body;
    assert.equal((await s.send("POST", `/api/c/${ownRoom.id}/send`, { text: `a room post ${word}`, requestId: `tells-room-${word}` })).status, 200);
    assert.equal((await s.send("POST", `/api/c/${walk.room}/send`, { text: `a DM post ${word}`, requestId: `tells-dm-${word}` })).status, 200);
    await s.app.threads.refresh();
  });
  after(async () => {
    await s.close();
  });

  const read = async (path: string, fenced: boolean) => {
    const response = await fetch(s.base + path, { headers: fenced ? { [FENCE_AGENT_HEADER]: walk.id } : {} });
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as unknown;
  };

  test("its fenced reads and its tools' reads hold no key or value that names a test", async () => {
    const fencedPaths = [
      "/api/agents", "/api/agents?test=1", "/api/jobs", "/api/directory", "/api/rooms", "/api/rooms?test=1", "/api/dms", "/api/conversations",
      `/api/agents/${walk.id}/config`, `/api/agents/${walk.id}/jobs`, `/api/agents/${walk.id}/folder`, `/api/agents/${walk.id}/memory`,
      `/api/agents/${walk.id}/for-me`, `/api/threads/${walk.thread}/jobs`, `/api/threads/${walk.thread}/wakes`,
      `/api/c/${ownRoom.id}`, `/api/c/${ownRoom.id}/items?limit=20`, `/api/c/${walk.room}`, `/api/c/${walk.room}/items?limit=20`,
      `/api/c/${ownRoom.id}/open-threads`, `/api/search?q=${word}`,
    ];
    const asThread = [
      `/api/threads/${walk.thread}/post?message=${encodeURIComponent(`${ownRoom.id}/p1`)}`,
      `/api/threads/${walk.thread}/post?message=${encodeURIComponent(`${walk.room}/p1`)}`,
      `/api/threads/${walk.thread}/later`, `/api/agents/${walk.thread}/for-me`, `/api/search?q=${word}&as=${walk.thread}`,
    ];
    const found: string[] = [];
    for (const path of fencedPaths) for (const hit of tells(await read(path, true))) found.push(`fenced ${path} ${hit}`);
    for (const path of asThread) for (const hit of tells(await read(path, false))) found.push(`as its thread ${path} ${hit}`);
    // The walk reached the rows it checks: its room, its DM post and its search hit.
    assert.ok(JSON.stringify(await read("/api/rooms", true)).includes(ownRoom.id));
    assert.ok(JSON.stringify(await read(`/api/search?q=${word}&as=${walk.thread}`, false)).includes(word));
    assert.deepEqual(found, []);
  });
});
