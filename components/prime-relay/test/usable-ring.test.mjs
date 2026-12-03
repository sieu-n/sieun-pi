// Guards d7's unknown Mac minutes of 12-03 (05:31Z to 05:42Z): the relay keeps the box's own minute readings, so the chat service on another box
// can read the minutes its relay reads did not reach (GET /v1/usable/recent).
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRelay, usableRing } from "../relay.mjs";

const TOKEN = "t".repeat(40);

test("the ring keeps the newest readings and skips a failed read", async () => {
  let clock = 1_000;
  const ring = usableRing(async at => { if (at === 3_000) throw new Error("pmset failed"); return { platform: "darwin", at }; }, 3, () => clock);
  for (; clock <= 6_000; clock += 1_000) await ring.take();
  assert.deepEqual(ring.since(0).map(sample => sample.at), [4_000, 5_000, 6_000]);
  assert.deepEqual(ring.since(5_000).map(sample => sample.at), [5_000, 6_000]);
});

test("GET /v1/usable/recent answers the ring's readings since a time and refuses a bad time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usable-ring-"));
  const ring = usableRing(async at => ({ platform: "darwin", feed: { ts: new Date(at).toISOString() }, battery: null }), 10, (() => { let at = 0; return () => (at += 60_000); })());
  for (let i = 0; i < 4; i++) await ring.take();
  const relay = createRelay({ listen: "127.0.0.1", port: 0, daemonSocket: join(dir, "daemon.sock"), roots: [], token: TOKEN }, () => {}, { recent: ring.since });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const base = `http://127.0.0.1:${relay.address().port}`;
  const headers = { authorization: `Bearer ${TOKEN}` };
  try {
    const answer = await fetch(`${base}/v1/usable/recent?since=180000`, { headers });
    assert.equal(answer.status, 200);
    assert.deepEqual((await answer.json()).samples.map(sample => sample.at), [180_000, 240_000]);
    assert.equal((await fetch(`${base}/v1/usable/recent?since=soon`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/v1/usable/recent?since=0`)).status, 401);
  } finally { relay.closeAllConnections(); relay.close(); }
});
