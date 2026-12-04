// Guards the c283 leftover rule of 2026-12-05. Agent factory's first core wiki audit found 68 leftover pages under apps/ and domains/, and
// in 47 of their histories a wiki dream or tidy writer had re-dated the page as checked, so a one-off study kept reading as a verified
// current page. The precheck now leaves each page on agent factory's leftover list out of stale_vs_code, so no dream writer stamps it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { measureDream, type DreamDeps } from "../scripts/duties/wiki-dream.ts";

const NOW = Date.parse("2026-12-05T03:30:00Z");
const STUDY = "apps/api-portal/land-reliability.html";
const PAGE = "apps/api-portal/architecture.html";
const behind = (path: string) => ({ path, title: path, last_verified: "2026-12-01T00:00Z", verified_at: "2026-12-01T00:00:00.000Z",
  staleRefs: [{ ref: "apps/api-portal/src/lib/server/gateway.ts", modified: "2026-12-02T00:00:00.000Z", since: "2026-12-02T00:00:00.000Z" }] });
const LIST = {
  at: "2026-12-04T20:16:57.307Z",
  rows: [{ path: STUDY, title: "Is the api-portal land as safe as a merge queue", writer: "api-portal", verdict: "leftover", kind: "question answer",
    why: "It answers one question.", move_to: { where: "writer folder", path: "agents/api-portal/notes/land-reliability.html" },
    read_at: "2026-12-04T20:16:57.307Z", first_seen_leftover: "2026-12-04T20:16:57.307Z", mover: "api-portal" }],
};

function deps(list: string | undefined): DreamDeps {
  const facts = { hub_orphans: 0, dead_links: 0, session_links: 0, superseded_linked: 0, missing_meta: 0, stale_vs_code: 2, lint_failing_pages: 0, over_core_length: 0 };
  const files: Record<string, string> = {
    corrections: JSON.stringify({ corrections: [] }),
    harness: JSON.stringify({ entries: { memory: {} }, refinements: [] }),
    ledger: JSON.stringify({ classes: {} }),
    ...list === undefined ? {} : { leftovers: list },
  };
  return {
    now: NOW, node: "node", repos: { wiki: "/wiki", pi: "/pi" },
    files: { corrections: "corrections", harness: "harness", ledger: "ledger", agentDir: "/nonexistent-agent-dir", leftovers: "leftovers" },
    readText: async path => { const text = files[path]; if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }); return text; },
    exec: async file => file === "node"
      ? JSON.stringify({ facts, items: [{ kind: "stale_vs_code", path: STUDY }, { kind: "stale_vs_code", path: PAGE }], errors: [], dupPairs: [], signals: [], stale: { stale: [behind(STUDY), behind(PAGE)] } })
      : "",
  };
}

const staleItems = (result: Awaited<ReturnType<typeof measureDream>>): (string | undefined)[] =>
  (result.flagged ?? []).filter(slice => slice.kind === "stale_vs_code").map(slice => slice.item);

test("a page on agent factory's leftover list is left out of stale_vs_code and pages_behind_code, and info counts it", async () => {
  const result = await measureDream(deps(JSON.stringify(LIST)), []);
  assert.deepEqual(staleItems(result), [PAGE], "no dream writer starts on the leftover study");
  assert.equal(result.metrics.pages_behind_code, 1);
  assert.equal(result.info.stale_leftovers, 1);
  assert.equal(result.metrics.source_errors, 0);
});

test("a row with another verdict stays a stale page, and a list that is missing or old is a source error that leaves nothing out", async () => {
  const kept = await measureDream(deps(JSON.stringify({ ...LIST, rows: [{ ...LIST.rows[0], verdict: "keep" }] })), []);
  assert.deepEqual(staleItems(kept), [STUDY, PAGE]);
  for (const list of [undefined, JSON.stringify({ ...LIST, at: "2026-12-01T00:00:00Z" })]) {
    const result = await measureDream(deps(list), []);
    assert.deepEqual(staleItems(result), [STUDY, PAGE]);
    assert.equal(result.metrics.source_errors, 1);
    assert.match((result.flagged ?? []).find(slice => slice.kind === "source_error")?.excerpt ?? "", /^wiki-leftovers\.json: /);
  }
});
