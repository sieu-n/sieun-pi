import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { expect, test } from "@playwright/test";
import WebSocket, { WebSocketServer } from "ws";

/**
 * A release's hand-over closes each page's socket cleanly, and nobody accepts a connection until the new server takes the port: 1.1 to
 * 5.6 s, over 2 s in 49 of 110 hand-overs from 11-27 to 11-30. The page dropped its first try after 2 s, and on 2 of 4 live hand-overs on
 * 11-29 and 11-30 its next try waited behind the new server's first wave, so the hello came 4.5 s after the close where a first try that
 * lived 4 s had it at 3.2 to 3.4 s (~/work/d2-reload-open/handover/try-life.jsonl). The first try after the server's close frame now lives 4 s
 * (live.svelte.ts `AFTER_CLEAN_CLOSE_TRY_LIFE_MS`).
 *
 * The rig stands between the page and the fixture as the hand-over does: it closes the page's socket with a close frame, holds every try that comes
 * in the next `GAP_MS` (the 90th percentile of those gaps, 3.1 s) unanswered, and then answers the tries still open, relaying each one to the fixture's /api/live.
 */
const GAP_MS = 3_000;

test("after the server closes the socket, the page's first try waits out a 3 s hand-over gap and is the one the new server answers", async ({ page, baseURL }) => {
  const fixture = `${baseURL!.replace(/^http/, "ws")}/api/live`;
  const rig = { gapUntil: 0, tries: [] as number[], hellos: [] as number[], open: new Set<WebSocket>() };
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer();
  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    rig.tries.push(Date.now());
    setTimeout(() => {
      if (socket.destroyed || !socket.writable) return;
      wss.handleUpgrade(request, socket, head, (client) => {
        rig.open.add(client);
        const upstream = new WebSocket(`${fixture}${new URL(request.url!, "http://rig").search}`);
        upstream.on("error", () => undefined);
        const waiting: string[] = [];
        upstream.on("open", () => waiting.splice(0).forEach((text) => upstream.send(text)));
        upstream.on("message", (data) => {
          const text = String(data);
          if (text.startsWith('{"type":"hello"')) rig.hellos.push(Date.now());
          if (client.readyState === WebSocket.OPEN) client.send(text);
        });
        client.on("message", (data) => (upstream.readyState === WebSocket.OPEN ? upstream.send(String(data)) : waiting.push(String(data))));
        client.on("close", () => {
          rig.open.delete(client);
          upstream.terminate();
        });
      });
    }, Math.max(0, rig.gapUntil - Date.now()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await page.addInitScript((rigPort) => {
      const Real = window.WebSocket;
      window.WebSocket = class extends Real {
        constructor(url: string | URL, protocols?: string | string[]) {
          const target = new URL(url, location.href);
          if (target.pathname === "/api/live") target.host = `127.0.0.1:${rigPort}`;
          super(target, protocols);
        }
      };
    }, port);
    await page.goto("/");
    await expect.poll(() => rig.hellos.length, { timeout: 15_000 }).toBeGreaterThan(0);

    const closedAt = Date.now();
    rig.gapUntil = closedAt + GAP_MS;
    rig.tries = [];
    rig.hellos = [];
    for (const client of rig.open) client.close();

    await expect.poll(() => rig.hellos.length, { timeout: 15_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(1_000);
    // A 2 s first try was dropped inside the gap, and a second one went out.
    expect(rig.tries.length, `tries after the close, ms from it: ${rig.tries.map((at) => at - closedAt).join(", ")}`).toBe(1);
    expect(rig.hellos[0]! - closedAt).toBeLessThan(GAP_MS + 1_000);
  } finally {
    for (const client of rig.open) client.terminate();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
