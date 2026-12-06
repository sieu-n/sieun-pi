/**
 * An agent's Area review hands it the core wiki pages it wrote that agent factory's d13 marks as leftovers (scripts/duties/wiki-leftovers.ts),
 * by the owner's c283 (#dev-api-portal p101, mx9cf0s5): "make sure each agent has a duty setup to tidy up (“dreaming”) their relevant wiki
 * files". An agent with such a page reads it in its next review, and an agent with none reads nothing extra. Agent factory's d7 counts an
 * agent whose review left such a page in place a review later among the agents not keeping their duties (agent-boards.ts).
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { runAreaReview } from "../../scripts/duties/area-review.ts";
import { jobDefaultModel } from "../../scripts/duties/job-models.ts";
import { agentPattern } from "../../scripts/duties/agent-boards.ts";
import { fileOnDisk, factsOpen, firstWriter, type LeftoverFile, leftoverReview, readLeftoverParts, leftoversKept, livePaths, movedOutReview, MOVES_SINCE, readLeftoverFiles, readLeftovers, type LeftoverRow } from "../../scripts/duties/wiki-leftovers.ts";
import { parseRed } from "../../web/src/lib/api/shared/duty.ts";
import { SAME_BYTES } from "../../scripts/duties/wiki-leftovers.ts";

const NOW = Date.parse("2026-12-05T06:50:00Z");
const dir = mkdtempSync(join(tmpdir(), "area-review-wiki-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const db = new DatabaseSync(join(dir, "chat.sqlite"));
db.exec("CREATE TABLE agents_agents (id TEXT PRIMARY KEY, body TEXT); CREATE TABLE posts (room TEXT, ord INTEGER, body TEXT)");
for (const slug of ["api-portal", "vent"]) {
  db.prepare("INSERT INTO agents_agents VALUES (?, ?)").run(`ag_${slug}`, JSON.stringify({ id: `ag_${slug}`, slug, name: slug, room: `dm_${slug}` }));
  mkdirSync(join(dir, "agents", slug), { recursive: true });
}
db.close();

const rows: LeftoverRow[] = [
  { path: "apps/api-portal/api-landing-survey.html", writer: "api-portal", why: "a survey of five API sites for one design ask", move_to: null },
  { path: "apps/api-portal/architecture-questions.html", writer: "api-portal", why: "answers to one question", move_to: { where: "fold into", path: "apps/api-portal/architecture.html" } },
  { path: "apps/api-portal/moved-yesterday.html", writer: "api-portal", why: "a study" },
  { path: "domains/devops/someone-elses.html", writer: "devops-guy", why: "a report" },
  { path: "apps/api-portal/old-session-report.html", writer: "agent", mover: "api-portal", why: "a job report" },
  { path: "apps/api-portal/nobodys.html", writer: "prime", mover: "unassigned", why: "a study" },
  { path: "apps/api-portal/assets/ranking.txt", writer: "unknown", mover: "api-portal", why: "a printout", move_to: { where: "archive", path: "archive/apps/api-portal/assets/ranking.txt" } },
  { path: "apps/api-portal/reliability.html", writer: "api-portal", why: "an answer", move_to: { where: "writer folder", path: "agents/api-portal/notes/reliability.html" } },
];
// The wiki lists the first two pages; the third left the core wiki and its old path is a redirect.
const live = new Set(["apps/api-portal/api-landing-survey.html", "apps/api-portal/architecture-questions.html", "apps/api-portal/architecture.html",
  "apps/api-portal/old-session-report.html", "apps/api-portal/nobodys.html", "apps/api-portal/assets/ranking.txt", "apps/api-portal/reliability.html"]);

type Source = { rows: () => LeftoverRow[]; live: () => Promise<Set<string> | undefined>; files?: () => LeftoverFile[]; fileStands?: (path: string) => boolean;
  moved?: (server: string, rows: readonly LeftoverRow[], handedNow?: ReadonlySet<string>) => ReturnType<typeof movedOutReview> };
const review = (agent: string, source: Source = { rows: () => rows, live: async () => live }) => runAreaReview({
  agent, db: join(dir, "chat.sqlite"), agentsDir: join(dir, "agents"), ledger: join(dir, "none.json"), now: NOW, ownChecks: {},
  agentModel: async () => jobDefaultModel(), jobStarts: async () => ({ jobs: [] }), leftovers: source,
});

test("an agent with leftover pages reads them in its next review: a red item in its brief, one item per page and the tidy's steps", async () => {
  const out = await review("ag_api-portal");
  assert.equal(out.metrics.wiki_leftovers, 5, "its own pages and the ones old sessions wrote in its folder; the unassigned row is d13's");
  const pages = out.flagged.filter(flag => flag.kind === "wiki_leftover").map(flag => flag.excerpt);
  assert.equal(pages.length, 5);
  assert.match(pages[3]!, /\(unknown wrote it in a folder you own\)\. Move it to archive\/apps\/api-portal\/assets\/ranking\.txt\. /, "a data file takes the same move call as a page");
  assert.match(pages[3]!, / You did not write it, so find the rule for apps\/api-portal\/assets\/, a folder you own, in your brief, memory or skill that let it land there, or add one, and fix it; say in your report when no line of yours could stop it\.$/);
  assert.match(pages[4]!, /\(you wrote it\)\. Move it to agents\/api-portal\/notes\/reliability\.html\. Then find the line /, "a writer folder is no fold");
  assert.match(pages[0]!, /^apps\/api-portal\/api-landing-survey\.html: a survey .* \(you wrote it\)\. Move it to agents\/api-portal\/notes\/api-landing-survey\.html\. Then find the line in your brief, memory or skill that made you write it in the core wiki and fix it, so your next job keeps such text in your own folder agents\/api-portal\/\.$/);
  assert.match(pages[2]!, /^apps\/api-portal\/old-session-report\.html: a job report \(agent wrote it in a folder you own\)\. Move it to /);
  assert.match(pages[1]!, /Fold what is still true into apps\/api-portal\/architecture\.html, then move it to agents\/api-portal\/notes\/architecture-questions\.html\./);
  assert.match(out.flagged.find(flag => flag.kind === "area_review")!.excerpt, /Tidy your core wiki pages: .*POST \/wiki\/api\/agent\/move .*fix it, so your next job/);
  // The red item is what reaches the duty job's brief (duty-run.ts `dutyBrief` over `parseRed`).
  const red = parseRed(out)!;
  assert.equal(red.rows.length, 1);
  assert.equal(red.rows[0]!.kind, "wiki_tidy");
  assert.match(red.rows[0]!.excerpt, /^5 core wiki pages you wrote or own are leftovers/);
  assert.equal(out.lights.length, 1, "the leftovers move no light (c133)");
});

test("an agent with no leftover reads nothing extra, and the wiki is not asked", async () => {
  let asked = 0;
  const out = await review("ag_vent", { rows: () => rows, live: async () => { asked += 1; return live; } });
  assert.equal(asked, 0);
  assert.ok(!("wiki_leftovers" in out.metrics));
  assert.ok(!out.flagged.some(flag => /^wiki_/.test(flag.kind)));
  assert.doesNotMatch(out.flagged.find(flag => flag.kind === "area_review")!.excerpt, /Tidy your core wiki/);
});

test("pages the agent moved all away read 0 with no item; a wiki that does not answer counts every row; a broken file names its error", async () => {
  const moved = await review("ag_api-portal", { rows: () => rows, live: async () => new Set() });
  assert.equal(moved.metrics.wiki_leftovers, 0);
  assert.ok(!moved.flagged.some(flag => /^wiki_/.test(flag.kind)));
  const down = await review("ag_api-portal", { rows: () => rows, live: async () => undefined });
  assert.equal(down.metrics.wiki_leftovers, 6);
  assert.match(parseRed(down)!.rows[0]!.excerpt, /the wiki did not answer/);
  const broken = await review("ag_api-portal", { rows: () => { throw new SyntaxError("Unexpected token"); }, live: async () => live });
  assert.ok(!("wiki_leftovers" in broken.metrics));
  assert.match(broken.flagged.find(flag => flag.kind === "source_error")!.excerpt, /wiki leftover rows did not read: SyntaxError/);
});

test("leftover files go to their mover as one item per folder inside the red tidy item, and a file already moved off disk drops out", async () => {
  const files: LeftoverFile[] = [{ path: "apps/api-portal/assets/landing-study/a.png", mover: "api-portal", bytes: 300_000, move_to: { where: "writer folder", path: "agents/api-portal/notes/assets/landing-study/a.png" } },
    { path: "apps/api-portal/assets/landing-study/b.png", mover: "api-portal", bytes: 200_000, move_to: { where: "writer folder", path: "agents/api-portal/notes/assets/landing-study/b.png" } },
    { path: "apps/api-portal/assets/landing-study/gone.png", mover: "api-portal", bytes: 1 }, { path: "domains/devops/x.png", mover: "devops-guy", bytes: 1 }];
  const stands = (path: string) => !path.endsWith("gone.png");
  const out = await review("ag_vent", { rows: () => [], live: async () => live, fileStands: stands, files: () => files.map(file => ({ ...file, mover: file.mover === "devops-guy" ? "vent" : file.mover })) });
  assert.equal(out.metrics.wiki_leftover_files, 1);
  assert.ok(!("wiki_leftovers" in out.metrics));
  assert.match(out.flagged.find(flag => flag.kind === "wiki_leftover_files")!.excerpt, /^domains\/devops\/: 1 file no current page names \(0 MB\), such as x\.png\. Move each to agents\/vent\/notes\/ under the same name with POST \/wiki\/api\/agent\/move/);
  assert.match(parseRed(out)!.rows[0]!.excerpt, /^1 core wiki file you wrote or own is a leftover by agent factory's audit: .*the wiki_leftover_files items name them\.$/);
  assert.match(out.flagged.find(flag => flag.kind === "area_review")!.excerpt, /Move each file a wiki_leftover_files item names to its move_to with the same call/);
  const both = await review("ag_api-portal", { rows: () => rows, live: async () => live, files: () => files, fileStands: stands });
  assert.deepEqual([both.metrics.wiki_leftovers, both.metrics.wiki_leftover_files], [5, 2]);
  assert.match(both.flagged.find(flag => flag.kind === "wiki_leftover_files")!.excerpt, /^apps\/api-portal\/assets\/landing-study\/: 2 files no current page names \(0\.5 MB\), such as a\.png\. Move each to agents\/api-portal\/notes\/assets\/landing-study\//);
  assert.match(parseRed(both)!.rows[0]!.excerpt, /^5 core wiki pages and 2 files you wrote or own are leftovers/);
  const file = join(dir, "with-files.json");
  writeFileSync(file, JSON.stringify({ at: "2026-12-05T06:22:00Z", rows: [], files }));
  assert.deepEqual(readLeftoverFiles(file).map(one => one.path), files.map(one => one.path));
  assert.deepEqual(readLeftoverFiles(join(dir, "missing.json")), []);
});

test("the rows file keeps leftover rows only, and the live set drops a move's redirect page", async () => {
  const file = join(dir, "wiki-leftovers.json");
  writeFileSync(file, JSON.stringify({ at: "2026-12-05T06:22:00Z", rows: [...rows, { path: "apps/x.html", writer: "vent", verdict: "current" }] }));
  assert.deepEqual(readLeftovers(file).map(row => row.path), rows.map(row => row.path));
  assert.deepEqual(readLeftovers(join(dir, "missing.json")), []);
  const found = { results: [{ path: "apps/a.html", status: "current", superseded_by: null }, { path: "apps/old.html", superseded_by: "agents/x/notes/old.html" },
    { path: "apps/b.html", status: "superseded", superseded_by: "apps/a.html" }] };
  const get = (async (url: string) => new Response(JSON.stringify(String(url).includes("apps%2F") ? found : { results: [] }))) as unknown as typeof fetch;
  assert.deepEqual([...(await livePaths("http://127.0.0.1:1", get))!.keys()].sort(), ["apps/a.html", "apps/b.html"]);
  assert.equal(await livePaths("http://127.0.0.1:1", (async () => new Response("", { status: 502 })) as unknown as typeof fetch), undefined);
});

test("d7 counts an agent whose review left a leftover in place a review later, and not one that moved it or got it today", () => {
  const H = 3_600_000;
  const outputs: Record<string, unknown> = {
    old: { flagged: [{ kind: "wiki_leftover", sig: "ag_api-portal:leftover:apps/api-portal/a.html" }, { kind: "wiki_leftover", sig: "ag_api-portal:leftover:apps/api-portal/b.html" }] },
    today: { flagged: [{ kind: "wiki_leftover", sig: "ag_api-portal:leftover:apps/api-portal/a.html" }, { kind: "wiki_leftover", sig: "ag_api-portal:leftover:apps/api-portal/c.html" }] },
  };
  const read = (file: string) => outputs[file];
  assert.deepEqual(leftoversKept([{ at: NOW, detail: "today" }, { at: NOW - 24 * H, detail: "old" }], read), ["apps/api-portal/a.html"]);
  assert.deepEqual(leftoversKept([{ at: NOW, detail: "today" }, { at: NOW - 2 * H, detail: "old" }], read), [], "a run 2 h earlier is the same review cycle");
  assert.deepEqual(leftoversKept([{ at: NOW, detail: "today" }, { at: NOW - 24 * H, detail: "gone" }], read), []);
  assert.deepEqual(leftoversKept([], read), []);

  const agent = (id: string, wikiKept: string[]) => ({
    agent: { id, name: id }, brief: "a brief", wikiKept,
    duties: [{ duty: { id: "d1", name: "Area review", text: "", schedule: { kind: "daily", at: "06:50" }, status: "active", createdAt: NOW - 9 * 24 * H, updatedAt: NOW - 9 * 24 * H, runCount: 9, lastRunAt: NOW - H },
      nextAt: NOW + 23 * H, running: false, runs: [{ at: NOW - H, trigger: "schedule", ms: 1, lights: [] }] }],
  });
  const reading = agentPattern([agent("ag_api-portal", ["apps/api-portal/a.html"]), agent("ag_vent", [])] as never, [], NOW);
  const items = reading.flagged.filter(flag => flag.kind === "wiki_untidied");
  assert.equal(items.length, 1);
  assert.match(items[0]!.excerpt, /^ag_api-portal: its Area review left 1 core wiki leftover in place .*apps\/api-portal\/a\.html; read its review job/);
  assert.equal(reading.counts.wiki_untidied, 1);
  assert.equal(reading.counts.agents_off_pattern, 1, "it counts inside the light agents not keeping their duties");
});

test("a leftover with facts to keep says to put them on their page first, and stays open after a move until each fact is found by a reader or dropped with a reason (c283, 12-06)", () => {
  const told = "2026-12-05T06:00:00Z";
  const row: LeftoverRow = { path: "domains/devops/komodo/docker-map.html", writer: "devops-guy", why: "answers one question", told_at: told,
    move_to: { where: "writer folder", path: "agents/devops-guy/notes/docker-map.html" },
    keep_facts: { facts: ["crawler-v3 runs on us-metal01", "meilisearch runs on us-metal02"], page: "domains/devops/komodo/containers.html" } };
  const agent = { id: "ag_devops-guy", slug: "devops-guy" };
  const before = Date.parse(told) - 3_600_000, after = Date.parse(told) + 3_600_000;
  const standing = leftoverReview(agent, [row], new Map([[row.path, before]]));
  assert.equal(standing.metrics.wiki_leftovers, 1);
  const item = standing.flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt;
  assert.match(item, /Put on domains\/devops\/komodo\/containers\.html first each of these facts that a reader of that page would miss, starting the page when it does not exist, and drop the rest with one line why in your report: crawler-v3 runs on us-metal01; meilisearch runs on us-metal02\. Then move the rest to agents\/devops-guy\/notes\/docker-map\.html\. Then find the line /);
  assert.match(standing.tidyLines, /When an item names facts to keep, put on the page it names each fact a reader of that page would miss, drop the rest with one line why, then move the rest of the page; the item stays on your list until agent factory's audit reads each placed fact on that page, so your edit alone closes nothing, and your report names each fact you drop with one line why\./);
  const moved = leftoverReview(agent, [row], new Map([["domains/devops/komodo/containers.html", before]]));
  assert.equal(moved.metrics.wiki_leftovers, 1, "moved whole, its facts still wait: the page named for them has not changed since the row was told");
  assert.match(moved.flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt, /already left the core wiki\. Then find the line in your brief, memory or skill that made you write it in the core wiki and fix it/);
  const target = "domains/devops/komodo/containers.html";
  const changed = (by: string, at: number) => Object.assign(new Map([[target, at]]), { edits: new Map([[target, [{ at, by }]]]) });
  // On 12-06 wiki-dream stamps closed devops guy's schema-history and example-brand rows, with their facts on no core page.
  const stamped = leftoverReview(agent, [row], changed("prime", after));
  assert.equal(stamped.metrics.wiki_leftovers, 1, "another author's change to the page named for the facts closes nothing");
  assert.match(stamped.flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt,
    /^domains\/devops\/komodo\/docker-map\.html: answers one question \(you wrote it\)\. domains\/devops\/komodo\/containers\.html changed after agent factory's audit read it, so read it first and skip each fact below that already stands there\. Put on /);
  assert.equal(stamped.metrics.wiki_items_changed_since_read, 1);
  assert.equal(leftoverReview(agent, [row], changed("devops-guy", before)).metrics.wiki_leftovers, 1, "the mover's change before the row was told is no answer");
  // On 12-06 Crawler guy's cut of a part of identity-quota.html closed its target-10k row with the fact on no page (parent's ruling, 12-06).
  assert.equal(leftoverReview(agent, [row], changed("devops-guy", after)).metrics.wiki_leftovers, 1, "the mover's own change after the row was told closes nothing");
  const [f1, f2] = row.keep_facts!.facts as [string, string];
  const half = { ...row, facts_answers: [{ fact: f1, answer: "found" as const, page: target, at: "t" }] };
  assert.equal(factsOpen(half), true);
  assert.match(leftoverReview(agent, [half], changed("prime", before)).flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt,
    /drop the rest with one line why in your report: meilisearch runs on us-metal02\. The page already left/, "a fact a reader found leaves the item");
  const done = { ...half, facts_answers: [...half.facts_answers, { fact: f2, answer: "dropped" as const, why: "meilisearch left us-metal02 on 12-05", by: "devops-guy", at: "x" }] };
  assert.equal(factsOpen(done), false, "every fact found or dropped with a reason closes the row");
  assert.equal(leftoverReview(agent, [done], changed("prime", before)).metrics.wiki_leftovers, 0);
  assert.equal(factsOpen({ ...done, facts_answers: [half.facts_answers[0]!, { fact: f2, answer: "dropped" as const, why: " ", by: "devops-guy", at: "x" }] }), true, "a drop with no reason is no answer");
  assert.equal(factsOpen({ ...row, keep_facts: null }), false);
  const plain = leftoverReview(agent, [{ ...row, keep_facts: null }], new Map());
  assert.ok(!("wiki_leftovers" in plain.metrics) || plain.metrics.wiki_leftovers === 0, "a moved row with no facts to keep drops off");
});

test("a current page's leftover part reaches its mover's review as its own item, and a move names the agent as author (c283)", () => {
  const file = join(dir, "parts.json");
  writeFileSync(file, JSON.stringify({ rows: [], parts: [{ path: "apps/admin/index.html", leftover_part: "Review of 11-30", mover: "crm-developer-vp", why: "one day's review" },
    { path: "apps/admin/x.html", leftover_part: " ", mover: "crm-developer-vp" }] }));
  const parts = readLeftoverParts(file);
  assert.deepEqual(parts.map(part => part.path), ["apps/admin/index.html"], "a blank part is no part");
  const agent = { id: "ag_crm-developer-vp", slug: "crm-developer-vp" };
  const out = leftoverReview(agent, [], new Map([["apps/admin/index.html", 0]]), [], () => true, parts);
  assert.equal(out.metrics.wiki_leftover_parts, 1);
  assert.match(out.flagged.find(flag => flag.kind === "wiki_tidy")!.excerpt, /^1 core wiki part you wrote or own is a leftover/);
  assert.equal(out.flagged.find(flag => flag.kind === "wiki_leftover_part")!.excerpt,
    'apps/admin/index.html is current, but its part "Review of 11-30" is a leftover (one day\'s review). Cut that part from the page in place, and keep what of it a reader of the page would miss. ' +
    'Cut every other part of the same kind on the page too, such as session-log links, commit rows, and dated or live counts, not only the quoted span. ' +
    "You did not write this page, so find the rule for apps/admin/, a folder you own, in your brief, memory or skill that let such a part land there, or add one, and fix it; say in your report when no line of yours could stop it.");
  assert.match(out.tidyLines, /POST \/wiki\/api\/agent\/move \{path, to, author: "crm-developer-vp"\}/);
  assert.deepEqual(leftoverReview(agent, [], new Map(), [], () => true, parts).flagged, [], "a part whose page left the core wiki is no item");
  assert.deepEqual(leftoverReview({ id: "ag_vent", slug: "vent" }, [], undefined, [], () => true, parts).flagged, [], "another agent's part is no item");
});

test("an index page's notes target takes its folder's name", () => {
  const out = leftoverReview({ id: "ag_crawler-guy", slug: "crawler-guy" }, [{ path: "apps/crawler-v3/replay/evidence/index.html", writer: "agent", mover: "crawler-guy", why: "a study" }],
    new Map([["apps/crawler-v3/replay/evidence/index.html", 0]]));
  assert.match(out.flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt, /Move it to agents\/crawler-guy\/notes\/evidence\.html\. You did not write it/);
});

test("a leftover file whose target holds the same bytes gets its own item that says to delete it, not move it (c283)", () => {
  const files: LeftoverFile[] = [
    { path: "domains/devops/sw-factory/design/assets/a.png", mover: "agent-factory", bytes: 1, move_to: { where: SAME_BYTES, path: "agents/agent-factory/notes/assets/a.png" } },
    { path: "domains/devops/sw-factory/design/assets/b.png", mover: "agent-factory", bytes: 1, move_to: { where: "writer folder", path: "agents/agent-factory/notes/assets/b.png" } },
  ];
  const out = leftoverReview({ id: "ag_agent-factory", slug: "agent-factory" }, [], new Map(), files);
  const items = out.flagged.filter(flag => flag.kind === "wiki_leftover_files").map(flag => flag.excerpt);
  assert.equal(items.length, 2);
  assert.match(items.find(one => /such as a\.png/.test(one))!, /already holds each under the same name with the same bytes, so do not move them: .*DELETE \/wiki\/api\/agent\/page\?path=<path>&author=agent-factory/);
  assert.match(items.find(one => /such as b\.png/.test(one))!, /Move each to agents\/agent-factory\/notes\/assets\/ under the same name/);
  // 12-06, API portal: the delete names its summary and its 409, and the tidy says never to park a file in a notes folder.
  assert.match(items.find(one => /such as a\.png/.test(one))!, /&author=agent-factory&summary=<one line why>, or wiki\.delete\(path, summary\); a 409 lists in `pages` each page that still names it\./);
  assert.match(out.tidyLines, /Remove a file only with DELETE \/wiki\/api\/agent\/page\?path=<path>&author=agent-factory&summary=<one line why>, or wiki\.delete\(path, summary\) in Python, .*never park it in a notes folder\./);
  assert.match(out.tidyLines, /asks for that delete instead of a move, .*point each at the kept copy first and delete again\./);
});

test("every page the agent wrote that moved out since 12-04 gets one cause item until a run asks it, and files others wrote in its folder one per folder (12-06)", async () => {
  // On 12-06 agent factory had no item for railway-breach.html, moved before its last review, and Crawler guy read "You wrote" for 50 files
  // whose writer is unknown, since the first revision read was its own move.
  const H = 3_600_000;
  const last = NOW - 24 * H;
  const move = (path: string, to: string, at: number) => ({ path, ts: new Date(at).toISOString(), summary: `moved to ${to}`, author: "agent" });
  const changes = [
    move("domains/devops/env-and-secrets/railway-breach.html", "agents/api-portal/notes/railway-breach.html", MOVES_SINCE + H),
    move("apps/api-portal/moved-yesterday.html", "agents/api-portal/notes/moved-yesterday.html", last + H),
    move("apps/api-portal/asked.html", "agents/api-portal/notes/asked.html", last + 2 * H),
    move("apps/api-portal/merged-away.html", "agents/knowledge-manager/notes/merged-away.html", last + 3 * H),
    move("apps/api-portal/assets/a.svg", "agents/api-portal/notes/assets/a.svg", last + 4 * H),
    move("apps/api-portal/assets/b.png", "agents/api-portal/notes/assets/b.png", last + 5 * H),
    move("apps/api-portal/vents.html", "agents/vent/notes/vents.html", last + 6 * H),
    move("apps/api-portal/standing.html", "agents/api-portal/notes/standing.html", last + 7 * H),
    move("apps/api-portal/built-proposal.html", "archive/apps/api-portal/built-proposal.html", last + 8 * H),
    { path: "apps/api-portal/architecture.html", ts: new Date(last + 9 * H).toISOString(), summary: "an edit", author: "api-portal" },
  ];
  const history: Record<string, { version: number; author: string; summary?: string }[]> = {
    "domains/devops/env-and-secrets/railway-breach.html": [{ version: 2, author: "agent-factory (core wiki first audit)", summary: "moved to agents/api-portal/notes/railway-breach.html" }, { version: 1, author: "api-portal (72ba1ed2:289333)", summary: "fold three pages" }],
    "apps/api-portal/merged-away.html": [{ version: 2, author: "agent", summary: "moved to agents/knowledge-manager/notes/merged-away.html" }, { version: 1, author: "api-portal (6fad56ba:283916)" }],
    "apps/api-portal/assets/b.png": [{ version: 1, author: "api-portal", summary: "moved to agents/api-portal/notes/assets/b.png" }],
    "apps/api-portal/vents.html": [{ version: 1, author: "vent (230bbdbf:63920)" }],
  };
  const asked: string[] = [];
  const getFor = (feed: { changes: unknown[] }) => (async (url: string) => {
    const at = new URL(String(url));
    if (at.pathname.endsWith("/changes")) {
      asked.push(`changes ${at.searchParams.get("path")} ${at.searchParams.get("since")}`);
      return new Response(JSON.stringify(at.searchParams.get("path") === "apps/" ? feed : { changes: [] }));
    }
    const path = at.searchParams.get("path")!;
    asked.push(`history ${path}`);
    return new Response(JSON.stringify({ revisions: history[path] ?? [{ version: 1, author: "prime" }] }));
  }) as unknown as typeof fetch;
  const outputs: Record<string, unknown> = { yesterday: { flagged: [{ kind: "wiki_moved_cause", sig: "ag_api-portal:moved_cause:apps/api-portal/asked.html" },
    { kind: "wiki_leftover", sig: "ag_api-portal:leftover:apps/api-portal/moved-yesterday.html" }] } };
  const all: LeftoverRow[] = [...rows.map(row => row.path === "apps/api-portal/moved-yesterday.html" ? { ...row, cause_hint: "it was published straight into apps/" } : row),
    { path: "apps/api-portal/asked.html", writer: "api-portal" }, { path: "apps/api-portal/assets/a.svg", writer: "unknown", mover: "api-portal" }];
  const source = { lastRuns: [{ at: last - 24 * H }, { at: last, detail: "yesterday" }], read: (file: string) => outputs[file], get: getFor({ changes }), handedNow: new Set(["apps/api-portal/standing.html"]) };
  const out = await movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, "http://127.0.0.1:1", all, NOW, source);
  assert.deepEqual(out.flagged.map(flag => flag.sig), ["ag_api-portal:moved_cause:domains/devops/env-and-secrets/railway-breach.html", "ag_api-portal:moved_cause:apps/api-portal/moved-yesterday.html",
    "ag_api-portal:moved_cause:apps/api-portal/merged-away.html", "ag_api-portal:moved_folders"]);
  assert.equal(out.metrics.wiki_moved_causes, 4);
  assert.ok(out.flagged.every(flag => flag.kind === "wiki_moved_cause" && flag.color === "red"), "red, so the cause reaches the duty job's brief");
  assert.equal(out.flagged[1]!.excerpt, "You wrote apps/api-portal/moved-yesterday.html in the core wiki, and it moved to agents/api-portal/notes/moved-yesterday.html on 2026-12-04, " +
    "so nothing is left to move. Find the line in your brief, memory or skill that made you write it there and fix it, so your next job puts such a page in your own folder agents/api-portal/. " +
    "Agent factory's audit found: it was published straight into apps/ Agent factory's audit said: a study");
  assert.equal(out.flagged[3]!.excerpt, "2 files in a folder you own, apps/api-portal/assets/, moved to agents/api-portal/ since 2026-12-04, and you did not write them. " +
    "Find the rule for apps/api-portal/assets/ in your brief, memory or skill that let them land there, or add one, and fix it, so the next writer keeps such files in its own folder; " +
    "say in your report when no line of yours could stop it. Written by a session that named no agent.");
  assert.ok(out.flagged.every(flag => !/^You wrote apps\/api-portal\/assets\//.test(flag.excerpt)), "a file whose only revision is its move is no file the agent wrote");
  assert.ok(asked.includes(`changes apps/ ${new Date(MOVES_SINCE).toISOString()}`), "the feed is read from 12-04 on, not from the last review run");
  assert.ok(!asked.includes("history apps/api-portal/assets/a.svg"), "a moved file takes its writer from d13's file row");
  assert.ok(!asked.includes("history apps/api-portal/standing.html"), "a page this run hands as a wiki_leftover is left out");

  // A run that handed these items asked them, so the next review hands none until a new file lands in the folder.
  outputs.today = out;
  const next = { ...source, lastRuns: [...source.lastRuns, { at: NOW, detail: "today" }] };
  assert.deepEqual(await movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, "http://127.0.0.1:1", all, NOW + H, next), { metrics: {}, flagged: [] });
  const later = await movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, "http://127.0.0.1:1", all, NOW + H,
    { ...next, get: getFor({ changes: [...changes, move("apps/api-portal/assets/c.png", "agents/api-portal/notes/assets/c.png", NOW + 0.5 * H)] }) });
  assert.equal(later.flagged.length, 1);
  assert.match(later.flagged[0]!.excerpt, /^A file in a folder you own, apps\/api-portal\/assets\/, moved to agents\/api-portal\/notes\/assets\/c\.png on 2026-12-05, and you did not write it\. /);
  const spread = await movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, "http://127.0.0.1:1", all, NOW, { ...source, get: getFor({ changes: [...changes, move("apps/api-portal/data/d.csv", "agents/api-portal/notes/data/d.csv", NOW - 0.5 * H)] }) });
  assert.match(spread.flagged.at(-1)!.excerpt, /^3 files in 2 folders you own moved to agents\/api-portal\/ since 2026-12-04, and you did not write them\. Find the rule for each folder .* Folders: apps\/api-portal\/assets\/ 2, apps\/api-portal\/data\/ 1\. Written by/);

  // With a full run list, a move before the oldest kept run was asked by a run that fell off.
  asked.length = 0;
  const full = Array.from({ length: 20 }, (_, i) => ({ at: NOW - i * H }));
  await movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, "http://127.0.0.1:1", all, NOW + H, { ...source, lastRuns: full });
  assert.ok(asked.includes(`changes apps/ ${new Date(NOW - 19 * H).toISOString()}`));

  const vent = await movedOutReview({ id: "ag_vent", slug: "vent" }, "http://127.0.0.1:1", all, NOW, source);
  assert.deepEqual(vent.flagged.map(flag => flag.sig), ["ag_vent:moved_cause:apps/api-portal/vents.html"]);
  const none = await movedOutReview({ id: "ag_devops-guy", slug: "devops-guy" }, "http://127.0.0.1:1", all, NOW, source);
  assert.deepEqual([none.metrics, none.flagged], [{}, []], "an agent that wrote none of the moved pages and owns none of their folders reads nothing");
  const down = await movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, "http://127.0.0.1:1", all, NOW, { ...source, get: (async () => new Response("", { status: 502 })) as unknown as typeof fetch });
  assert.ok(!("wiki_moved_causes" in down.metrics));
  assert.match(down.flagged[0]!.excerpt, /changes feed did not answer/);

  let got: { rows: readonly LeftoverRow[]; handedNow?: ReadonlySet<string> } | undefined;
  const wired = await review("ag_api-portal", { rows: () => rows, live: async () => live, files: () => [{ path: "apps/api-portal/assets/a.svg", writer: "unknown", mover: "api-portal" }], fileStands: () => false,
    moved: (at: string, seen: readonly LeftoverRow[], handedNow?: ReadonlySet<string>) => { got = { rows: seen, handedNow }; return movedOutReview({ id: "ag_api-portal", slug: "api-portal" }, at, all, NOW, { ...source, handedNow: new Set([...source.handedNow, ...handedNow ?? []]) }); } });
  assert.equal(got!.rows.find(row => row.path === "apps/api-portal/assets/a.svg")?.writer, "unknown", "the review passes d13's file rows for their writers");
  assert.ok(got!.handedNow!.has("apps/api-portal/api-landing-survey.html"), "and the pages it hands as wiki_leftover items");
  assert.equal(wired.metrics.wiki_moved_causes, 4);
  assert.equal(wired.metrics.wiki_leftovers, 5, "the moved pages do not count in wiki_leftovers");
  assert.equal(wired.lights.length, 1, "it moves no light (c133)");
  assert.deepEqual([parseRed(wired)!.rows.map(row => row.kind), parseRed(wired)!.more], [["wiki_tidy", "wiki_moved_cause", "wiki_moved_cause"], 2]);
});

test("firstWriter skips a move's revision, so a file whose only revision is its move has no writer (12-06)", async () => {
  const get = (revisions: unknown[]) => (async () => new Response(JSON.stringify({ revisions }))) as unknown as typeof fetch;
  assert.equal(await firstWriter("http://127.0.0.1:1", "apps/x.svg", get([{ version: 1, author: "knowledge-manager-make-llm-wiki-info-and", summary: "moved to agents/knowledge-manager-make-llm-wiki-info-and/notes/x.svg" }])), undefined);
  assert.equal(await firstWriter("http://127.0.0.1:1", "apps/x.html", get([{ version: 3, author: "vent (a:1)", summary: "an edit" }, { version: 1, author: "api-portal", summary: "moved from agents/api-portal/x.html" },
    { version: 2, author: "seo (b:2)", summary: "first text" }])), "seo");
});

test("a page or part item ends with the cause step and the audit's cause_hint, for the writer its own line and for an owner its folder rule (12-06)", () => {
  const live = new Map([["domains/devops/sw-factory/design/index.html", 0], ["projects/contact-engine-cascade/index.html", 0], ["apps/crawler-v3/sources.html", 0]]);
  // Knowledge manager's audit page had already left; its facts were all its item asked for.
  const gone = leftoverReview({ id: "ag_km", slug: "km" }, [{ path: "apps/crawler-v3/fallback-audit-c165.html", writer: "km", mover: "km", told_at: null, read_at: null,
    cause_hint: "Knowledge manager's first revision published the audit straight into apps/crawler-v3.", keep_facts: { facts: ["a fact"], page: "apps/crawler-v3/missing.html" } }], live);
  assert.match(gone.flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt,
    /The page already left the core wiki\. Then find the line in your brief, memory or skill that made you write it in the core wiki and fix it, so your next job keeps such text in your own folder agents\/km\/\. Agent factory's audit found: Knowledge manager's first revision published the audit straight into apps\/crawler-v3\.$/);
  // Contact finder's brief line was the cause, and another session wrote the page.
  const owned = leftoverReview({ id: "ag_cf", slug: "cf" }, [{ path: "projects/contact-engine-cascade/index.html", writer: "agent", mover: "cf", cause_hint: "Contact finder's brief says to keep this index current." }], live);
  assert.match(owned.flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt,
    /You did not write it, so find the rule for projects\/contact-engine-cascade\/, a folder you own, in your brief, memory or skill .* Agent factory's audit found: Contact finder's brief says to keep this index current\.$/);
  // Agent factory cut 21 dated parts and kept the memory entries that asked for them.
  const parts = [{ path: "domains/devops/sw-factory/design/index.html", leftover_part: "Numbers measured 11-23", writer: "af", mover: "af", cause_hint: "A memory entry asks for the 11-23 counts." }];
  const part = leftoverReview({ id: "ag_af", slug: "af" }, [], live, [], () => true, parts);
  assert.match(part.flagged.find(flag => flag.kind === "wiki_leftover_part")!.excerpt,
    /not only the quoted span\. Then find the line in your brief, memory or skill that made you write this part on the page and fix it, so your next job keeps such text in your own folder agents\/af\/; when the page's history shows another writer added the part, name it in your report\. Agent factory's audit found: A memory entry asks for the 11-23 counts\.$/);
});

test("a leftover part with facts to keep names them and their page in its item (c283)", () => {
  const parts = [{ path: "experiments/f/index.html", leftover_part: "3 · What changed on 10-29", mover: "crawler-guy",
    keep_facts: { facts: ["a find splits words on spaces", "a quoted phrase matches as one"], page: "apps/crawler-v3/find-text-query.html" } }];
  const out = leftoverReview({ id: "ag_crawler-guy", slug: "crawler-guy" }, [], new Map([["experiments/f/index.html", 0]]), [], () => true, parts);
  assert.match(out.flagged.find(flag => flag.kind === "wiki_leftover_part")!.excerpt,
    /First put on apps\/crawler-v3\/find-text-query\.html each of these facts from it that a reader of that page would miss, starting the page when it does not exist: a find splits words on spaces; a quoted phrase matches as one\. You did not write this page/);
});

test("a part, a fact to keep or a page the mover changed after d13 read it is still handed, with a note to read the page first (12-06)", () => {
  // On 12-06 a skip on any change hid vent's walkthrough part behind a wiki-dream stamp, while 21 parts handed to agent factory were already cut.
  const H = 3_600_000, read = "2026-12-05T21:22:52Z", R = Date.parse(read);
  const agent = { id: "ag_agent-factory", slug: "agent-factory" };
  const parts = [{ path: "domains/a/cut.html", leftover_part: "Dated readings", mover: "agent-factory", read_at: read },
    { path: "domains/a/still.html", leftover_part: "A review of 11-30", mover: "agent-factory", read_at: read }];
  const rows: LeftoverRow[] = [{ path: "domains/a/moved.html", writer: "agent-factory", mover: "agent-factory", read_at: read, told_at: null,
    keep_facts: { facts: ["a fact"], page: "domains/a/target.html" } }];
  const live = new Map([["domains/a/cut.html", R + 0.1 * H], ["domains/a/still.html", R - H], ["domains/a/target.html", R + 0.1 * H]]);
  const out = leftoverReview(agent, rows, live, [], () => true, parts);
  assert.deepEqual(out.flagged.filter(flag => flag.kind.startsWith("wiki_leftover")).map(flag => flag.sig),
    ["ag_agent-factory:leftover:domains/a/moved.html", "ag_agent-factory:leftover_part:domains/a/cut.html", "ag_agent-factory:leftover_part:domains/a/still.html"]);
  assert.deepEqual([out.metrics.wiki_items_changed_since_read, out.metrics.wiki_leftover_parts, out.metrics.wiki_leftovers], [2, 2, 1]);
  const [moved, cut, still] = out.flagged.filter(flag => flag.kind.startsWith("wiki_leftover")).map(flag => flag.excerpt);
  assert.match(cut!, /^domains\/a\/cut\.html is current, but its part "Dated readings" is a leftover\. domains\/a\/cut\.html changed after agent factory's audit read it, so read it first and skip this item when the part is gone\. Cut that part/);
  assert.doesNotMatch(still!, /changed after/);
  assert.match(moved!, /domains\/a\/target\.html changed after agent factory's audit read it, so read it first and skip each fact below that already stands there\./);
  // d13's own job's change of the page after the read closes nothing either: only a reader's "found" or a drop with a reason does (12-06).
  const placed = Object.assign(new Map(live), { edits: new Map([["domains/a/target.html", [{ at: R + 0.1 * H, by: "agent-factory" }]]]) });
  assert.equal(leftoverReview(agent, rows, placed).metrics.wiki_leftovers, 1);
});

test("a page the mover changed after d13 read it is handed with a note to read it first, and its own change before the read closes no facts (12-06)", () => {
  // Search product cut creator-payouts/index.html at 22:15Z on 12-04, after the 19:00Z read, and its review handed a bare move.
  const H = 3_600_000, read = "2026-12-04T19:00:00Z", R = Date.parse(read);
  const agent = { id: "ag_search-product-misc", slug: "search-product-misc" };
  const page = "apps/search/creator-payouts/index.html";
  const edits = (by: string) => Object.assign(new Map([[page, R + 3 * H]]), { edits: new Map([[page, [{ at: R + 3 * H, by }]]]) });
  const row: LeftoverRow = { path: page, writer: "search-product-misc", why: "a study", read_at: read };
  assert.match(leftoverReview(agent, [row], edits("search-product-misc")).flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt,
    /\(you wrote it\)\. You changed apps\/search\/creator-payouts\/index\.html after agent factory's audit read it, so read it first and skip this item when it holds no leftover any more\. Move it to /);
  assert.doesNotMatch(leftoverReview(agent, [row], edits("prime")).flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt, /changed/, "a stamp by another author leaves a whole page as read");
  // Its edit of design-system.html at 22:16Z came before d13's read at 01:10Z, which found the 4 facts still missing.
  const slop: LeftoverRow = { path: "apps/search/design-system-slop-audit.html", writer: "search-product-misc", told_at: "2026-12-04T22:12:28Z", read_at: "2026-12-05T01:10:46Z",
    keep_facts: { facts: ["f1", "f2", "f3", "f4"], page: "apps/search/design-system.html" } };
  const before = Date.parse("2026-12-04T22:16:16Z");
  const target = Object.assign(new Map([["apps/search/design-system.html", before]]), { edits: new Map([["apps/search/design-system.html", [{ at: before, by: "search-product-misc" }]]]) });
  assert.equal(factsOpen(slop), true);
  assert.equal(leftoverReview(agent, [slop], target).metrics.wiki_leftovers, 1);
});

test("a leftover part's item names only the facts with no answer, and none once all are found or dropped (12-06)", () => {
  const keep = { facts: ["f1", "f2"], page: "apps/a/ref.html" };
  const item = (answers: LeftoverRow["facts_answers"]) => leftoverReview({ id: "ag_x", slug: "x" }, [], new Map([["apps/a/p.html", 0]]), [], () => true,
    [{ path: "apps/a/p.html", leftover_part: "Old run", mover: "x", keep_facts: keep, facts_answers: answers }]).flagged.find(flag => flag.kind === "wiki_leftover_part")!.excerpt;
  assert.match(item([{ fact: "f1", answer: "found", page: "apps/a/ref.html", at: "t" }]), /starting the page when it does not exist: f2\./);
  assert.doesNotMatch(item([{ fact: "f1", answer: "found", page: "apps/a/ref.html", at: "t" }, { fact: "f2", answer: "dropped", why: "no longer true", by: "x", at: "t" }]), /First put on/);
});

test("a leftover part reaches its item whole, however long (12-06)", () => {
  // mcp's apps/search/mcp-endpoints.html part named two spans, and a cut at 120 characters dropped the second.
  const part = "## Example calls (\"These calls ran on prod on 2026-11-25 as the duty user of d1 and d6.\", through \"### Database tools on /mcp/insight\"), and the ## Related line \"The session log holds the token history\"";
  const out = leftoverReview({ id: "ag_mcp", slug: "mcp" }, [], new Map([["apps/search/mcp-endpoints.html", 0]]), [], () => true, [{ path: "apps/search/mcp-endpoints.html", leftover_part: part, mover: "mcp" }]);
  assert.ok(out.flagged.find(flag => flag.kind === "wiki_leftover_part")!.excerpt.includes(`"${part}"`));
});

test("a fact to keep names the section it goes under, or the section a part of its page cuts (12-06, Crawler guy)", () => {
  // On 12-06 Crawler guy's target-10k facts were bound for "Tables the study wrote" on identity-quota.html, a section that page's own part cut.
  const agent = { id: "ag_crawler-guy", slug: "crawler-guy" };
  const live = new Map([["apps/crawler-v3/target-10k.html", 0], ["apps/crawler-v3/identity-quota.html", 0], ["apps/crawler-v3/x.html", 0]]);
  const row = (keep: LeftoverRow["keep_facts"]): LeftoverRow => ({ path: "apps/crawler-v3/target-10k.html", writer: "crawler-guy", mover: "crawler-guy", told_at: null, keep_facts: keep });
  const step = (keep: LeftoverRow["keep_facts"]) => leftoverReview(agent, [row(keep)], live).flagged.find(flag => flag.kind === "wiki_leftover")!.excerpt;
  assert.match(step({ facts: ["t1"], page: "apps/crawler-v3/identity-quota.html", section: "Tables" }), /Put on apps\/crawler-v3\/identity-quota\.html under its section "Tables" first/);
  assert.match(step({ facts: ["t1"], page: "apps/crawler-v3/identity-quota.html", section: null, section_cut: "the part cuts it" }),
    /Put on apps\/crawler-v3\/identity-quota\.html \(not in the section d13 first named: the part cuts it\) first/);
  assert.match(step({ facts: ["t1"], page: "apps/crawler-v3/identity-quota.html" }), /Put on apps\/crawler-v3\/identity-quota\.html first/);
  const parts = [{ path: "apps/crawler-v3/x.html", leftover_part: "Old run", mover: "crawler-guy", keep_facts: { facts: ["t1"], page: "apps/crawler-v3/identity-quota.html", section: "Tables" } }];
  assert.match(leftoverReview(agent, [], live, [], () => true, parts).flagged.find(flag => flag.kind === "wiki_leftover_part")!.excerpt,
    /First put on apps\/crawler-v3\/identity-quota\.html under its section "Tables" each of these facts/);
});

// 12-06, API portal: agents/ is a mount in wiki.json (~/.pi/agent/agents), so a file under it stands there and not under the content root.
test("fileOnDisk reads a path under a mount where the wiki serves it, and a core path under the content root (c283)", () => {
  const base = mkdtempSync(join(tmpdir(), "file-on-disk-"));
  try {
    const [content, home] = [join(base, "content"), join(base, "agents-home")];
    mkdirSync(join(content, "apps/a"), { recursive: true });
    writeFileSync(join(content, "apps/a/shot.png"), "png");
    mkdirSync(join(home, "api-portal/notes"), { recursive: true });
    writeFileSync(join(home, "api-portal/notes/shot.png"), "png");
    mkdirSync(join(content, "agents/api-portal/notes"), { recursive: true });
    writeFileSync(join(content, "agents/api-portal/notes/old.png"), "png");
    const config = join(base, "wiki.json");
    writeFileSync(config, JSON.stringify({ contentRoot: content, mounts: { agents: home } }));
    const stands = fileOnDisk(config);
    assert.equal(stands("apps/a/shot.png"), true);
    assert.equal(stands("apps/a/gone.png"), false);
    assert.equal(stands("agents/api-portal/notes/shot.png"), true);
    assert.equal(stands("agents/api-portal/notes/old.png"), false);
    assert.equal(fileOnDisk(join(base, "none.json"))("apps/a/gone.png"), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
