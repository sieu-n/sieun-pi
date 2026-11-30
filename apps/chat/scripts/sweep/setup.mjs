// Makes or reuses the sweep's throwaway targets on live :5184 and writes fixture.json and allow.json. Every target is a walk's test agent
// or test room (agent-store.ts isTest), which no owner list, badge or live event shows.
//   agent: a test agent "sweep probe" with its DM; a write to its DM, board, duties, config or folder passes the front.
//   room: a test channel "sweep-room" with no agent in it, so a send there wakes nobody; posts, reactions, read marks and Later saves of it pass.
// Usage: node setup.mjs <dir>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
const api = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:5184${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const file = join(dir, "fixture.json");
let fx = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const agents = await api("GET", "/api/agents?test=1");
const rooms = await api("GET", "/api/rooms?test=1");
if (!fx.agent || !agents.some(a => a.id === fx.agent)) {
  const a = await api("POST", "/api/agents", { name: `sweep probe ${Date.now().toString(36)}`, test: true, brief: "A throwaway agent for the p155 slow route sweep. It does no work." });
  fx = { ...fx, agent: a.id, dm: a.room };
}
if (!fx.room || !rooms.some(r => r.id === fx.room)) {
  const r = await api("POST", "/api/rooms", { kind: "channel", name: `sweep-room-${Date.now().toString(36)}`, test: true });
  fx.room = (r.room ?? r).id;
}
const posts = (await api("GET", `/api/c/${fx.room}/items?limit=50`)).items ?? [];
for (let i = posts.length; i < 12; i++) await api("POST", `/api/c/${fx.room}/send`, { text: `sweep post ${i + 1}`, requestId: `sweep-${Date.now()}-${i}` });
writeFileSync(file, JSON.stringify(fx, null, 1));
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ids = [fx.agent, fx.dm, fx.room].filter(Boolean).map(esc).join("|");
writeFileSync(join(dir, "allow.json"), JSON.stringify([
  `^(POST|PUT|PATCH|DELETE) /api/(c|rooms|agents|threads)/(${ids})(/|\\?|$)`,
  `^POST /api/uploads(\\?|$)`,
  `^POST /api/skills/scan(\\?|$)`,
  { re: "^POST /api/later(\\?|$)", body: `"(room|conversation)":"(${ids})"` },
  // Mark as read on the test room's row or its New messages bar, which reads the room with its threads.
  { re: "^POST /api/read$", body: `^\\{"rooms":\\["(${ids})"\\]\\}$` },
  { re: "^POST /api/agents$", body: '"test":true' },
  { re: "^POST /api/rooms$", body: '"test":true' },
  { re: "^PUT /api/sidebar/layout$", body: '^\\{"sections":' },
  { re: "^POST /api/owner-settings/import$", body: "^\\{\\}$" },
], null, 1));
console.log(JSON.stringify(fx));
