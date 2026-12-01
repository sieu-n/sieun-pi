// Guards owner rule c78 ("PLEASE FOR THE LOVE OF GOD USE CONSISTENT COMPONENTS", 10-15; "in general i hate to see agent inventing the design
// system from scratch whenever making new view", 10-22) in job briefs outside the 5180 demo. Until 10-28 a job's [corrections] block carried
// the rule only for a brief naming 5180, 5174, virev-demo or $lib/ui: a brief for apps/search by its path, or for sieun-pi's chat web client,
// got nothing, and the chat web client's jobs built seven pages with only lib/ui/README.md and the chat's own "(c78)" to hold it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "prime-agent";
import { CHAT_WEB_RULE_LINE, chatWebRuleLine, jobLedgerPrompt } from "../src/chat-corrections.ts";
import { deliverCorrections } from "../src/correction-delivery.ts";
import { NAMES_PARTS, PARTS_LINE } from "../scripts/clean-room/chat-web-parts.ts";

// The AI harness chat's 'new app settings menu' brief, 10-28 03:17Z, cut to its UI lines.
const SETTINGS_MENU = "He sent it while using the new chat app at https://us-metal02-dev.tail0c093d.ts.net:5184. Its top bar today reads: + | Messages | " +
  "Agents | Board | Usage | Hosts | Search (Cmd-K), with his avatar at the right. My read: the top bar should keep only the daily surfaces. Usage, " +
  "Hosts and any other admin or ops page move into one Settings page. Do this: 1. In sieun-pi apps/chat (web/src), make that change with the app's " +
  "existing components and styles. Invent no new design pieces (c78).";
// The same brief naming the shared parts.
const SETTINGS_NAMED = SETTINGS_MENU + " Build Settings from apps/chat/web/src/lib/ui (Page, NavItem, Panel), as its README lists them.";
// An ordinary owner-style ask turned into a brief for the Agents page.
const AGENTS_FILTER = "the agents page in the new chat app needs a filter row on top: tabs for running, idle and done, and a search box. " +
  "Work in sieun-pi apps/chat/web/src/pages/agents.";
// A chat web client brief that touches no screen.
const SEARCH_INDEX = "In sieun-pi apps/chat (web/src/lib/api and server/search-index.ts) the search index rebuild takes 40 s on a cold start; cut it under 5 s.";
// A real-app brief that names apps/search by path and no port.
const SEARCH_APP = "Port the Inbox sidebar into apps/search/src/routes/app/inbox so the real app's layout matches; keep its routes.";
// From frontend bro's 'dashboard first run' brief, 10-19 15:19Z, which got the c48 line until 11-30.
const DASHBOARD_FIRST_RUN = "My read: work on Staging's Dashboards Home (home/dashboard-final) for two cases. Rules: one long-lived builder per part (the to-do card, " +
  "the bare-bones layout and empty states, the live stream). Shared components (c78), the shared motion kit ($lib/ui/motion), and blue only for main " +
  "actions (c95). Where things run: localhost:5180 is pm2 virev-demo. Take shots in an Aside tab with the aside-browser skill.";

test("a chat web client UI brief that does not name its lib/ui gets the c78 line", () => {
  assert.equal(chatWebRuleLine(SETTINGS_MENU), CHAT_WEB_RULE_LINE);
  assert.equal(chatWebRuleLine(AGENTS_FILTER), CHAT_WEB_RULE_LINE);
  const block = jobLedgerPrompt(null, AGENTS_FILTER);
  assert.match(block, /^- c78 .*apps\/chat\/web\/src\/lib\/ui.*web-shared-ui\.test\.ts/m);
  assert.doesNotMatch(block, /^- c48 /m);
});

test("a chat web client brief that names lib/ui, or touches no screen, gets no c78 line", () => {
  assert.equal(chatWebRuleLine(SETTINGS_NAMED), null);
  assert.equal(chatWebRuleLine(SEARCH_INDEX), null);
  assert.equal(chatWebRuleLine(SEARCH_APP), null);
});

// From the designer agent's 12-01 job brief: a 5180 page job that reads and writes its board and duties through the :5184 API.
const BOARD_API_BRIEF = "Walk the onboarding and Home pages of 5180 against staging. 4. Update d1's text: GET http://127.0.0.1:5184/api/agents/ag_5180-designer/duties/d1, " +
  "then report with curl -X POST -H content-type:application/json http://127.0.0.1:5184/api/threads/<your own thread id>/agent-message. " +
  "The first step's page is https://us-metal02-dev.tail0c093d.ts.net:5184/wiki/agents/designer/jobs/2026/12/01/walk.";

test("a brief that names :5184 only in a board, duty or wiki URL gets no c78 line, and a page route on the port still counts", () => {
  assert.equal(chatWebRuleLine(BOARD_API_BRIEF), null);
  assert.doesNotMatch(jobLedgerPrompt(null, BOARD_API_BRIEF), /^- c78 /m);
  assert.equal(chatWebRuleLine("The settings page at http://127.0.0.1:5185/#/settings shows two Save buttons; keep one."), CHAT_WEB_RULE_LINE);
  assert.equal(chatWebRuleLine("On :5184 the Agents page drops its filter row; put it back."), CHAT_WEB_RULE_LINE);
});

// The app repo's design skills are in every session's skill list (sieun-pi config/settings.shared.json `skills`), which is the one trigger for
// reading them: a second one in the job's block went to 15 briefs that were no UI work out of 22 (~/work/p443-ui-line/replay.mjs).
test("a UI brief for an auto-sns-agent app, by 5180 or by apps/search, gets no c48 line", () => {
  for (const brief of [DASHBOARD_FIRST_RUN, SEARCH_APP]) assert.doesNotMatch(jobLedgerPrompt(null, brief), /^- c48 /m);
});

const briefMessage: AgentMessage = { role: "user", content: [{ type: "text", text: `[task from parent]\n\n${AGENTS_FILTER}` }], timestamp: 0 };
const briefEntry = { type: "message", id: "e1", parentId: null, timestamp: "2026-10-28T03:17:00.000Z", message: briefMessage } as SessionEntry;

test("a job's first context carries the c78 line read from its brief, and a compacted job's block reads the brief again", () => {
  const appended: string[] = [];
  const first = deliverCorrections({ messages: [briefMessage], branch: [briefEntry], ledger: null, job: true, brief: new Set(), append: data => appended.push(data.text) });
  assert.match(appended[0]!, /^- c78 /m);
  assert.ok(first.some(message => message.role === "user" && JSON.stringify(message.content).includes("apps/chat/web/src/lib/ui")));
  const compaction = { type: "compaction", id: "e2", parentId: "e1", timestamp: "2026-10-28T04:00:00.000Z", summary: "s", firstKeptEntryId: "e2", tokensBefore: 1 } as unknown as SessionEntry;
  appended.length = 0;
  deliverCorrections({ messages: [], branch: [briefEntry, compaction], ledger: null, job: true, brief: new Set(), append: data => appended.push(data.text) });
  assert.match(appended[0]!, /^- c78 /m);
});

test("the chat-web-parts clean-room judge reads the real c78 line and a brief that names lib/ui", () => {
  assert.match(jobLedgerPrompt(null, AGENTS_FILTER), PARTS_LINE);
  assert.match(SETTINGS_NAMED, NAMES_PARTS);
  assert.doesNotMatch(SETTINGS_MENU, NAMES_PARTS);
});
