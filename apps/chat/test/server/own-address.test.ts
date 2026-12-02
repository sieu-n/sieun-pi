/**
 * `viaOf` keeps the box's own addresses and reads the network interfaces again only after OWN_ADDRESS_AGE_MS. Until 12-02 it read them on
 * every request that came through tailscale serve: one read took p50 7.4 ms at the box's 47 interfaces, and 136 request-log lines of 12-02
 * named `getInterfaceAddresses` as their stall, the longest 3,978 ms.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/own-address.test.ts
 */
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { test } from "node:test";
import { callerHeaders } from "../../scripts/tailnet-front.mjs";

const interfaces = (...addresses: string[]) => ({ lo: addresses.map(address => ({ address })) }) as unknown as ReturnType<typeof os.networkInterfaces>;
const request = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
const tailnet = (from: string) => request({ "tailscale-user-login": "owner@example.com", "x-forwarded-for": `${from}, 100.100.100.100` });

let reads = 0;
os.networkInterfaces = () => (reads++, interfaces("127.0.0.1", "100.64.0.5"));
syncBuiltinESMExports();
const { ownAddresses, viaOf } = await import("../../server/request-log.ts");

test("1,000 tailnet requests read the network interfaces at most twice", () => {
  reads = 0;
  for (let i = 0; i < 1000; i++) viaOf(tailnet(i % 2 ? "100.64.0.5" : "100.70.1.2"));
  assert.ok(reads <= 2, `1,000 calls of viaOf read the interfaces ${reads} times`);
});

test("viaOf answers as before: no header is local, an own address is local, another address is tailnet", () => {
  assert.equal(viaOf(request({})), "local");
  assert.equal(viaOf(tailnet("100.64.0.5")), "local");
  assert.equal(viaOf(tailnet("127.0.0.1")), "local");
  assert.equal(viaOf(tailnet("100.70.1.2")), "tailnet");
  assert.equal(viaOf(request({ "tailscale-user-login": "owner@example.com" })), "tailnet");
});

test("through the tailnet front, the owner's Mac is tailnet and a box Chrome on the tailnet URL is local", () => {
  const who = { LoginName: "owner@example.com", DisplayName: "Owner" };
  assert.equal(viaOf(request(callerHeaders("100.66.173.18", who))), "tailnet");
  assert.equal(viaOf(request(callerHeaders("100.64.0.5", who))), "local");
  assert.equal(viaOf(request(callerHeaders("100.66.173.18", null))), "local");
});

test("an address that comes up after the first read is own once the kept copy is older than the age", () => {
  let now = 1_000_000;
  let up = ["127.0.0.1"];
  let count = 0;
  const own = ownAddresses(() => (count++, interfaces(...up)), () => now, 60_000);
  assert.equal(own("100.64.0.5"), false);
  up = ["127.0.0.1", "100.64.0.5"];
  now += 59_999;
  assert.equal(own("100.64.0.5"), false);
  assert.equal(count, 1);
  now += 1;
  assert.equal(own("100.64.0.5"), true);
  assert.equal(count, 2);
  assert.equal(viaOf(tailnet("100.64.0.5"), own), "local");
  assert.equal(viaOf(tailnet("100.70.1.2"), own), "tailnet");
});
