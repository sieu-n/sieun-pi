/**
 * The docs-current duty helper (scripts/duties/docs-current.ts): a page is current when its last_verified is at or after the newest commit
 * to the code its meta lists, a page with no list is counted apart with the files it cites, and a page that is not current is skipped.
 * A stale page's flag lists every commit since its last_verified: on 11-29 it named only the newest, and 12 of 22 stale pages had 2 to 5.
 * A page judges a listed file by the parts its source_refs name: from 11-28 to 12-04, 59 of 119 stale flags were cleared by a new date alone.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/docs-current.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { codeChanges, codeToolArgs, docsCurrent, pageArgs, partsTouched, readPage, SPACE } from "../../scripts/duties/docs-current.ts";

const page = (meta: object, body = "") => `<!--wiki\n${JSON.stringify(meta)}\n-->\n<h1>t</h1>${body}`;
const exists = (file: string) => file !== "apps/chat/server/gone.ts";
const at = (iso: string) => Date.parse(iso);

test("a page reads its code list from its meta, or else the repo files its text cites, and a superseded page is skipped", () => {
  const listed = readPage(`${SPACE}/reference/a.html`, page({ status: "current", last_verified: "2026-11-25T10:00Z", code: ["packages/pi-host/src/durable/room-tools.ts"] }, "<code>apps/chat/server/app.ts:12</code>"), exists)!;
  assert.deepEqual(listed, { path: `${SPACE}/reference/a.html`, lastVerified: at("2026-11-25T10:00Z"), code: ["packages/pi-host/src/durable/room-tools.ts"], declared: true });
  const cited = readPage(`${SPACE}/how-to/b.html`, page({ last_verified: "2026-11-25T10:00Z" }, "see apps/chat/server/app.ts:12 and apps/chat/server/gone.ts"), exists)!;
  assert.deepEqual(cited.code, ["apps/chat/server/app.ts"]);
  assert.equal(cited.declared, false);
  assert.equal(readPage(`${SPACE}/reference/c.html`, page({ status: "superseded" }), exists), undefined);
});

test("a page with a code list is stale once a commit to that code is newer than its last_verified, and one with no list is counted apart", () => {
  const ref = (name: string, verified: string) => ({ path: `${SPACE}/reference/${name}.html`, lastVerified: at(verified), code: ["x.ts"], declared: true });
  const change = (iso: string) => ({ at: at(iso), sha: "590b9abc45f9", subject: "feat: a change" });
  const out = docsCurrent([
    { page: ref("fresh", "2026-11-25T12:00Z"), changes: [change("2026-11-25T12:00Z"), change("2026-11-25T11:00Z")] },
    { page: ref("stale", "2026-11-24T12:00Z"), changes: [change("2026-11-25T11:00Z")] },
    { page: ref("untouched", "2026-11-20T12:00Z"), changes: [] },
    { page: { path: `${SPACE}/how-to/loose.html`, lastVerified: at("2026-11-25T12:00Z"), code: ["apps/chat/server/app.ts"], declared: false }, changes: [] },
  ]);
  assert.deepEqual(out.metrics, { reference_current_pct: 66.7, stale_pages: 1, pages_without_code: 1, args_mismatch: 0, args_tools_checked: 0, reference_pages_checked: 3, pages_checked: 4 });
  assert.equal(out.n, 4, "n is the pages read");
  assert.deepEqual(out.lights, [
    { label: "reference pages current", value: "66.7%", target: "at least 100%", color: "red" },
    { label: "stale pages", value: 1, target: "at most 0", color: "red" },
    { label: "pages with no code list", value: 1, target: "at most 0", color: "red" },
    { label: "comm tool args wrong", value: "not measured", target: "at most 0", color: "amber" },
  ]);
  assert.equal(docsCurrent([]).n, 0);
  assert.deepEqual(docsCurrent([]).lights.map(one => one.color), ["amber", "amber", "amber", "amber"]);
  assert.deepEqual(out.flagged.map(f => f.kind), ["stale_page", "no_code"]);
  assert.match(out.flagged[0]!.excerpt, /reference\/stale\.html \(last_verified 2026-11-24T12:00Z\) is older than 590b9abc "feat: a change"/);
  assert.match(out.flagged[1]!.excerpt, /its text cites apps\/chat\/server\/app\.ts$/);
});

test("a stale page's flag lists every commit newer than its last_verified, newest first, and a page with no last_verified names the newest", () => {
  const stale = (name: string, verified?: string) => ({ path: `${SPACE}/explanation/${name}.html`, lastVerified: verified ? at(verified) : undefined, code: ["x.ts"], declared: true });
  const changes = [
    { at: at("2026-11-28T09:00Z"), sha: "cccccccc3333", subject: "fix: third" },
    { at: at("2026-11-27T09:00Z"), sha: "bbbbbbbb2222", subject: `fix: second ${"x".repeat(80)}` },
    { at: at("2026-11-26T09:00Z"), sha: "aaaaaaaa1111", subject: "fix: first" },
    { at: at("2026-11-25T09:00Z"), sha: "99999999aaaa", subject: "fix: at the stamp" },
    { at: at("2026-11-24T09:00Z"), sha: "88888888bbbb", subject: "fix: before the stamp" },
  ];
  const out = docsCurrent([{ page: stale("storage", "2026-11-25T09:00Z"), changes }, { page: stale("unstamped"), changes: changes.slice(0, 1) }]);
  assert.equal(out.metrics.stale_pages, 2);
  assert.deepEqual(out.flagged.map(f => f.sig), [`${SPACE}/explanation/storage.html@cccccccc3333`, `${SPACE}/explanation/unstamped.html@cccccccc3333`]);
  assert.equal(out.flagged[0]!.excerpt, `${SPACE}/explanation/storage.html (last_verified 2026-11-25T09:00Z) is older than 3 commits to its declared code, newest first: cccccccc "fix: third" of 2026-11-28T09:00Z, bbbbbbbb "fix: second ${"x".repeat(48)}", aaaaaaaa "fix: first"`);
  assert.equal(out.flagged[1]!.excerpt, `${SPACE}/explanation/unstamped.html (no last_verified) is older than cccccccc "fix: third" of 2026-11-28T09:00Z, which changed its declared code`);
});

const argsTable = (rows: string) => `<table>\n<thead><tr><th>Tool</th><th>Args</th><th>Code</th></tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table>`;
/** The search_messages row of the comm tools page (reference/comm-tools.html) as it read on 11-25, which left out `where`. */
const SEARCH_ROW = '<tr><td><code>search_messages</code></td><td><code>query</code>, <code>from?</code>, <code>place?</code>, <code>in?</code>, <code>after?</code>, <code>before?</code>, <code>sort?</code>, <code>limit?</code> number, <code>cursor?</code>, <code>full?</code> boolean</td><td><code>search-messages.ts</code></td></tr>';

test("an Args table's rows give each tool's args, with ? for an optional one, and a page with no such table has none", () => {
  const html = page({}, `${argsTable(`<tr><td><code>remind_me</code></td><td><code>message_id</code>, <code>in_minutes?</code> number or <code>at?</code> ISO time</td><td><code>later.ts</code></td></tr>
<tr><td><code>stop_work</code></td><td>none</td><td><code>comm.ts</code></td></tr>`)}<table><thead><tr><th>Waste</th><th>Count</th></tr></thead><tbody><tr><td><code>x</code></td><td><code>y</code></td></tr></tbody></table>`);
  assert.deepEqual(pageArgs(html), { remind_me: { message_id: true, in_minutes: false, at: false }, stop_work: {} });
  assert.equal(pageArgs(page({}, "<p>no table</p>")), undefined);
  assert.deepEqual(readPage(`${SPACE}/reference/t.html`, html, exists)!.args, pageArgs(html));
});

test("an Args row that leaves out an arg, names one the code lacks or marks one wrongly optional is an args_mismatch, and an unknown tool is not checked", () => {
  const listed = readPage(`${SPACE}/reference/t.html`, page({ status: "current", code: ["x.ts"] }, argsTable(`<tr><td><code>remind_me</code></td><td><code>message_id?</code>, <code>at?</code>, <code>when?</code></td><td></td></tr>
<tr><td><code>ipython</code></td><td><code>code</code></td><td></td></tr>`)), exists)!;
  const out = docsCurrent([{ page: listed, changes: [] }], { remind_me: { message_id: true, in_minutes: false, at: false } });
  assert.equal(out.metrics.args_mismatch, 3);
  assert.equal(out.metrics.args_tools_checked, 1);
  assert.deepEqual(out.lights[3], { label: "comm tool args wrong", value: 3, target: "at most 0", color: "red" });
  assert.deepEqual(out.flagged.map(f => f.excerpt), [
    `The Args row for remind_me on ${SPACE}/reference/t.html marks \`message_id\` optional, and the code makes it required.`,
    `The Args row for remind_me on ${SPACE}/reference/t.html leaves out \`in_minutes\`, which the code defines.`,
    `The Args row for remind_me on ${SPACE}/reference/t.html names \`when\`, which the code does not define.`,
  ]);
});

test("the comm tools page's search_messages row of 11-25 matches the args the code defines", () => {
  const repo = process.env.SPEC_CLEAN_REPO ?? resolve(import.meta.dirname, "../../../..");
  // The checkout's own code, without the module hook a spec-clean run puts in NODE_OPTIONS.
  const tools = codeToolArgs(repo, { ...process.env, NODE_OPTIONS: "" });
  assert.ok(tools.search_messages, "the code defines search_messages");
  const listed = readPage(`${SPACE}/reference/comm-tools.html`, page({ status: "current", code: ["x.ts"] }, argsTable(SEARCH_ROW)), exists)!;
  assert.deepEqual(docsCurrent([{ page: listed, changes: [] }], tools).flagged.map(f => f.excerpt), []);
});

test("a moved page's stub is skipped, and source_refs give the parts of each listed file", () => {
  assert.equal(readPage(`${SPACE}/design/x.html`, page({ title: "x", moved_to: "agents/agent-factory/notes/x.html" }), exists), undefined);
  assert.equal(readPage(`${SPACE}/design/y.html`, page({ status: "current", superseded_by: "agents/agent-factory/notes/y.html", code: ["a.ts"] }), exists), undefined);
  const listed = readPage(`${SPACE}/reference/r.html`, page({ status: "current", code: ["a.ts", "b.ts"], source_refs: ["sieun-pi:a.ts::foo", "sieun-pi:a.ts::/api/x", "sieun-pi:a.ts::foo", "sieun-pi:b.ts", "sieun-pi:c.ts::gone", "auto-sns-agent:a.ts::bar"] }), exists)!;
  assert.deepEqual(listed.parts, { "a.ts": ["foo", "/api/x"] });
});

test("a cited name's part is its definition as the wiki reads a path::name ref", () => {
  const code = (body: string) => ["import { foo } from \"./x\";", "export function foo() {", `  return ${body};`, "}", "", "export function bar() {", "  return 2;", "}"].join("\n");
  assert.deepEqual(partsTouched(["foo"], "a.ts", code("1"), code("1").replace("return 2", "return 3")), []);
  assert.deepEqual(partsTouched(["foo"], "a.ts", code("1"), code("2")), ["foo"]);
  assert.deepEqual(partsTouched(["foo"], "a.ts", code("1"), code("1").replace("  return 1;", "  // why\n  return 1;")), [], "a comment is no change");
  assert.deepEqual(partsTouched(["foo"], "a.ts", null, code("1")), ["foo"], "a new file adds the part");
  assert.deepEqual(partsTouched(["nowhere"], "a.ts", code("1"), code("2")), [], "a name the file never defines changes nothing");
  const md = ["# Doc", "## Editing a skill", "text", "## Other", "rest"].join("\n");
  assert.deepEqual(partsTouched(["Editing a skill"], "SKILL.md", md, md.replace("rest", "more")), []);
  assert.deepEqual(partsTouched(["Editing a skill"], "SKILL.md", md, md.replace("text", "new text")), ["Editing a skill"]);
});

test("a commit to a listed file counts only when it changes the definition of a name the page cites, and a file with no cited name counts whole", () => {
  const repo = mkdtempSync(join(tmpdir(), "docs-current-"));
  try {
    const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    run("init", "-q", "-b", "main");
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "t");
    const routes = (handler: string, other: string) => [
      "export function routes(app) {",
      "  app.get(\"/api/x\", c => {",
      `    return c.json(${handler});`,
      "  });",
      "  app.get(\"/api/y\", c => {",
      `    return c.json(${other});`,
      "  });",
      "}",
      "",
    ].join("\n");
    const commit = (when: string, files: Record<string, string>, subject: string) => {
      for (const [file, text] of Object.entries(files)) writeFileSync(join(repo, file), text);
      run("add", "-A");
      execFileSync("git", ["-C", repo, "commit", "-q", "-m", subject], { env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
      return run("rev-parse", "HEAD").trim();
    };
    commit("2026-12-01T00:00:00Z", { "routes.ts": routes("1", "1"), "loose.ts": "export const a = 1;\n" }, "start");
    commit("2026-12-02T00:00:00Z", { "routes.ts": routes("1", "2") }, "change /api/y");
    const cited = commit("2026-12-03T00:00:00Z", { "routes.ts": routes("2", "2") }, "change /api/x");
    const loose = commit("2026-12-04T00:00:00Z", { "loose.ts": "export const a = 2;\n" }, "change loose.ts");
    const page = { code: ["routes.ts", "loose.ts"], parts: { "routes.ts": ["/api/x"] } };
    const changes = codeChanges(repo, page, at("2026-12-01T12:00Z"), undefined, "main");
    assert.deepEqual(changes.map(change => [change.sha, change.parts]), [[loose, undefined], [cited, ["/api/x"]]]);
    assert.deepEqual(codeChanges(repo, page, at("2026-12-01T12:00Z"), at("2026-12-02T12:00Z"), "main"), [], "a change outside /api/x does not flag");
    const missing = codeChanges(repo, { code: ["routes.ts"], parts: { "routes.ts": ["notInTheFile"] } }, at("2026-12-01T12:00Z"), undefined, "main");
    assert.equal(missing.length, 0, "a commit that changes no cited definition does not flag");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
