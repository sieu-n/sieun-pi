/**
 * Skill routes by the owner of their file (`skill-route.ts`):
 * 1. `fileOwner` reads the owner from the skills DB rows for the target forms refines wrote from 11-29 to 12-05.
 * 2. A route for another agent's file goes to that agent's work thread with the learner and the evidence, and the learner gets one line.
 * 3. A route for a file no agent owns, or for the learner's own agent's file, stays with the learner as before.
 * 4. An away box holds the send, a missing owner or an unread skills DB tells the learner to send the rule on and commit nothing.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fileOwner, handRoutes, ownerRows, type RouteDesk, type SkillOwner } from "../../src/durable/skill-route.ts";

const ROWS: SkillOwner[] = [
  { repo: "sieun-pi", path: "skills/wiki", owner: "ag_agent-factory" },
  { repo: "sieun-pi", path: "skills/sw-factory", owner: "ag_agent-factory" },
  { repo: "sieun-pi", path: "skills/board", owner: "ag_agent-factory" },
  { repo: "auto-sns-agent", path: ".agents/skills/workflows/virev-design", owner: "ag_5180-designer" },
  { repo: "auto-sns-agent", path: ".agents/skills/workflows/frontend-implementation", owner: "ag_agent-factory" },
  { repo: "slack-green", path: ".agents/skills/workflows/frontend-implementation", owner: "owner" },
  { repo: "auto-sns-agent", path: ".agents/skills/repo/agent-auth", owner: "owner" },
];

test("fileOwner reads the owner of the file a route names, in the forms refines wrote", () => {
  const agent = (target: string) => fileOwner(target, ROWS);
  assert.deepEqual(agent("sieun-pi skills/wiki/SKILL.md (rule 1) and skills/wiki/references/writing.md (refs example)"), { kind: "agent", agent: "ag_agent-factory" });
  assert.deepEqual(agent("skills/board/references/git.md (its release part), or the sw-factory skill's release section"), { kind: "agent", agent: "ag_agent-factory" });
  assert.deepEqual(agent("auto-sns-agent .agents/skills/workflows/virev-design/SKILL.md (owned by the designer)"), { kind: "agent", agent: "ag_5180-designer" });
  assert.deepEqual(agent("skills/virev-design/references/landing-and-marketing.md (the designer's virev-design skill)"), { kind: "agent", agent: "ag_5180-designer" });
  assert.deepEqual(agent("auto-sns-agent's frontend-implementation skill (SKILL.md), through agent factory"), { kind: "agent", agent: "ag_agent-factory" });
  assert.deepEqual(agent("auto-sns-agent .agents/skills/repo/agent-auth/SKILL.md"), { kind: "none" }, "a skill the owner holds has no agent owner");
  assert.deepEqual(agent("config/AGENTS.md"), { kind: "none" });
  assert.deepEqual(agent("auto-sns-agent AGENTS.md (Python tests section)"), { kind: "none" });
  assert.equal(agent("the frontend-implementation skill").kind, "unsure", "two repos with different owners and no repo named");
});

test("a rule file a skill row names belongs to that skill's owner, and two owners of one rule file are unsure", () => {
  const search = { owner: { kind: "agent", id: "ag_search-product-misc" }, source: { kind: "git", repo: "auto-sns-agent", path: ".agents/skills/apps/search" }, rules: [".claude/rules/app-search.md", ".claude/rules/search-pages.md"] };
  const rows = ownerRows([search, { owner: { kind: "owner" }, source: { kind: "git", repo: "auto-sns-agent", path: ".agents/skills/repo/verify" } }]);
  assert.deepEqual(fileOwner("auto-sns-agent .claude/rules/search-pages.md (the page rule)", rows), { kind: "agent", agent: "ag_search-product-misc" });
  assert.deepEqual(fileOwner("auto-sns-agent .agents/skills/apps/search/SKILL.md", rows), { kind: "agent", agent: "ag_search-product-misc" });
  assert.deepEqual(fileOwner("auto-sns-agent .claude/rules/app-crawler-v3.md", rows), { kind: "none" }, "a rule file no skill names has no agent owner");
  const portal = { owner: { kind: "agent", id: "ag_api-portal" }, source: { kind: "git", repo: "auto-sns-agent", path: ".agents/skills/apps/api-portal" }, rules: [".claude/rules/search-pages.md"] };
  assert.equal(fileOwner("auto-sns-agent .claude/rules/search-pages.md", ownerRows([search, portal])).kind, "unsure");
});

/** A desk that records each send and answers from `answers`, by the target thread. */
function desk(answers: Record<string, "sent" | "away" | { missing: string }> = {}, owners?: () => Promise<SkillOwner[]>) {
  const sends: { from: string; to: string; text: string; requestId: string }[] = [];
  const agents: Record<string, { thread: string; name: string; host: string }> = {
    "ag_agent-factory": { thread: "af-work", name: "agent factory", host: "us-metal02" },
    "ag_5180-designer": { thread: "designer-work", name: "5180 designer", host: "mac" },
  };
  const d: RouteDesk = {
    owners: owners ?? (async () => ROWS),
    agent: async id => agents[id],
    send: async (from, input) => { sends.push({ from, ...input }); return answers[input.to] ?? "sent"; },
  };
  return { desk: d, sends };
}

const WIKI = { target: "sieun-pi skills/wiki/SKILL.md", rule: "A core page's refs row names a code spot (d13).", evidence: "vent's d3 run, red wiki_tidy light" };
const AGENTS = { target: "config/AGENTS.md", rule: "Write a large file with the write tool.", evidence: "the owner's message" };

test("a route for another agent's file goes to that agent's work thread, and the learner gets one line", async () => {
  const { desk: d, sends } = desk();
  const out = await handRoutes([WIKI], { thread: "vent-job", session: "vent-job", agent: "vent" }, "refine_1", d);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.from, "vent-job");
  assert.equal(sends[0]!.to, "af-work");
  assert.equal(sends[0]!.requestId, "skill-route:vent-job:refine_1:ag_agent-factory");
  assert.match(sends[0]!.text, /^\[skill-route\] from vent \(thread vent-job\)\n\n/);
  assert.match(sends[0]!.text, /refine-harness skill/);
  assert.match(sends[0]!.text, /\n- sieun-pi skills\/wiki\/SKILL\.md: A core page's refs row names a code spot \(d13\)\. \(vent's d3 run, red wiki_tidy light\)$/);
  assert.equal(out.learner, "[skill-route]\n\npi-host sent the rule for sieun-pi skills/wiki/SKILL.md to agent factory, which owns that file. Change nothing in it.");
  assert.deepEqual(out.held, []);
});

test("a route for a file no agent owns, or for the learner's own agent's file, stays with the learner as before", async () => {
  const { desk: d, sends } = desk();
  const out = await handRoutes([AGENTS, WIKI], { thread: "af-job", session: "af-job-3", agent: "agent-factory", job: 3 }, "refine_2", d);
  assert.equal(sends.length, 0);
  assert.match(out.learner!, /^\[skill-route\] from job conversation 3\n\nRefine found a general standard/);
  assert.match(out.learner!, /Commit only that file, push to main/);
  assert.match(out.learner!, /\n- config\/AGENTS\.md: Write a large file with the write tool\. \(the owner's message\)\n- sieun-pi skills\/wiki\/SKILL\.md: /);
});

test("an away box holds the send, and the learner hears where it waits", async () => {
  const { desk: d } = desk({ "designer-work": "away" });
  const route = { target: "auto-sns-agent .agents/skills/workflows/virev-design/SKILL.md", rule: "Cards end on one line (c195)." };
  const out = await handRoutes([route, AGENTS], { thread: "api-work", session: "api-work", agent: "api-portal" }, "refine_3", d);
  assert.equal(out.held.length, 1);
  assert.equal(out.held[0]!.to, "designer-work");
  assert.match(out.learner!, /\n- config\/AGENTS\.md: /, "the unowned file stays with the learner");
  assert.match(out.learner!, /pi-host sent the rule for auto-sns-agent \.agents\/skills\/workflows\/virev-design\/SKILL\.md to 5180 designer, which owns that file, and holds it until mac is back\. Change nothing in it\.$/);
});

test("when the owner cannot be told, the learner sends the rule on and commits nothing", async () => {
  const unread = desk({}, async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:5184"); });
  const out = await handRoutes([WIKI], { thread: "vent-job", session: "vent-job", agent: "vent" }, "refine_4", unread.desk);
  assert.equal(unread.sends.length, 0);
  assert.doesNotMatch(out.learner!, /Commit only that file/);
  assert.match(out.learner!, /send it the rule with agent_message, and change and commit nothing in that file/);
  assert.match(out.learner!, /\[the skills DB did not answer: connect ECONNREFUSED 127\.0\.0\.1:5184\]$/);
  const gone = desk({ "af-work": { missing: "No thread on any box has the id or name \"af-work\"." } });
  const refused = await handRoutes([WIKI], { thread: "vent-job", session: "vent-job", agent: "vent" }, "refine_5", gone.desk);
  assert.match(refused.learner!, /could not send each rule below to the agent that owns its file/);
  assert.match(refused.learner!, /\[the send to agent factory failed: No thread on any box/);
});
