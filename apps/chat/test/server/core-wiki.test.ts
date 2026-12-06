/**
 * The d13 core wiki helper (scripts/duties/core-wiki.ts): the lights read the newest round's ledger against the live page list, a missing
 * or stale round reads not measured, a leftover still in the core wiki reads red, and a round's rows fold into the ledger. A non-page file
 * is in use when a current page names it and a leftover when nothing current does, inside the same lights.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/core-wiki.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SAME_BYTES } from "../../scripts/duties/wiki-leftovers.ts";
import { factsOpen, leftoverReview, livePaths, withRevisions } from "../../scripts/duties/wiki-leftovers.ts";
import { answerFacts, changesSince, factsAfterRead, withFactsKept, chunkPaths, factsToCheck, claimOf, codeReads, coreLights, createdAt, type DiskFile, firstWriter, FULL_PASS_DAYS, judgeFiles, type Ledger, leftoversOf, type LivePage, mergeRound, moverOf, sectionsNotCut, planPaths, readClaims, refsOf, type ReviewRun, type Row, sameBytesIn, type SourcePage, withToldAt, writerSlug } from "../../scripts/duties/core-wiki.ts";

const now = Date.parse("2026-12-06T00:00:00Z");
const iso = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
const page = (path: string, updatedHoursAgo = 100, stub = false): LivePage => ({ path, title: path, updated: now - updatedHoursAgo * 3_600_000, stub });
const row = (path: string, verdict: Row["verdict"], readHoursAgo = 10, extra: Partial<Row> = {}): Row => ({
  path, title: path, writer: "api-portal", writer_raw: "api-portal (t:1)", last_change: null, verdict, kind: verdict === "leftover" ? "survey" : "current reference",
  why: "w.", move_to: verdict === "leftover" ? { where: "writer folder", path: "agents/api-portal/notes/x.html" } : null, cause_hint: null,
  read_at: iso(readHoursAgo), first_seen_leftover: verdict === "leftover" ? iso(readHoursAgo) : null, told_at: verdict === "leftover" ? iso(readHoursAgo) : null, mover: "api-portal", leftover_part: null, ...extra,
});
const ledger = (rows: Row[], hoursAgo = 10, files: Row[] = []): Ledger => ({ at: iso(hoursAgo), pages: rows.length, round: { at: iso(hoursAgo), dir: "r", planned: rows.length, read: rows.length, missing: [] }, rows, files, files_at: iso(hoursAgo) });

test("no round, a round over 36 h old or no live list reads not measured on every light, never green", () => {
  const live = [page("apps/a/x.html")];
  for (const [got, why] of [[coreLights(undefined, live, now), "no round yet"], [coreLights(ledger([row("apps/a/x.html", "current", 40)], 40), live, now), "newest round is 40 h old"], [coreLights(ledger([row("apps/a/x.html", "current")]), undefined, now), "the live page list did not load"]] as const) {
    assert.equal(got.lights.length, 3);
    for (const one of got.lights) { assert.equal(one.color, "amber"); assert.equal(one.value, `not measured, ${why}`); }
  }
});

test("a leftover still in the core wiki reads red with its writer, and one listed over 2 days ago counts as not tidied", () => {
  const live = [page("apps/a/x.html"), page("apps/a/study.html"), page("apps/a/old.html")];
  const got = coreLights(ledger([row("apps/a/x.html", "current"), row("apps/a/study.html", "leftover"), row("apps/a/old.html", "leftover", 10, { told_at: iso(60) })]), live, now, []);
  assert.deepEqual(got.lights[0], { label: "leftovers in the core wiki", value: "2: api-portal 2", target: "at most 0", color: "red" });
  assert.equal(got.lights[1]!.value, 1);
  assert.equal(got.lights[1]!.color, "red");
  assert.equal(got.lights[2]!.color, "green");
  assert.deepEqual(got.flagged.map(flag => flag.item), ["apps/a/study.html", "apps/a/old.html"]);
});

test("a leftover its writer moved out stops counting, a redirect stub is no page, and a page changed after its read has no verdict", () => {
  const live = [page("apps/a/x.html", 2), page("apps/a/moved.html", 1, true)];
  const got = coreLights(ledger([row("apps/a/x.html", "current", 10), row("apps/a/moved.html", "leftover")]), live, now, []);
  assert.equal(got.lights[0]!.value, 0);
  assert.equal(got.lights[0]!.color, "green");
  assert.equal(got.lights[2]!.value, 1, "x changed 2 h ago, after its read 10 h ago");
  assert.equal(got.info.stubs, 1);
});

test("a verdict older than the full pass counts as no verdict", () => {
  const got = coreLights(ledger([row("apps/a/x.html", "current", FULL_PASS_DAYS * 24 + 1)]), [page("apps/a/x.html", 500)], now, []);
  assert.equal(got.lights[2]!.value, 1);
});

test("plan reads every changed or unread page, then the oldest reads up to a seventh of the core wiki, and chunks hold 12 pages of one unit", () => {
  const live = Array.from({ length: 70 }, (_, i) => page(`apps/a/p${String(i).padStart(2, "0")}.html`, 400));
  const old = ledger(live.map((one, i) => row(one.path, "current", 50 + i)));
  old.rows[0]!.read_at = iso(200);
  const planned = planPaths(old, [...live, page("apps/b/new.html", 1)]);
  assert.equal(planned.length, 11, "one changed page plus the 10 read longest ago fill ceil(71 / 7)");
  assert.ok(planned.includes("apps/b/new.html") && planned.includes("apps/a/p00.html") && planned.includes("apps/a/p69.html"));
  const chunks = chunkPaths([...live.map(one => one.path), "apps/b/new.html", "apps/b/data/dump.txt"]);
  assert.deepEqual(chunks.map(chunk => [chunk.unit, chunk.pages.length, chunk.data.length]), [["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 12, 0], ["apps/a", 10, 0], ["apps/b", 1, 1]]);
});

test("merge keeps a leftover's first-seen and told days, takes the reader's folder owner only when it is an agent, drops pages that left the core wiki and names planned paths with no row", () => {
  const before = ledger([row("apps/a/s.html", "leftover", 30, { first_seen_leftover: iso(30), told_at: iso(30) }), row("apps/a/gone.html", "current")], 30);
  const at = iso(0);
  const next = mergeRound(before, [
    { path: "apps/a/s.html", verdict: "leftover", writer: "api-portal (t:9)", kind: "survey", why: "w.", move_to: { where: "writer folder", path: "agents/api-portal/notes/s.html" } },
    { path: "apps/a/n.html", verdict: "leftover", writer: "unknown", kind: "job report", why: "w.", mover: "api-portal" },
    { path: "apps/a/o.html", verdict: "leftover", writer: "prime", kind: "survey", why: "w.", mover: "made-up" },
    { path: "apps/a/bad.html", verdict: "maybe" },
    { path: "apps/a/q.html", verdict: "current", writer: "api-portal (t:2)", kind: "current reference", why: "w.", leftover_part: "Changed since the 01:13Z review" },
  ], ["apps/a/s.html", "apps/a/n.html", "apps/a/q.html"], [page("apps/a/s.html"), page("apps/a/n.html"), page("apps/a/o.html"), page("apps/a/q.html")], at, "r2", new Set(["api-portal"]));
  assert.deepEqual(next.rows.map(one => [one.path, one.writer, one.mover, one.first_seen_leftover, one.told_at]), [["apps/a/n.html", "unknown", "api-portal", at, null], ["apps/a/o.html", "prime", "", at, null], ["apps/a/q.html", "api-portal", "api-portal", null, null], ["apps/a/s.html", "api-portal", "api-portal", iso(30), iso(30)]]);
  assert.equal(moverOf("api-portal", "crawler-guy", new Set(["api-portal", "crawler-guy"])), "api-portal", "a writer that is an agent moves its own page");
  assert.deepEqual(next.round!.missing, []);
  const part = next.rows.find(one => one.path === "apps/a/q.html")!;
  assert.deepEqual([part.verdict, part.leftover_part, part.mover], ["current", "Changed since the 01:13Z review", "api-portal"], "a current page's leftover part goes to its owner");
  assert.equal(writerSlug("wiki-dream"), "wiki-dream");
  assert.equal(writerSlug(null), "unknown");
});

const disk = (path: string, mtimeHoursAgo = 50): DiskFile => ({ path, bytes: 1000, mtime: now - mtimeHoursAgo * 3_600_000 });
const src = (path: string, text: string, verdict: SourcePage["verdict"] = "current", extra: Partial<SourcePage> = {}): SourcePage => ({ path, text, verdict, mover: "", to: null, ...extra });

test("an unreferenced png under a core folder is a leftover, and one a current page shows is in use", () => {
  const pages = [src("apps/a/index.html", '<img src="assets/shown.png" alt="x"><p>See <code>apps/a/data/named.csv</code>.</p>')];
  const files = [disk("apps/a/assets/shown.png"), disk("apps/a/assets/old-study.png"), disk("apps/a/data/named.csv")];
  const rows = judgeFiles(files, pages, [{ folder: "apps/a", agent: "api-portal" }], new Set(["api-portal"]), undefined, iso(0));
  assert.deepEqual(rows.map(one => [one.path, one.verdict, one.mover]), [["apps/a/assets/old-study.png", "leftover", "api-portal"], ["apps/a/assets/shown.png", "current", ""], ["apps/a/data/named.csv", "current", ""]]);
  assert.deepEqual(rows[0]!.move_to, { where: "writer folder", path: "agents/api-portal/notes/assets/old-study.png" });
  const live = [page("apps/a/index.html")];
  const got = coreLights(ledger([row("apps/a/index.html", "current")], 10, rows), live, now, files);
  assert.deepEqual([got.lights[0]!.value, got.lights[0]!.color], ["1: api-portal 1", "red"], "the unreferenced png counts in the leftovers light");
  assert.equal(got.lights.length, 3, "no fourth light (c133)");
  assert.equal(got.lights[2]!.value, 0);
  const shownOnly = coreLights(ledger([row("apps/a/index.html", "current")], 10, rows.filter(one => one.verdict === "current")), live, now, files.filter(one => !one.path.includes("old-study")));
  assert.deepEqual([shownOnly.lights[0]!.value, shownOnly.lights[0]!.color], [0, "green"], "a png a current page shows does not count");
});

test("an experiment page's run data stays, a .pyc never does, a file only a leftover or moved page names goes beside it, and code reads count", () => {
  const pages = [
    src("experiments/e/index.html", "<p>The bench.</p>"),
    src("apps/a/study.html", '<img src="assets/study/one.png">', "leftover", { mover: "crawler-guy", to: "agents/crawler-guy/notes/study.html" }),
    src("apps/a/moved.html", '<img src="assets/moved/two.png">', "moved", { mover: "api-portal", to: "agents/api-portal/notes/moved.html" }),
  ];
  const files = [disk("experiments/e/runs/r1/out.jsonl"), disk("experiments/e/__pycache__/x.cpython-312.pyc"), disk("apps/a/assets/study/one.png"), disk("apps/a/assets/moved/two.png"),
    disk("experiments/store/c/run.json"), disk("experiments/orphan/data.csv")];
  const code = codeReads("content/experiments/store/\ncontent/apps/\n", "sieun-pi");
  assert.deepEqual([...code.keys()], ["experiments/store"], "a bare core root names no file");
  const rows = new Map(judgeFiles(files, pages, [], new Set(["api-portal", "crawler-guy"]), undefined, iso(0), code).map(one => [one.path, one]));
  assert.equal(rows.get("experiments/e/runs/r1/out.jsonl")!.verdict, "current");
  assert.equal(rows.get("experiments/e/__pycache__/x.cpython-312.pyc")!.verdict, "leftover");
  assert.deepEqual([rows.get("apps/a/assets/study/one.png")!.mover, rows.get("apps/a/assets/study/one.png")!.move_to!.path], ["crawler-guy", "agents/crawler-guy/notes/assets/study/one.png"]);
  assert.deepEqual([rows.get("apps/a/assets/moved/two.png")!.mover, rows.get("apps/a/assets/moved/two.png")!.move_to!.path], ["api-portal", "agents/api-portal/notes/assets/moved/two.png"]);
  assert.equal(rows.get("experiments/store/c/run.json")!.verdict, "current");
  assert.deepEqual([rows.get("experiments/orphan/data.csv")!.verdict, rows.get("experiments/orphan/data.csv")!.move_to!.path], ["leftover", "archive/experiments/orphan/data.csv"]);
  const globbed = judgeFiles([disk("projects/p/data/q1.sql"), disk("projects/p/data/other.sql")], [src("projects/p/data/claims.txt", "The queries (`q*.sql`) are in this folder.")], [], new Set(), undefined, iso(0));
  assert.deepEqual(globbed.map(one => [one.path, one.verdict]), [["projects/p/data/other.sql", "leftover"], ["projects/p/data/q1.sql", "current"]], "a glob in a current text names the files it matches");
  const chained = judgeFiles([disk("experiments/x/sub/run_ablation.py"), disk("experiments/x/helpers.py"), disk("experiments/x/stray.py"), disk("experiments/top.py")],
    [src("experiments/x/sub/index.html", "Run <code>run_ablation.py</code>.")], [], new Set(), undefined, iso(0),
    new Map(), path => path.endsWith("run_ablation.py") ? "import json\nimport top\nfrom helpers import load\n" : "");
  assert.deepEqual(chained.map(one => [one.path, one.verdict]), [["experiments/top.py", "leftover"], ["experiments/x/helpers.py", "current"], ["experiments/x/stray.py", "leftover"],
    ["experiments/x/sub/run_ablation.py", "current"]], "a script an in-use script imports from its folder or one above, up to the folder unit, stays");
  const tested = judgeFiles([disk("apps/p/platform/gen.mjs"), disk("apps/p/platform/gen.test.mjs"), disk("apps/p/platform/old.test.mjs"), disk("apps/q/far.test.mjs")],
    [src("apps/p/platform/index.html", "Run <code>gen.mjs</code>.")], [], new Set(), undefined, iso(0), new Map(),
    path => path.endsWith("gen.test.mjs") ? 'import { build } from "./gen.mjs";' : path.endsWith("old.test.mjs") ? 'import { x } from "./gone.mjs";' : path.endsWith("far.test.mjs") ? 'import { build } from "../p/platform/gen.mjs";' : "");
  assert.deepEqual(tested.map(one => [one.path, one.verdict]), [["apps/p/platform/gen.mjs", "current"], ["apps/p/platform/gen.test.mjs", "current"],
    ["apps/p/platform/old.test.mjs", "leftover"], ["apps/q/far.test.mjs", "leftover"]], "a script that imports an in-use script of its folder unit stays, such as its test");
  assert.equal(tested.find(one => one.path === "apps/p/platform/gen.test.mjs")!.why, "It imports apps/p/platform/gen.mjs, which is in use.");
  assert.equal(chained.find(one => one.path === "experiments/x/helpers.py")!.why, "experiments/x/sub/run_ablation.py imports it.");
  const out = leftoversOf(ledger([], 0, [...rows.values()]));
  assert.equal(out.files.length, 4, "the leftovers file lists leftover files apart from page rows");
});

test("refs read root paths, wiki links and srcset, and a file's no-verdict and not-measured states stay inside the lights", () => {
  const refs = refsOf("apps/a/b/page.html", '<img srcset="x.png 1x, ../y.png 2x"><a href="/wiki/raw/domains/d/z.json?v=1">z</a> <a href="wiki:apps/q/w.csv">w</a> <img src="https://h.ts.net:5184/wiki/apps/r/v.png"> <a href="/raw/apps/s/t.json">t</a> "source_refs":["apps/llm-wiki/content/domains/u/run.py"]');
  for (const path of ["apps/a/b/x.png", "apps/a/y.png", "domains/d/z.json", "apps/q/w.csv", "apps/r/v.png", "apps/s/t.json", "domains/u/run.py"]) assert.ok(refs.has(path), path);
  const none = refsOf("apps/a/b/page.html", '<wiki-children path="arch" exclude="arch/"></wiki-children><pre>cd ../..</pre> every page under apps/z/shots');
  assert.equal(judgeFiles([disk("apps/z/shots/a.png"), disk("apps/z/runs/b.json")], [src("apps/a/index.html", "Every page under apps/z/shots stays; runs are in <code>apps/z/runs/</code>.")], [], new Set(), undefined, iso(0))
    .map(one => `${one.path} ${one.verdict}`).join(", "), "apps/z/runs/b.json current, apps/z/shots/a.png leftover", "a folder in prose names no file, one with its closing slash does");
  assert.ok(!none.has("apps/a/b/arch") && !none.has("apps/a") && !none.has("apps"), [...none].join(", "));
  const live = [page("apps/a/index.html")];
  const fresh = disk("apps/a/new.png", 1);
  const got = coreLights(ledger([row("apps/a/index.html", "current")], 10, []), live, now, [fresh]);
  assert.equal(got.lights[2]!.value, 1, "a file written after the last judging has no verdict");
  const unlisted = coreLights(ledger([row("apps/a/index.html", "current")], 10, []), live, now, undefined);
  assert.deepEqual([unlisted.lights[0]!.value, unlisted.lights[0]!.color], ["0; files not measured, the core folders did not list", "amber"]);
  const noRound = coreLights({ ...ledger([row("apps/a/index.html", "current")]), files: undefined }, live, now, []);
  assert.equal(noRound.lights[2]!.color, "amber");
});

test("a leftover with facts to keep stays in the ledger and the leftovers light after its page left the core wiki, and no edit of the page named for them closes it (c283, 12-06)", () => {
  const facts = { facts: ["crawler-v3 runs on us-metal01"], page: "domains/devops/komodo/containers.html" };
  const read = [{ path: "domains/devops/komodo/docker-map.html", verdict: "leftover", kind: "question answer", why: "answers one question", writer: "devops-guy", mover: "devops-guy",
    move_to: { where: "writer folder", path: "agents/devops-guy/notes/docker-map.html" }, keep_facts: facts }];
  const at = iso(1);
  const left = mergeRound(undefined, read, [read[0]!.path], [page("domains/devops/komodo/containers.html", 5)], at, "r", new Set(["devops-guy"]));
  assert.deepEqual(left.rows.map(one => [one.path, one.keep_facts?.page]), [["domains/devops/komodo/docker-map.html", "domains/devops/komodo/containers.html"]],
    "moved whole while its page for the facts did not change: the row stays");
  const lights = coreLights(left, [page("domains/devops/komodo/containers.html", 5)], now);
  assert.equal(lights.metrics.leftovers, 1);
  assert.equal(lights.metrics.facts_to_keep, 1);
  assert.match(String(lights.lights[0]!.value), /^1: devops-guy 1; 1 of them are facts to keep from pages already moved;/, "inside the leftovers light, said so (c133)");
  assert.match(lights.flagged.find(one => one.kind === "facts_to_keep")!.excerpt, /Put 1 facts on domains\/devops\/komodo\/containers\.html first\./);
  assert.equal(mergeRound(left, [], [], [page("domains/devops/komodo/containers.html", 5)], iso(0), "r2", new Set(["devops-guy"])).rows.length, 1, "no review has handed the row yet and its page is as read, so its facts stay open");
  // On 12-06 a wiki-dream edit of the page named for the facts pruned contact finder's platform-reveal-mechanisms row, its facts on no core page.
  const stamped = { ...page("domains/devops/komodo/containers.html", 0), edits: [{ at: now, by: "prime" }] };
  const kept = mergeRound(left, [], [], [stamped], iso(0), "r2", new Set(["devops-guy"]));
  assert.equal(kept.rows.length, 1, "another author's change closes no facts, and the row stays in the ledger");
  assert.equal(coreLights(kept, [stamped], now).metrics.facts_to_keep, 1);
  const told = withToldAt(left, [{ mover: "devops-guy", at: now - 1_800_000, handed: new Set([read[0]!.path].map(path => `leftover:${path}`)) }]);
  const placed = { ...page("domains/devops/komodo/containers.html", 0), edits: [{ at: now - 3_600_000, by: "devops-guy" }, { at: now, by: "prime" }] };
  assert.equal(mergeRound(told, [], [], [placed], iso(0), "r2", new Set(["devops-guy"])).rows.length, 1, "the mover's change before it was told is no answer");
  // On 12-06 Crawler guy's cut of a part of identity-quota.html closed its target-10k row with the fact on no page (parent's ruling, 12-06).
  const held = mergeRound(told, [], [], [{ ...page("domains/devops/komodo/containers.html", 0) }], iso(0), "r2", new Set(["devops-guy"]));
  assert.equal(held.rows.length, 1, "the mover's change of the page named for the facts after the row was told closes nothing");
  const bare = mergeRound(undefined, [{ ...read[0]!, keep_facts: null }], [read[0]!.path], [], at, "r", new Set(["devops-guy"]));
  assert.deepEqual(bare.rows, [], "a leftover with no facts to keep drops out once it left");
});

test("a page created before its first revision has an unknown writer, since that revision is a later edit by someone else", () => {
  const fix = { author: "knowledge-manager (t:4)", ts: "2026-11-20T03:00:00Z" };
  const late = firstWriter(fix, "2026-10-22");
  assert.equal(late, "unknown (created 2026-10-22, before its first revision on 2026-11-20 by knowledge-manager (t:4))");
  assert.equal(writerSlug(late), "unknown");
  for (const created of ["2026-11-20", "2026-11-20T09:00:00+09:00", null, undefined, "not a date"]) assert.equal(firstWriter(fix, created), "knowledge-manager (t:4)", String(created));
  assert.equal(firstWriter(undefined, "2026-10-22"), null);
});

test("a leftover file whose target already holds its bytes says to delete the core copy, and a target with other bytes or none says to move (c283)", () => {
  const root = mkdtempSync(join(tmpdir(), "core-wiki-same-"));
  try {
    const put = (path: string, text: string) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), text); };
    for (const name of ["same", "other", "none"]) put(`domains/d/assets/${name}.png`, "png bytes");
    put("agents/agent-factory/notes/assets/same.png", "png bytes");
    put("agents/agent-factory/notes/assets/other.png", "png bytez");
    const files = ["same", "other", "none"].map(name => disk(`domains/d/assets/${name}.png`));
    const rows = judgeFiles(files, [], [{ folder: "domains/d", agent: "agent-factory" }], new Set(["agent-factory"]), undefined, iso(0), new Map(), () => undefined, sameBytesIn({ contentRoot: root, mounts: {} }));
    assert.deepEqual(rows.map(one => [one.path, one.move_to]), [
      ["domains/d/assets/none.png", { where: "writer folder", path: "agents/agent-factory/notes/assets/none.png" }],
      ["domains/d/assets/other.png", { where: "writer folder", path: "agents/agent-factory/notes/assets/other.png" }],
      ["domains/d/assets/same.png", { where: SAME_BYTES, path: "agents/agent-factory/notes/assets/same.png" }],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 12-06, API portal: 16 images its notes held byte for byte read as "writer folder", because agents/ is a mount in wiki.json and
// sameBytesIn looked under the content root, so the move answered 409.
test("a same-bytes copy under a mounted folder such as agents/ reads as SAME_BYTES, found where the wiki serves it (c283)", () => {
  const base = mkdtempSync(join(tmpdir(), "core-wiki-mount-"));
  try {
    const [content, home] = [join(base, "content"), join(base, "agents-home")];
    const put = (file: string, text: string) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text); };
    put(join(content, "domains/d/assets/same.png"), "png bytes");
    put(join(content, "domains/d/assets/stale.png"), "png bytes");
    put(join(home, "agent-factory/notes/assets/same.png"), "png bytes");
    put(join(content, "agents/agent-factory/notes/assets/stale.png"), "png bytes");
    const roots = { contentRoot: content, mounts: { agents: home } };
    const files = ["same", "stale"].map(name => disk(`domains/d/assets/${name}.png`));
    const rows = judgeFiles(files, [], [{ folder: "domains/d", agent: "agent-factory" }], new Set(["agent-factory"]), undefined, iso(0), new Map(), () => undefined, sameBytesIn(roots));
    assert.deepEqual(rows.map(one => [one.path, one.move_to]), [
      ["domains/d/assets/same.png", { where: SAME_BYTES, path: "agents/agent-factory/notes/assets/same.png" }],
      ["domains/d/assets/stale.png", { where: "writer folder", path: "agents/agent-factory/notes/assets/stale.png" }],
    ]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a brief's claim on one page wins over every folder claim and the reader's folder owner, in the mover rule and in claimOf", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-wiki-claims-"));
  try {
    mkdirSync(join(dir, "owners"));
    writeFileSync(join(dir, "owners", "misc.json"), JSON.stringify({ agent: "misc", claims: [{ folder: "apps/s/" }] }));
    writeFileSync(join(dir, "owners", "one.json"), JSON.stringify({ agent: "one", claims: [{ page: "apps/s/endpoints.html" }] }));
    writeFileSync(join(dir, "owners", "gone.json"), JSON.stringify({ agent: "gone", claims: [{ page: "apps/s/other.html" }] }));
    const claims = readClaims(dir);
    const agents = new Set(["misc", "one"]);
    assert.equal(claimOf("apps/s/endpoints.html", claims, agents), "one");
    assert.equal(claimOf("apps/s/other.html", claims, agents), "misc", "a claim by an agent that is not live falls through to the folder");
    assert.equal(claimOf("apps/s/endpoints.png", claims, agents), "misc", "a page claim names that one path only");
    const next = mergeRound(undefined, [
      { path: "apps/s/endpoints.html", verdict: "current", writer: "agent", kind: "current reference", why: "w.", leftover_part: "Example calls", mover: "misc" },
      { path: "apps/s/other.html", verdict: "leftover", writer: "agent", kind: "job report", why: "w.", mover: "misc" },
    ], [], [page("apps/s/endpoints.html"), page("apps/s/other.html")], iso(0), "r", agents, claims);
    assert.deepEqual(next.rows.map(one => [one.path, one.mover]), [["apps/s/endpoints.html", "one"], ["apps/s/other.html", "misc"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("told_at is the first Area review run that handed the row over, never the merge, and a row no review handed counts as not told (c283)", () => {
  // Search product's review read the file at 22:12:28Z and the merge wrote its png rows at 22:12:40Z, so the next review is the first to hand them.
  const merged = iso(48), review = (hoursAgo: number, handed: string[], mover = "api-portal"): ReviewRun => ({ mover, at: now - hoursAgo * 3_600_000, handed: new Set(handed) });
  const page = row("apps/a/s.html", "leftover", 48, { first_seen_leftover: merged, told_at: null });
  const part = row("apps/a/q.html", "current", 48, { leftover_part: "Review of 11-30" });
  const file = row("apps/a/assets/one.png", "leftover", 48, { first_seen_leftover: merged, told_at: merged });
  const runs = [review(48.01, ["leftover:apps/a/s.html", "leftover_files:apps/a/assets"]), review(24, ["leftover:apps/a/s.html", "leftover_part:apps/a/q.html", "leftover_files:apps/a/assets"]),
    review(0.5, ["leftover:apps/a/s.html"]), review(30, ["leftover:apps/a/s.html"], "crawler-guy")];
  const told = withToldAt(ledger([page, part, row("apps/a/x.html", "current")], 10, [file]), runs);
  assert.deepEqual(told.rows.map(one => [one.path, one.told_at]), [["apps/a/s.html", iso(24)], ["apps/a/q.html", iso(24)], ["apps/a/x.html", null]], "the run 36 s before the merge handed nothing new");
  assert.equal(told.files![0]!.told_at, iso(24), "a file is handed by its folder's item, and a told_at set at the merge is replaced");
  const unhanded = withToldAt(ledger([{ ...page, mover: "" }], 10), runs);
  assert.equal(unhanded.rows[0]!.told_at, null, "a row with no mover is handed by no review");
  const live = [page.path].map(path => ({ path, title: path, updated: now - 100 * 3_600_000, stub: false }));
  assert.equal(coreLights(ledger([{ ...page, told_at: null, first_seen_leftover: iso(100) }]), live, now, []).lights[1]!.value, 0, "a leftover no review handed is not counted as left in place");
  const full = Array.from({ length: 20 }, (_, i) => review(i * 24, []));
  assert.equal(withToldAt(ledger([{ ...page, told_at: iso(600) }]), full).rows[0]!.told_at, iso(600), "a handing that fell off the full run list keeps its told_at");
  assert.equal(factsOpen({ keep_facts: { facts: ["f"], page: "apps/a/x.html" } }), true, "a row no answer reached keeps its facts open");
});

test("a current page's leftover part keeps the reader's cause_hint, which its mover's item ends with (12-06)", () => {
  // On 12-06 agent factory cut its dated parts and kept the 2 memory entries that asked for them, since no part row carried a cause.
  const next = mergeRound(undefined, [{ path: "apps/a/p.html", verdict: "current", kind: "current reference", why: "w.", writer: "agent", leftover_part: "Old run", cause_hint: "A memory entry asks for the counts." },
    { path: "apps/a/q.html", verdict: "current", kind: "current reference", why: "w.", writer: "agent", leftover_part: null, cause_hint: "stray" }], [], [page("apps/a/p.html"), page("apps/a/q.html")], iso(0), "r");
  assert.deepEqual(next.rows.map(one => [one.path, one.cause_hint]), [["apps/a/p.html", "A memory entry asks for the counts."], ["apps/a/q.html", null]]);
});

test("a current page's leftover part keeps its facts to keep in the ledger (c283)", () => {
  const facts = { facts: ["a fact"], page: "apps/a/ref.html" };
  const next = mergeRound(undefined, [{ path: "apps/a/p.html", verdict: "current", kind: "current reference", why: "w.", writer: "agent", leftover_part: "Old run", keep_facts: facts },
    { path: "apps/a/q.html", verdict: "current", kind: "current reference", why: "w.", writer: "agent", leftover_part: null, keep_facts: facts }], [], [page("apps/a/p.html"), page("apps/a/q.html")], iso(0), "r");
  assert.deepEqual(next.rows.map(one => [one.path, one.keep_facts]), [["apps/a/p.html", facts], ["apps/a/q.html", null]]);
});

test("a new page whose subject an older page covers becomes its writer's leftover and counts inside the leftovers light, until superseded to that page (p596)", () => {
  const owner = "apps/api-portal/platform/auth-keys.html", sibling = "apps/api-portal/key-revoke.html";
  const live = [page(owner, 300), page(sibling, 2), page("apps/api-portal/usage.html", 3), page("apps/api-portal/newer.html", 1)];
  const fresh = { [sibling]: iso(5), "apps/api-portal/usage.html": iso(4), "apps/api-portal/newer.html": iso(1) };
  const read = [
    { path: sibling, verdict: "current", kind: "current reference", why: "Both pages say how a key is refused.", writer: "api-portal (t:1)", covered_by: owner },
    { path: "apps/api-portal/usage.html", verdict: "current", kind: "current reference", why: "w.", writer: "api-portal (t:2)", covered_by: "apps/api-portal/newer.html" },
    { path: "apps/api-portal/newer.html", verdict: "current", kind: "current reference", why: "w.", writer: "api-portal (t:3)", covered_by: null },
    { path: "apps/api-portal/stale.html", verdict: "current", kind: "current reference", why: "w.", writer: "api-portal (t:4)", covered_by: owner },
  ];
  const next = mergeRound(undefined, read, read.map(one => one.path), [...live, page("apps/api-portal/stale.html", 200)], iso(0), "r", new Set(["api-portal", "crawler-guy"]), [{ folder: "apps/api-portal", agent: "crawler-guy" }], fresh);
  const by = new Map(next.rows.map(one => [one.path, one]));
  assert.deepEqual([by.get(sibling)!.verdict, by.get(sibling)!.kind, by.get(sibling)!.covered_by, by.get(sibling)!.mover, by.get(sibling)!.move_to, by.get(sibling)!.created_at],
    ["leftover", "beside its owner", owner, "api-portal", { where: "supersede to", path: owner }, iso(5)], "its writer moves it, over the folder's claim");
  assert.equal(by.get("apps/api-portal/usage.html")!.covered_by, null, "the page named as covering it must have stood before it");
  assert.equal(by.get("apps/api-portal/stale.html")!.covered_by, null, "a page outside the plan's new pages is never counted");
  assert.equal(by.get("apps/api-portal/usage.html")!.verdict, "current");
  const lit = coreLights(next, live, now, []);
  assert.equal(lit.metrics.new_pages_beside_owner, 1);
  assert.equal(lit.lights.length, 3, "inside the leftovers light (c133)");
  assert.match(String(lit.lights[0]!.value), /^1: api-portal 1; 1 of them are new pages whose facts belong on an older page/);
  assert.equal(lit.lights[0]!.color, "red");
  assert.match(lit.flagged.find(one => one.kind === "beside_owner")!.excerpt, /Put its facts on apps\/api-portal\/platform\/auth-keys\.html as a section, then supersede it/);
  const review = leftoverReview({ id: "ag_api-portal", slug: "api-portal" }, leftoversOf(next).rows, new Set(live.map(one => one.path)));
  assert.match(review.flagged.find(one => one.kind === "wiki_leftover")!.excerpt, /supersede it to that page with POST \/wiki\/api\/agent\/supersede \{path: "apps\/api-portal\/key-revoke\.html", by: "apps\/api-portal\/platform\/auth-keys\.html"/);
  const done = coreLights(next, live.map(one => one.path === sibling ? { ...one, superseded_by: owner } : one), now, []);
  assert.equal(done.metrics.new_pages_beside_owner, 0, "superseded to the older page, it no longer counts as beside it");
  assert.equal(createdAt({ ts: "2026-12-05T20:00:00Z" }, "2026-12-05"), "2026-12-05T20:00:00Z");
  assert.equal(createdAt({ ts: "2026-12-05T20:00:00Z" }, "2026-10-22"), "2026-10-22T00:00:00.000Z", "a page written on disk before its first revision is old");
});

test("with a round over 36 h old, the count of new pages beside an older page reads not measured with the leftovers light (p596)", () => {
  const owner = "apps/api-portal/platform/auth-keys.html", sibling = "apps/api-portal/key-revoke.html";
  const old = ledger([row(owner, "current", 40), row(sibling, "leftover", 40, { covered_by: owner, kind: "beside its owner", move_to: { where: "supersede to", path: owner } })], 40);
  const got = coreLights(old, [page(owner, 300), page(sibling, 50)], now, []);
  assert.deepEqual([got.lights[0]!.value, got.lights[0]!.color], ["not measured, newest round is 40 h old", "amber"]);
  assert.equal(got.metrics.new_pages_beside_owner, undefined);
});

test("a page edited between a round's plan and its merge is read again in the next plan, since its row's read_at is the plan time (12-06)", () => {
  // The reader reads after the plan; an edit before the merge may be newer than what it read, so its old part must not look read after it.
  const path = "domains/devops/sw-factory/how-to/release.html";
  const next = mergeRound(undefined, [{ path, verdict: "current", kind: "runbook", why: "w.", writer: "agent-factory (t:1)", leftover_part: "The dated readings" }],
    [path], [page(path, 2)], iso(1), "r", new Set(["agent-factory"]), [], {}, iso(3));
  assert.equal(next.rows[0]!.read_at, iso(3));
  assert.equal(next.at, iso(1), "the ledger keeps its merge time");
  assert.deepEqual(planPaths(next, [page(path, 2)]), [path]);
});

test("the revision feed sets a page's change time when an edit left its front matter updated as it was, and plan reads it again (12-06)", async () => {
  // On 12-05 d13's job cut release.html's part at 21:27:47Z, and the page's front matter still read 14:04:35Z.
  const path = "domains/devops/sw-factory/how-to/release.html";
  const get = (async (url: string) => new Response(JSON.stringify(String(url).includes("/changes?") && String(url).includes("path=domains/")
    ? { changes: [{ path, ts: iso(2) }, { path, ts: iso(30) }] } : String(url).includes("domains%2F") ? { results: [{ path, status: "current", updated: iso(14) }] } : { results: [], changes: [] }))) as unknown as typeof fetch;
  const live = (await livePaths("http://127.0.0.1:1", get, now - 48 * 3_600_000))!;
  assert.equal(live.get(path), now - 2 * 3_600_000);
  assert.deepEqual(live.edits.get(path), [{ at: now - 30 * 3_600_000, by: "unknown" }, { at: now - 2 * 3_600_000, by: "unknown" }], "each revision keeps its author, oldest first");
  assert.equal(withRevisions(now - 14 * 3_600_000, undefined), now - 14 * 3_600_000);
  const read = ledger([row(path, "current", 3, { leftover_part: "The dated readings" })]);
  assert.deepEqual(planPaths(read, [{ ...page(path, 14), updated: live.get(path) }]), [path]);
  assert.equal(changesSince(read, now), Date.parse(iso(3)));
  assert.equal(changesSince(undefined, now), now - FULL_PASS_DAYS * 24 * 3_600_000);
});

test("merge drops a facts section that a leftover part of the target page cuts, and says why on the row (12-06, Crawler guy)", () => {
  // On 12-06 Crawler guy's target-10k facts were bound for "Tables the study wrote" on identity-quota.html, which that page's part row cut.
  const target = "apps/crawler-v3/identity-quota.html";
  const keep = (name: string, section: string) => ({ path: `apps/crawler-v3/${name}.html`, verdict: "leftover", kind: "one-off study", why: "w.", writer: "crawler-guy", mover: "crawler-guy",
    move_to: { where: "writer folder", path: "agents/crawler-guy/notes/x.html" }, keep_facts: { facts: ["t1"], page: target, section } });
  const part = { path: target, verdict: "current", kind: "current reference", why: "w.", writer: "crawler-guy",
    leftover_part: "'Measured numbers, 2026-08-24' through 'Claims withdrawn' (also 'What the study ruled out' and 'Tables the study wrote')" };
  const live = [page(target), page("apps/crawler-v3/target-10k.html"), page("apps/crawler-v3/other.html")];
  const next = mergeRound(undefined, [keep("target-10k", "tables  the Study wrote"), keep("other", "Run command"), part], [], live, iso(0), "r", new Set(["crawler-guy"]));
  const cut = next.rows.find(one => one.path === "apps/crawler-v3/target-10k.html")!.keep_facts!;
  assert.equal(cut.section, null);
  assert.match(cut.section_cut!, /^apps\/crawler-v3\/identity-quota\.html's leftover part \("'Measured numbers.*"\) cuts the section "tables  the Study wrote"/);
  assert.equal(next.rows.find(one => one.path === "apps/crawler-v3/other.html")!.keep_facts!.section, "Run command", "a section the part does not hold stays");
  const later = mergeRound(mergeRound(undefined, [keep("target-10k", "tables the study wrote")], [], live, iso(0), "r"), [part], [], live, iso(0), "r2");
  assert.equal(later.rows.find(one => one.path === "apps/crawler-v3/target-10k.html")!.keep_facts!.section, null, "a part read in a later round drops the section too");
  assert.deepEqual(sectionsNotCut(next.rows), next.rows, "a second pass changes nothing");
});

test("plan reads the page of every row's open facts, and a reader that finds each fact there closes the row in the merge (12-06, Crawler guy)", () => {
  // On 12-06 Crawler guy's edit of identity-quota.html closed its target-10k row, and no reader had ever read that page for the fact.
  const target = "apps/crawler-v3/identity-quota.html", moved = "apps/crawler-v3/target-10k.html";
  const keep = { facts: ["fleetlab_surv_probe still exists", "fleetlab_429_probe still exists"], page: target };
  const before = ledger([row(moved, "leftover", 30, { mover: "crawler-guy", keep_facts: keep }), row(target, "current", 2)]);
  const live = [page(target, 50), ...Array.from({ length: 20 }, (_, i) => page(`apps/z/p${i}.html`, 400))];
  assert.ok(planPaths({ ...before, rows: [...before.rows, ...live.slice(1).map(one => row(one.path, "current", 2))] }, live).includes(target), "a page read 2 h ago is read again for the facts");
  assert.deepEqual([...factsToCheck(before)], [[target, [{ for: moved, facts: keep.facts }]]]);
  const reread = { path: target, verdict: "current", kind: "current reference", why: "w.", writer: "agent" };
  const missing = mergeRound(before, [{ ...reread, facts_check: [{ for: moved, fact: keep.facts[0]!, found: true }, { for: moved, fact: keep.facts[1]!, found: false }] }], [target], live, iso(0), "r", new Set(["crawler-guy"]), [], {}, iso(1));
  const half = missing.rows.find(one => one.path === moved)!;
  assert.deepEqual(half.facts_answers, [{ fact: keep.facts[0], answer: "found", page: target, at: iso(1) }]);
  assert.equal(half.facts_closed_at ?? null, null, "one fact still missing keeps the row");
  assert.deepEqual([...factsToCheck(missing)], [[target, [{ for: moved, facts: [keep.facts[1]] }]]], "the next plan asks only for the missing fact");
  const elsewhere = mergeRound(missing, [{ ...reread, path: "apps/z/p1.html", facts_check: [{ for: moved, fact: keep.facts[1]!, found: true }] }], [], live, iso(0), "r", new Set(["crawler-guy"]));
  assert.equal(elsewhere.rows.some(one => one.path === moved), true, "a reader of another page answers nothing");
  const found = mergeRound(missing, [{ ...reread, facts_check: [{ for: moved, fact: keep.facts[1]!, found: true }] }], [target], live, iso(0), "r2", new Set(["crawler-guy"]));
  assert.equal(found.rows.some(one => one.path === moved), false, "every fact found: the moved page's row drops out");
  assert.deepEqual(found.round!.facts_closed, [{ path: moved, page: target, answers: [...half.facts_answers!, { fact: keep.facts[1], answer: "found", page: target, at: iso(0) }] }]);
});

test("a mover's report that drops facts with a reason closes the row with the facts a reader found, and a drop with no reason is refused (12-06)", () => {
  const target = "domains/devops/env-and-secrets/index.html", moved = "domains/devops/env-and-secrets/railway-breach.html";
  const keep = { facts: ["one", "two", "three"], page: target };
  const base = ledger([row(moved, "leftover", 30, { mover: "agent-factory", keep_facts: keep })]);
  assert.throws(() => answerFacts(base, moved, [{ fact: 2, why: " " }], "agent-factory", iso(0)), /gives no reason/);
  assert.throws(() => answerFacts(base, moved, [{ fact: 4, why: "w" }], "agent-factory", iso(0)), /lists no fact 4/);
  const dropped = answerFacts(base, moved, [{ fact: 2, why: "no longer true" }, { fact: "three", why: "newer lines replace it" }], "agent-factory", iso(0));
  const one = dropped.rows[0]!;
  assert.deepEqual(one.facts_answers!.map(answer => [answer.fact, answer.answer]), [["two", "dropped"], ["three", "dropped"]]);
  assert.equal(coreLights(dropped, [page(target)], now).metrics.facts_to_keep, 1, "fact one waits for a reader");
  assert.match(coreLights(dropped, [page(target)], now).flagged.find(flag => flag.kind === "facts_to_keep")!.excerpt, /Put 1 facts on /);
  const closed = mergeRound(dropped, [{ path: target, verdict: "current", kind: "current reference", why: "w.", writer: "agent", facts_check: [{ for: moved, fact: "one", found: true }] }], [target], [page(target)], iso(0), "r");
  assert.equal(closed.rows.some(row => row.path === moved), false);
  assert.deepEqual(closed.round!.facts_closed!.map(row => row.answers.map(answer => answer.answer)), [["dropped", "dropped", "found"]]);
  const none = answerFacts(base, moved, [1, 2, 3].map(fact => ({ fact, why: "none kept: the incident is over" })), "agent-factory", iso(0));
  assert.equal(coreLights(none, [page(target)], now).metrics.facts_to_keep, 0, "none kept, each with its reason, closes the row");
  assert.deepEqual(mergeRound(none, [], [], [page(target)], iso(0), "r").rows, []);
});

test("a fact to keep with no answer survives a hand edit that nulls it and a reread that leaves it out (12-06, agent factory's d13 job)", () => {
  const target = "apps/slack-green/ab-tests.html", moved = "projects/slack-green-ab-tests/index.html";
  const keep = { facts: ["one", "two", "three"], page: target };
  const written = ledger([row(moved, "leftover", 30, { mover: "", keep_facts: keep, facts_answers: [{ fact: "one", answer: "found", page: target, at: iso(20) }] })]);
  // On 12-06 at 06:35 KST the d13 job set keep_facts to null on this row after placing its facts, before any reader found two of them.
  const nulled = { ...written, rows: [{ ...written.rows[0]!, keep_facts: null }] };
  const back = withFactsKept(nulled, written);
  assert.deepEqual(back.restored, [{ path: moved, facts: ["two", "three"] }]);
  assert.deepEqual(back.ledger!.rows[0]!.keep_facts, { facts: ["two", "three"], page: target });
  assert.equal(coreLights(back.ledger, [page(target)], now).metrics.facts_to_keep, 1);
  assert.deepEqual(withFactsKept({ ...written, rows: [] }, written).restored, [{ path: moved, facts: ["two", "three"] }], "a row cut whole comes back");
  const answered = answerFacts(written, moved, [{ fact: 2, why: "no longer true" }], "slack-green", iso(1));
  assert.deepEqual(withFactsKept(answered, written).restored, [], "a drop with a reason is an answer");
  assert.deepEqual(withFactsKept(written, written).restored, []);
  assert.equal(withFactsKept(nulled, undefined).ledger, nulled, "with no rows.json from the last merge the ledger stays as it is");
  const merged = mergeRound(nulled, [], [], [page(target)], iso(0), "r2");
  assert.deepEqual(merged.rows, [], "without the restore the merge prunes the row, which is the loss this guards");
  assert.deepEqual(mergeRound(back.ledger, [], [], [page(target)], iso(0), "r2").rows.map(one => one.path), [moved]);
});

test("a reader that reads a leftover again and leaves out its open facts keeps them, and a fact it lists again keeps its answer (12-06)", () => {
  const path = "apps/a/survey.html", target = "apps/a/index.html";
  const keep = { facts: ["one", "two"], page: target };
  const before = ledger([row(path, "leftover", 30, { keep_facts: keep, facts_answers: [{ fact: "one", answer: "found", page: target, at: iso(20) }] })]);
  const reread = { path, verdict: "leftover", kind: "survey", why: "w.", writer: "api-portal", mover: "api-portal", move_to: { where: "writer folder", path: "agents/api-portal/notes/survey.html" } };
  const none = mergeRound(before, [reread], [path], [page(path), page(target)], iso(0), "r", new Set(["api-portal"]));
  assert.deepEqual(none.rows.find(one => one.path === path)!.keep_facts, { facts: ["two"], page: target }, "a reread with no facts keeps the open one");
  const other = mergeRound(before, [{ ...reread, keep_facts: { facts: ["one", "three"], page: target } }], [path], [page(path), page(target)], iso(0), "r", new Set(["api-portal"]));
  const got = other.rows.find(one => one.path === path)!;
  assert.deepEqual(got.keep_facts!.facts, ["one", "three", "two"]);
  assert.deepEqual(got.facts_answers!.map(answer => answer.fact), ["one"]);
  assert.equal(factsAfterRead(before.rows[0], null, false), null, "a page now current with no leftover part keeps its facts on itself");
});
