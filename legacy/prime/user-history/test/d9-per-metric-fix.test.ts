// Prospect feature bro 12-03: d9's 15:01Z run read d1 "Engage reads working" red on prod_capacity_pages_day and fleet_ig_killed_pct (20%,
// target 2%). p402 fixed prod_capacity_pages_day, and no open step named fleet_ig_killed_pct, whose real fix waits on Crawler guy's t8 on :5184.
// d9 read the duty as fixed, because one live step on any missed metric covered them all. Each missed metric now needs its own live step, or a
// step that waits on an open For you todo, in this chat or another one, a :5184 chat included.
import assert from "node:assert/strict";
import { test } from "node:test";
import { linkedAppsBoards } from "../scripts/duties/chat-system-apps.ts";
import { type PlanInputs, planCounts } from "../scripts/duties/whole-system.ts";
import type { DutyRunRecord, MetricResult } from "../src/shared/chat-duties.ts";
import type { ChatBoard, OwnerTodo, PlanItem } from "../src/shared/types.ts";

const PROSPECT = "01a11bd7-072f-7591-ad1d-f123c276cde5";
const CRAWLER = "ag_crawler-guy";
const JOB = "01a2370a-0000-7000-8000-000000000001";
const at = (clock: string) => Date.parse(`2026-12-02T${clock}Z`);
const atLeast = (value: number, target: number): MetricResult => ({ value, target, op: ">=", met: value >= target });
const atMost = (value: number, target: number): MetricResult => ({ value, target, op: "<=", met: value <= target });
const run: DutyRunRecord = { duty: "d1", at: at("14:40:00"), trigger: "schedule", ms: 30_000, verdict: "missed", summary: "",
  metrics: { prod_capacity_pages_day: atLeast(16_511, 100_000), fleet_ig_killed_pct: atMost(20, 2), deep_walk_ok_pct: atLeast(100, 99) } };
const p402: PlanItem = { id: "p402", text: "d1/prod_capacity_pages_day: canary arm 3000 a day", status: "doing", children: [], duty: "d1/prod_capacity_pages_day", sessionId: JOB };
const p404: PlanItem = { id: "p404", text: "d1/fleet_ig_killed_pct: reading accounts keep their home country", status: "blocked", children: [],
  duty: "d1/fleet_ig_killed_pct", waitFor: "Crawler guy's t8" };
const t8: OwnerTodo = { id: "t8", text: "Can logged-in Instagram reading accounts keep their home country on GeoNode?", done: false, from: "agent", at: "2026-12-01T10:00:00Z" };
const board = (plan: PlanItem[]): ChatBoard => ({ v: 2, rev: 1, updatedAt: "2026-12-02T14:50:00Z", plan, todos: [] });
const crawlerBoard = (todo: OwnerTodo): ChatBoard => ({ v: 2, rev: 1, updatedAt: "2026-12-02T10:00:00Z", plan: [], todos: [todo] });
const inputs = (plan: PlanItem[], linked?: PlanInputs["linked"]): PlanInputs => ({ now: at("15:01:00"),
  chats: [{ id: PROSPECT, name: "Prospect feature bro", runs: [run], duties: [{ id: "d1", name: "Engage reads working" }], everyMs: 60 * 60_000 }],
  boards: new Map([[PROSPECT, board(plan)]]), ownerActivity: new Map([[JOB, at("14:55:00")]]), waking: new Set(), poolWaiting: new Set(), named: new Map(),
  ...linked ? { linked } : {} });
const linked = (todo: OwnerTodo): PlanInputs["linked"] => ({ chats: [{ id: PROSPECT, name: "Prospect feature bro" }, { id: CRAWLER, name: "Crawler guy" }],
  boards: new Map([[CRAWLER, crawlerBoard(todo)]]) });

test("a live step on one missed metric leaves the other missed metric with no step as a red duty with no fix", () => {
  const counts = planCounts(inputs([p402]));
  assert.deepEqual(counts.redDuties.map(duty => duty.keys), [["fleet_ig_killed_pct"]]);
  assert.match(counts.redDuties[0]!.line, /\(duty field d1\/fleet_ig_killed_pct\) has a live owner now$/);
});

test("a live step on each missed metric leaves no red duty", () => {
  const p405: PlanItem = { id: "p405", text: p404.text, status: "doing", children: [], duty: "d1/fleet_ig_killed_pct", sessionId: JOB };
  assert.equal(planCounts(inputs([p402, p405])).redDuties.length, 0);
});

test("a step that waits on an open For you todo of a :5184 chat holds its metric", () => {
  const counts = planCounts(inputs([p402, p404], linked(t8)));
  assert.equal(counts.redDuties.length, 0);
  assert.match(counts.ownerHeld[0]!.line, /fleet_ig_killed_pct waits on the owner \(p404 on t8 on thread ag_crawler-guy\)/);
});

test("the same wait holds nothing once the owner answers t8, or when d9 cannot read the :5184 chat", () => {
  assert.deepEqual(planCounts(inputs([p402, p404], linked({ ...t8, done: true }))).redDuties.map(duty => duty.keys), [["fleet_ig_killed_pct"]]);
  assert.deepEqual(planCounts(inputs([p402, p404])).redDuties.map(duty => duty.keys), [["fleet_ig_killed_pct"]]);
});

test("linkedAppsBoards reads only the :5184 boards that a wait names, each once", async () => {
  const urls: string[] = [];
  const get = async (url: string) => { urls.push(url); return { board: crawlerBoard(t8) }; };
  const chats = [{ id: PROSPECT, name: "Prospect feature bro" }, { id: CRAWLER, name: "Crawler guy" }, { id: "ag_seo", name: "seo" }];
  const boards = new Map([[PROSPECT, board([p404, { ...p404, id: "p406" }])], ["other", board([])]]);
  const read = await linkedAppsBoards(boards, new Set([CRAWLER, "ag_seo"]), chats, "http://chat", get);
  assert.deepEqual(urls, ["http://chat/api/agents/ag_crawler-guy/board"]);
  assert.deepEqual([...read.keys()], [CRAWLER]);
});
