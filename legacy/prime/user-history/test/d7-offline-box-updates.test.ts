// At 08:00Z on 12-02 the Mac was offline on Tailscale, and d7's precheck waited out the relay's 15 s timeout on its update-restarts folder:
// 15.0 s of a 23.3 s run. A box Tailscale lists offline now costs no relay call, and an online box is read as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host } from "../src/hosts.ts";
import { otherBoxUpdates } from "../scripts/duties/whole-system.ts";

const host = (name: string, address: string): Host =>
  ({ name, hostname: name, address, relayPort: 7790, token: "file:x", daemonSocket: "/tmp/x.sock", ssh: null, roles: {} });

const tailnet = (online: boolean) => JSON.stringify({ Peer: { mac: { DNSName: "mac.", TailscaleIPs: ["100.66.173.18"], Online: online, LastSeen: "2026-12-02T07:27:00Z" } } });

const span = JSON.stringify({ requestId: "u1", phase: "done", startedAt: "2026-12-02T07:40:00Z", updatedAt: "2026-12-02T07:41:00Z" });

function reads(online: boolean | null) {
  const listed: string[] = [];
  return {
    listed,
    reads: {
      hosts: async () => [host("us-metal02", "100.83.139.73"), host("mac", "100.66.173.18")],
      tailnet: async () => online === null ? null : tailnet(online),
      files: (box: Host) => ({
        list: async (path: string) => { listed.push(`${box.name}:${path}`); return [{ name: "u1.json", type: "file", mtimeMs: Date.parse("2026-12-02T07:41:00Z") }]; },
        read: async () => span,
      }),
    },
  };
}

test("an offline box gets no relay call", async () => {
  const { listed, reads: deps } = reads(false);
  assert.deepEqual(await otherBoxUpdates("us-metal02", Date.parse("2026-12-02T07:20:00Z"), deps), []);
  assert.deepEqual(listed, []);
});

test("an online box, or one whose Tailscale state does not read, is read through its relay", async () => {
  for (const online of [true, null]) {
    const { listed, reads: deps } = reads(online);
    assert.deepEqual(await otherBoxUpdates("us-metal02", Date.parse("2026-12-02T07:20:00Z"), deps),
      [{ requestId: "u1", from: Date.parse("2026-12-02T07:40:00Z"), to: Date.parse("2026-12-02T07:41:00Z"), host: "mac" }]);
    assert.deepEqual(listed, ["mac:~/.prime/agent/update-restarts"]);
  }
});
