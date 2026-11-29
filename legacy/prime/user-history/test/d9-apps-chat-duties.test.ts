// 11-03 07:14Z: d9 read only the Prime chats and reported duties_green_pct 75, while the :5184 chat app, where vent, seo and mcp run since 10-29,
// showed vent d2 (old_model_calls_24h 8 against 0) and seo d1 and d2 red. d9 reads those chats' duties through the app's own API, counts them
// in duties_green_pct alone, since sw factory runs them, and stops counting the paused Prime copy of each chat that moved.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { appsWakes, greenPct, movedPrimeChats, readAppsChats } from "../scripts/duties/chat-system-apps.ts";
import { appsChatDuties, appsOwnerReads, appsStuckSteps, onAwayBox, type AppsChat, type AppsSession } from "../src/apps-step-owners.ts";
import type { Wake } from "../src/wakes.ts";
import { chatSystemOutput, fleetShares, type RedDuty } from "../scripts/duties/chat-system.ts";

const now = Date.parse("2026-11-03T07:20:00Z");
const PRIME_VENT = "01a14dd5-e9d3-705d-bd63-245c21b2eee2";
const metric = (key: string, value: number, headline = false) => ({ key, label: key, op: "<=", target: 0, ...headline ? { headline } : {}, value });
const run = (duty: string, at: number, results: Record<string, number>, extra: Record<string, unknown> = {}) => ({ duty, at, trigger: "schedule", ms: 1000,
  verdict: Object.values(results).some(value => value > 0) ? "missed" : "met", summary: "", ...extra,
  metrics: Object.fromEntries(Object.entries(results).map(([key, value]) => [key, { value, target: 0, op: "<=", met: value <= 0 }])) });
const day = 86_400_000;
const duty = (id: string, name: string, keys: string[], runs: unknown[]) => ({ duty: { id, name, status: "active",
  metrics: keys.map((key, index) => { const { value: _value, ...rest } = metric(key, 0, index === 0); return rest; }) }, paused: false, running: false, runs });
const board = (plan: unknown[]) => ({ board: { v: 2, rev: 1, updatedAt: "2026-11-03T00:00:00Z", plan,
  todos: [{ id: "t3", text: "Sign in Search Console", done: false, step: "p90" }] } });

const FIXTURE: Record<string, unknown> = {
  "/api/agents": [{ id: "ag_vent", name: "vent", kind: "chat" }, { id: "ag_seo", name: "seo", kind: "chat" }, { id: "ag_mcp", name: "mcp", kind: "chat" },
    { id: "ag_old", name: "old", kind: "chat", archived: true }],
  "/api/agents/ag_vent/duties": { duties: [
    duty("d1", "Vent gateway", ["through_vent_pct"], [run("d1", now - day, { through_vent_pct: 0 },
      { detail: `/home/sieun/.prime/agent/browser-chat/duties/${PRIME_VENT}/d1-261028-0704.json` })]),
    duty("d2", "Vent integrations", ["vent_success", "old_model_calls_24h"], [8, 5, 1].map((value, index) =>
      run("d2", now - (index + 1) * day, { vent_success: 0, old_model_calls_24h: value }))),
  ] },
  "/api/agents/ag_vent/board": board([{ id: "p28", text: "Vent calls succeed", status: "todo", children: [
    { id: "p123", text: "Move the last callers off older models", status: "doing", duty: "d2/old_model_calls_24h", waitUntil: "2026-11-03T21:50:00Z", children: [] }] }]),
  "/api/agents/ag_vent/agents": { agents: [{ name: "vent refused key caller", state: "idle" }] },
  "/api/agents/ag_seo/duties": { duties: [
    duty("d1", "Search traffic", ["dropped_pages"], [9, 8].map((value, index) => run("d1", now - (index + 1) * day, { dropped_pages: value }))),
    duty("d2", "New articles get indexed", ["new_unindexed_3d"], [12, 31].map((value, index) => run("d2", now - (index + 1) * day, { new_unindexed_3d: value }))),
  ] },
  "/api/agents/ag_seo/board": board([{ id: "p56", text: "Reach 10,000 visits a day", status: "doing", children: [
    { id: "p67", text: "Lift visits with new reach", status: "doing", children: [] },
    { id: "p90", text: "Request indexing from the owner's Mac", status: "blocked", waitFor: "the owner's answer on t3", children: [] },
    { id: "p117", text: "dropped_pages back to 0", status: "doing", duty: "d1/dropped_pages", job: "seo dropped pages", sessionId: "b99a7650-d2bd-4712-825e-eae6b96595f8", children: [] },
    { id: "p121", text: "Get the 12 articles indexed", status: "doing", duty: "d2/new_unindexed_3d", job: "unindexed articles 11-03",
      sessionId: "67e9709a-1aa7-45f4-ac89-fc43d0b578d8", waitUntil: "2026-11-04T02:45:00Z", children: [] }] }]),
  "/api/agents/ag_seo/agents": { agents: [{ name: "seo dropped pages", state: "idle" }] },
  "/api/agents/ag_mcp/duties": { duties: [duty("d1", "Prod MCP", ["mcp_failing"], [run("d1", now - day, { mcp_failing: 0 })])] },
  "/api/agents/ag_mcp/board": board([]),
  "/api/agents/ag_mcp/agents": { agents: [] },
  "/api/conversations": [{ id: "b99a7650-d2bd-4712-825e-eae6b96595f8", kind: "solo", name: "seo dropped pages", status: "idle", lastActivityAt: now - 5 * 3_600_000 },
    { id: "67e9709a-1aa7-45f4-ac89-fc43d0b578d8", kind: "solo", name: "unindexed articles 11-03", status: "idle", lastActivityAt: now - 4 * 3_600_000 },
    { id: "67e9709a-1aa7-45f4-ac89-fc43d0b578d8:12", kind: "job", name: "ja caption page", status: "idle", lastActivityAt: now - 60_000, parent: "67e9709a-1aa7-45f4-ac89-fc43d0b578d8" }],
  ...Object.fromEntries(["ag_vent", "ag_seo", "ag_mcp"].map(id => [`/api/agents/${id}/check-in`, { everyMs: 7_200_000 }])),
};
const get = async (url: string): Promise<unknown> => {
  const path = url.replace("http://chat.test", "");
  if (!(path in FIXTURE)) throw new Error(`${url} answered 404`);
  return FIXTURE[path];
};

test("d9 reads the :5184 chats' duties: vent d2 and seo d1 are red with no fix, seo d2 waits on its fix step's time", async () => {
  const { chats, error } = await readAppsChats("http://chat.test", get);
  assert.equal(error, undefined);
  assert.deepEqual(chats.map(chat => chat.id), ["ag_vent", "ag_seo", "ag_mcp"]);
  const duties = chats.flatMap(chat => appsChatDuties(chat, now));
  const red = duties.filter(entry => !entry.green);
  assert.deepEqual(red.map(entry => [entry.chat, entry.duty, entry.metric?.key, entry.metric?.value, entry.misses, entry.fix ?? null, entry.stuck]), [
    ["ag_vent", "d2", "old_model_calls_24h", 8, 3, null, true],
    ["ag_seo", "d1", "dropped_pages", 9, 2, null, true],
    ["ag_seo", "d2", "new_unindexed_3d", 12, 2, "p121", false],
  ]);
  assert.equal(greenPct(duties), 40);
});

test("a :5184 chat that does not answer reads as an error and adds no duty", async () => {
  const out = await readAppsChats("http://chat.test", async () => { throw new Error("fetch failed"); });
  assert.deepEqual(out, { chats: [], sessions: [], error: "fetch failed" });
});

test("the Prime copies of moved chats leave the count, by their imported runs or their name", async () => {
  const { chats } = await readAppsChats("http://chat.test", get);
  const prime = new Map([[PRIME_VENT, "vent copy"], ["01a162bc-47b4-770b-a9fc-19c3a742e730", "(temp) mcp"], ["01a1180e-6567-747f-bf44-452520ebdd1b", "CI and RepoOps"]]);
  assert.deepEqual([...movedPrimeChats(chats, prime)].sort(), [PRIME_VENT, "01a162bc-47b4-770b-a9fc-19c3a742e730"].sort());
});

test("a :5184 red duty counts in duties_green_pct alone: no stuck_duties, no red_duty example and no push names its chat", async () => {
  const { chats } = await readAppsChats("http://chat.test", get);
  const duties = chats.flatMap(chat => appsChatDuties(chat, now));
  const red = duties.filter(entry => !entry.green) as RedDuty[];
  const out = chatSystemOutput({ names: new Map([["ag_vent", "vent (:5184)"], ["ag_seo", "seo (:5184)"]]), stuck: [], upkeep: [],
    fleet: { ...fleetShares(duties, new Set(["ag_vent", "ag_seo", "ag_mcp"])), red }, idleGoals: [], followUps: [], detail: "/tmp/d9.md", noPush: new Set(["ag_vent", "ag_seo"]),
    stuckDuties: red.filter(entry => entry.stuck).map(entry => ({ chat: entry.chat, line: `${entry.chat} ${entry.duty}` })) });
  assert.equal(out.metrics.duties_green_pct, 40);
  assert.equal(out.metrics.prime_duties_green_pct, 100, "with every judged duty in a :5184 chat, the Prime share has no red");
  assert.equal(out.metrics.stuck_duties, 0);
  assert.deepEqual(out.flagged!.map(slice => slice.kind), ["sw_factory_red"]);
  assert.match(out.flagged![0]!.excerpt, /^vent \(:5184\) d2, seo \(:5184\) d1, seo \(:5184\) d2 are red .* message, steer or change the board of none of them\.$/);
});

test("a :5184 duty red from an older run's newer after-job measure names that metric", () => {
  // agent factory d4, 11-23: the 21:45Z run's after-job measure, taken at 07:40Z, read blind_follow_pct 40, while the 07:06Z run, newer by
  // start, read met, so d9 called d4 red and named no metric.
  const after = { at: now - 600_000, verdict: "missed", summary: "blind_follow_pct 40",
    metrics: { blind_follow_pct: { value: 1, target: 0, op: "<=", met: false }, shared_all_pct: { value: 0, target: 0, op: "<=", met: true } } };
  const factory = { id: "ag_agent-factory", name: "agent factory", board: null, jobs: [], duties: [duty("d4", "Owner style", ["shared_all_pct", "blind_follow_pct"], [
    run("d4", now - 2_400_000, { shared_all_pct: 0, blind_follow_pct: 0 }),
    run("d4", now - 10 * 3_600_000, { shared_all_pct: 0, blind_follow_pct: 1 }, { job: { id: "j", name: "d4 job" }, after }),
  ])] } as unknown as AppsChat;
  const [d4] = appsChatDuties(factory, now);
  assert.equal(d4!.green, false);
  assert.equal(d4!.metric?.key, "blind_follow_pct");
  assert.equal(d4!.misses, 1);
  assert.equal(d4!.stuck, true);
});

test("an seo duty whose fix has not moved its number over 10 runs is on no list that asks the run to act", () => {
  // 11-09 01:13Z: d9 read fix_not_moving 1 from seo d1 dropped_pages, and its job dropped p117 on seo's board and started a session for a new seo step.
  const fix = { step: "p117", job: "seo dropped pages", live: true };
  const streak = { key: "dropped_pages", misses: 10, moved: false, since: now - 10 * 7_200_000, value: 9, target: 0, op: "<=", fix, stuck: true };
  const seo = { chat: "ag_seo", duty: "d1", name: "Search traffic", green: false, misses: 10, stuck: true, fix: "p117", metric: streak, underFix: { misses: 10, moved: false } } as RedDuty;
  const prime = { ...seo, chat: "c1", name: "Prime duty" } as RedDuty;
  const step = { chat: "ag_seo", id: "p117", text: "dropped_pages back to 0" };
  const check = { push: { at: now - 7_200_000, chat: "ag_seo", tag: "d9-0", items: ["p117"] }, delivered: true, read: false, jobStarted: false };
  const facts = (red: RedDuty[]) => chatSystemOutput({ names: new Map([["ag_seo", "seo (:5184)"], ["c1", "CI and RepoOps"]]), stuck: [step], upkeep: [],
    fleet: { pct: 50, primePct: 50, red }, idleGoals: [{ chat: "ag_seo", goals: [{ id: "p56", text: "Reach 10,000 visits a day", status: "doing", children: [] }] as never }],
    followUps: [check], detail: "/tmp/d9.md", noPush: new Set(["ag_seo"]), stuckDuties: [{ chat: "ag_seo", line: "seo d1" }],
    hostHeld: [{ chat: "ag_seo", id: "p90", host: "mac" }], unknownOwners: [{ chat: "ag_seo", id: "p117", text: "x", why: "y" }] as never });
  const out = facts([seo, prime]);
  assert.deepEqual(out.metrics, { stuck_steps_all: 0, plan_upkeep_all: 0, duties_green_pct: 50, stuck_duties: 0, fix_not_moving: 1, prime_duties_green_pct: 50 });
  assert.deepEqual(out.flagged!.filter(slice => slice.chat === "ag_seo" || slice.excerpt.includes("seo")).map(slice => slice.kind), ["sw_factory_red"]);
  assert.ok(out.flagged!.some(slice => slice.kind === "fix_not_moving" && slice.chat === "c1"));
  assert.equal(facts([seo]).metrics.fix_not_moving, 0);
});

test("d9 leaves a :5184 chat's open steps nobody moves off its lists, and a wake or a subagent at work moves a step", async () => {
  const { chats, sessions } = await readAppsChats("http://chat.test", get);
  const wakes = [{ session: "b99a7650-d2bd-4712-825e-eae6b96595f8--1", on: { kind: "time", at: now + 3_600_000 }, note: "", since: now - day }] as Wake[];
  const stuck = (id: string, owed: readonly Wake[]) => { const chat = chats.find(entry => entry.id === id)!;
    return appsStuckSteps(chat, appsOwnerReads(chat, sessions, owed, now), now).map(item => item.id); };
  // p117's job sleeps on a wake, p121's job has a subagent that wrote a minute ago, p90 waits on the open todo t3, and p67 has no owner.
  assert.deepEqual(stuck("ag_seo", wakes), ["p67"]);
  assert.deepEqual(stuck("ag_seo", []), ["p67", "p117"]);
  assert.deepEqual(stuck("ag_vent", wakes), ["p123"]);
  const seo = chats.find(entry => entry.id === "ag_seo")!;
  const fixed = appsChatDuties(seo, now, appsOwnerReads(seo, sessions, wakes, now)).find(entry => entry.duty === "d1")!;
  assert.deepEqual([fixed.fix, fixed.stuck], ["p117", false]);
  const out = chatSystemOutput({ names: new Map([["ag_seo", "seo (:5184)"]]), upkeep: [], fleet: { pct: 100, primePct: 100, red: [] }, idleGoals: [], followUps: [],
    detail: "/tmp/d9.md", noPush: new Set(["ag_seo"]), stuckDuties: [], stuck: [{ chat: "ag_seo", id: "p67", text: "Lift visits with new reach" }] });
  assert.equal(out.metrics.stuck_steps_all, 0);
  assert.equal(out.flagged!.some(slice => slice.kind === "push"), false);
});

test("a :5184 step the chat's own thread watches moves: a thread wake names it or goes off at its waitUntil, or its red duty's next run is due before it", async () => {
  // 11-03 07:51Z: d9 counted seo's p67, p68, p81 and p102 and vent's p117 stuck while the chat threads' own wakes named them or went off at
  // their waitUntil, and vent's p123, the fix of red d2, waited until 21:50Z for d2's 21:44Z run.
  const VENT = "230bbdbf-4d84-475f-95d2-63db2f90ca34", SEO = "95399ef6-9e52-4b9e-8d71-737332eee4dd";
  const nextAt = Date.parse("2026-11-03T21:44:00Z");
  const ventDuties = FIXTURE["/api/agents/ag_vent/duties"] as { duties: Record<string, unknown>[] };
  const ventBoard = FIXTURE["/api/agents/ag_vent/board"] as { board: { plan: { children: unknown[] }[] } };
  const fixture: Record<string, unknown> = { ...FIXTURE,
    "/api/agents": (FIXTURE["/api/agents"] as Record<string, unknown>[]).map(row => ({ ...row, ...row.id === "ag_vent" ? { thread: VENT } : row.id === "ag_seo" ? { thread: SEO } : {} })),
    "/api/agents/ag_vent/duties": { duties: ventDuties.duties.map(row => ({ ...row, nextAt, schedule: { kind: "daily", at: "06:44" } })) },
    "/api/agents/ag_vent/board": { board: { ...ventBoard.board, plan: [{ ...ventBoard.board.plan[0], children: [...ventBoard.board.plan[0]!.children,
      { id: "p117", text: "Remove the paid Anthropic fallback", status: "blocked", waitUntil: "2026-11-10T00:30:00.000Z", waitFor: "Nov 10; this chat's wake starts the job", children: [] }] }] } },
  };
  const { chats, sessions } = await readAppsChats("http://chat.test", async url => fixture[url.replace("http://chat.test", "")]);
  const wakes = [
    { session: `${VENT}--1`, on: { kind: "time", at: Date.parse("2026-11-10T00:30:00Z") }, note: "Paid Anthropic account lapses Nov 10. Start a job to remove the fallback.", since: now - day },
    { session: `${SEO}--1`, on: { kind: "time", at: now + day }, note: "p67: read the 11-13 ledger lines; also p6 and p1170.", since: now - day },
    { session: "b99a7650-d2bd-4712-825e-eae6b96595f8--1", on: { kind: "time", at: now + 3_600_000 }, note: "", since: now - day },
  ] as Wake[];
  const chat = (id: string) => chats.find(entry => entry.id === id)!;
  const stuck = (id: string, owed: readonly Wake[], at = now) => appsStuckSteps(chat(id), appsOwnerReads(chat(id), sessions, owed, at), at).map(item => item.id);
  assert.deepEqual(stuck("ag_vent", wakes), []);
  assert.deepEqual(stuck("ag_seo", wakes), []);
  // Without the thread's wakes p117 and p67 have no owner, and p123 stays held only until its waitUntil passes.
  assert.deepEqual(stuck("ag_vent", []), ["p117"]);
  assert.deepEqual(stuck("ag_seo", wakes.slice(2)), ["p67"]);
  assert.deepEqual(stuck("ag_vent", wakes, Date.parse("2026-11-03T21:51:00Z")), ["p123"]);
  // A wake of another chat's thread that names p67 does not hold seo's p67.
  assert.deepEqual(stuck("ag_seo", [{ ...wakes[1]!, session: `${VENT}--1` }, wakes[2]!]), ["p67"]);
  const vent = appsChatDuties(chat("ag_vent"), now, appsOwnerReads(chat("ag_vent"), sessions, wakes, now)).find(entry => entry.duty === "d2")!;
  assert.deepEqual([vent.fix, vent.metric?.fix?.step, vent.stuck], ["p123", "p123", false]);
});

test("a :5184 step whose job is a subagent of the chat's own duty job moves while that subagent works", () => {
  // 11-03 09:16Z: d9 counted agent factory's p72 and p73 stuck while "fast agents list" and "fast accounts and usage", subagents of the chat's d2
  // duty job, worked on them; the chat's job rows list no subagent of a root job, so only the conversation rows below the chat name them.
  const at = Date.parse("2026-11-03T09:16:00Z");
  const step = (id: string, job: string) => ({ id, text: id, status: "doing", children: [], job, duty: "d2/slowest_api_p90_ms" });
  const chat: AppsChat = { id: "ag_agent-factory", name: "agent factory", thread: "72ba1ed2", duties: [], everyMs: 7_200_000,
    board: { plan: [step("p72", "fast agents list"), step("p73", "fast accounts and usage")], todos: [] } as never,
    jobs: [{ name: "sw factory stays snappy duty", state: "working", sessionId: "921268a2", lastActivityAt: new Date(at).toISOString() }] };
  const sessions = (status: string, wrote: number): AppsSession[] => [
    { id: "921268a2", name: "sw factory stays snappy duty", status, lastActivityAt: wrote, parent: "ag_agent-factory" },
    { id: "921268a2:59", name: "fast agents list", status, lastActivityAt: wrote, parent: "921268a2" },
    { id: "921268a2:71", name: "fast accounts and usage", status, lastActivityAt: wrote, parent: "921268a2" },
    { id: "5dd8a232:9", name: "fast agents list", status: "working", lastActivityAt: wrote, parent: "ag_mcp" },
  ];
  const stuck = (rows: AppsSession[], now: number) => appsStuckSteps(chat, appsOwnerReads(chat, rows, [], now), now).map(item => item.id);
  assert.deepEqual(stuck(sessions("working", at), at), []);
  // An hour after the subagents went idle nobody moves either step, and a job of the same name under another chat does not move p72.
  assert.deepEqual(stuck(sessions("idle", at), at + 3_600_000), ["p72", "p73"]);
});

test("a blocked :5184 step moves only on a job at work, a wake, an open For you todo or another chat's step, not on a recent write", () => {
  // 11-26: fable auditor's duty audit for c249 asked d5 to count a blocked step stuck when nothing would wake it, though its job wrote lately.
  const at = Date.parse("2026-11-26T05:00:00Z");
  const step = (id: string, status: string, extra: Record<string, unknown> = {}) => ({ id, text: id, status, children: [], ...extra });
  const job = (name: string, sessionId: string) => ({ name, state: "idle", sessionId, lastActivityAt: new Date(at - 10 * 60_000).toISOString() });
  const chat: AppsChat = { id: "ag_crawler-guy", name: "Crawler guy", thread: "12ebf3bd", duties: [], everyMs: 3 * 3_600_000,
    board: { plan: [
      step("p17", "blocked", { job: "meta walks", waitFor: "a paid proxy" }),
      step("p18", "blocked", { job: "parity", waitFor: "t4" }),
      step("p19", "blocked", { job: "reels", waitFor: "devops guy's p2" }),
      step("p20", "blocked", { job: "posts", waitFor: "the next census run" }),
      step("p21", "doing", { job: "meta walks" }),
    ], todos: [{ id: "t4", text: "Restart house crawling?", done: false, from: "agent" }] } as never,
    jobs: [job("meta walks", "s17"), job("parity", "s18"), job("reels", "s19"), job("posts", "s20")] };
  const links = { self: chat.id, others: new Map([["ag_devops-guy", { plan: [step("p2", "doing")], todos: [] } as never]]),
    chats: [{ id: chat.id, name: chat.name }, { id: "ag_devops-guy", name: "devops guy" }] };
  const stuck = (wakes: readonly Wake[], sessions: AppsSession[] = []) =>
    appsStuckSteps(chat, appsOwnerReads(chat, sessions, wakes, at), at, links).map(item => item.id);
  // p17 and p20 only wait, with jobs that wrote 10 min ago; p21 is at work by the same rule as before; t4 holds p18 and devops guy's p2 holds p19.
  assert.deepEqual(stuck([]), ["p17", "p20"]);
  assert.deepEqual(stuck([{ session: "s20--1", on: { kind: "time", at: at + 3_600_000 }, note: "", since: at } as Wake]), ["p17"]);
  assert.deepEqual(stuck([], [{ id: "s17", name: "meta walks", status: "working", lastActivityAt: at }]), ["p20"]);
});

test("a :5184 step whose job sits on a box that is away has an owner, by the session's status or the job row's state", () => {
  // 11-29 10:33 KST: the owner's Mac slept since 06:13 KST, GET /api/conversations gave 5180 designer's job status away, and GET /steps
  // counted its step p20 stuck while fable auditor's sweep listed it as a step nobody moves.
  const at = Date.parse("2026-11-29T01:33:00Z");
  const wrote = at - 5 * 3_600_000;
  const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, text: id, status: "doing", children: [], ...extra });
  const job = (name: string, sessionId: string, state = "idle") => ({ name, state, sessionId, lastActivityAt: new Date(wrote).toISOString() });
  const chat = (jobs: AppsChat["jobs"]): AppsChat => ({ id: "ag_5180-designer", name: "5180 designer", thread: "4f9dad47", duties: [], everyMs: 3 * 3_600_000,
    board: { plan: [step("p20", { job: "5180 home after brand added" }), step("p21", { job: "5180 brand rail" }), step("p22", { job: "5180 empty states" }), step("p23")], todos: [] } as never, jobs });
  const rows = chat([job("5180 home after brand added", "4f9dad47:8801"), job("5180 brand rail", "4f9dad47:8900"), job("5180 empty states", "4f9dad47:8950")]);
  const sessions = (status: string): AppsSession[] => [
    { id: "4f9dad47:8801", name: "5180 home after brand added", status, lastActivityAt: wrote, parent: "ag_5180-designer" },
    { id: "4f9dad47:8900", name: "5180 brand rail", status: "idle", lastActivityAt: wrote, parent: "ag_5180-designer" },
    { id: "4f9dad47:8901", name: "rail-states", status, lastActivityAt: wrote, parent: "4f9dad47:8900" },
    { id: "4f9dad47:8950", name: "5180 empty states", status: "idle", lastActivityAt: wrote, parent: "ag_5180-designer" },
  ];
  const stuck = (of: AppsChat, list: AppsSession[]) => appsStuckSteps(of, appsOwnerReads(of, list, [], at), at).map(item => item.id);
  assert.deepEqual(stuck(rows, sessions("away")), ["p22", "p23"], "p20's job and the subagent of p21's job resume when the box answers");
  assert.deepEqual(stuck(rows, sessions("idle")), ["p20", "p21", "p22", "p23"], "once the box answers, an idle job owns nothing");
  assert.deepEqual(stuck(chat([job("5180 home after brand added", "4f9dad47:8801", "away")]), []), ["p21", "p22", "p23"], "a job row that reads away says the same");
  assert.equal(onAwayBox("away"), true);
  assert.deepEqual(["working", "sleeping", "idle", "failed", undefined].map(onAwayBox), [false, false, false, false, false]);
});

test("d9 reads the app's owed wakes from chat.sqlite once the app moved them there, and from the wakes folder before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "d9-apps-wakes-"));
  try {
    const at = now + 3_600_000;
    const wake = (note: string) => ({ session: PRIME_VENT, on: { kind: "time", at }, note, since: now });
    mkdirSync(join(dir, "wakes"));
    writeFileSync(join(dir, "wakes", `${PRIME_VENT}-time-a.json`), JSON.stringify(wake("file")));
    assert.deepEqual((await appsWakes(now, dir)).map(w => w.note), ["file"], "no chat.sqlite: the folder");
    const db = new DatabaseSync(join(dir, "chat.sqlite"));
    db.exec("CREATE TABLE db_kinds (kind TEXT PRIMARY KEY, version INTEGER NOT NULL, imported_at TEXT, export_until TEXT)");
    db.exec("CREATE TABLE wakes (id TEXT PRIMARY KEY, session TEXT NOT NULL, body TEXT NOT NULL)");
    db.prepare("INSERT INTO wakes VALUES (?, ?, ?)").run(`${PRIME_VENT}-time-b`, PRIME_VENT, JSON.stringify(wake("row")));
    assert.deepEqual((await appsWakes(now, dir)).map(w => w.note), ["file"], "wakes not moved yet: the folder");
    db.prepare("INSERT INTO db_kinds VALUES ('wakes', 1, ?, NULL)").run(new Date(now).toISOString());
    db.close();
    assert.deepEqual((await appsWakes(now, dir)).map(w => w.note), ["row"], "wakes moved: the rows, and a file no server imported stays out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
