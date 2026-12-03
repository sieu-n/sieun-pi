/**
 * A test agent's wiki reads through this server reach only the curated pages and its own agents/<slug>/ folder (wiki/reach.ts `ownReach`),
 * one case per wiki route, each read twice: as pi-host's chat proxy stamps a fenced call (x-pi-fence-agent alone, as a raw httpx.get sends)
 * and as the wiki skill sends it (x-pi-conversation). On 12-03 a test agent's job (thread 066be432, conversation 28) read lines of real
 * agents' working-memory.md and of session pages through /wiki/api/agent/grep, and wiki.search and wiki.read reached agents/api-portal.
 * The walk at the end fails when apps/wiki gains a route or an agent API verb that reach.ts `FENCED_ROUTES` does not place.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/wiki-fence-reach.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { start, until, type Running } from "./helpers.ts";
import { noWikiEngine as skip, startWikiEngine, type ScratchWiki } from "./wiki-engine.ts";

const SECRET = "ocelotvault";
const OPEN = "heronlattice";
const CURATED = "apps/fence-reach/index.html";
const REAL = "agents/realbot/working-memory.md";
const SESSION = "sessions/2026/12/02/1000-other-job/index.html";
const ARCHIVED = "archive/apps/old/index.html";
/** Names that only a page outside the reach carries. */
const LEAKS = [SECRET, "realbot", "1000-other-job", "archive/apps/old"];

/** Each engine route and agent API verb (reach.ts `engineRoute` keys), the read that probes it, and what it answers a test agent. */
const SAMPLES: Record<string, { url: string; answer: "missing" | "pruned" }> = {
  "": { url: "", answer: "missing" },
  api: { url: "api", answer: "missing" },
  "api/git-status": { url: "api/git-status", answer: "missing" },
  "api/openapi-spec": { url: "api/openapi-spec", answer: "missing" },
  "api/playground": { url: "api/playground/runs", answer: "missing" },
  "api/specs": { url: "api/specs", answer: "missing" },
  edit: { url: `edit/${REAL}`, answer: "missing" },
  graph: { url: "graph", answer: "missing" },
  health: { url: "health", answer: "missing" },
  lint: { url: "lint", answer: "missing" },
  "llms-full.txt": { url: "llms-full.txt", answer: "missing" },
  "llms.txt": { url: "llms.txt", answer: "missing" },
  page: { url: `page/${CURATED}`, answer: "missing" },
  playground: { url: "playground", answer: "missing" },
  raw: { url: `raw/${REAL}`, answer: "missing" },
  skills: { url: "skills", answer: "missing" },
  specs: { url: "specs", answer: "missing" },
  timeline: { url: "timeline", answer: "missing" },
  "api/agent/search": { url: `api/agent/search?q=${SECRET}&includeSessions=true&limit=50`, answer: "pruned" },
  "api/agent/grep": { url: `api/agent/grep?pattern=${SECRET}&glob=**`, answer: "pruned" },
  "api/agent/find": { url: "api/agent/find?glob=**&includeSessions=true&limit=500", answer: "pruned" },
  "api/agent/tree": { url: "api/agent/tree?depth=5", answer: "pruned" },
  "api/agent/page": { url: `api/agent/page?path=${REAL}`, answer: "missing" },
  "api/agent/backlinks": { url: `api/agent/backlinks?path=${SESSION}`, answer: "missing" },
  "api/agent/recent": { url: "api/agent/recent?limit=200&includeSessions=true", answer: "pruned" },
  "api/agent/history": { url: `api/agent/history?path=${REAL}`, answer: "missing" },
  "api/agent/diff": { url: `api/agent/diff?path=${REAL}&from=1&to=1`, answer: "missing" },
  "api/agent/openapi": { url: "api/agent/openapi", answer: "pruned" },
  "api/agent/graph": { url: "api/agent/graph", answer: "missing" },
  "api/agent/context-pack": { url: `api/agent/context-pack?q=${SECRET}`, answer: "missing" },
  "api/agent/verify": { url: `api/agent/verify?path=${REAL}`, answer: "missing" },
  "api/agent/activity": { url: "api/agent/activity", answer: "missing" },
  "api/agent/changes": { url: "api/agent/changes", answer: "missing" },
  "api/agent/stale": { url: "api/agent/stale", answer: "missing" },
  "api/agent/supersede": { url: "api/agent/supersede", answer: "missing" },
  "api/agent/move": { url: "api/agent/move", answer: "missing" },
  "api/agent/restore": { url: "api/agent/restore", answer: "missing" },
  "api/agent/sessions": { url: "api/agent/sessions?includeClosed=true", answer: "missing" },
  "api/agent/assets": { url: "api/agent/assets", answer: "missing" },
  "api/agent/gaps": { url: "api/agent/gaps", answer: "missing" },
  "api/agent/watches": { url: "api/agent/watches", answer: "missing" },
  "api/agent/lint": { url: "api/agent/lint", answer: "missing" },
  "api/agent/health": { url: "api/agent/health", answer: "missing" },
  "api/agent/manifest": { url: "api/agent/manifest", answer: "missing" },
  "api/agent/favorites": { url: "api/agent/favorites", answer: "missing" },
  "api/agent/skill-metrics": { url: "api/agent/skill-metrics", answer: "missing" },
};

const page = (title: string, word: string): string => `<!--wiki ${JSON.stringify({ title, description: `${title}, a page of this test.` })}-->\n<h1>${title}</h1>\n<p>The ${word} line.</p>\n`;

let wiki: ScratchWiki;
let server: Running;
let stamped: Record<string, string>;
let skill: Record<string, string>;
let own: string;

before(async () => {
  if (skip) return;
  wiki = await startWikiEngine({ [CURATED]: "Fence reach hub", [SESSION]: "Other job", [ARCHIVED]: "Old app" });
  for (const path of [SESSION, ARCHIVED]) writeFileSync(join(wiki.contentRoot, path), page(path, SECRET));
  writeFileSync(join(wiki.contentRoot, CURATED), page("Fence reach hub", `${OPEN} hub`));
  const agents = join(dirname(wiki.contentRoot), "agents");
  mkdirSync(join(agents, "realbot"), { recursive: true });
  writeFileSync(join(agents, REAL.slice("agents/".length)), `# Working memory\n\nThe ${SECRET} key sits here.\n`);
  server = await start({ wikiEngine: wiki.config });
  const made = await server.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "wiki fence reach", test: true });
  const slug = server.app.agents.store.agents.agents.find(record => record.id === made.body.id)!.slug;
  stamped = { "x-pi-fence-agent": made.body.id };
  skill = { "x-pi-conversation": made.body.thread };
  own = `agents/${slug}/answer.html`;
  const put = await fetch(`${server.base}/wiki/${own}`, { method: "PUT", headers: skill, body: `<h1>Answer</h1>\n<p>The ${OPEN} answer.</p>` });
  assert.equal(put.status, 201, await put.clone().text());
  // The engine has indexed every page, as the owner's own reads show.
  const owner = { "sec-fetch-site": "same-origin" };
  await until(async () => (await fetch(`${server.base}/wiki/api/agent/find?glob=**&includeSessions=true&limit=500`, { headers: owner })).text(),
    got => [REAL, SESSION, CURATED, own].every(path => got.includes(path)));
});

after(async () => {
  await server?.close();
  await wiki?.close();
});

for (const [route, sample] of Object.entries(SAMPLES)) {
  test(`a test agent's read of /wiki/${route || "(home)"} ${sample.answer === "missing" ? "answers as a missing page" : "shows no page outside its reach"}`, { skip }, async () => {
    for (const [how, headers] of [["stamped", stamped], ["skill", skill]] as const) {
      const got = await fetch(`${server.base}/wiki/${sample.url}`, { headers });
      // A search or grep answer repeats its query.
      const text = (await got.text()).replace(new RegExp(`"(query|pattern)":"${SECRET}"`, "g"), "");
      if (sample.answer === "missing") {
        assert.equal(got.status, 404, `${how} read of /wiki/${sample.url}: ${got.status} ${text.slice(0, 300)}`);
        assert.deepEqual(JSON.parse(text), { error: "Page not found" });
      }
      for (const leak of LEAKS) assert.ok(!text.includes(leak), `${how} read of /wiki/${sample.url} shows ${leak}: ${text.slice(0, 400)}`);
    }
  });
}

test("the wiki skill's search and read, and a raw grep over agents/** and sessions/**, reach only the curated pages and its own folder", { skip }, async () => {
  for (const headers of [stamped, skill]) {
    // wiki.search(q) and wiki.search(q, sessions=True)
    for (const query of [`q=${SECRET}&limit=20`, `q=${SECRET}&limit=20&includeSessions=true`]) {
      const rows = (await (await fetch(`${server.base}/wiki/api/agent/search?${query}`, { headers })).json() as { results: { path: string }[] }).results;
      assert.deepEqual(rows.map(row => row.path), []);
    }
    const found = (await (await fetch(`${server.base}/wiki/api/agent/search?q=${OPEN}&limit=20&includeSessions=true`, { headers })).json() as { results: { path: string }[] }).results;
    assert.deepEqual(found.map(row => row.path).sort(), [CURATED, own].sort(), "its search still finds the curated page and its own");
    // The 12-03 job's httpx.get(wiki.base_url() + '/wiki/api/agent/grep', params={pattern, glob}).
    for (const glob of ["agents/**", "sessions/2026/12/02/**", "archive/**"]) {
      const grep = await (await fetch(`${server.base}/wiki/api/agent/grep?pattern=${SECRET}&glob=${encodeURIComponent(glob)}`, { headers })).json() as { count: number; results: unknown[] };
      assert.deepEqual([grep.count, grep.results], [0, []], `grep over ${glob}`);
    }
    const grepOpen = await (await fetch(`${server.base}/wiki/api/agent/grep?pattern=${OPEN}`, { headers })).json() as { results: { path: string }[] };
    assert.deepEqual([...new Set(grepOpen.results.map(row => row.path))].sort(), [CURATED, own].sort());
    // wiki.read(path), which asks for markdown, and a plain GET of the page.
    for (const path of [REAL, SESSION, ARCHIVED, "@code/AGENTS.md", `agents/realbot`, "agents/realbot/../realbot/working-memory.md"]) {
      for (const accept of ["text/markdown", "text/html"]) {
        const got = await fetch(`${server.base}/wiki/${path}?format=md`, { headers: { ...headers, accept } });
        assert.equal(got.status, 404, `read of ${path}`);
        assert.deepEqual(await got.json(), { error: "Page not found" });
      }
    }
    for (const path of [CURATED, own]) {
      const md = await fetch(`${server.base}/wiki/${path}?format=md`, { headers: { ...headers, accept: "text/markdown" } });
      assert.equal(md.status, 200, `wiki.read(${path})`);
      assert.match(await md.text(), new RegExp(OPEN));
      const plain = await fetch(`${server.base}/wiki/${path}`, { headers });
      assert.equal(plain.status, 200);
      const text = await plain.text();
      assert.match(text, new RegExp(OPEN));
      for (const leak of LEAKS) assert.ok(!text.includes(leak), `the page view of ${path} shows ${leak}`);
    }
    // wiki.publish's check of a page outside its reach.
    const verify = await fetch(`${server.base}/wiki/api/agent/verify`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ path: REAL }) });
    assert.equal(verify.status, 404);
  }
});

test("the owner's wiki reads still reach real agents' folders", { skip }, async () => {
  const owner = { "sec-fetch-site": "same-origin" };
  const got = await (await fetch(`${server.base}/wiki/api/agent/grep?pattern=${SECRET}&glob=agents/**`, { headers: owner })).json() as { count: number };
  assert.equal(got.count, 1);
  assert.equal((await fetch(`${server.base}/wiki/${REAL}?format=md`, { headers: owner })).status, 200);
});

test("every route of apps/wiki and every agent API verb is placed in reach.ts FENCED_ROUTES and probed here", async () => {
  const { FENCED_ROUTES, engineRoute } = await import("../../server/wiki/reach.ts");
  // The checkout's apps/wiki, else the engine release this box runs, since a chat release folder holds no apps/wiki.
  const engines = [join(dirname(fileURLToPath(import.meta.url)), "../../../wiki"), process.env.APPS_CHAT_TEST_WIKI_ENGINE ?? join(homedir(), ".local/share/sieun-pi-wiki/current/apps/wiki")];
  const engine = engines.find(dir => existsSync(join(dir, "src/routes")));
  assert.ok(engine, `no wiki engine source in ${engines.join(" or ")}`);
  const routes = join(engine, "src/routes");
  const verbs = [...readFileSync(join(engine, "src/params/agentVerb.ts"), "utf8").matchAll(/^\t'([a-z-]+)',$/gm)].map(match => match[1]!);
  assert.ok(verbs.includes("grep") && verbs.length > 20, `read ${verbs.length} verbs`);
  const keys = new Set<string>();
  const walk = (dir: string): void => {
    const names = readdirSync(dir, { withFileTypes: true });
    if (names.some(entry => entry.isFile() && /^\+(page|server)\b/.test(entry.name))) {
      const rel = relative(routes, dir);
      if (rel.startsWith("api/agent/")) for (const verb of verbs) keys.add(`api/agent/${verb}`);
      else keys.add(engineRoute(rel));
    }
    for (const entry of names) if (entry.isDirectory()) walk(join(dir, entry.name));
  };
  walk(routes);
  const unplaced = [...keys].filter(key => !(key in FENCED_ROUTES));
  assert.deepEqual(unplaced, [], "place each new wiki route in reach.ts FENCED_ROUTES as pruned or closed");
  assert.deepEqual([...keys].filter(key => !(key in SAMPLES)), [], "give each new wiki route a probe in SAMPLES");
  assert.deepEqual(Object.keys(FENCED_ROUTES).filter(key => !keys.has(key)), [], "FENCED_ROUTES names a route apps/wiki no longer has");
});
