// Writes no screen can make on a throwaway target. The New agent and New channel dialogs make real agents and rooms the owner would see,
// the sidebar layout is his own, and the old-settings import runs once per browser. So this group makes each call from the page itself,
// on the same HTTP/2 connection and link as his clicks, with the body the dialog sends plus test: true, or with a body that changes nothing:
//   POST /api/agents {name, brief, test: true}, a hidden test agent, as the New agent dialog's create.
//   POST /api/rooms {kind: "channel", name, test: true}, a hidden test channel, as the New channel dialog's create.
//   PUT /api/sidebar/layout with the layout GET /api/sidebar just gave, so his sections stay as they are.
//   POST /api/owner-settings/import {}, which merges nothing into his settings.
// The page posts no timing line for a call it did not make through its client, so each wait goes into the walk as a "timing" mark,
// measured from the call to its answer's body, and score.mjs reads those marks as lines.
const BRIEF = "A builder agent for this repo. It takes asks from its DM and plans each change.\nIt builds the change in its home checkout and reports what changed and what it checked.";
export default async function run({ page, mark, reps, settle }) {
  const call = (method, path, body) => page.evaluate(async ({ method, path, body }) => {
    const t0 = performance.now();
    const r = await fetch(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    const ms = Math.round(performance.now() - t0);
    const entry = performance.getEntriesByType("resource").filter(e => e.name.endsWith(path)).at(-1);
    return { s: r.status, ms, net: entry ? Math.round(entry.responseEnd - entry.startTime) : undefined, text };
  }, { method, path, body });
  const timed = async (route, method, path, body) => {
    const got = await call(method, path, body);
    mark("timing", { m: method, route, p: path, s: got.s, ms: got.ms, net: got.net });
    if (got.s >= 400) throw new Error(`${method} ${path}: ${got.s} ${got.text}`);
    await page.waitForTimeout(1500);
    return got;
  };
  const n = Math.min(reps, 5);
  const stamp = Date.now().toString(36);
  for (let i = 0; i < n; i++) await timed("/api/agents", "POST", "/api/agents", { name: `sweep create ${stamp} ${i}`, test: true, brief: BRIEF });
  for (let i = 0; i < n; i++) await timed("/api/rooms", "POST", "/api/rooms", { kind: "channel", name: `sweep-create-${stamp}-${i}`, test: true });
  for (let i = 0; i < reps; i++) {
    const sidebar = JSON.parse((await call("GET", "/api/sidebar")).text);
    await timed("/api/sidebar/layout", "PUT", "/api/sidebar/layout", sidebar.layout);
  }
  for (let i = 0; i < Math.min(reps, 3); i++) await timed("/api/owner-settings/import", "POST", "/api/owner-settings/import", {});
  await settle(800, 10000);
}
