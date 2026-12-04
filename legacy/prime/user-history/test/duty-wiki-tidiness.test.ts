// Guards the Wiki tidiness duty of 2026-11-26: the auditor found d1 green while retired pages and walls of text stood in apps/ and domains/ (owner msg mwwklmfk).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { listCuratedPages } from "../scripts/duties/wiki-skill-facts.ts";
import { measureTidiness, OWN_AGENT, TIDY_SPACES, type Lint, type TidyDeps } from "../scripts/duties/wiki-tidiness.ts";

const LINT_URL = new URL("../../../../apps/wiki/src/lib/prose-lint.mjs", import.meta.url).href;
const lint = async (): Promise<Lint> => ((await import(LINT_URL)) as { lintHtml: Lint }).lintHtml;

const header = (fields: Record<string, string>): string =>
  `<!--wiki ${JSON.stringify({ description: "d", summary: "s", kind: "reference", updated: "2026-11-25", ...fields })}-->\n`;
const table = "<table><tr><th>Part</th><th>Where</th></tr><tr><td>the writer</td><td>a box</td></tr></table>\n";
const tidy = (title: string, status = "current"): string => `${header({ title, status })}<h1>${title}</h1>\n<p>The writer puts rows on a box.</p>\n${table}`;
const body = (title: string, status: string, after: string, before = ""): string =>
  `${header({ title, status })}<h1>${title}</h1>\n<p>The writer puts rows on a box.</p>\n${before}${table}${after}`;
const wall = (title: string, status = "current"): string =>
  body(title, status, "<p>The writer reads the queue first. Then it sorts each row by key. Then it checks each key. Then it writes the batch.</p>\n");
const fine = (title: string): string => body(title, "current", "<p>The writer reads the queue first. Then it sorts each row by key. Then it writes the batch.</p>\n");
const lead = (title: string, sentences: number): string =>
  body(title, "current", "", `<h2>Flow</h2>\n${Array.from({ length: sentences }, () => "<p>The writer reads each queue in turn and keeps the newest row for every key it sees.</p>\n").join("")}`);

const NOW = Date.parse("2026-12-05T06:00:00Z");
const HOUR = 3_600_000;
const iso = (hoursAgo: number): string => new Date(NOW - hoursAgo * HOUR).toISOString();
const list = (rows: object[], atHoursAgo = 2): string => JSON.stringify({ at: iso(atHoursAgo), rows });
const deps = (root: string, leftovers: string | Error = list([])): TidyDeps => ({
  content: root, listPages: () => listCuratedPages(root, TIDY_SPACES), readText: path => Promise.resolve(readFileSync(path, "utf8")), lint, now: NOW,
  readLeftovers: () => (leftovers instanceof Error ? Promise.reject(leftovers) : Promise.resolve(leftovers)),
});

function content(pages: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "wiki-tidiness-"));
  for (const space of TIDY_SPACES) mkdirSync(join(root, space));
  for (const [path, text] of Object.entries(pages)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

// 12-05: d3 stopped guessing one-off pages from a dated title or a kind, because agent factory's d13 reads every core page for leftovers (c283).
test("a retired page outside archive/ and a wall of text count once each, and stubs, dated titles, projects/ walls, 3-sentence paragraphs and short leads do not", async () => {
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "apps/x/old.html": tidy("Old flow", "superseded"),
    "domains/devops/root-free-space/index.html": tidy("Root free space 10-25"),
    "domains/devops/outage.html": `${header({ title: "Outage", status: "current", kind: "incident" })}<h1>Outage</h1>\n<p>The writer puts rows on a box.</p>\n${table}`,
    "domains/devops/moved.html": `<!--wiki {"title":"Moved","moved_to":"archive/domains/devops/moved.html"}-->\n<h1>Moved</h1>\n<p>This page moved.</p>\n`,
    "domains/devops/walls.html": wall("Walls"),
    "domains/devops/three-sentences.html": fine("Three sentences"),
    "domains/devops/short-lead.html": lead("Short lead", 2),
    "domains/devops/long-lead.html": lead("Long lead", 8),
    "domains/devops/walled-and-retired.html": wall("Walled", "archived"),
    "projects/p/index.html": wall("Project"),
  });
  try {
    const result = await measureTidiness(deps(root));
    assert.equal(result.metrics.source_errors, 0, JSON.stringify(result.flagged));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+")]), [
      ["apps/x/old.html", "retired"],
      ["domains/devops/walled-and-retired.html", "retired"],
      ["domains/devops/long-lead.html", "off_shape"],
      ["domains/devops/walls.html", "off_shape"],
    ]);
    assert.match(result.verdicts.find(verdict => verdict.page.endsWith("walls.html"))!.reasons[0]!, /^1 paragraph over 3 sentences or 80 words: L\d+ 4 sentences \d+ words/);
    assert.match(result.verdicts.find(verdict => verdict.page.endsWith("long-lead.html"))!.reasons[0]!, /\(\d{3} words\).*\(lead-visual\)$/);
    assert.deepEqual([result.metrics.retired_pages_shown, result.metrics.pages_off_shape, result.metrics.pages_needing_fix], [2, 2, 4]);
    assert.deepEqual([result.info.pages_read, result.info.redirect_stubs], [11, 1]);
    // Agent factory d7 (11-26) reads n per metric, so a met run on no page never reads green.
    assert.deepEqual(result.n, { pages_needing_fix: 10, retired_pages_shown: 10, pages_off_shape: 7, source_errors: 14 });
    assert.deepEqual(result.lights.map(light => [light.label, light.value, light.target, light.color]), [
      ["wiki pages to archive or rewrite", "4 pages", "at most 0 pages", "red"],
      ["retired pages still in the sidebar", "2 pages", "at most 0 pages", "red"],
      ["pages that read as a wall of text", "2 pages", "at most 0 pages", "red"],
    ]);
  } finally { done(); }
});

// c283 (12-05): agent factory's first core wiki audit found 4 projects/ pages marked superseded that d3 never read, because it skipped projects/,
// and d3 read experiments/ only from 12-05 on.
test("a projects/ or experiments/ page with a retired status counts as retired, while its stubs, dated titles and walls of text do not count", async () => {
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "domains/y/index.html": tidy("Y"),
    "projects/p/index.html": wall("Project"),
    "projects/p/old-plan.html": tidy("Old plan", "superseded"),
    "projects/p/dropped.html": wall("Dropped", "deprecated"),
    "projects/p/launch-10-25/index.html": tidy("Launch 10-25"),
    "projects/p/moved.html": `<!--wiki {"title":"Moved","status":"superseded","moved_to":"archive/projects/p/moved.html"}-->\n<h1>Moved</h1>\n<p>This page moved.</p>\n`,
    "experiments/e/index.html": wall("Experiment"),
    "experiments/e/old-run.html": tidy("Old run", "retired"),
    "experiments/e/moved.html": `<!--wiki {"title":"Moved","status":"retired","moved_to":"archive/experiments/e/moved.html"}-->\n<h1>Moved</h1>\n<p>This page moved.</p>\n`,
    "archive/projects/p/moved.html": tidy("Moved", "archived"),
  });
  try {
    const result = await measureTidiness(deps(root));
    assert.equal(result.metrics.source_errors, 0, JSON.stringify(result.flagged));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+"), verdict.reasons.join("|")]), [
      ["experiments/e/old-run.html", "retired", "status retired, still in the sidebar outside archive/"],
      ["projects/p/dropped.html", "retired", "status deprecated, still in the sidebar outside archive/"],
      ["projects/p/old-plan.html", "retired", "status superseded, still in the sidebar outside archive/"],
    ]);
    assert.deepEqual([result.metrics.retired_pages_shown, result.metrics.pages_off_shape, result.metrics.pages_needing_fix], [3, 0, 3]);
    assert.deepEqual([result.info.pages_read, result.info.redirect_stubs], [10, 2]);
    assert.deepEqual(result.n, { pages_needing_fix: 8, retired_pages_shown: 8, pages_off_shape: 2, source_errors: 13 });
    assert.equal(result.flagged!.find(slice => slice.item === "projects/p/old-plan.html")!.kind, "retired_page");
  } finally { done(); }
});

test("a lint that does not load writes 999999 for the page metrics and names the input", async () => {
  const { root, done } = content({ "apps/x/index.html": tidy("X"), "domains/y/index.html": tidy("Y"), "projects/p/index.html": tidy("P") });
  try {
    const result = await measureTidiness({ ...deps(root), lint: () => Promise.reject(new Error("no module")) });
    assert.equal(result.metrics.pages_needing_fix, 999_999);
    assert.equal(result.metrics.source_errors, 1);
    assert.match(result.flagged![0]!.excerpt, /prose-lint\.mjs: no module/);
    assert.deepEqual(result.lights.map(light => [light.value, light.color]), [["not measured", "amber"], ["not measured", "amber"], ["not measured", "amber"]]);
  } finally { done(); }
});

// c283 (12-05, #dev-api-portal p101, mx9cf0s5): "make each Agent be responsible of keeping the wiki clean". Agent factory's d13 lists each
// leftover with its one mover, so d3 counts no row in a light, skips other movers' pages, and flags only its own agent's day-old rows to move.
test("a leftover row counts in no light: other movers' pages count nowhere, and only this agent's day-old rows are flagged to move", async () => {
  const row = (path: string, hoursAgo: number, mover = OWN_AGENT) =>
    ({ path, writer: "api-portal", mover, verdict: "leftover", kind: "study", why: "a one-off study of one question.", move_to: { where: "writer folder", path: "agents/api-portal/notes/x.html" }, first_seen_leftover: iso(hoursAgo) });
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "apps/api-portal/study.html": tidy("Pricing study"),
    "apps/api-portal/fresh.html": wall("Fresh survey"),
    "apps/api-portal/other-wall.html": wall("Other survey"),
    "projects/p/survey.html": tidy("Survey", "superseded"),
    "projects/p/old-own.html": tidy("Old own", "superseded"),
    "domains/devops/root-free-space/index.html": tidy("Root free space 10-25"),
    "domains/devops/walls.html": wall("Walls"),
    "domains/devops/moved.html": `<!--wiki {"title":"Moved","moved_to":"archive/domains/devops/moved.html"}-->\n<h1>Moved</h1>\n<p>This page moved.</p>\n`,
  });
  try {
    const result = await measureTidiness(deps(root, list([
      row("apps/api-portal/study.html", 30), row("apps/api-portal/fresh.html", 2), row("apps/api-portal/other-wall.html", 30, "api-portal"),
      row("projects/p/survey.html", 48, "seo"), row("projects/p/old-own.html", 30), row("domains/devops/walls.html", 30),
      row("domains/devops/moved.html", 30), row("apps/api-portal/gone.html", 30),
    ])));
    assert.equal(result.metrics.source_errors, 0, JSON.stringify(result.flagged));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+")]), [
      ["projects/p/old-own.html", "retired+leftover"],
      ["apps/api-portal/study.html", "leftover"],
      ["domains/devops/walls.html", "leftover"],
    ]);
    assert.deepEqual([result.metrics.retired_pages_shown, result.metrics.pages_off_shape, result.metrics.pages_needing_fix], [1, 0, 1]);
    assert.deepEqual(result.info, {
      pages_read: 9, redirect_stubs: 1, wall_errors: 0, leftover_rows_left_a_day: 7, leftover_rows_left_a_day_own: 5,
      own_leftovers_flagged: 3, leftovers_other_movers: 2, leftovers_in_grace: 1,
    });
    const flagged = result.flagged!.find(slice => slice.item === "apps/api-portal/study.html")!;
    assert.equal(flagged.kind, "leftover_page");
    assert.equal(flagged.handOff, true);
    assert.match(flagged.excerpt, new RegExp(`^leftover: mover ${OWN_AGENT}, writer api-portal: on agent factory's leftover list since 2026-12-04T00:00:00\\.000Z, study, a one-off study of one question\\. Its target is writer folder agents/api-portal/notes/x\\.html\\.`));
    assert.equal(result.flagged!.some(slice => slice.item === "projects/p/survey.html" || slice.item === "apps/api-portal/other-wall.html"), false);
    assert.deepEqual(result.lights.map(light => [light.value, light.color]), [["1 page", "red"], ["1 page", "red"], ["0 pages", "green"]]);
  } finally { done(); }
});

// 12-05 05:41 KST: d3 read red on two superseded projects/ pages agent factory had listed 25 minutes before, which the duty text leaves alone for a day.
test("a retired page on the leftover list for under a day counts nowhere until its row is a day old, and a row with no mover is its writer's", async () => {
  const row = (path: string, hoursAgo: number, writer = OWN_AGENT) => ({ path, writer, verdict: "leftover", kind: "dated snapshot", first_seen_leftover: iso(hoursAgo) });
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "domains/y/index.html": tidy("Y"),
    "projects/p/fresh.html": tidy("Disk runway", "superseded"),
    "projects/p/old.html": tidy("Crawl library", "superseded"),
    "projects/p/theirs.html": tidy("Their plan", "superseded"),
    "projects/p/unlisted.html": tidy("Cascade", "superseded"),
  });
  try {
    const result = await measureTidiness(deps(root, list([row("projects/p/fresh.html", 1), row("projects/p/old.html", 30), row("projects/p/theirs.html", 30, "seo")])));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+")]), [
      ["projects/p/old.html", "retired+leftover"],
      ["projects/p/unlisted.html", "retired"],
    ]);
    assert.deepEqual([result.info.leftovers_in_grace, result.info.leftovers_other_movers, result.metrics.retired_pages_shown], [1, 1, 2]);
  } finally { done(); }
});

test("a leftover list that is missing, does not parse or is over 36 h old reads not measured, never 0", async () => {
  const { root, done } = content({ "apps/x/index.html": tidy("X"), "domains/y/index.html": tidy("Y"), "projects/p/index.html": tidy("P") });
  try {
    const cases: [string | Error, RegExp][] = [
      [Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }), /wiki-leftovers\.json: ENOENT/],
      ["{not json", /wiki-leftovers\.json: .*JSON/],
      [list([], 40), /wiki-leftovers\.json: list written at .*, over 36 h ago/],
    ];
    for (const [leftovers, error] of cases) {
      const result = await measureTidiness(deps(root, leftovers));
      assert.equal(result.metrics.source_errors, 1, JSON.stringify(result.flagged));
      assert.match(result.flagged![0]!.excerpt, error);
      assert.deepEqual(result.lights.map(light => [light.value, light.color]), [["not measured", "amber"], ["not measured", "amber"], ["not measured", "amber"]]);
    }
  } finally { done(); }
});
