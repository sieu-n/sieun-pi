// Guards d7's run at 05:58Z on 12-03: from 05:49:51Z to 05:58:54Z the chat's link to the Mac carried a roster list that never answered, while the
// relay read the Mac each minute over new connections, and the idle check's get_state on that link timed out at 30 s in each of 9 minutes,
// 15 of 30 clean. A roster list with no answer past the stall wait now asks whether a new connection answers, and a yes drops the dead link.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { DaemonClient } from "prime-agent";
import { SessionPeer } from "../src/session-peer.ts";

type Link = { client: DaemonClient; resets: () => number; pending: () => number };

/** A link whose `list` answers only while `alive` says so; a reset fails every waiting request, as Prime's DaemonClient does. */
function link(alive: () => boolean): Link {
  let resets = 0;
  const waiting = new Set<(error: Error) => void>();
  const client = {
    get isConnected() { return true; },
    reconnect: async () => {}, waitForHello: async () => ({ appVersion: "0.9.8" }), onMessage: () => () => {}, onClose: () => () => {}, close: () => {},
    resetTransportForReconnect: () => { resets++; for (const fail of waiting) fail(new Error("Connection to the Prime Agent daemon closed")); waiting.clear(); },
    request: (): Promise<unknown> => alive() ? Promise.resolve({ success: true, data: { sessions: [] } })
      : new Promise((_, reject) => { waiting.add(reject); }),
  };
  return { client: client as unknown as DaemonClient, resets: () => resets, pending: () => waiting.size };
}

const peerOn = (t: TestContext, shared: Link, probe: () => Promise<boolean>, logs: string[]) => {
  const peer = new SessionPeer({ name: "mac", client: shared.client, file: null, deadlines: { socketMs: 100, helloMs: 100 }, changeMs: 0, reconnectMs: 60_000,
    pollMs: 60_000, probe, stallMs: 30, log: line => logs.push(line), onChange: () => {} });
  t.after(() => peer.close());
  return peer;
};
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("a roster list stuck on a dead link is dropped once a new connection to the box answers", async (t: TestContext) => {
  let alive = true;
  const shared = link(() => alive);
  const logs: string[] = [];
  const peer = peerOn(t, shared, async () => true, logs);
  await peer.sync();
  alive = false;
  const stuck = peer.sync().then(() => "answered", (error: Error) => error.message);
  const state = shared.client.request({ type: "get_state" } as never).then(() => "answered", (error: Error) => error.message);
  await settle(80);
  assert.equal(shared.resets(), 1);
  assert.equal(await stuck, "Connection to the Prime Agent daemon closed");
  assert.equal(await state, "Connection to the Prime Agent daemon closed", "a call waiting on the dead link fails now, not after its 30 s");
  assert.equal(peer.state, "connecting");
  assert.match(logs.join("\n"), /a roster list had no answer in 0.03 s while a new connection to the box answered its hello/);
});

test("a slow roster list stays when a new connection does not answer either, and a list that answers in time is never probed", async (t: TestContext) => {
  let alive = true;
  const shared = link(() => alive);
  let probes = 0;
  const peer = peerOn(t, shared, async () => { probes++; return false; }, []);
  await peer.sync();
  alive = false;
  void peer.sync().catch(() => {});
  await settle(80);
  assert.equal(probes, 1);
  assert.equal(shared.resets(), 0);
  assert.equal(shared.pending(), 1);
  alive = true;
  const quick = link(() => true);
  let asked = 0;
  const second = peerOn(t, quick, async () => { asked++; return true; }, []);
  await second.sync();
  await settle(60);
  assert.equal(asked, 0);
});
