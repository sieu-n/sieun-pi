/**
 * `ChatApp.platformAgent` reads the platform agent from apps/chat's agent list (GET /api/agents), the one whose row carries the role, and
 * throws the line that says why when no row or several carry it, so no agent id typed in pi-host stands in for it (c281).
 */
import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import { after, test } from "node:test";
import { ChatApp } from "../../src/durable/chat-app.ts";

let rows: unknown = [];
const server: Server = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(req.url === "/api/agents" ? rows : { error: "not here" }));
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());
const app = new ChatApp(`http://127.0.0.1:${(server.address() as { port: number }).port}`);

test("the platform agent is the row of GET /api/agents whose roles hold platform, and none or several fail with their line", async () => {
  rows = [{ id: "ag_vent", name: "vent", thread: "w-vent" }, { id: "ag_studio", name: "studio", thread: "w-studio", roles: ["platform"] }];
  assert.deepEqual(await app.platformAgent(), { id: "ag_studio", name: "studio" });
  rows = [{ id: "ag_agent-factory", name: "agent factory", thread: "w-af" }];
  await assert.rejects(app.platformAgent(), /no agent holds the platform role in GET \/api\/agents/);
  rows = [{ id: "ag_a", name: "a", roles: ["platform"] }, { id: "ag_b", name: "b", roles: ["platform"] }];
  await assert.rejects(app.platformAgent(), /several agents hold the platform role in GET \/api\/agents: ag_a, ag_b/);
});
