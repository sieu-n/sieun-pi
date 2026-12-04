// Guards the Wiki tidiness duty of 2026-11-26: the auditor found d1 green while retired pages and walls of text stood in apps/ and domains/ (owner msg mwwklmfk).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { listCuratedPages } from "../scripts/duties/wiki-skill-facts.ts";
import { measureTidiness, type Lint, type TidyDeps } from "../scripts/duties/wiki-tidiness.ts";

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
  content: root, listPages: () => listCuratedPages(root), readText: path => Promise.resolve(readFileSync(path, "utf8")), lint, now: NOW,
  readLeftovers: () => (leftovers instanceof Error ? Promise.reject(leftovers) : Promise.resolve(leftovers)),
});

function content(pages: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "wiki-tidiness-"));
  for (const [path, text] of Object.entries(pages)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a retired or dated page outside archive/ and a wall of text count once each, and stubs, projects/, 3-sentence paragraphs and short leads do not", async () => {
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "apps/x/old.html": tidy("Old flow", "superseded"),
    "domains/devops/root-free-space/index.html": tidy("Root free space 10-25"),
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
      ["domains/devops/root-free-space/index.html", "one_off"],
      ["domains/devops/walled-and-retired.html", "retired"],
      ["domains/devops/long-lead.html", "off_shape"],
      ["domains/devops/walls.html", "off_shape"],
    ]);
    assert.match(result.verdicts.find(verdict => verdict.page.endsWith("walls.html"))!.reasons[0]!, /^1 paragraph over 3 sentences or 80 words: L\d+ 4 sentences \d+ words/);
    assert.match(result.verdicts.find(verdict => verdict.page.endsWith("long-lead.html"))!.reasons[0]!, /\(\d{3} words\).*\(lead-visual\)$/);
    assert.deepEqual([result.metrics.retired_pages_shown, result.metrics.pages_off_shape, result.metrics.pages_needing_fix], [3, 2, 5]);
    assert.equal(result.info.redirect_stubs, 1);
    // Agent factory d7 (11-26) reads n per metric, so a met run on no page never reads green.
    assert.deepEqual(result.n, { pages_needing_fix: 9, retired_pages_shown: 9, pages_off_shape: 5, source_errors: 13 });
    assert.deepEqual(result.lights.map(light => [light.label, light.value, light.target, light.color]), [
      ["wiki pages to archive or rewrite", "5 pages", "at most 0 pages", "red"],
      ["retired or one-off pages still in the sidebar", "3 pages", "at most 0 pages", "red"],
      ["pages that read as a wall of text", "2 pages", "at most 0 pages", "red"],
    ]);
  } finally { done(); }
});

// c283 (12-05): agent factory's first core wiki audit found 4 projects/ pages marked superseded that d3 never read, because it skipped projects/.
test("a projects/ page with a retired status counts as retired, while its stubs, dated titles and walls of text do not count", async () => {
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "domains/y/index.html": tidy("Y"),
    "projects/p/index.html": wall("Project"),
    "projects/p/old-plan.html": tidy("Old plan", "superseded"),
    "projects/p/dropped.html": wall("Dropped", "deprecated"),
    "projects/p/launch-10-25/index.html": tidy("Launch 10-25"),
    "projects/p/moved.html": `<!--wiki {"title":"Moved","status":"superseded","moved_to":"archive/projects/p/moved.html"}-->\n<h1>Moved</h1>\n<p>This page moved.</p>\n`,
    "archive/projects/p/moved.html": tidy("Moved", "archived"),
  });
  try {
    const result = await measureTidiness(deps(root));
    assert.equal(result.metrics.source_errors, 0, JSON.stringify(result.flagged));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+"), verdict.reasons.join("|")]), [
      ["projects/p/dropped.html", "retired", "status deprecated, still in the sidebar outside archive/"],
      ["projects/p/old-plan.html", "retired", "status superseded, still in the sidebar outside archive/"],
    ]);
    assert.deepEqual([result.metrics.retired_pages_shown, result.metrics.pages_off_shape, result.metrics.pages_needing_fix], [2, 0, 2]);
    assert.equal(result.info.redirect_stubs, 1);
    assert.deepEqual(result.n, { pages_needing_fix: 6, retired_pages_shown: 6, pages_off_shape: 2, source_errors: 10 });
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

// c283 (12-05, #dev-api-portal p101, mx9cf0s5): "the core wiki MUST be super clean no agent-artifacts", while undated studies and surveys in
// apps/api-portal passed d3 at 0. Agent factory's d13 lists them in wiki-leftovers.json, and d3 counts a row its writer left for a day.
test("a page on the leftover list for over a day counts once as one-off with its writer, under apps/, domains/ and projects/", async () => {
  const row = (path: string, hoursAgo: number, writer = "api-portal") =>
    ({ path, writer, verdict: "leftover", kind: "study", why: "a one-off study of one question.", move_to: { where: "writer folder", path: `agents/${writer}/notes/x.html` }, first_seen_leftover: iso(hoursAgo) });
  const { root, done } = content({
    "apps/api-portal/study.html": tidy("Pricing study"),
    "apps/api-portal/fresh.html": tidy("Fresh survey"),
    "projects/p/survey.html": tidy("Survey"),
    "domains/devops/root-free-space/index.html": tidy("Root free space 10-25"),
    "domains/devops/walls.html": wall("Walls"),
    "domains/devops/moved.html": `<!--wiki {"title":"Moved","moved_to":"archive/domains/devops/moved.html"}-->\n<h1>Moved</h1>\n<p>This page moved.</p>\n`,
    "projects/p/index.html": wall("Project"),
  });
  try {
    const result = await measureTidiness(deps(root, list([
      row("apps/api-portal/study.html", 30), row("apps/api-portal/fresh.html", 2), row("projects/p/survey.html", 48, "unknown"),
      row("domains/devops/root-free-space/index.html", 30, "devops-guy"), row("domains/devops/walls.html", 30), row("domains/devops/moved.html", 30),
      row("apps/api-portal/gone.html", 30),
    ])));
    assert.equal(result.metrics.source_errors, 0, JSON.stringify(result.flagged));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+")]), [
      ["apps/api-portal/study.html", "one_off"],
      ["domains/devops/root-free-space/index.html", "one_off"],
      ["domains/devops/walls.html", "one_off"],
      ["projects/p/survey.html", "one_off"],
    ]);
    assert.deepEqual([result.metrics.retired_pages_shown, result.metrics.pages_off_shape, result.metrics.pages_needing_fix], [4, 0, 4]);
    assert.equal(result.info.leftovers_left_a_day, 4);
    const dated = result.verdicts.find(verdict => verdict.page.startsWith("domains/devops/root-free-space"))!;
    assert.equal(dated.reasons.length, 2);
    const flagged = result.flagged!.find(slice => slice.item === "projects/p/survey.html")!;
    assert.equal(flagged.kind, "leftover_page");
    assert.match(flagged.excerpt, /writer unknown: on agent factory's leftover list since 2026-12-03T06:00:00\.000Z, study, a one-off study of one question\. Its target is writer folder agents\/unknown\/notes\/x\.html\./);
    assert.equal(result.lights[1]!.value, "4 pages");
  } finally { done(); }
});

// 12-05 05:41 KST: d3 read red on two superseded projects/ pages agent factory had listed 25 minutes before, which the duty text leaves alone for a day.
test("a retired page on the leftover list for under a day counts nowhere until its row is a day old", async () => {
  const row = (path: string, hoursAgo: number) => ({ path, writer: "agent", verdict: "leftover", kind: "dated snapshot", first_seen_leftover: iso(hoursAgo) });
  const { root, done } = content({
    "apps/x/index.html": tidy("X"),
    "domains/y/index.html": tidy("Y"),
    "projects/p/fresh.html": tidy("Disk runway", "superseded"),
    "projects/p/old.html": tidy("Crawl library", "superseded"),
    "projects/p/unlisted.html": tidy("Cascade", "superseded"),
  });
  try {
    const result = await measureTidiness(deps(root, list([row("projects/p/fresh.html", 1), row("projects/p/old.html", 30)])));
    assert.deepEqual(result.verdicts.map(verdict => [verdict.page, verdict.kinds.join("+")]), [
      ["projects/p/old.html", "retired+one_off"],
      ["projects/p/unlisted.html", "retired"],
    ]);
    assert.equal(result.info.leftovers_in_grace, 1);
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
