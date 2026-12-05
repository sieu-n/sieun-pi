/**
 * Agent factory's d7 helper (scripts/duties/agent-boards.ts): the agents not keeping their duties, every agent's stuck steps and goal gaps
 * from GET /steps, each listed with why it is stuck, and the readings of duty-health.ts.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-boards.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentBoards, agentPattern, askHeld, asksTo, cardLights, headlineThenWorst, ongoingAsk, dutyCoverage, listedSince, liveDuty, newDuty, overdueDuty, pauseReason, planOpenSince, readAreas, readAsks, readWiki, stalePause,
  standingAgents, wikiClutter,
  type Ask,
} from "../../scripts/duties/agent-boards.ts";
import { blindChecks, dutiesNotKept, dutyColors, lastCalls, lightReads, readPastProblems, readReturns, redAgain, replay, returnsOf, type PastProblem } from "../../scripts/duties/duty-health.ts";
import type { DutyRow, DutyRun, DutySchedule, Light } from "../../web/src/lib/api/shared/duty.ts";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NOW = Date.parse("2026-11-24T00:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("stuck steps and gaps sum over agents, each listed with why", () => {
  const out = agentBoards([
    {
      agent: { id: "ag_seo", name: "seo" },
      steps: { open: 3, stuck: [{ id: "p143", text: "Publish the December batch", status: "blocked", waitUntil: "2026-12-01T00:00:00Z" }], gaps: [{ id: "p2", text: "Clicks reach 1k a day" }] },
    },
    { agent: { id: "ag_vent", name: "vent" }, steps: { open: 2, stuck: [{ id: "p9", text: "Rotate the key", status: "todo", job: "key rotation" }], gaps: [] } },
    { agent: { id: "ag_mcp", name: "mcp" }, steps: { open: 0, stuck: [], gaps: [] } },
  ]);
  assert.deepEqual(out.counts, { open_steps_all: 5, stuck_steps_all: 2, goal_gaps_all: 1, asks_withdrawn_open: 0 });
  assert.deepEqual(out.stuck, { label: "open steps nobody moves or holds for the owner", value: 2, target: "at most 0", color: "red" });
  assert.deepEqual(out.gaps, { label: "open goals short of their target with no live job", value: 1, target: "at most 0", color: "red" });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig]), [["stuck_step", "ag_seo/p143"], ["goal_gap", "ag_seo/p2"], ["stuck_step", "ag_vent/p9"]]);
  assert.match(out.flagged[0]!.excerpt, /no job, waits until 2026-12-01/);
  assert.match(out.flagged[2]!.excerpt, /job key rotation not at work/);
  const none = agentBoards([]);
  assert.deepEqual([none.stuck, none.gaps].map(each => [each.value, each.color]), [["not measured", "amber"], ["not measured", "amber"]], "a run that read no agent measured nothing");
});

test("each ask an agent withdrew that still waits on the owner is counted and listed with its why", () => {
  const ask = (id: string, at: number) => ({ id, text: "Which model should my jobs run on?", withdrawn: { why: "He picked Fable in the DM.", at: new Date(at).toISOString() } });
  const out = agentBoards([{ agent: { id: "ag_factory", name: "agent factory" }, steps: { open: 0, stuck: [], gaps: [] }, withdrawn: [ask("t13", NOW - 2 * HOUR)] }]);
  assert.equal(out.counts.asks_withdrawn_open, 1);
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig]), [["ask_withdrawn", "ag_factory/t13/withdrawn"]]);
  assert.match(out.flagged[0]!.excerpt, /^agent factory withdrew t13 "Which model should my jobs run on\?" at 11-24 07:00 KST, and it still waits on the owner: "He picked Fable in the DM\."$/);
});

/** A run of the new shape at `at`. */
const ran = (at: number, extra: Partial<DutyRun> = {}): DutyRun => ({ at, trigger: "schedule", ms: 1, lights: [], ...extra });
/** A duty row with `runs` runs, the newest an hour before NOW. */
const duty = (id: string, name: string, runs: number, paused = false, schedule: DutySchedule = { kind: "daily", at: "07:00" }): DutyRow => ({
  duty: { id, name, text: "", schedule, status: paused ? "paused" : "active", createdAt: 0, updatedAt: 0, runCount: runs },
  nextAt: null, running: false, runs: Array.from({ length: runs }, (_, index) => ran(NOW - HOUR - index * DAY)),
});

test("a duty is live only when it is not paused and has a run", () => {
  assert.equal(liveDuty(duty("d1", "Prod MCP", 1)), true);
  assert.equal(liveDuty(duty("d1", "Prod MCP", 1, true)), false);
  assert.equal(liveDuty(duty("d1", "Prod MCP", 0)), false);
});

test("agents with no live duty, or with an area no live duty watches, are uncovered and each is named once", () => {
  const out = dutyCoverage([
    { agent: { id: "ag_mcp", name: "mcp" }, duties: [duty("d1", "Prod MCP", 1)], brief: "Prod MCP" },
    { agent: { id: "ag_api-portal", name: "API portal" }, duties: [], brief: "Keep api.virev.ai up." },
    { agent: { id: "ag_crawler-guy", name: "Crawler guy" }, duties: [duty("d1", "Crawler read cost", 1), duty("d6", "Meta Ads crawl", 1, true)] },
    // A duty that never ran and whose first run is over one gap late is overdue, not new.
    { agent: { id: "ag_gpt-guy", name: "gpt guy" }, duties: [{ ...duty("d1", "Dead duty", 0), nextAt: Date.now() - 25 * HOUR }], brief: "Keep the repo clean." },
    { agent: { id: "ag_seo", name: "seo" }, duties: [duty("d1", "Search traffic", 1)] },
  ], [
    { agent: "ag_crawler-guy", areas: [{ area: "Read cost", duty: "d1" }, { area: "Meta Ads", source: "msg mw1", duty: "d6" }, { area: "TikTok parity", source: "msg mw2" }] },
    { agent: "seo", areas: [{ area: "Search traffic", duty: "Search traffic" }] },
  ]);
  assert.deepEqual(out.counts, { agents_uncovered: 3, areas_uncovered: 2, agents_without_area: 0, duties_paused: 1, duties_overdue: 1, agents_new_duties: 0 });
  assert.deepEqual(out.flagged.filter(flag => flag.kind === "uncovered_agent").map(flag => flag.item), ["ag_api-portal", "ag_crawler-guy", "ag_gpt-guy"]);
  assert.deepEqual(out.flagged.filter(flag => flag.kind === "duty_paused").map(flag => flag.sig), ["ag_crawler-guy/d6/paused"]);
  const uncovered = out.flagged.filter(flag => flag.kind === "uncovered_agent");
  assert.match(uncovered[0]!.excerpt, /API portal \(ag_api-portal\): no duty/);
  assert.match(uncovered[1]!.excerpt, /area "Meta Ads" \(msg mw1\) has duty d6, not live; area "TikTok parity" \(msg mw2\) has no duty/);
  assert.match(uncovered[2]!.excerpt, /no live duty \(d1 overdue\)/);
});

test("a duty with no run for over 2 of its schedule gaps is overdue and not live, and each paused or overdue duty is listed per agent", () => {
  const every = (id: string, minutes: number, lastAt: number | null, paused = false): DutyRow => ({
    ...duty(id, id, 0, paused, { kind: "every", minutes }), runs: lastAt === null ? [] : [ran(lastAt)], nextAt: paused ? null : (lastAt ?? NOW - 10 * HOUR) + minutes * 60_000,
  });
  const daily = (id: string, lastAt: number): DutyRow => ({ ...duty(id, id, 0), runs: [ran(lastAt)], nextAt: lastAt + 24 * HOUR });
  assert.equal(overdueDuty(every("d1", 180, NOW - 5 * HOUR), NOW), false);
  assert.equal(overdueDuty(every("d1", 180, NOW - 7 * HOUR), NOW), true);
  assert.equal(overdueDuty(daily("d2", NOW - 47 * HOUR), NOW), false);
  assert.equal(overdueDuty(daily("d2", NOW - 49 * HOUR), NOW), true);
  assert.equal(liveDuty(daily("d2", NOW - 49 * HOUR), NOW), false);
  const out = dutyCoverage([
    { agent: { id: "ag_vent", name: "vent" }, duties: [daily("d1", NOW - 3 * HOUR), daily("d2", NOW - 72 * HOUR)], brief: "Vent gateway" },
    { agent: { id: "ag_mcp", name: "mcp" }, duties: [daily("d1", NOW - 50 * HOUR), every("d2", 60, null, true), every("d3", 60, null)], brief: "Prod MCP" },
  ], [], NOW);
  assert.deepEqual(out.counts, { agents_uncovered: 1, areas_uncovered: 0, agents_without_area: 0, duties_paused: 1, duties_overdue: 3, agents_new_duties: 0 });
  assert.deepEqual(out.flagged.map(flag => flag.sig), ["ag_vent/d2/overdue", "ag_mcp/d1/overdue", "ag_mcp/d2/paused", "ag_mcp/d3/overdue", "ag_mcp/duties"]);
  assert.match(out.flagged[0]!.excerpt, /vent d2 "d2" has no run for 72 h, due 48 h ago/);
  assert.match(out.flagged[3]!.excerpt, /mcp d3 "d3" has no run since it was made/);
  assert.match(out.flagged[4]!.excerpt, /no live duty \(d1 overdue, d2 paused, d3 overdue\)/);
});

test("a duty that never ran and is not overdue is new: its agent and its area are not uncovered and it is listed apart; once overdue it counts as before", () => {
  // enrichment researcher at d7's run of 06:15 KST on 11-29: made at 22:07 KST on 11-28, with its seeded Area review first due at 07:11 KST.
  const at = Date.parse("2026-11-28T21:15:24Z");
  const due = Date.parse("2026-11-28T22:11:00Z");
  const fresh = (id: string, name: string): DutyRow => ({ ...duty(id, name, 0, false, { kind: "daily", at: "07:11" }), nextAt: due });
  assert.equal(newDuty(fresh("d1", "Area review"), at), true);
  assert.equal(newDuty(fresh("d1", "Area review"), due + 25 * HOUR), false);
  assert.equal(newDuty({ ...fresh("d1", "Area review"), runs: [ran(due)] }, due + HOUR), false);
  assert.equal(newDuty({ ...fresh("d1", "Area review"), duty: { ...fresh("d1", "Area review").duty, status: "paused" } }, at), false);
  const read = (now: number, duties: DutyRow[]) => ({
    agent: { id: "ag_enrichment-researcher", name: "enrichment researcher", thread: "t-er" }, brief: "Find enrichment sources.", duties,
    checkIn: { everyMs: 180 * 60_000, planEveryMs: 180 * 60_000, paused: false, lastAt: now - HOUR, runs: [{ at: now - HOUR }] },
  });
  const areas = [{ agent: "ag_enrichment-researcher", areas: [{ area: "Enrichment sources", source: "#research-enrichment p1", duty: "d1" }] }];
  const out = agentPattern([read(at, [fresh("d1", "Area review")])], areas, at);
  assert.equal(out.counts.agents_off_pattern, 0);
  assert.equal(out.counts.agents_uncovered, 0);
  assert.equal(out.counts.areas_uncovered, 0);
  assert.equal(out.counts.agents_new_duties, 1);
  assert.deepEqual(out.light, { label: "agents not keeping their duties", value: 0, target: "at most 0", color: "green" });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.item]), [["duty_new", undefined]], "it names no agent as off the pattern");
  assert.match(out.flagged[0]!.excerpt, /enrichment researcher \(ag_enrichment-researcher\): d1 "Area review" \(first run due 11-29 07:11 KST\) never ran and is not overdue, so it is new/);
  // One gap after its first run was due it is overdue: stopped, not live, and its agent and area are uncovered.
  const late = due + 25 * HOUR;
  const dead = agentPattern([read(late, [fresh("d1", "Area review")])], areas, late);
  assert.deepEqual([dead.counts.agents_off_pattern, dead.counts.agents_uncovered, dead.counts.areas_uncovered, dead.counts.duties_overdue, dead.counts.agents_new_duties], [1, 1, 1, 1, 0]);
  assert.deepEqual([dead.light.value, dead.light.color], [1, "red"]);
  assert.deepEqual(dead.flagged.map(flag => flag.kind), ["duty_overdue", "uncovered_agent"]);
  assert.match(dead.flagged[1]!.excerpt, /no live duty \(d1 overdue\); area "Enrichment sources" \(#research-enrichment p1\) has duty d1, not live/);
  // A new duty beside a paused one leaves the agent with no live duty; beside a live one it changes nothing.
  const mixed = dutyCoverage([read(at, [duty("d1", "Old watch", 1, true), fresh("d2", "Area review")])], [], at);
  assert.deepEqual(mixed.flagged.map(flag => flag.kind), ["duty_paused", "duty_new", "uncovered_agent"]);
  assert.match(mixed.flagged[2]!.excerpt, /no live duty \(d1 paused, d2 new\)/);
  const beside = dutyCoverage([read(at, [duty("d1", "Watch", 1), fresh("d2", "Area review")])], [], at);
  assert.deepEqual(beside.counts, { agents_uncovered: 0, areas_uncovered: 0, agents_without_area: 0, duties_paused: 0, duties_overdue: 0, agents_new_duties: 1 });
});

test("an agent with no brief and no area from the owner has no area, so it is left out of the gap count and listed apart", () => {
  const out = dutyCoverage([
    { agent: { id: "ag_feature-probe", name: "feature probe" }, duties: [] },
    { agent: { id: "ag_api-portal", name: "API portal" }, duties: [], brief: "# API portal\nKeep api.virev.ai up." },
    { agent: { id: "ag_gpt-guy", name: "gpt guy" }, duties: [], brief: "  " },
  ], [
    { agent: "ag_gpt-guy", areas: [{ area: "repo free of slop", source: "dm_gpt-guy p1" }] },
    { agent: "ag_feature-probe", areas: [{ area: "whatever area you were made for", source: "none found" }] },
  ]);
  assert.deepEqual(out.counts, { agents_uncovered: 2, areas_uncovered: 1, agents_without_area: 1, duties_paused: 0, duties_overdue: 0, agents_new_duties: 0 });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.item]), [["no_area", "ag_feature-probe"], ["uncovered_agent", "ag_api-portal"], ["uncovered_agent", "ag_gpt-guy"]]);
});

test("the areas file is optional and a malformed one throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "areas-"));
  assert.deepEqual(readAreas(join(dir, "none.json")), []);
  writeFileSync(join(dir, "bad.json"), JSON.stringify({ agent: "seo" }));
  assert.throws(() => readAreas(join(dir, "bad.json")), /not a list/);
  writeFileSync(join(dir, "ok.json"), JSON.stringify([{ agent: "seo", areas: [{ area: "Search traffic", source: "brief", duty: "d1" }] }]));
  assert.equal(readAreas(join(dir, "ok.json"))[0]!.areas[0]!.duty, "d1");
  writeFileSync(join(dir, "keyed.json"), JSON.stringify({ _note: "light read", "ag_gpt-guy": { missing: [{ area: "repo free of slop", source: "dm_gpt-guy p1" }], note: "x" } }));
  assert.deepEqual(readAreas(join(dir, "keyed.json")), [{ agent: "ag_gpt-guy", areas: [{ area: "repo free of slop", source: "dm_gpt-guy p1" }] }]);
  writeFileSync(join(dir, "keyed-bad.json"), JSON.stringify({ "ag_gpt-guy": { missing: [{ what: "x" }] } }));
  assert.throws(() => readAreas(join(dir, "keyed-bad.json")), /not a list/);
});


test("c249: each agent with an area keeps a 3-hourly board push that runs on time and moves the board, and a daily Area review", () => {
  const review = (lastAt: number): DutyRow => ({ ...duty("d9", "Area review", 0), runs: [ran(lastAt)], nextAt: lastAt + 24 * HOUR });
  const push = (everyMin: number, lastAt: number | null, paused = false) => ({ everyMs: everyMin * 60_000, planEveryMs: everyMin * 60_000, paused, lastAt, runs: lastAt === null ? [] : [{ at: lastAt }] });
  const out = agentPattern([
    // On the pattern: a 180 min push that ran and an Area review.
    { agent: { id: "ag_seo", name: "seo", thread: "t-seo" }, brief: "SEO", duties: [review(NOW - 3 * HOUR)], checkIn: push(180, NOW - HOUR), stuck: 2, boardAt: NOW - 2 * HOUR },
    // A push at 120 min is fine too, and a board with no stuck step may stay unchanged.
    { agent: { id: "ag_vent", name: "vent", thread: "t-vent" }, brief: "Vent", duties: [review(NOW - 3 * HOUR)], checkIn: push(120, NOW - HOUR), stuck: 0, boardAt: NOW - 50 * HOUR },
    // Off: push every 360 min, no Area review.
    { agent: { id: "ag_mcp", name: "mcp", thread: "t-mcp" }, brief: "MCP", duties: [duty("d1", "Prod MCP", 1)], checkIn: push(360, NOW - HOUR) },
    // Off: push late, board stuck and unchanged.
    { agent: { id: "ag_crawler-guy", name: "Crawler guy", thread: "t-crawler" }, brief: "Crawler", duties: [review(NOW - 3 * HOUR)], checkIn: push(180, NOW - 7 * HOUR), stuck: 3, boardAt: NOW - 30 * HOUR },
    // No area: left out of every count.
    { agent: { id: "ag_feature-probe", name: "feature probe", thread: "t-fp" }, duties: [], checkIn: push(1440, null) },
  ], [], NOW);
  assert.deepEqual(out.counts, {
    agents_off_pattern: 2, common_duties_missing: 2, common_duties_late: 1, empty_runs: 1,
    agents_uncovered: 0, areas_uncovered: 0, agents_without_area: 1, duties_paused: 0, duties_overdue: 0, agents_new_duties: 0, asks_unheld: 0, asks_unsorted: 0, pauses_stale: 0, working_memory_stale: 0, lights_quiet: 0, wiki_untidied: 0,
  });
  assert.deepEqual(out.light, { label: "agents not keeping their duties", value: 2, target: "at most 0", color: "red" });
  assert.deepEqual(out.flagged.filter(flag => flag.kind !== "no_area").map(flag => [flag.kind, flag.sig]), [
    ["common_missing", "ag_mcp/push"], ["common_missing", "ag_mcp/review"],
    ["common_late", "ag_crawler-guy/push/late"], ["empty_run", "ag_crawler-guy/push/empty"],
  ]);
  assert.match(out.flagged.find(flag => flag.sig === "ag_mcp/push")!.excerpt, /mcp: its check-in, the board push, runs every 360 min/);
  assert.match(out.flagged.find(flag => flag.sig === "ag_mcp/review")!.excerpt, /it has no daily "Area review" duty/);
  assert.deepEqual(agentPattern([], [], NOW).light, { label: "agents not keeping their duties", value: "not measured", target: "at most 0", color: "amber" }, "a run that read no agent measured nothing");
});

test("wiki clutter: agent folders of no live agent, and dated one-off pages no curated page links to, each listed by path", () => {
  const out = wikiClutter(["seo", "vent", "TEMPLATE", ".git", "blind-replies-1121214520pe", "blind-moved-112512080674", "old-agent"], new Set(["seo", "vent"]), [
    { path: "domains/devops/index.html", text: '<a href="duty-failures-2026-10-18.html">Duty failures</a> <a href="railway-breach-2026-10-21/index.html">breach</a>' },
    { path: "domains/devops/duty-failures-2026-10-18.html", text: '<a href="queue-waits-2026-10-15.html">waits</a>' },
    { path: "domains/devops/queue-waits-2026-10-15.html", text: "" },
    { path: "domains/devops/railway-breach-2026-10-21/index.html", text: "" },
    { path: "domains/devops/railway-breach-2026-10-21/service-checks/index.html", text: "" },
    { path: "domains/devops/root-free-space-2026-10-25-0156/index.html", text: "" },
    { path: "domains/devops/root-free-space-2026-10-25-0156/data.md", text: "" },
    { path: "apps/chat/d7-261126-052811.html", text: "" },
    { path: "apps/chat/index.html", text: '<a href="wiki:apps/chat/push-jobs.html">jobs</a>' },
    { path: "apps/chat/push-jobs.html", text: "" },
  ]);
  assert.deepEqual(out.counts, { wiki_clutter: 6, orphan_agent_folders: 3, dated_pages: 3 });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.item]), [
    ["orphan_agent_folder", "agents/blind-moved-112512080674"], ["orphan_agent_folder", "agents/blind-replies-1121214520pe"], ["orphan_agent_folder", "agents/old-agent"],
    ["dated_page", "apps/chat/d7-261126-052811.html"], ["dated_page", "domains/devops/queue-waits-2026-10-15.html"], ["dated_page", "domains/devops/root-free-space-2026-10-25-0156"],
  ]);
  assert.match(out.flagged[5]!.excerpt, /root-free-space-2026-10-25-0156 \(2 pages\) is a dated one-off page/);
});

test("wiki clutter skips a dated page that moved away, which leaves only a redirect stub, and a standing agent's folder passed as live", () => {
  const stub = (to: string) => `<!--wiki\n${JSON.stringify({ title: "Root free space", moved_to: to, superseded_by: to })}\n-->\n<h1>Root free space</h1>\n`;
  const out = wikiClutter(["harness-keeper", "seo"], new Set(["seo", "harness-keeper"]), [
    { path: "domains/devops/root-free-space-2026-10-25/index.html", text: stub("archive/domains/devops/root-free-space-2026-10-25/index.html") },
    { path: "domains/devops/queue-waits-2026-10-15.html", text: "<h1>Queue waits</h1>" },
  ]);
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.item]), [["dated_page", "domains/devops/queue-waits-2026-10-15.html"]]);
});

test("wiki clutter keeps no agent folder by a name typed in code: a standing agent's folder is kept only when the manifest names it", () => {
  assert.deepEqual(wikiClutter(["TEMPLATE", "harness-keeper"], new Set(), []).flagged.map(flag => flag.item), ["agents/harness-keeper"]);
  const dir = mkdtempSync(join(tmpdir(), "standing-"));
  const file = join(dir, "standing-agents.json");
  writeFileSync(file, JSON.stringify({ comment: "c", agents: [{ name: "keeper-b", kind: "wake" }, { name: "keeper-a", kind: "wake" }] }));
  assert.deepEqual(standingAgents(file), ["keeper-b", "keeper-a"]);
  assert.deepEqual(wikiClutter(["keeper-a", "harness-keeper"], new Set(standingAgents(file)), []).flagged.map(flag => flag.item), ["agents/harness-keeper"]);
  writeFileSync(file, JSON.stringify({ agents: [{ kind: "wake" }] }));
  assert.throws(() => standingAgents(file), /holds no "agents" list of named standing agents/);
  assert.throws(() => standingAgents(join(dir, "missing.json")), /ENOENT/);
});

test("readWiki reads the agents mount and the curated folders named in wiki.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "wiki-"));
  const content = join(dir, "content");
  const agents = join(dir, "agents");
  for (const folder of [join(content, "domains/devops/x-2026-10-15"), join(content, "experiments/2026-08-16-a"), join(agents, "seo"), join(agents, "blind-x")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(content, "domains/devops/x-2026-10-15/index.html"), "x");
  writeFileSync(join(content, "experiments/2026-08-16-a/index.html"), "e");
  writeFileSync(join(content, "index.html"), "home");
  writeFileSync(join(agents, "README.md"), "r");
  writeFileSync(join(dir, "wiki.json"), JSON.stringify({ contentRoot: content, mounts: { agents } }));
  const wiki = readWiki(join(dir, "wiki.json"));
  assert.deepEqual(wiki.agentFolders.sort(), ["blind-x", "seo"]);
  assert.deepEqual(wiki.pages.map(page => page.path).sort(), ["domains/devops/x-2026-10-15/index.html", "index.html"]);
});


/** A duty row whose text is `text`. */
const worded = (id: string, name: string, text: string, paused = false): DutyRow => ({ ...duty(id, name, 1, paused), duty: { ...duty(id, name, 1, paused).duty, text } });

test("an ongoing ask after the brief that no duty names is unheld, and a pause is stale after a day with a condition or after 7 days", () => {
  const ask = (ref: string, text: string, ids: string[] = []): Ask => ({ ref, ids, at: NOW - HOUR, text });
  const api = worded("d1", "Portal stays up", "keep watching (#dev-api-portal p25, msg mwwk8mcw)\n\nEvery endpoint answers.");
  // Held by its msg id, by its "#room pN" ref or by a quote in the duty's text; the ask nobody names is unheld.
  assert.equal(askHeld(ask("#dev-api-portal p25", "look, your duty is to keep watching and monitoring this.", ["mwwk8mcw"]), [api]), true);
  assert.equal(askHeld(ask("#dev-api-portal p25", "something else entirely here"), [api]), true);
  assert.equal(askHeld(ask("dm_api-portal p9", "Every endpoint answers. keep it so"), [api]), false);
  assert.equal(askHeld(ask("dm_api-portal p9", "every endpoint answers. keep it like that every day"), [worded("d1", "Portal stays up", "Every endpoint answers. Keep it like that every day, he said.")]), true);
  // A pause with a condition is stale after a day, one without after 7 days.
  assert.equal(stalePause({ since: NOW - 25 * HOUR, reason: "d6 is paused until the paid proxy is back." }, NOW), true);
  assert.equal(stalePause({ since: NOW - 25 * HOUR, reason: "d6 is paused." }, NOW), false);
  assert.equal(stalePause({ since: NOW - 8 * 24 * HOUR }, NOW), true);
  // The pause began at the duty's last change, and its reason is a sentence of the board or of the duty's own text.
  const paused: DutyRow = { ...duty("d6", "Meta Ads crawl", 0, true), duty: { ...duty("d6", "Meta Ads crawl", 0, true).duty, updatedAt: NOW - 45 * HOUR } };
  assert.equal(pauseReason(paused, { plan: [{ text: "Crawl", children: [{ text: "Hold lanes", note: "Done. d6 stays paused until the paid proxy is back. Next." }] }] }), "d6 stays paused until the paid proxy is back.");
  assert.equal(pauseReason({ ...paused, duty: { ...paused.duty, text: "Read Meta Ads. Meta Ads crawl is paused while the account is locked." } }, undefined), "Meta Ads crawl is paused while the account is locked.");
  const out = agentPattern([
    { agent: { id: "ag_mcp", name: "mcp", thread: "t-mcp" }, brief: "MCP", duties: [duty("d1", "Prod MCP", 1)], asks: [ask("dm_mcp p4", "watch the insight endpoint every day", ["mwaaaaaa"])] },
    { agent: { id: "ag_crawler-guy", name: "Crawler guy", thread: "t-c" }, brief: "Crawler", duties: [paused, duty("d1", "Read cost", 1)], pauseReasons: { d6: "d6 stays paused until the paid proxy is back." } },
    // Paused 45 h with no reason on record: not stale before 7 days.
    { agent: { id: "ag_seo", name: "seo" }, brief: "SEO", duties: [{ ...paused, duty: { ...paused.duty, id: "d3" } }, duty("d1", "Search traffic", 1)] },
  ], [], NOW, { standing: [{ ref: "dm_mcp p4", agent: "ag_mcp" }], one_time: [] });
  assert.deepEqual([out.counts.asks_unheld, out.counts.pauses_stale], [1, 1]);
  assert.deepEqual(out.flagged.filter(flag => ["ask_unheld", "pause_stale"].includes(flag.kind)).map(flag => flag.sig), ["ag_mcp/ask/dm_mcp p4", "ag_crawler-guy/d6/pause"]);
  assert.match(out.flagged.find(flag => flag.kind === "ask_unheld")!.excerpt, /ongoing ask dm_mcp p4 \(msg mwaaaaaa\)/);
  assert.match(out.flagged.find(flag => flag.kind === "pause_stale")!.excerpt, /d6 "Meta Ads crawl" has been paused 45 h for "d6 stays paused until the paid proxy is back\."; check whether that still holds/);
});

test("a working memory over 12 h older than its board's last change flags once and puts its agent off the pattern", () => {
  const read = (id: string, workingAt: number | null, extra: { hostState?: string; boardAt?: number } = {}) =>
    ({ agent: { id: `ag_${id}`, name: id, hostState: extra.hostState }, brief: id, duties: [duty("d1", "Watch", 1)], workingAt, boardAt: extra.boardAt ?? NOW });
  const out = agentPattern([
    read("api-portal", NOW - 22.2 * HOUR),
    read("vent", NOW - 8.2 * HOUR),
    // Its turns since the rewrite changed nothing on the board: mcp on 12-06, rewritten 8 s after its last board change, with a no-op turn 22 h later.
    read("enrichment", NOW - 30 * HOUR, { boardAt: NOW - 30 * HOUR - 2_000 }),
    read("designer", NOW - 30 * HOUR, { hostState: "away" }),
    // No file: the comm thread's prompt carries no working memory, so nothing old reaches its answers.
    read("mcp", null),
  ], [], NOW);
  assert.deepEqual(out.flagged.filter(flag => flag.kind === "working_memory_stale").map(flag => flag.excerpt), [
    "api-portal's working memory was written 22.2 h before its board's last change; message its work thread to rewrite the file from its board",
  ]);
  assert.deepEqual([out.counts.working_memory_stale, out.counts.agents_off_pattern], [1, 1]);
});

test("an item first listed a day or more ago says since when, and one that left and came back starts again", () => {
  const flag = (sig: string) => ({ kind: "common_missing", sig, item: "ag_mcp", excerpt: `mcp: ${sig}` });
  const first = listedSince([flag("ag_mcp/review"), flag("ag_mcp/push")], { "ag_mcp/review": NOW - 30 * HOUR, "ag_seo/review": NOW - 50 * HOUR }, NOW);
  assert.deepEqual(first.seen, { "ag_mcp/review": NOW - 30 * HOUR, "ag_mcp/push": NOW }, "a sig no longer listed is dropped");
  assert.deepEqual(first.flagged.map(each => [each.excerpt, each.since]), [["mcp: ag_mcp/review (listed since 11-23 03:00 KST)", NOW - 30 * HOUR], ["mcp: ag_mcp/push", undefined]]);
  assert.deepEqual(listedSince([flag("ag_seo/review")], first.seen, NOW + HOUR).seen, { "ag_seo/review": NOW + HOUR });
});

test("ongoingAsk needs the verb form, so a noun or a one-off keep reads no ask", () => {
  for (const text of ["look, your duty is to keep watching and monitoring this.", "daily로 사람들이 어떻게 product를 쓰고 있는지 분석해서 알려줘", "make sure nothing is outside komodo (and should always be like that)",
    "monitor the MCP latency", "그 metal-01 local도 추가해야되지 않을까? 계속 확인하려면?", "how much ppl use/signup/visit .. for api portal every day?"]) assert.equal(ongoingAsk(text), true, text);
  for (const text of ["good keep it this way there was no issues whatsoever right?", "cosmetics monitor 가 200$/m 인데", "brand watching is cheap 확실해?", "add a keep unread feature"]) {
    assert.equal(ongoingAsk(text), false, text);
  }
});

test("ongoingAsk reads a time word that only names a duty or the review as no ask, unless the post approves the duty or asks to set one up", () => {
  // #sw-factory-build p250 (msg mx09gu0o), a design question that made d7 flag ask_unheld on 11-28; p245 beside it approved a weekly duty.
  const p250 = "what’s the the principle, motivation, actual logic that applies to them, and thus practical ideal shape for daily duties? \n- is it best to list it all like this? \n"
    + "- present a role model example (and i’ll comment on it). \n- compare the current duty code, duty-making related skill instructions compared to the prime-agent chat era to see if they are 100% identical or where it differs (personally i like how it behaved previously)";
  for (const text of [p250, "is it configured as a daily duty?", "weekly duty", "why does the daily review take 20 min?", "why did you make 9 daily duties?"]) assert.equal(ongoingAsk(text), false, text);
  for (const text of ["yeah weekly duty sound good.", "check this daily", "make this a daily duty", "set up a weekly duty for the cost report", "do a daily review of the costs"]) {
    assert.equal(ongoingAsk(text), true, text);
  }
});

test("asksTo reads the owner's ongoing asks after the brief: DM posts, and group posts that tag the agent or reach it untagged", () => {
  const store = {
    rooms: { rooms: [
      { id: "dm_mcp", kind: "dm", agent: "ag_mcp", archived: false },
      { id: "ch_1", kind: "channel", name: "dev-mcp", archived: false, members: [{ agent: "ag_mcp", wakeOn: "all" }, { agent: "ag_seo", wakeOn: "all" }] },
      { id: "ch_2", kind: "channel", name: "test-room", archived: false, test: true, members: [{ agent: "ag_mcp", wakeOn: "all" }] },
    ] },
    postsOf: (room: string) => ({
      dm_mcp: [
        { id: "p1", author: "owner", text: "keep the endpoint up every day", at: NOW - 10 * HOUR, inputs: [{ at: NOW - 10 * HOUR + 5 }] },
        { id: "p2", author: "owner", text: "keep the endpoint up every day", at: NOW - 30 * HOUR },
        { id: "p3", author: "owner", text: "fix the button", at: NOW - HOUR },
        { id: "p4", author: "ag_mcp", text: "I keep watching", at: NOW - HOUR },
      ],
      ch_1: [
        { id: "p7", author: "owner", text: "@seo monitor the clicks daily", at: NOW - HOUR, mentions: ["ag_seo"] },
        { id: "p8", author: "owner", text: "monitor the MCP latency", at: NOW - HOUR },
      ],
      ch_2: [{ id: "p1", author: "owner", text: "watch this daily", at: NOW - HOUR }],
    } as Record<string, unknown[]>)[room] ?? [],
  };
  const asks = asksTo(store, { id: "ag_mcp", name: "mcp" }, NOW - 24 * HOUR);
  assert.deepEqual(asks.map(item => item.ref), ["dm_mcp p1", "#dev-mcp p8"]);
  assert.deepEqual(asks[0]!.ids, [(NOW - 10 * HOUR + 5).toString(36)]);
});


test("no brief, no area and no owner ask is no area whatever duties another job gave it", () => {
  const push = { everyMs: 180 * 60_000, planEveryMs: 180 * 60_000, paused: false, lastAt: NOW - HOUR, runs: [{ at: NOW - HOUR }] };
  const out = agentPattern([
    { agent: { id: "ag_feature-probe", name: "feature probe" }, duties: [duty("d1", "Area review", 1)], checkIn: push },
    { agent: { id: "ag_seo", name: "seo" }, brief: "SEO", duties: [duty("d1", "Area review", 1)], checkIn: push },
  ], [], NOW);
  assert.deepEqual(out.flagged.map(flag => [flag.item, flag.kind]), [["ag_feature-probe", "no_area"]]);
  assert.equal(out.counts.agents_without_area, 1);
  assert.equal(out.counts.agents_off_pattern, 0);
});

test("an ask another agent's live duty quotes is held, and its item names that agent and duty", () => {
  const ask: Ask = { ref: "#api-portal-outreach p1", ids: ["mwwfkgw4"], at: NOW - HOUR, text: "how much ppl use/signup/visit .. for api portal every day?" };
  const text = "how much ppl use/signup/visit .. for api portal every day? (#api-portal-outreach p1, msg mwwfkgw4)";
  const usage = worded("d3", "API portal usage", text);
  const out = agentPattern([
    { agent: { id: "ag_vp-of-gtm", name: "VP of GTM" }, brief: "GTM", duties: [duty("d1", "Outreach campaigns", 1)], asks: [ask] },
    { agent: { id: "ag_product-analytics-bot", name: "product analytics bot" }, brief: "Analytics", duties: [usage] },
  ], [], NOW);
  assert.equal(out.counts.asks_unheld, 0);
  assert.deepEqual(out.flagged.filter(flag => flag.kind.startsWith("ask_")).map(flag => flag.excerpt),
    ['VP of GTM: the owner\'s ongoing ask #api-portal-outreach p1 is held by product analytics bot\'s d3 "API portal usage"']);
  // A paused holder holds nothing.
  const paused = agentPattern([
    { agent: { id: "ag_vp-of-gtm", name: "VP of GTM" }, brief: "GTM", duties: [duty("d1", "Outreach campaigns", 1)], asks: [ask] },
    { agent: { id: "ag_product-analytics-bot", name: "product analytics bot" }, brief: "Analytics", duties: [worded("d3", "API portal usage", text, true)] },
  ], [], NOW, { standing: [{ ref: "#api-portal-outreach p1", agent: "VP of GTM" }], one_time: [] });
  assert.equal(paused.counts.asks_unheld, 1);
});

test("a post the ongoing words match is a candidate: unsorted it is listed for d7's job and puts no agent off the pattern, one_time drops it, standing counts it once for its agent", () => {
  // #1124-cost-management p33 (msg mx0amn69, 11-28): a one-time chart change that d7 counted as an unheld ask of the room's three members.
  const p33: Ask = { ref: "#1124-cost-management p33", ids: ["mx0amn3k", "mx0amn69"], at: NOW - HOUR, text: "+properly organize this chart to be daily. same for other charts. make this the primiary chart" };
  const member = (id: string, name: string) => ({ agent: { id, name, thread: `t-${id}` }, brief: name, duties: [duty("d1", "Its own duty", 1)], asks: [p33] });
  const members = [member("ag_fable-auditor", "fable auditor"), member("ag_search-product-misc", "Search product, misc."), member("ag_vent", "vent")];
  const asks = (out: ReturnType<typeof agentPattern>) => out.flagged.filter(flag => flag.kind.startsWith("ask_"));

  const unsorted = agentPattern(members, [], NOW);
  assert.deepEqual([unsorted.counts.agents_off_pattern, unsorted.counts.asks_unheld, unsorted.counts.asks_unsorted], [0, 0, 1]);
  assert.deepEqual(asks(unsorted).map(flag => [flag.kind, flag.sig, flag.item]), [["ask_unsorted", "ask-unsorted/#1124-cost-management p33", undefined]]);
  assert.match(asks(unsorted)[0]!.excerpt, /#1124-cost-management p33 \(msg mx0amn69\).*reached fable auditor, Search product, misc\., vent: "\+properly organize this chart to be daily\..*primiary chart"/);

  const oneTime = agentPattern(members, [], NOW, { standing: [], one_time: [{ ref: "#1124-cost-management p33", why: "a one-time chart change" }] });
  assert.deepEqual(asks(oneTime), []);
  assert.deepEqual([oneTime.counts.agents_off_pattern, oneTime.counts.asks_unheld, oneTime.counts.asks_unsorted], [0, 0, 0]);

  // The ask is for devops guy, who is no member of the room: `asksTo` reads the post for it from the standing entry.
  const devops = { agent: { id: "ag_devops-guy", name: "devops guy", thread: "t-devops" }, brief: "Devops", duties: [duty("d1", "Nothing outside Komodo", 1)], asks: [p33] };
  const standing = agentPattern([...members, devops], [], NOW, { standing: [{ ref: "#1124-cost-management p33", agent: "ag_devops-guy", why: "he wants the cost charts kept daily" }], one_time: [] });
  assert.deepEqual(asks(standing).map(flag => [flag.kind, flag.sig]), [["ask_unheld", "ag_devops-guy/ask/#1124-cost-management p33"]]);
  assert.deepEqual([standing.counts.agents_off_pattern, standing.counts.asks_unheld, standing.counts.asks_unsorted], [1, 1, 0]);
  // An entry matches by a message id too, so a renamed room keeps its sorted posts; the agent may be given by name.
  const byMsg = agentPattern([...members, devops], [], NOW, { standing: [{ ref: "#cost p33", msg: "mx0amn69", agent: "devops guy" }], one_time: [] });
  assert.deepEqual(asks(byMsg).map(flag => flag.sig), ["ag_devops-guy/ask/#1124-cost-management p33"]);
  // A standing ask a duty of its agent names is held and flags nothing.
  const held = agentPattern([...members, { ...devops, duties: [worded("d2", "Cost charts stay daily", "(#1124-cost-management p33)")] }], [], NOW,
    { standing: [{ ref: "#1124-cost-management p33", agent: "ag_devops-guy" }], one_time: [] });
  assert.deepEqual(asks(held), []);
});

test("an unsorted candidate gives an agent with no brief no area, is still listed, and a duty of the agent that names it makes it standing", () => {
  const ask: Ask = { ref: "dm_feature-probe p2", ids: [], at: NOW - HOUR, text: "make this chart daily" };
  const probe = { agent: { id: "ag_feature-probe", name: "feature probe" }, duties: [duty("d1", "Its own duty", 1)], asks: [ask] };
  const out = agentPattern([probe], [], NOW);
  assert.deepEqual(out.flagged.map(flag => flag.kind), ["no_area", "ask_unsorted"]);
  assert.equal(out.counts.agents_off_pattern, 0);
  const quoted = agentPattern([{ ...probe, duties: [worded("d1", "Chart", "dm_feature-probe p2")] }], [], NOW);
  assert.deepEqual(quoted.flagged.filter(flag => flag.kind === "no_area" || flag.kind.startsWith("ask_")), []);
});

test("the sorted-asks file is optional, and a file of another shape throws", () => {
  const dir = mkdtempSync(join(tmpdir(), "asks-"));
  assert.deepEqual(readAsks(join(dir, "none.json")), { standing: [], one_time: [] });
  const file = join(dir, "asks.json");
  writeFileSync(file, JSON.stringify({ standing: [{ ref: "#dev-api-portal p25", msg: "mwwk8mcw", agent: "ag_api-portal", why: "keep watching" }], one_time: [{ ref: "#sw-factory-build p250", why: "a design question" }] }));
  assert.equal(readAsks(file).standing[0]!.agent, "ag_api-portal");
  for (const bad of [{ standing: [{ ref: "#x p1" }], one_time: [] }, { standing: [] }, { standing: [], one_time: ["#x p1"] }, []]) {
    writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => readAsks(file), /is not \{standing/);
  }
});

test("asksTo reads a post a standing entry gives the agent from any real room, whatever its words, tags and members", () => {
  const store = {
    rooms: { rooms: [
      { id: "ch_1", kind: "channel", name: "1124-cost-management", archived: false, members: [{ agent: "ag_vent", wakeOn: "all" }] },
      { id: "ch_2", kind: "channel", name: "test-room", archived: false, test: true, members: [] },
    ] },
    postsOf: (room: string) => ({
      ch_1: [
        { id: "p33", author: "owner", text: "@vent keep the cost chart current", at: NOW - HOUR, mentions: ["ag_vent"], inputs: [{ at: NOW - HOUR + 5 }] },
        { id: "p34", author: "owner", text: "check this daily", at: NOW - HOUR },
        { id: "p35", author: "owner", text: "an old one", at: NOW - 30 * HOUR },
      ],
      ch_2: [{ id: "p1", author: "owner", text: "watch this daily", at: NOW - HOUR }],
    } as Record<string, unknown[]>)[room] ?? [],
  };
  const devops = { id: "ag_devops-guy", name: "devops guy" };
  assert.deepEqual(asksTo(store, devops, NOW - 24 * HOUR), [], "no member, and no post given to it");
  const given = [{ ref: "#1124-cost-management p33" }, { ref: "#renamed p34", msg: "nomatch" }, { ref: "#1124-cost-management p35" }, { ref: "#test-room p1" }];
  assert.deepEqual(asksTo(store, devops, NOW - 24 * HOUR, given).map(item => item.ref), ["#1124-cost-management p33"], "a post before the brief and a test room stay out");
  assert.deepEqual(asksTo(store, devops, NOW - 24 * HOUR, [{ ref: "#old-name p33", msg: (NOW - HOUR + 5).toString(36) }]).map(item => item.ref), ["#1124-cost-management p33"]);
});

test("a check-in is not late right after the plan gets its first open step: the shorter interval counts from then", () => {
  // fable auditor at 19:55 KST 11-28: daily check-ins on an empty plan, a step opened 13 h after the last one, and d7 read it 18 s later.
  const iso = (at: number) => new Date(at).toISOString();
  assert.equal(planOpenSince({ plan: [{ status: "done", updatedAt: iso(NOW - 40 * HOUR), children: [{ status: "done" }] }] }), null);
  assert.equal(planOpenSince({ plan: [{ status: "done", children: [{ status: "doing", updatedAt: iso(NOW - 18_000) }] }] }), NOW - 18_000);
  assert.equal(planOpenSince({ plan: [{ status: "todo", updatedAt: iso(NOW - 18_000) }, { status: "blocked", updatedAt: iso(NOW - 30 * HOUR) }] }), NOW - 30 * HOUR, "the oldest open step");
  assert.equal(planOpenSince({ plan: [{ status: "todo", updatedAt: iso(NOW - 18_000) }, { status: "todo" }] }), 0, "an open step with no time has been open for as long as anyone knows");
  const fable = (planOpenAt: number | null) => ({
    agent: { id: "ag_fable-auditor", name: "fable auditor" }, brief: "Audit", duties: [duty("d1", "Area review", 1)], planOpenAt,
    checkIn: { everyMs: 180 * 60_000, paused: false, lastAt: NOW - 13 * HOUR, runs: [{ at: NOW - 13 * HOUR }] },
  });
  const late = (planOpenAt: number | null) => agentPattern([fable(planOpenAt)], [], NOW).flagged.filter(flag => flag.kind === "common_late").map(flag => flag.excerpt);
  assert.deepEqual(late(NOW - 18_000), []);
  assert.deepEqual(late(NOW - 5 * HOUR), [], "within 2 intervals of the step opening");
  assert.deepEqual(late(NOW - 7 * HOUR), ["fable auditor: its check-in last ran 13 h ago on a 180 min interval"]);
  assert.deepEqual(late(0).length, 1);
  assert.deepEqual(late(null).length, 1, "a read with no plan time judges by the last run alone");
});

// The readings of the owner's #1124-cost-management p60 (msg mx0bgshc, 11-28), in scripts/duties/duty-health.ts.
// An apps/chat file as this run loads it: a spec-clean run (scripts/spec-clean.mjs) names the files it takes from the checkout in SPEC_CLEAN_OVERLAY.
const appFile = (path: string): string => readFileSync((JSON.parse(process.env.SPEC_CLEAN_OVERLAY ?? "{}") as Record<string, string>)[path] ?? join(import.meta.dirname, "../..", path), "utf8");
const past = (id: string, command: string | null): PastProblem => ({ id, agent: "ag_devops-guy", duty: "d17", what: "A PostHog sync cost up to $80 a day and the bill check named no PostHog line", when: "2026-11-15", source: "#1124-cost-management p56 (msg mx0b5pkg)", replay: command });

test("a past problem whose replay exits 1 is a helper that would still miss it, and a replay runs without the run's own OUTPUT_FILE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  assert.deepEqual(await replay("exit 0", dir), { result: "flagged" });
  assert.deepEqual(await replay("exit 1", dir), { result: "missed" });
  assert.equal((await replay("echo broken >&2; exit 3", dir)).result, "not_measured", "another exit proves neither");
  assert.match((await replay("exit 3", dir) as { why: string }).why, /exit 3/);
  assert.match((await replay("sleep 5", dir, 200) as { why: string }).why, /did not end in 0 s/);
  // d7's own run sets OUTPUT_FILE; a replayed helper that inherited it would write its output over d7's.
  process.env.OUTPUT_FILE = join(dir, "d7.json");
  try { assert.deepEqual(await replay('test -z "$OUTPUT_FILE" && test "$(pwd -P)" = "$(cd "$PWD" && pwd -P)"', dir), { result: "flagged" }); } finally { delete process.env.OUTPUT_FILE; }
  const out = blindChecks([
    { ...past("posthog-sync", "exit 1"), replayed: await replay("exit 1", dir) },
    { ...past("first-reply-gap", "exit 0"), agent: "agent factory", duty: "d1", replayed: await replay("exit 0", dir) },
  ], [{ id: "ag_devops-guy", name: "devops guy" }, { id: "ag_agent-factory", name: "agent factory" }]);
  assert.deepEqual(out.counts, { checks_blind: 1, past_problems: 2, past_problems_not_measured: 0 });
  assert.deepEqual(out.light, { label: "past problems a helper would still miss", value: 1, target: "at most 0", color: "red" });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig, flag.item]), [["check_blind", "past/posthog-sync", undefined]], "it names no agent as off the pattern");
  assert.match(out.flagged[0]!.excerpt, /devops guy d17, 2026-11-15: A PostHog sync cost .* \(#1124-cost-management p56 \(msg mx0b5pkg\)\)\. Replay: exit 1/);
});

test("a past problem with replay null reads amber, never green", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  const unmeasured = { ...past("posthog-sync", null), replayed: await replay(null, dir) };
  assert.deepEqual(unmeasured.replayed, { result: "not_measured", why: "it has no replay command yet" });
  const caught = { ...past("first-reply-gap", "exit 0"), replayed: { result: "flagged" } as const };
  const out = blindChecks([unmeasured, caught], [{ id: "ag_devops-guy", name: "devops guy" }]);
  assert.deepEqual(out.counts, { checks_blind: 0, past_problems: 2, past_problems_not_measured: 1 });
  assert.deepEqual(out.light, { label: "past problems a helper would still miss", value: "0 of 1 replayed, 1 not measured", target: "at most 0", color: "amber" });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig]), [["replay_not_measured", "past/posthog-sync/replay"]]);
  assert.match(out.flagged[0]!.excerpt, /past problem posthog-sync is not measured, because it has no replay command yet/);
  // A miss among the others is known whatever the unmeasured one would read, so the light is red.
  const missed = blindChecks([unmeasured, { ...past("vp-gtm", "exit 1"), replayed: { result: "missed" } as const }], []);
  assert.deepEqual([missed.light.value, missed.light.color], [1, "red"]);
  // With every past problem replayed and flagged the light is green, and with no past problem on file nothing was measured.
  assert.deepEqual([blindChecks([caught], []).light.value, blindChecks([caught], []).light.color], [0, "green"]);
  assert.deepEqual([blindChecks([], []).light.value, blindChecks([], []).light.color], ["not measured", "amber"]);
});

test("the past-problems and sorted-returns files read as lists or throw on another shape", () => {
  const dir = mkdtempSync(join(tmpdir(), "past-"));
  const write = (name: string, value: unknown) => { writeFileSync(join(dir, name), JSON.stringify(value)); return join(dir, name); };
  assert.deepEqual(readPastProblems(join(dir, "none.json")), []);
  assert.deepEqual(readPastProblems(write("ok.json", [past("a", null), past("b", "exit 0")])).map(entry => entry.replay), [null, "exit 0"]);
  assert.throws(() => readPastProblems(write("no-replay.json", [{ ...past("a", null), replay: undefined }])), /replay is a command or null/);
  assert.throws(() => readPastProblems(write("twice.json", [past("a", null), past("a", null)])), /one entry per id/);
  assert.throws(() => readPastProblems(write("object.json", { a: past("a", null) })), /is not a list/);
  assert.deepEqual(readReturns(join(dir, "none.json")), { lasting: [], new_work: [] });
  assert.equal(readReturns(write("ok-returns.json", { lasting: [{ agent: "seo", duty: "d1", light: "visits", at: "2026-11-22T00:00:00Z", why: "fixed" }], new_work: [] })).lasting[0]!.light, "visits");
  assert.throws(() => readReturns(write("bad.json", { lasting: [{ agent: "seo", duty: "d1", light: "visits", why: "no time" }], new_work: [] })), /is not \{lasting/);
  assert.throws(() => readReturns(write("no-light.json", { lasting: [], new_work: [{ agent: "seo", duty: "d1", why: "names no light" }] })), /is not \{lasting/);
});

const lit = (label: string, color: Light["color"], value: number | string = 0): Light => ({ label, value, target: "at most 0", color });
/** A duty row whose runs show one light, `colors` oldest first, a day apart and the newest `newestHoursAgo` before NOW. */
const series = (id: string, name: string, label: string, colors: (Light["color"] | "failed")[], newestHoursAgo = 24): DutyRow => ({
  ...duty(id, name, 0),
  runs: colors.map((color, index) => ran(NOW - newestHoursAgo * HOUR - (colors.length - 1 - index) * DAY, color === "failed" ? { error: "exit 1" } : { lights: [lit(label, color)] })).reverse(),
});

test("a light that turned red again twice after a green run is a returning problem; one that never left, a settled one and new work are not", () => {
  const read = (hoursAgo: number, red: boolean) => ({ at: NOW - hoursAgo * HOUR, red });
  // agent factory's d3 from 11-26 to 11-28: red, green after the fix, red at the next 07:31 run, twice.
  const flapping = [read(72, true), read(70, false), read(48, true), read(46, false), read(24, true)];
  assert.deepEqual(returnsOf(flapping, NOW), [NOW - 48 * HOUR, NOW - 24 * HOUR]);
  // agent factory's d2 never read green once in a week: it never came back, because it never left.
  assert.deepEqual(returnsOf([read(72, true), read(48, true), read(24, true)], NOW), []);
  assert.deepEqual(returnsOf([read(20 * 24, false), read(19 * 24, true)], NOW), [], "a return over 14 days ago has left the window");
  assert.deepEqual(returnsOf(flapping, NOW, NOW - 30 * HOUR), [NOW - 24 * HOUR], "returns before a lasting fix no longer count");
  // The readings of a duty's runs by light: an amber light and a failed helper read nothing, so neither starts nor ends a return.
  const row = series("d3", "Agent memory", "agents on ideal", ["red", "green", "amber", "failed", "red", "green", "red"]);
  assert.deepEqual(lightReads(row.runs).get("agents on ideal")!.map(each => each.red), [true, false, true, false, true]);
  const flap = (id: string, name: string, label: string) => series(id, name, label, ["red", "green", "red", "green", "red"]);
  const reads = [
    { agent: { id: "ag_agent-factory", name: "agent factory" }, duties: [flap("d3", "Agent memory", "agents on ideal"), series("d2", "sw factory stays snappy", "slowest api p90", ["red", "red", "red"])] },
    { agent: { id: "ag_fable-auditor", name: "fable auditor" }, duties: [flap("d1", "Everything at a glance", "last sweep's findings not passed on")] },
    { agent: { id: "ag_seo", name: "seo" }, duties: [flap("d1", "Search traffic", "visits")] },
    { agent: { id: "ag_mcp", name: "mcp" }, duties: [series("d1", "Prod MCP", "calls", ["green", "red"]), { ...flap("d2", "Paused", "calls"), duty: { ...flap("d2", "Paused", "calls").duty, status: "paused" as const } }] },
  ];
  const out = redAgain(reads, {
    lasting: [{ agent: "seo", duty: "d1", light: "visits", at: new Date(NOW - 30 * HOUR).toISOString(), why: "the sitemap job now runs before the check" }],
    new_work: [{ agent: "ag_fable-auditor", duty: "d1", light: "last sweep's findings not passed on", why: "each sweep finds new items to judge" }],
  }, NOW);
  assert.deepEqual(out.counts, { lights_red_again: 1, returns_new_work: 1, lights_read: 5 });
  assert.deepEqual(out.light, { label: "lights red again 2 or more times in 14 days", value: 1, target: "at most 0", color: "red" });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig, flag.item]), [["red_again", "again/ag_agent-factory/d3/agents on ideal", undefined]]);
  assert.match(out.flagged[0]!.excerpt, /agent factory d3 "Agent memory": the light "agents on ideal" turned red again 2 times in 14 days, at 11-21 09:00, 11-23 09:00 KST/);
  assert.equal(redAgain(reads, undefined, NOW).counts.lights_red_again, 3, "with no sorted file each of the three counts");
  assert.deepEqual([redAgain([], undefined, NOW).light.value, redAgain([], undefined, NOW).light.color], ["not measured", "amber"]);
});

test("a helper that failed in the newest run and a run its job left unanswered when the next was due are duties the duty system did not keep, whatever the job's status", () => {
  const at = NOW - HOUR;
  const JOB = { id: "j-long", name: "Vendor bills duty 261122-090000" };
  const out = dutiesNotKept([{
    agent: { id: "ag_devops-guy", name: "devops guy" },
    duties: [
      { ...duty("d1", "CI", 0), runs: [ran(at, { error: "exit 1: TypeError: fetch failed", job: { id: "j1", name: "CI duty", submission: 11, reported: true } }), ran(at - DAY, { lights: [lit("red checks", "green")] })] },
      // The helper failed a day ago and works again.
      { ...duty("d2", "Deploys", 0), runs: [ran(at, { lights: [lit("failed deploys", "green")] }), ran(at - DAY, { error: "exit 2" })] },
      // devops guy's d17 from 11-25: one job that never answered, and two later runs that only sent it their lights.
      { ...duty("d17", "Vendor bills", 0), runs: [ran(at, { job: JOB, sent: true }), ran(at - 20 * HOUR, { job: JOB, sent: true }), ran(at - 26 * HOUR, { job: { ...JOB, submission: 11 } })] },
      // A job that answered its run and later took lights, a run whose next is not due yet, and agent factory's d1 job of 11-30, which
      // read sleeping on a Fable slot 25 h after its run and was due again (p483).
      { ...duty("d18", "Answered", 0), runs: [ran(at, { job: { id: "j-done", name: "Answered duty" }, sent: true }), ran(at - 30 * HOUR, { job: { id: "j-done", name: "Answered duty", submission: 11, reported: true } })] },
      { ...duty("d19", "Fresh", 0), nextAt: NOW + HOUR, runs: [ran(at, { job: { id: "j-fresh", name: "Fresh duty", submission: 11 } })] },
      { ...duty("d20", "Asleep", 0), nextAt: NOW - HOUR, runs: [ran(at - 25 * HOUR, { job: { id: "j-asleep", name: "Asleep duty", submission: 11 } })] },
      { ...duty("d21", "Paused", 0, true), runs: [ran(at, { error: "exit 1" })] },
      duty("d22", "Never ran", 0),
    ],
  }], NOW);
  assert.deepEqual(out.counts, { helpers_failed: 1, duty_runs_unanswered: 2, duties_with_a_run: 6 });
  assert.deepEqual(out.light, { label: "duties with a failed helper or a run its job left unanswered", value: 3, target: "at most 0", color: "red" });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig, flag.item]), [
    ["helper_failed", "ag_devops-guy/d1/helper", undefined], ["run_unanswered", "ag_devops-guy/d17/job/j-long", undefined], ["run_unanswered", "ag_devops-guy/d20/job/j-asleep", undefined],
  ], "no agent goes off the pattern for them");
  assert.match(out.flagged[0]!.excerpt, /devops guy d1 "CI": its helper failed in the run of 11-24 08:00 KST: exit 1: TypeError: fetch failed/);
  assert.match(out.flagged[1]!.excerpt, /devops guy d17 "Vendor bills": its job Vendor bills duty 261122-090000 has not answered the run of 11-23 06:00 KST, 27 h ago, and the next run is due/);
  assert.deepEqual([dutiesNotKept([], NOW).light.value, dutiesNotKept([], NOW).light.color], ["not measured", "amber"]);
});

test("a job with a model call after its run started counts as unanswered only when no call came after the newest run that reached it and the next run is due", () => {
  const at = NOW - HOUR;
  const job = (id: string) => ({ id, name: `${id} duty 261129-063010` });
  const calls: Record<string, number | null> = {
    // agent factory's d2 job e39b76ee on 12-02: it worked after its last run and sent no report in 50 h.
    "j-works": NOW - HOUR / 2,
    // It worked after its start, then waited for a seat since the newest run reached it.
    "j-waits": at - 2 * HOUR, "j-stalled": at - 2 * HOUR,
    // fable auditor's d1 job on 12-02: only failed calls, which leave no usage row with output.
    "j-never": null,
  };
  const reached = (id: string, nextAt: number): DutyRow => ({ ...duty(id, id, 0), nextAt, runs: [ran(at, { job: job(`j-${id}`), sent: true }), ran(at - 24 * HOUR, { job: job(`j-${id}`), sent: true }), ran(at - 49 * HOUR, { job: { ...job(`j-${id}`), submission: 11 } })] });
  const rows = [reached("works", NOW - HOUR), reached("waits", NOW + HOUR), reached("stalled", NOW - HOUR), { ...duty("never", "never", 0), nextAt: NOW - HOUR, runs: [ran(at - 3 * HOUR, { job: { ...job("j-never"), submission: 11 } })] }];
  const out = dutiesNotKept([{ agent: { id: "ag_agent-factory", name: "agent factory" }, duties: rows }], NOW, id => calls[id]);
  assert.deepEqual(out.flagged.map(flag => flag.sig), ["ag_agent-factory/stalled/job/j-stalled", "ag_agent-factory/never/job/j-never"]);
  assert.equal(out.counts.duty_runs_unanswered, 2);
  const unread = dutiesNotKept([{ agent: { id: "ag_agent-factory", name: "agent factory" }, duties: rows }], NOW);
  assert.equal(unread.counts.duty_runs_unanswered, 4, "with no call read, each job that sent no report and is due counts, as before");
});

test("lastCalls reads each job's newest model call with output from the index's usage rows, and null for an index it cannot read", () => {
  const dir = mkdtempSync(join(tmpdir(), "last-calls-"));
  const file = join(dir, "index.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE usage (thread TEXT, conversation INTEGER, entry_id INTEGER, model TEXT, at INTEGER, input INTEGER, output INTEGER)");
  const add = db.prepare("INSERT INTO usage VALUES (?, 1, ?, 'm', ?, 1, ?)");
  add.run("j1", 1, 100, 50); add.run("j1", 2, 300, 0); add.run("j1", 3, 200, 7); add.run("j2", 4, 400, 0);
  db.close();
  assert.deepEqual([...lastCalls(file, ["j1", "j2", "j3", "j1"])!], [["j1", 200], ["j2", null], ["j3", null]]);
  assert.equal(lastCalls(join(dir, "none", "index.sqlite"), ["j1"]), null);
});

test("each agent's red and amber duties are listed in one item, red first, with how long each has shown that colour", () => {
  const out = dutyColors([
    { agent: { id: "ag_api-portal", name: "API portal" }, duties: [
      series("d3", "DM outreach works", "failed sends", ["green", "amber"], 1),
      { ...duty("d2", "Portal matches crawler", 0), runs: [ran(NOW - HOUR, { lights: [lit("staging working pct", "red", 91), lit("prod working pct", "green", 100)] }), ran(NOW - 25 * HOUR, { lights: [lit("staging working pct", "red", 88)] }), ran(NOW - 49 * HOUR, { lights: [lit("staging working pct", "green", 100)] })] },
      series("d1", "Portal stays up", "routes down", ["green"], 1),
      { ...series("d9", "Paused", "x", ["red"], 1), duty: { ...duty("d9", "Paused", 0, true).duty } },
      { ...duty("d8", "Helper failed", 0), runs: [ran(NOW - HOUR, { error: "exit 1" })] },
    ] },
    { agent: { id: "ag_seo", name: "seo" }, duties: [series("d1", "Search traffic", "visits", ["green", "green"], 1)] },
  ]);
  assert.deepEqual(out.counts, { duties_red: 1, duties_amber: 1, duties_green: 2 });
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.sig]), [["duties_red_or_amber", "ag_api-portal/colors"]]);
  assert.equal(out.flagged[0]!.excerpt, 'API portal: d2 "Portal matches crawler" red in its newest 2 runs, since 11-23 08:00 KST: staging working pct 91 (target at most 0); ' +
    'd3 "DM outreach works" amber in its newest run, since 11-24 08:00 KST: failed sends 0 (target at most 0)');
  const always = dutyColors([{ agent: { id: "ag_seo", name: "seo" }, duties: [series("d1", "Search traffic", "visits", ["red", "red", "red"], 1)] }]);
  assert.match(always.flagged[0]!.excerpt, /^seo: d1 "Search traffic" red in all 3 runs the server keeps, since 11-22 08:00 KST/);
});

test("d7's headline stays first whatever its colour, and its other lights come red first, then amber, then green", () => {
  const of = (label: string, color: Light["color"]): Light => ({ label, value: 0, color });
  const five = [of("pattern", "green"), of("kept", "amber"), of("again", "green"), of("blind", "amber"), of("homes", "red")];
  assert.deepEqual(headlineThenWorst(five).map(light => light.label), ["pattern", "homes", "kept", "blind", "again"]);
  assert.deepEqual(headlineThenWorst([of("pattern", "red"), ...five.slice(1)]).map(light => light.label), ["pattern", "homes", "kept", "blind", "again"]);
  assert.deepEqual(headlineThenWorst(five.slice(0, 1)), five.slice(0, 1));
  assert.deepEqual(headlineThenWorst([]), []);
  assert.deepEqual(five.map(light => light.label), ["pattern", "kept", "again", "blind", "homes"]);
});

test("a run's lights are the headline and the three worst other readings, and the readings left are in more (c133)", () => {
  const of = (label: string, color: Light["color"]): Light => ({ label, value: 0, color });
  const seven = [of("pattern", "green"), of("stuck", "green"), of("kept", "red"), of("again", "green"), of("blind", "amber"), of("homes", "green"), of("gaps", "red")];
  const card = cardLights(seven);
  assert.deepEqual(card.lights.map(light => light.label), ["pattern", "kept", "gaps", "blind"]);
  assert.deepEqual(card.more.map(light => light.label), ["stuck", "again", "homes"]);
  assert.deepEqual(cardLights(seven.map(light => ({ ...light, color: "green" as const }))).lights.map(light => light.label), ["pattern", "stuck", "kept", "again"], "all green keeps the given order");
  assert.deepEqual(cardLights(seven.slice(0, 2)), { lights: seven.slice(0, 2), more: [] });
});

test("the two duty definitions are a name, a text that quotes the owner's posts with their message ids, a schedule and a helper", () => {
  const definition = (file: string) => JSON.parse(appFile(`scripts/duties/${file}`)) as { name: string; text: string; schedule?: DutySchedule; helper: string };
  const d7 = definition("agent-duties.duty.json");
  assert.deepEqual(Object.keys(d7), ["name", "text", "helper"]);
  assert.match(d7.text, /daily monitor yourself of whether children agents are doing fine and fixing recurring issues, duties not being kept due to poor Duty system implementation\?" \(owner, #1124-cost-management p60, 11-28, mx0bgshc\)/);
  assert.match(d7.text, /make sure all other agents are well behaved in terms of keeping their responsibilities" \(owner, #dev-api-portal p27, 11-26, mwwk9n6k\)/);
  assert.match(d7.text, /\(owner, #sw-factory-build p234, 11-26, mwwklmfk, c249, [^)]*\)/);
  assert.match(d7.helper, /scripts\/duties\/agent-boards\.ts$/);
  const sweep = definition("fable-sweep.duty.json");
  assert.deepEqual(Object.keys(sweep), ["name", "text", "schedule", "helper"]);
  assert.deepEqual(sweep.schedule, { kind: "every", minutes: 180 });
  assert.match(sweep.text, /\(owner, dm_agent-factory p72, 11-22, mwqwsgx9\)/);
  assert.match(sweep.helper, /scripts\/duties\/fable-sweep\.ts --agent ag_fable-auditor$/);
  // After his quoted posts the text is two plain lines.
  for (const each of [d7, sweep]) assert.equal(each.text.replace(/"[\s\S]*?" \(owner, [^)]*\)\n/g, "").split("\n").length, 2, each.name);
});
