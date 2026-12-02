import assert from "node:assert/strict";
import { test } from "node:test";
import { answerHeaders, callerHeaders, callHeaders, LISTEN_OPTIONS, upgradeHead } from "../../scripts/tailnet-front.mjs";

const owner = callerHeaders("100.66.173.18", { LoginName: "owner-a@example.com", DisplayName: "Sieun Park" });

test("a call's own Tailscale and X-Forwarded headers are dropped before the front names the caller", () => {
  const headers = callHeaders({
    ":method": "GET", ":path": "/api/x", ":authority": "box.ts.net:5184", "accept-encoding": "br",
    "tailscale-user-login": "forged@example.com", "Tailscale-User-Name": "Forged", "x-forwarded-for": "127.0.0.1", connection: "keep-alive",
  }, owner);
  assert.deepEqual(headers, {
    "accept-encoding": "br", host: "box.ts.net:5184", "x-forwarded-for": "100.66.173.18", "x-forwarded-proto": "https",
    "tailscale-user-login": "owner-a@example.com", "tailscale-user-name": "Sieun Park", "x-forwarded-host": "box.ts.net:5184",
  });
});

test("a caller whois does not know gets no login, so the server reads it as local", () => {
  const headers = callHeaders({ host: "box.ts.net:5184", "tailscale-user-login": "forged@example.com" }, callerHeaders("100.64.0.9", null));
  assert.equal(headers["tailscale-user-login"], undefined);
  assert.equal(headers["x-forwarded-for"], "100.64.0.9");
});

test("a live socket's upgrade drops the client's own caller headers and carries the front's", () => {
  const head = upgradeHead("GET", "/api/live?page=x", ["Host", "box.ts.net:5184", "Tailscale-User-Login", "forged@example.com", "X-Forwarded-For", "1.2.3.4", "Upgrade", "websocket"], owner);
  assert.equal(head, [
    "GET /api/live?page=x HTTP/1.1", "Host: box.ts.net:5184", "Upgrade: websocket", "x-forwarded-for: 100.66.173.18", "x-forwarded-proto: https",
    "tailscale-user-login: owner-a@example.com", "tailscale-user-name: Sieun Park",
  ].join("\r\n") + "\r\n\r\n");
});

test("an HTTP/2 answer drops the hand-over's Connection: close, and an HTTP/1.1 answer keeps it", () => {
  const answer = { "content-type": "application/json", connection: "close", "keep-alive": "timeout=100" };
  assert.deepEqual(answerHeaders(answer, true), { "content-type": "application/json" });
  assert.deepEqual(answerHeaders(answer, false), answer);
});

test("the front's listeners send each write at once, so an HTTP/1.1 answer and a live socket's upgrade wait no extra round trip", () => {
  assert.deepEqual(LISTEN_OPTIONS, { noDelay: true });
});
