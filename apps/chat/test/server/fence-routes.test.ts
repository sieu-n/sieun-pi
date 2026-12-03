/**
 * Every GET route of this server against a test agent's fenced read (server/fence-guard.ts `fenceRefusal`): a route under its own agent,
 * its own threads or a room its search reaches answers only when `OWN_READS` names it, and the same route of another agent, thread or
 * room is refused. The walk reads the route table from the server's source, so a route added later is refused until someone places it.
 * Besides /wiki (wiki-fence-reach.test.ts), this server proxies no other app: pi-history, the usage pages and the hosts report are its own
 * /api routes, which this walk covers.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/fence-routes.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fenceRefusal, type FenceGuardDeps } from "../../server/fence-guard.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "../../server");

/** Each GET route the server's source declares, with `${scope}` read as both of its scopes. */
function getRoutes(): string[] {
  const found = new Set<string>();
  for (const name of readdirSync(SERVER, { recursive: true }).map(String).filter(file => file.endsWith(".ts"))) {
    for (const match of readFileSync(join(SERVER, name), "utf8").matchAll(/route\("GET", [`"]([^`"]+)[`"]/g)) {
      const path = match[1]!;
      for (const scope of path.includes("${scope}") ? ["agents", "threads"] : [""]) found.add(path.replace("${scope}", scope));
    }
  }
  return [...found].sort();
}

const OWN = { id: "ag_walker", slug: "walker", test: true, thread: "11111111-1111-4111-8111-111111111111", room: "dm_walker" };
const OTHER = { id: "ag_vent", slug: "vent", thread: "22222222-2222-4222-8222-222222222222", room: "ch_0a0b0c0d" };
const deps: FenceGuardDeps = {
  agentOf: id => (id === OWN.id || id === OWN.thread ? OWN : id === OTHER.id || id === OTHER.thread ? OTHER : undefined),
  reach: () => ({ rooms: [OWN.room], threads: [OWN.thread] }),
};

/** The route with each parameter filled for `who`: its agent id, thread or room as the prefix asks, and a plain word for the rest. */
const filled = (route: string, who: typeof OWN | typeof OTHER): string => route
  .replace(/^\/api\/agents\/:id/, `/api/agents/${who.id}`)
  .replace(/^\/api\/threads\/:id/, `/api/threads/${who.thread}`)
  .replace(/^\/api\/c\/:id/, `/api/c/${who.room}`)
  .replace(/:\w+/g, "x1");

/** The reads open to every test agent and the lists built from its own rows (fence-guard.ts `OPEN_READS` and `OWN_LISTS`). */
const SHARED = new Set(["/api/ready", "/api/models", "/api/corrections", "/api/search", "/api/agents", "/api/jobs", "/api/directory", "/api/rooms", "/api/dms", "/api/conversations"]);

test("a test agent's fenced read reaches only its own agent's, threads' and rooms' routes that OWN_READS names", async () => {
  const { OWN_READS } = await import("../../server/fence-guard.ts");
  const routes = getRoutes();
  assert.ok(routes.length > 60 && routes.includes("/api/usage") && routes.includes("/api/threads/:id/post"), `read ${routes.length} routes`);
  const open = new Set<string>(OWN_READS);
  const opened: string[] = [];
  for (const route of routes) {
    const own = fenceRefusal(deps, OWN.id, "GET", filled(route, OWN));
    if (own === undefined) opened.push(route);
    if (!SHARED.has(route)) {
      assert.equal(own === undefined, open.has(route), `${route}: ${own ?? "open"}`);
      assert.ok(fenceRefusal(deps, OWN.id, "GET", filled(route, OTHER)), `${route} of another agent is open`);
    }
    for (const reason of [own, fenceRefusal(deps, OWN.id, "GET", filled(route, OTHER))]) {
      if (reason) assert.doesNotMatch(reason.replaceAll(OWN.id, "<id>").replaceAll(OWN.slug, "<slug>"), /test|fence|copy|overlay/i);
    }
  }
  assert.deepEqual([...open].filter(route => route !== "/api/c/:id/workspace" && !routes.includes(route)), [], "OWN_READS names a route the server no longer has");
  assert.deepEqual(opened.filter(route => !SHARED.has(route) && !open.has(route)), []);
});

test("a test agent's fenced read of an upload by file name is refused, though the route sits under its own thread", () => {
  // GET /api/threads/:id/post-image answers any upload of the chat by name, whatever room holds it.
  assert.ok(fenceRefusal(deps, OWN.id, "GET", `/api/threads/${OWN.thread}/post-image`));
  for (const path of ["/api/uploads/a.png", "/api/images/x", "/api/local-image", "/api/usage", "/api/usage/live", "/api/hosts", "/api/about", "/api/later", "/api/for-you", "/api/boards", "/api/pages", "/api/search/recent", "/api/skills/text", "/api/accounts/threads"]) {
    assert.ok(fenceRefusal(deps, OWN.id, "GET", path), `${path} is open`);
  }
});
