/**
 * The /wiki surface and the job workspace routes (server/wiki) against a wiki engine of the test's own over a temp content root
 * (wiki-engine.ts), one case per user path: read a page as HTML, markdown or stored HTML, reach an engine route through /wiki, and write
 * pages into a session folder the job opens and closes itself. Step p1374, owner 11-03: "Accessed & write via api of 5184/wiki/X?".
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/wiki.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FIXTURE_IDS } from "../../server/fixture/seed.ts";
import type { WikiPages } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";
import { noWikiEngine as skip, startWikiEngine, type ScratchWiki } from "./wiki-engine.ts";

const HUB = "apps/search/index.html";

let wiki: ScratchWiki;
let server: Running;
let job: string;

before(async () => {
  if (skip) return;
  wiki = await startWikiEngine({ [HUB]: "search · virev.ai" });
  server = await start({ wikiEngine: wiki.config });
  const node = server.app.threads.tree(FIXTURE_IDS.vent).find(n => n.parent === 1)!;
  job = `${FIXTURE_IDS.vent}:${node.id}`;
});

after(async () => {
  await server?.close();
  await wiki?.close();
});

test("GET /wiki/<path> renders the engine's page, with its links routed back under /wiki", { skip }, async () => {
  const response = await fetch(`${server.base}/wiki/${HUB}`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  const html = await response.text();
  assert.match(html, /<title>search · virev\.ai/);
  assert.ok(html.includes('href="/wiki/timeline"') && !html.includes('href="/timeline"'));
});

test("?format=md and Accept: text/markdown answer markdown with the frontmatter as a YAML header", { skip }, async () => {
  const md = await (await fetch(`${server.base}/wiki/${HUB}?format=md`)).text();
  assert.match(md, /^---\npath: "apps\/search\/index\.html"\nversion: \d+\ntitle: "search · virev\.ai"\n/);
  assert.match(md, /\n---\n\n# search · virev\.ai\n/);
  assert.doesNotMatch(md, /<!--wiki/);
  const negotiated = await fetch(`${server.base}/wiki/${HUB}`, { headers: { accept: "text/markdown" } });
  assert.match(negotiated.headers.get("content-type") ?? "", /text\/markdown/);
  assert.equal(await negotiated.text(), md);
});

test("?format=html answers the stored page with its frontmatter comment", { skip }, async () => {
  const response = await fetch(`${server.base}/wiki/${HUB}?format=html`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^<!--wiki \{/);
  assert.equal((await fetch(`${server.base}/wiki/apps/search/no-such-page.html?format=md`)).status, 404);
});

test("an engine route under /wiki passes through to the engine", { skip }, async () => {
  const health = await server.get<{ ok: boolean; pageCount: number }>("/wiki/api/agent/health");
  assert.equal(health.ok, true);
  assert.ok(health.pageCount > 0);
});

test("a conversation opens its workspace, writes, edits and closes it, and every write names its caller", { skip }, async () => {
  // The fixture's solo chat holds no agent, so its folder lands in sessions/.
  const solo = FIXTURE_IDS.solo;
  const opened = await server.send("POST", `/api/c/${solo}/workspace`, { slug: "apps-chat-wiki-test", goal: "Check the /wiki routes of apps/chat end to end.", tags: ["test"] });
  assert.equal(opened.status, 201, JSON.stringify(opened.body));
  assert.deepEqual([opened.body.conversation, opened.body.agent, opened.body.opened], [solo, null, true]);
  const folder: string = opened.body.id;
  assert.ok(existsSync(join(wiki.contentRoot, folder, "index.html")), "the folder is in the test's own content root");
  const again = await server.send("POST", `/api/c/${solo}/workspace`, {});
  assert.deepEqual([again.status, again.body.id, again.body.opened], [200, folder, false]);
  const log = await (await fetch(`${server.base}/wiki/${folder}/index.html?format=html`)).text();
  assert.match(log, new RegExp(`"conversation": ?"${solo}"`));

  const as = { "x-pi-conversation": job };
  const page = `${folder}/notes.html`;
  const put = await fetch(`${server.base}/wiki/${page}`, {
    method: "PUT", headers: { ...as, "content-type": "text/markdown" },
    body: "---\ntitle: \"Wiki route notes\"\nkind: \"note\"\n---\n\n# Wiki route notes\n\nThe chat server wrote this page through its wiki routes.\n\n```mermaid\nflowchart TD\n  a --> b\n```\n",
  });
  const written = await put.json() as { version: number; author: string };
  assert.equal(put.status, 201, JSON.stringify(written));
  assert.equal(written.author, `vent (${job})`);
  const stored = await (await fetch(`${server.base}/wiki/${page}?format=html`)).text();
  assert.match(stored, /^<!--wiki \{"title":"Wiki route notes","kind":"note"\} -->\n<h1>Wiki route notes<\/h1>/);
  assert.match(stored, /<pre class="mermaid">flowchart TD\n  a --&gt; b\n<\/pre>/, "a ```mermaid fence is stored as the pre.mermaid that the prose lint's visuals rule counts");

  const create = await fetch(`${server.base}/wiki/${page}`, { method: "POST", headers: as, body: "<h1>Again</h1>" });
  assert.equal(create.status, 409);

  const patched = await fetch(`${server.base}/wiki/${page}`, {
    method: "PATCH", headers: { ...as, "content-type": "application/json" },
    body: JSON.stringify({ edits: [{ old_string: "wrote this page", new_string: "wrote and then edited this page" }], baseVersion: written.version }),
  });
  assert.equal(patched.status, 200, await patched.clone().text());
  assert.match(await (await fetch(`${server.base}/wiki/${page}?format=md`)).text(), /wrote and then edited this page/);

  const anonymous = await fetch(`${server.base}/wiki/${folder}/anonymous.html`, { method: "PUT", body: "<h1>Anonymous</h1>\n<p>Nobody named a conversation for this page.</p>" });
  const unknown = await anonymous.json() as { author: string; warning: string };
  assert.equal(anonymous.status, 201, JSON.stringify(unknown));
  assert.equal(unknown.author, "unknown");
  assert.match(unknown.warning, /x-pi-conversation/);

  const event = await server.send("POST", `/api/c/${solo}/workspace/events`, { summary: "Wrote two pages through /wiki." });
  assert.equal(event.status, 201, JSON.stringify(event.body));
  const closed = await server.send("POST", `/api/c/${solo}/workspace/close`, { outcome: "The /wiki routes read and write.", no_durable_knowledge: true });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));

  const frozen = await fetch(`${server.base}/wiki/${page}`, { method: "PUT", headers: as, body: "<h1>Late</h1>" });
  const refused = await frozen.json() as { error: string };
  assert.equal(frozen.status, 403);
  assert.match(refused.error, /closed/);
});

test("a test agent writes only under its own agents/<slug>/ folder, so no curated page outlives its archive", { skip }, async () => {
  // Blind test agents wrote 15 curated pages under projects/symphony-orchestration/ from 11-21 to 11-25 (knowledge manager d2, 11-28).
  const made = await server.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "wiki test agent walk", test: true });
  const slug = server.app.agents.store.agents.agents.find(record => record.id === made.body.id)!.slug;
  const as = { "x-pi-conversation": made.body.thread, "content-type": "application/json" };
  const miss = JSON.stringify({ edits: [{ old_string: "no such text in this page", new_string: "x" }] });
  const curated = await fetch(`${server.base}/wiki/${HUB}`, { method: "PATCH", headers: as, body: miss });
  assert.equal(curated.status, 403, await curated.clone().text());
  const refusal = (await curated.json() as { error: string }).error;
  assert.equal(refusal, `This agent may not write ${HUB}; its pages go under agents/${slug}/.`);
  // On 12-02 the old 403, "<slug> is a test agent, so ...", told a blind run's job what it was, and its report said so.
  assert.doesNotMatch(refusal.replace(slug, "<slug>"), /test|blind|fixture/i, "the refusal does not name the run as a test");
  const engineWrite = await fetch(`${server.base}/wiki/api/agent/supersede`, { method: "POST", headers: as, body: JSON.stringify({ path: HUB, by: HUB }) });
  assert.equal(engineWrite.status, 403);
  assert.doesNotMatch(((await engineWrite.json()) as { error: string }).error.replace(slug, "<slug>"), /test|blind|fixture/i);
  // Seven blind test agents opened a folder in sessions/ this way from 11-25 to 11-27, when their own job folder answered 403, and a
  // search for "symphony test coverage" listed their pages until 11-29.
  const session = await fetch(`${server.base}/wiki/api/agent/sessions`, { method: "POST", headers: as, body: JSON.stringify({ slug: "symphony-test-coverage", goal: "Measure test coverage", agent: slug }) });
  assert.equal(session.status, 403, await session.clone().text());
  const sessions = join(wiki.contentRoot, "sessions");
  const folders = existsSync(sessions) ? readdirSync(sessions, { recursive: true }).map(String) : [];
  assert.deepEqual(folders.filter(name => name.endsWith("symphony-test-coverage")), [], "no session folder of its is in the content root");
  const notebook = await server.send<{ path: string }>("POST", `/api/c/${made.body.thread}/workspace`, {});
  assert.equal(notebook.body.path, `agents/${slug}/work/`, "its own workspace is under its folder");
  const own = await fetch(`${server.base}/wiki/agents/${slug}/no-page.html`, { method: "PATCH", headers: as, body: miss });
  assert.notEqual(own.status, 403, "a write in its own folder reaches the engine, which finds no page there");
  const folder = notebook.body.path.replace(/\/$/, "");
  {
    const logged = await fetch(`${server.base}/wiki/api/agent/sessions/${folder}/log`, { method: "POST", headers: as, body: JSON.stringify({ summary: "A log line in its own folder." }) });
    assert.notEqual(logged.status, 403, "wiki.log on a session of its own folder reaches the engine");
  }
});

test("a test agent's wiki reads find only its own folder and the curated pages, and a real agent's find no test agent's page", { skip }, async () => {
  // On 12-02 a blind run's job ran wiki.search("symphony"), got the folders of two other live runs of its ask and read one's answer page.
  const made = await Promise.all(["wiki reach one", "wiki reach two"].map(name => server.send<{ id: string; thread: string }>("POST", "/api/agents", { name, test: true })));
  const slugs = made.map(m => server.app.agents.store.agents.agents.find(record => record.id === m.body.id)!.slug);
  const words = ["quokkaplume", "marmotlantern"];
  const pages = slugs.map(slug => `agents/${slug}/answer.html`);
  for (const [i, m] of made.entries()) {
    const put = await fetch(`${server.base}/wiki/${pages[i]}`, { method: "PUT", headers: { "x-pi-conversation": m.body.thread }, body: `<h1>Answer ${words[i]}</h1>\n<p>The ${words[i]} answer.</p>` });
    assert.equal(put.status, 201, await put.clone().text());
  }
  const realAgent = { "x-pi-conversation": job };
  const paths = async (headers: Record<string, string>, route: string): Promise<string> => JSON.stringify(await (await fetch(`${server.base}/wiki/api/agent/${route}`, { headers })).json());
  const one = { "x-pi-conversation": made[0]!.body.thread };
  await until(() => paths(one, `search?q=${words[0]}&includeSessions=true`), got => got.includes(pages[0]!));
  // The engine has indexed both pages, as the owner's own read shows.
  await until(() => paths({ "sec-fetch-site": "same-origin" }, `search?q=${words[1]}&includeSessions=true`), got => got.includes(pages[1]!));
  for (const route of [`search?q=${words[1]}&includeSessions=true`, `grep?pattern=${words[1]}`, "find?glob=agents/**&includeSessions=true", "recent?limit=200&includeSessions=true", "tree?path=agents&depth=2", "graph", `context-pack?q=${words[1]}`]) {
    assert.ok(!(await paths(one, route)).includes(slugs[1]!), `a test agent's ${route.split("?")[0]} shows another test agent's folder`);
    const real = await paths(realAgent, route);
    assert.ok(!real.includes(slugs[0]!) && !real.includes(slugs[1]!), `a real agent's ${route.split("?")[0]} shows a test agent's folder`);
  }
  for (const read of [`${pages[1]}?format=md`, pages[1], `api/agent/page?path=${pages[1]}`, `raw/${pages[1]}`, `api/agent/history?path=${pages[1]}`]) {
    const got = await fetch(`${server.base}/wiki/${read}`, { headers: one });
    assert.equal(got.status, 404, `a test agent reads another test agent's page at /wiki/${read}`);
    assert.doesNotMatch(await got.text(), /test|blind|fixture/i);
  }
  assert.equal((await fetch(`${server.base}/wiki/${pages[0]}?format=md`, { headers: one })).status, 200, "a test agent reads its own page");
  assert.equal((await fetch(`${server.base}/wiki/${HUB}?format=md`, { headers: one })).status, 200, "a test agent reads a curated page");
  assert.equal((await fetch(`${server.base}/wiki/${pages[1]}?format=md`, { headers: realAgent })).status, 200, "a real agent reads a test agent's page it names");
});

test("GET /api/pages lists a real agent's page and leaves out a test agent's, with and without words", { skip }, async () => {
  const walk = await server.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "wiki pages walk", test: true });
  const real = await server.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "wiki pages keeper" });
  const paths: string[] = [];
  for (const made of [walk, real]) {
    const slug = server.app.agents.store.agents.agents.find(record => record.id === made.body.id)!.slug;
    paths.push(`agents/${slug}/zebra-count.html`);
    const put = await fetch(`${server.base}/wiki/${paths.at(-1)}`, { method: "PUT", headers: { "x-pi-conversation": made.body.thread }, body: "<h1>Zebra count</h1>\n<p>One page per agent.</p>" });
    assert.equal(put.status, 201, await put.clone().text());
  }
  const [hiddenPage, shownPage] = paths;
  for (const query of ["", "?q=zebra+count"]) {
    const listed = await until(async () => (await server.get<WikiPages>(`/api/pages${query}`)).pages.map(p => p.path), got => got.includes(shownPage!));
    assert.ok(!listed.includes(hiddenPage!), `GET /api/pages${query} lists ${hiddenPage}`);
  }
});
