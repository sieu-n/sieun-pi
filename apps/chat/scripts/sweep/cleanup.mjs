// Archives what the 50-writes group made on live :5184: each test agent named "sweep create ..." and each test channel named
// "sweep-create-...". The sweep's own targets, the "sweep probe" agent and the "sweep-room" channel of fixture.json, stay for the next run.
// It reads the lists at each run, so it also archives what a run that stopped early left. On 11-29 13 such agents and 44 channels were open.
// Usage: node cleanup.mjs
const api = async (method, path, body) => {
  const r = await fetch(`http://127.0.0.1:5184${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
};
const agents = (await api("GET", "/api/agents?test=1")).filter(a => a.test && !a.archived && a.name.startsWith("sweep create "));
const rooms = (await api("GET", "/api/rooms?test=1")).filter(r => r.test && r.name.startsWith("sweep-create-"));
for (const a of agents) await api("PATCH", `/api/c/${a.room}`, { archived: true });
for (const r of rooms) await api("PATCH", `/api/rooms/${r.id}`, { archived: true });
console.log(`archived ${agents.length} sweep create agents and ${rooms.length} sweep-create channels`);
