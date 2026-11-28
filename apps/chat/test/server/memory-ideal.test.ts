/**
 * `scripts/duties/memory-ideal.ts`: an agent's memory row lives in its own folder and one store check serves the agent, its Area review
 * and agent factory's d3.
 * 1. The row is read from `<agents dir>/<slug>/memory-ideal.json`; a file that is no JSON, or whose example does not hold its own match
 *    words, does not read. On 11-27 a new gpt-guy row matched on the metric key "corrections_unsaved" while its store said "unsaved owner
 *    corrections".
 * 2. The agent's own command prints each miss with the two ways to settle it and exits 1, then exits 0 once the agent restated its row.
 *    The case is CRM developer VP's on 11-28 at 08:09 KST: its review moved the seed command out of the walk entry into another entry, the
 *    row still wanted both in one, and d3 turned red an hour after its last fix.
 * 3. The Area review precheck flags its own agent's misses to the review job and names the command in the hand-off, so the agent that
 *    rewrites memory hears of the miss in that review.
 * 4. d3's precheck reads each agent's row from its folder, lists a change the agent made to its row as no miss, and reads a broken row as
 *    off its ideal.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/memory-ideal.test.ts
 */
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { putMemory } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import type { HarnessEntry } from "../../../../packages/pi-harness/src/core/store.ts";
import { areaReview } from "../../scripts/duties/area-review.ts";
import { gradeStore, readRow, rowFaults, rowPath, selfCheck, type IdealRow, type StoreEntry } from "../../scripts/duties/memory-ideal.ts";

const SCRIPTS = join(import.meta.dirname, "../../scripts/duties");
const root = mkdtempSync(join(tmpdir(), "memory-ideal-"));
after(() => rmSync(root, { recursive: true, force: true }));

const entry = (id: string, title: string, content: string): HarnessEntry => ({
  id, kind: "memory", title, content, path: "general", scope: "local", reference: {}, arguments: {}, metadata: {}, source: "agent",
  created_at: "2026-11-25T00:00:00Z", updated_at: "2026-11-28T00:00:00Z", version: 1,
});
const stored = (title: string, content: string): StoreEntry => ({ id: title, kind: "memory", title, content });

/** An agents dir with one agent's store and, when given, its row. */
function agentsDir(name: string, slug: string, entries: readonly HarnessEntry[], row?: unknown): string {
  const dir = join(root, name);
  mkdirSync(join(dir, slug, "harness"), { recursive: true });
  putMemory(join(dir, slug, "harness"), entries);
  if (row !== undefined) writeFileSync(rowPath(dir, slug), typeof row === "string" ? row : JSON.stringify(row));
  return dir;
}

// CRM developer VP's two entries as its store held them after its 11-28 review, and the expected entry as the row held it before the fix.
const WALK = entry("walking_admin_v2", "Walking Admin v2 and convex/gtm locally on us-metal02: box load and sign-in (crm/admin, v2)",
  "Check box load first. Seed a world as the fresh local GTM world entry says. Sign in by impersonation in one box Chrome tab: open localhost:5174/api/agent/impersonate?email=test@konti.bot, then open localhost:5177/login in the same tab.");
const SEED = entry("fresh_local_gtm_world", "Fresh local GTM world for Admin walks: seed, forced pauses, load runs (crm/gtm, v7)",
  "Seed with `npx convex run dev/gtmWorld:seed '{}'` (convex/dev/gtmWorld.ts): a 16-lead list, a two-arm sequence and mailboxes seed-a/seed-b@gtmseed.example.com.");
const WALK_ROW = {
  kind: "memory", title: "Walking Admin v2 and convex/gtm locally: seed a GTM world and sign in by impersonation", match: ["dev/gtmworld:seed", "impersonate"],
  example: "npx convex run dev/gtmWorld:seed '{}' makes a 16-lead list. Sign in with one box Chrome tab at localhost:5174/api/agent/impersonate?email=test@konti.bot.",
};

test("a row is read from the agent's own folder, and one that is no JSON or breaks its own words does not read", () => {
  const dir = agentsDir("read", "seo", [], { agent: "ag_seo", expected: [{ title: "Quiet work only", match: ["quiet", "launch"], example: "Quiet authority work until the launch." }] });
  const read = readRow(dir, "seo");
  assert.ok("row" in read && read.row.expected?.[0]?.title === "Quiet work only");
  assert.deepEqual(readRow(dir, "vent"), { missing: true }, "an agent with no row file has no row yet");
  const broken = readRow(agentsDir("broken", "seo", [], "{ not json"), "seo");
  assert.ok("error" in broken && /is not JSON/.test(broken.error), JSON.stringify(broken));

  // gpt-guy's 11-27 row: the match named the metric key, and the example, like the store, said "unsaved owner corrections".
  const gptGuy = { expected: [{ title: "d2 Area review duty", match: ["d2", "area review|area-review", "corrections_unsaved"], example: "d2 Area review runs daily and counts unsaved owner corrections." }] };
  assert.match(rowFaults(gptGuy).join("\n"), /example does not hold its own match words d2 \+ area review\|area-review \+ corrections_unsaved/);
  assert.deepEqual(rowFaults({ expected: [{ ...gptGuy.expected[0]!, match: ["d2", "area review|area-review", "unsaved"] }] }), []);
  assert.match(rowFaults({ questions: [{ q: "May you buy a list?", answer: "The owner ruled paid lists out.", match: ["no|not|never"] }] }).join("\n"), /question 1: its answer does not hold its own match words/);
  assert.match(rowFaults({ expected: [{ title: "No words", match: [] }] }).join("\n"), /has no match words/);
  const faulty = readRow(agentsDir("faulty", "gpt-guy", [], gptGuy), "gpt-guy");
  assert.ok("error" in faulty && /example does not hold/.test(faulty.error));
});

test("the agent's own command prints a moved fact with how to settle it and exits 1, then exits 0 once the row is restated", () => {
  const dir = agentsDir("crm", "crm-developer-vp", [WALK, SEED], { agent: "ag_crm-developer-vp", expected: [WALK_ROW], changes: [] });
  const run = () => spawnSync(process.execPath, [join(SCRIPTS, "memory-ideal.ts"), "--agent", "ag_crm-developer-vp", "--agents-dir", dir, "--ideal", join(root, "no-ideal.json")], { encoding: "utf8" });
  const miss = run();
  assert.equal(miss.status, 1, miss.stdout + miss.stderr);
  assert.match(miss.stdout, /^1 to settle before you end:/);
  assert.match(miss.stdout, /No memory entry holds "Walking Admin v2 and convex\/gtm locally: seed a GTM world and sign in by impersonation": the check wants the words dev\/gtmworld:seed \+ impersonate in one entry/);
  assert.ok(miss.stdout.includes(`change this expected entry in ${rowPath(dir, "crm-developer-vp")}`), "the line names the row file the agent edits");
  assert.match(miss.stdout, /`changes` list/);

  // What the agent does when the entry was split on purpose: it restates the expected entry in its row and says why.
  const restated: IdealRow = {
    agent: "ag_crm-developer-vp",
    expected: [{ ...WALK_ROW, match: ["seed", "impersonat"], example: "Seed a world as the fresh local GTM world entry says, then sign in by impersonation at localhost:5174/api/agent/impersonate." }],
    changes: [{ at: "2026-11-28T08:20:00+09:00", what: "walk entry: match seed + impersonat", why: "the 11-28 review moved the seed command into the fresh local GTM world entry" }],
  };
  writeFileSync(rowPath(dir, "crm-developer-vp"), JSON.stringify(restated));
  const ok = run();
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /holds every entry its row .*memory-ideal\.json expects and nothing it must not/);

  const none = spawnSync(process.execPath, [join(SCRIPTS, "memory-ideal.ts"), "--agent", "vent", "--agents-dir", dir], { encoding: "utf8" });
  assert.equal(none.status, 0);
  assert.match(none.stdout, /has no memory row yet/);
});

test("a dropped reason, a scratch entry and a secret each get their own line, and a store that holds its row gets none", () => {
  // seo on 11-28 at 07:31 KST: its review shortened the cookies rule and dropped why (Google revokes copied cookies and signs him out).
  const row: IdealRow = { expected: [{ title: "Copied Google cookies sign the owner out", match: ["google", "cookies", "revok|sign him out"], example: "Google session cookies copied off the owner's Mac get revoked and sign him out." }] };
  const shortened = gradeStore([stored("Search Console request window", "Never copy Google cookies off the Mac; drive Google pages through Aside.")], row);
  assert.deepEqual(shortened.missing.map(exp => exp.title), ["Copied Google cookies sign the owner out"]);
  assert.equal(shortened.on, false);
  const kept = gradeStore([stored("Search Console request window", "Never copy Google cookies off the Mac: Google revokes them and signs him out (10-30).")], row);
  assert.equal(kept.on, true);

  const dir = agentsDir("lines", "seo", [
    entry("cookies", "Google cookies", "Copied Google cookies get revoked and sign him out."),
    entry("state", "Session state: p14 fixes", "p14 done, p15 open."),
    entry("key", "Crawler key", "api_key: sk-abcdefghijklmnopqrstuvwxyz0123"),
  ], row);
  const check = selfCheck(dir, "seo");
  assert.ok(check.state === "checked");
  assert.equal(check.grade.on, false);
  assert.equal(check.lines.length, 2);
  assert.match(check.lines.join("\n"), /"Crawler key" holds what memory must not \(secret value/);
  assert.match(check.lines.join("\n"), /"Session state: p14 fixes" is session state/);
});

test("the Area review flags its own agent's misses, names the command in the hand-off, and counts nothing for an agent with no row", () => {
  const now = Date.parse("2026-11-29T00:00:00Z");
  const base = { agent: { id: "ag_crm-developer-vp", slug: "crm-developer-vp", name: "CRM developer VP", room: "dm_crm" }, corrections: [], memory: {}, posts: [], folderTimes: [], now };
  const dir = agentsDir("review", "crm-developer-vp", [WALK, SEED], { expected: [WALK_ROW] });
  const review = areaReview({ ...base, memoryRow: selfCheck(dir, "crm-developer-vp") });
  assert.equal(review.metrics.memory_off_row, 1);
  const [handOff, miss] = review.flagged;
  assert.equal(handOff!.kind, "area_review");
  assert.match(handOff!.excerpt, /scripts\/duties\/memory-ideal\.ts --agent crm-developer-vp` and settle each line it prints before you end/);
  assert.ok(handOff!.excerpt.includes(rowPath(dir, "crm-developer-vp")), "the hand-off names the row file");
  assert.equal(miss!.kind, "memory_off_row");
  assert.match(miss!.excerpt, /^No memory entry holds "Walking Admin v2/);

  const held = areaReview({ ...base, memoryRow: selfCheck(agentsDir("review-ok", "crm-developer-vp", [SEED, { ...WALK, content: `${WALK.content} Seed: dev/gtmWorld:seed.` }], { expected: [WALK_ROW] }), "crm-developer-vp") });
  assert.equal(held.metrics.memory_off_row, 0);
  assert.deepEqual(held.flagged.map(flag => flag.kind), ["area_review"]);

  const broken = areaReview({ ...base, memoryRow: selfCheck(agentsDir("review-broken", "crm-developer-vp", [WALK], "{"), "crm-developer-vp") });
  assert.equal(broken.metrics.memory_off_row, 1);
  assert.match(broken.flagged[1]!.excerpt, /^Your memory row does not read/);

  const noRow = areaReview({ ...base, memoryRow: selfCheck(agentsDir("review-none", "crm-developer-vp", [WALK]), "crm-developer-vp") });
  assert.equal("memory_off_row" in noRow.metrics, false, "an agent with no row yet has nothing to measure");
  assert.doesNotMatch(noRow.flagged[0]!.excerpt, /memory-ideal\.ts/);
  assert.equal("memory_off_row" in areaReview(base).metrics, false, "an agent on another box is not read against its row");
});

test("d3 reads each agent's row from its folder, lists a row change as no miss, and reads a broken row as off its ideal", () => {
  const dir = join(root, "d3");
  const agent = (slug: string) => ({ id: `ag_${slug}`, slug, name: slug, room: `dm_${slug}`, workThread: `w-${slug}`, host: "us-metal02", home: "/tmp", createdAt: 0, archived: false });
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "agents.json"), JSON.stringify({ v: 1, aliases: {}, agents: [agent("crm-developer-vp"), agent("seo"), agent("vent")] }));
  const changedAt = new Date(Date.now() - 3_600_000).toISOString();
  agentsDir("d3/agents", "crm-developer-vp", [WALK, SEED], {
    expected: [{ ...WALK_ROW, match: ["seed", "impersonat"], example: "Seed a world, then sign in by impersonation." }],
    changes: [{ at: changedAt, what: "walk entry: match seed + impersonat", why: "the review moved the seed command into the fresh local GTM world entry" }],
  });
  agentsDir("d3/agents", "seo", [entry("cookies", "Google cookies", "Copied Google cookies get revoked.")], "{ not json");
  agentsDir("d3/agents", "vent", [WALK], { expected: [WALK_ROW] });
  // A row left in ideal.json is no longer read: the row in the agent's folder rules.
  writeFileSync(join(dir, "ideal.json"), JSON.stringify({ general_corrections: [], agents: [{ agent: "ag_vent", slug: "vent", expected: [] }, { agent: "ag_seo", slug: "seo", expected: [{ title: "Cookies", match: ["cookies"] }] }] }));
  writeFileSync(join(dir, "corrections.json"), JSON.stringify({ corrections: [] }));
  const out = join(dir, "out.json");
  execFileSync(process.execPath, ["--import", "tsx", join(SCRIPTS, "agent-memory.ts"), "--no-recall", "--data-dir", join(dir, "data"), "--agents-dir", join(dir, "agents"),
    "--ideal", join(dir, "ideal.json"), "--corrections", join(dir, "corrections.json"), "--server", "http://127.0.0.1:9"], { env: { ...process.env, OUTPUT_FILE: out } });
  const output = JSON.parse(readFileSync(out, "utf8")) as { metrics: Record<string, number>; flagged: { kind: string; excerpt: string }[] };
  assert.equal(output.metrics.agents_real, 3);
  assert.equal(output.metrics.agents_on_ideal, 1, "crm-developer-vp holds its restated row; seo's row does not read and vent misses its entry");
  const flags = (kind: string) => output.flagged.filter(flag => flag.kind === kind).map(flag => flag.excerpt);
  assert.equal(flags("ideal_row_changed").length, 1);
  assert.match(flags("ideal_row_changed")[0]!, /^crm-developer-vp changed its row at .*: walk entry: match seed \+ impersonat, because the review moved the seed command/);
  assert.equal(flags("off_ideal").length, 2);
  assert.match(flags("off_ideal").join("\n"), /seo has a row that does not read: .*memory-ideal\.json is not JSON/);
  assert.match(flags("off_ideal").join("\n"), /vent misses 1 of 1: Walking Admin v2/);
});
