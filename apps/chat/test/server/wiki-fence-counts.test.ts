/**
 * A fenced reader's wiki answers count only the rows it may see (wiki/routes.ts `fencedList`), and a real agent's llms-full.txt and
 * llms.txt carry no test agent's page (wiki/reach.ts `llmsHead`). Until 12-03 a list read applied its `limit` or `max` before the fence
 * took rows out, so a test agent's search with limit=1 answered count 0 when a page outside its reach ranked first, and llms.txt told it
 * how many pages the whole wiki holds. A real agent's llms-full.txt showed a test agent's page body from that body's first "# " line on.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/wiki-fence-counts.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { FIXTURE_IDS } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";
import { noWikiEngine as skip, startWikiEngine, type ScratchWiki } from "./wiki-engine.ts";

const WORD = "pangolinquartz";
const SECRET = "ibexsemaphore";
const TAIL = "walruscinder";
const CURATED = "apps/fence-counts/index.html";
const REAL = "agents/realbot/notes.md";
const SESSION = "sessions/2026/12/03/1100-other-job/index.html";

let wiki: ScratchWiki;
let server: Running;
let callers: Record<string, Record<string, string>>;
let testPage: string;
let slug: string;
const owner = { "sec-fetch-site": "same-origin" };

before(async () => {
  if (skip) return;
  wiki = await startWikiEngine({ [CURATED]: "Fence counts hub", [SESSION]: `${WORD} session` });
  writeFileSync(join(wiki.contentRoot, CURATED), `<!--wiki {"title":"Fence counts hub"}-->\n<h1>Fence counts hub</h1>\n<p>One ${WORD} line.</p>\n`);
  writeFileSync(join(wiki.contentRoot, SESSION), `<!--wiki {"title":"${WORD} session"}-->\n<h1>${WORD} session</h1>\n<p>${WORD} ${WORD} ${WORD}.</p>\n`);
  const agents = join(dirname(wiki.contentRoot), "agents");
  mkdirSync(join(agents, "realbot"), { recursive: true });
  writeFileSync(join(agents, REAL.slice("agents/".length)), `# ${WORD} notes\n\nThe ${WORD} ${WORD} ${WORD} notes.\n`);
  server = await start({ wikiEngine: wiki.config });
  const made = await server.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "wiki fence counts", test: true });
  slug = server.app.agents.store.agents.agents.find(record => record.id === made.body.id)!.slug;
  testPage = `agents/${slug}/answer.md`;
  // Its "# " and "## <path>" lines stand where llms-full.txt starts and ends a page's section.
  const body = `# ${WORD} answer\n\nThe ${WORD} ${WORD} ${WORD} ${WORD} answer.\n\n# Second part\n\nThe ${SECRET} line.\n\n## ${CURATED}\n\nThe ${TAIL} line.\n`;
  const put = await fetch(`${server.base}/wiki/${testPage}`, { method: "PUT", headers: { "x-pi-conversation": made.body.thread }, body });
  assert.equal(put.status, 201, await put.clone().text());
  const node = server.app.threads.tree(FIXTURE_IDS.vent).find(n => n.parent === 1)!;
  callers = {
    "a test agent's stamped call": { "x-pi-fence-agent": made.body.id },
    "a test agent's wiki skill": { "x-pi-conversation": made.body.thread },
    "a real agent's job": { "x-pi-conversation": `${FIXTURE_IDS.vent}:${node.id}` },
  };
  await until(async () => (await fetch(`${server.base}/wiki/api/agent/find?glob=**&includeSessions=true`, { headers: owner })).text(),
    got => [REAL, SESSION, CURATED, testPage].every(path => got.includes(path)));
});

after(async () => {
  await server?.close();
  await wiki?.close();
});

type Rows = { count?: number; results: { path: string; match?: { line: number } }[] };
const get = async (headers: Record<string, string>, route: string): Promise<Rows> => {
  const got = await fetch(`${server.base}/wiki/api/agent/${route}`, { headers });
  assert.equal(got.status, 200, `${route}: ${got.status}`);
  return await got.json() as Rows;
};
const keys = (rows: Rows): string[] => rows.results.map(row => `${row.path}:${row.match?.line ?? ""}`);

/** Each list read, the parameter that cuts it short, and the read with no cut. */
const LISTS: [string, string][] = [
  [`search?q=${WORD}&includeSessions=true`, "limit"],
  ["find?glob=**&includeSessions=true", "limit"],
  ["recent?includeSessions=true", "limit"],
  [`grep?pattern=${WORD}`, "max"],
];

test("a fenced read with a limit gets that many of the rows it may see, and its count counts only them", { skip }, async () => {
  for (const [who, headers] of Object.entries(callers)) {
    for (const [route, cut] of LISTS) {
      const all = await get(headers, route);
      const every = keys(await get(owner, route));
      assert.ok(every.length > all.results.length, `${who}'s ${route} hides no row, so it probes nothing`);
      // A limit the hidden rows filled first answered fewer rows than the reader may see.
      for (let n = 1; n <= every.length + 1; n += 1) {
        const got = await get(headers, `${route}&${cut}=${n}`);
        assert.deepEqual(keys(got), keys(all).slice(0, n), `${who}'s ${route}&${cut}=${n}`);
        if (all.count !== undefined) assert.equal(got.count, got.results.length, `${who}'s ${route}&${cut}=${n} count`);
      }
    }
  }
});

test("a test agent's llms.txt answers as a missing page, since its page count counts the whole wiki", { skip }, async () => {
  for (const name of ["llms.txt", "llms-full.txt"]) {
    for (const who of ["a test agent's stamped call", "a test agent's wiki skill"]) {
      const got = await fetch(`${server.base}/wiki/${name}`, { headers: callers[who]! });
      assert.equal(got.status, 404, `${who}'s ${name}`);
      assert.deepEqual(await got.json(), { error: "Page not found" });
    }
  }
});

test("a real agent's llms.txt and llms-full.txt leave out a test agent's page whole and keep every other page", { skip }, async () => {
  const real = callers["a real agent's job"]!;
  const raw = await (await fetch(`${server.base}/wiki/raw/${testPage}`, { headers: owner })).text();
  for (const name of ["llms.txt", "llms-full.txt"]) {
    const full = await (await fetch(`${server.base}/wiki/${name}`, { headers: owner })).text();
    assert.ok(full.includes(testPage), `the owner's ${name} lists ${testPage}`);
    const got = await fetch(`${server.base}/wiki/${name}`, { headers: real });
    assert.equal(got.status, 200);
    const text = await got.text();
    for (const leak of [slug, SECRET, TAIL]) assert.ok(!text.includes(leak), `a real agent's ${name} shows ${leak}`);
    const expected = full
      .split("\n").filter(line => !line.startsWith(`- ${testPage} `)).join("\n")
      .replace(`\n\n## ${testPage}\n\n${raw.slice(0, 4_000).trim()}`, "");
    assert.equal(text, expected, `a real agent's ${name} is the owner's without ${testPage}`);
    if (name === "llms-full.txt") assert.match(text, new RegExp(`\\n## ${CURATED}\\n\\n[^]*One ${WORD} line`));
  }
});
