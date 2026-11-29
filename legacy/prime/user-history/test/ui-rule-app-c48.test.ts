// Guards owner rule c48 for UI work outside the 5180 sandbox and the search app. On 11-30 the owner wrote of API portal's MCP page "it's absolute
// slop" and asked "why does he suck so bad at design?" (#1128-api-portal-v2-dev p48, mx210zk0). uiRuleLine named only 5180, 5174, virev-demo and
// apps/search, so with the brief passed it matched 17 of that agent's 46 UI job briefs and none of its MCP or landing briefs. The briefs below are
// cut from that agent's real ones (~/work/p443-ui-line/briefs.json).
import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_UI_RULE_LINE, jobLedgerPrompt, UI_RULE_LINE, uiRuleLine } from "../src/chat-corrections.ts";

// 'section mcp', 11-29: one of the 12 section builders of the portal redesign.
const SECTION_MCP = "Owner's words (verbatim): #1128-api-portal-v2-dev p19, with a screenshot of the dev portal /dashboard/keys page: \"and redesign EACH " +
  "section one-by-one each with subagent to follow Virev style guidelines\". My read: you own ONE dashboard section of api.virev.ai (apps/api-portal in " +
  "~/Documents/Github/auto-sns-agent, branch dev/sieun) and perfect it. Keep the page minimal. Rules for shared parts: before you write a card, table, empty state, page header or button, look for it " +
  "in packages/ui and reuse it (c211). Task: 1. Read your section's current page(s), then " +
  "build it. 2. Walk it signed in on the local dev portal https://us-metal02-dev.tail0c093d.ts.net:15175. Your section: MCP: src/routes/(portal)/dashboard/api/mcp/.";
// 'landing demo hero', 11-29, which names no app folder in its first lines, only the landing page and the dev port.
const LANDING_HERO = "Owner's words (verbatim), #1128-api-portal-v2-dev, 11-29, in the thread of his p3 (the landing page): 1. p38: \"topbar - ugly, Get API " +
  "Key cta - bad.\" 2. p40, with a screenshot of landing Version B's demo section: \"these demos should be compelling to non-technical marketers\". " +
  "Task: 1. Design your section as a real landing section for a marketer. 2. Walk it on https://us-metal02-dev.tail0c093d.ts.net:15175/?v=b at 1440 wide.";
// 'land reliability for api portal', 11-29: a count over land runs, which says "UI" and "screenshot" once each.
const LAND_RELIABILITY = "Owner's words (verbatim), #dev-api-portal p70: \"이게 merge queue style로 reliable하게 돼? test가 촘촘해서 되나?\" My read: does the " +
  "automatic land of dev branches onto staging work as reliably as a merge queue? Task: 1. Last 30 days: count the land runs onto staging that carried " +
  "apps/api-portal changes and how each ended. 2. Count the tests by kind (unit, UI e2e). Attach no screenshot, only the counts.";
// 'page sidebar-and-routing', 11-29: a wiki page writer for the same app.
const WIKI_PAGE = "Write one wiki page: agents/api-portal/sidebar-and-routing.html, for the owner's #1128-api-portal-v2-dev p28. Every fact you need is in " +
  "/home/sieun/work/api-portal/sidebar-explorer/facts.md. A mermaid sketch of the picked sidebar, plus its screenshot select-rows.png. A routing table " +
  "for apps/api-portal's /v2 routes.";
// A 5180 brief from ui-rule-c48.test.ts, which keeps the 5180 line.
const REPORTS_5180 = "Build a new app \"reports\" laid out like the Staging Inbox (variants/inbox/one-picker) on 5180. Read the frontend-implementation skill. Reuse " +
  "Inbox and Watchlist patterns; keep one shared component per kind of control (c78).";

test("an API portal section brief and a landing brief get the app UI line, which names the skill, the public style page and one builder per page", () => {
  assert.equal(uiRuleLine(SECTION_MCP), APP_UI_RULE_LINE);
  assert.equal(uiRuleLine(LANDING_HERO), APP_UI_RULE_LINE);
  const block = jobLedgerPrompt(null, `[task from parent]\n\n${SECTION_MCP}`);
  assert.match(block, /^- c48 .*frontend-implementation.*to its end.*demo\.virev\.ai\/dev\/design\/guidelines.*own builder.*beside the reference the brief names/m);
  assert.doesNotMatch(APP_UI_RULE_LINE, /Inbox|Connections|PIN/, "the 5180 compare targets stay in the 5180 line");
});

test("a count over land runs and a wiki page writer for the same app get no c48 line", () => {
  assert.equal(uiRuleLine(LAND_RELIABILITY), null);
  assert.equal(uiRuleLine(WIKI_PAGE), null);
  assert.doesNotMatch(jobLedgerPrompt(null, WIKI_PAGE), /c48/);
});

test("an app UI brief that names the frontend skill and the style page gets no line, and a 5180 brief keeps the 5180 line", () => {
  assert.equal(uiRuleLine(`${SECTION_MCP} Read the frontend-implementation skill to its end first.`), APP_UI_RULE_LINE);
  assert.equal(uiRuleLine(`${SECTION_MCP} Read the frontend-implementation skill to its end first, then open https://demo.virev.ai/dev/design/guidelines.`), null);
  assert.equal(uiRuleLine(REPORTS_5180), UI_RULE_LINE);
});
