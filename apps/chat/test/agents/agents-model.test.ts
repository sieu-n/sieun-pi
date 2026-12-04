import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ACTION_LABEL, actionsFor, agentFromRoute, agentGroups, agentOfRoute, agentsFilterFromParams, agentsShown, bytesLabel, canRename, dotOf, everyLabel, forCount, forTarget, hasForList, jobCounts, jobsLabel, levelsFor, modelOptions, openTarget, previewText, reasonChips, renamedSection, SECTIONS, sectionFromParams, shortPath, statusLabel } from "../../web/src/pages/agents/agents-model.ts";

type Agent = Parameters<typeof agentsShown>[0][number];
const agent = (over: Partial<Agent>): Agent => ({
  id: "t1", kind: "chat", name: "Vent", avatar: { initials: "VE", hue: 1 }, model: { provider: "anthropic", id: "claude-opus-5-5", label: "Opus 5.5" },
  thinkingLevel: "high", status: "idle", parent: null, thread: "t1", conversation: 1, archived: false, createdAt: 0, updatedAt: 0, preview: "", rooms: [], host: "us-metal02",
  ...over,
});

test("the Agents page shows live agents by newest activity", () => {
  const list = [agent({ id: "ag_a", updatedAt: 1 }), agent({ id: "ag_b", updatedAt: 3 }), agent({ id: "ag_c", archived: true, updatedAt: 9 })];
  assert.deepEqual(agentsShown(list).map((a) => a.id), ["ag_b", "ag_a"]);
  assert.deepEqual(agentsShown(list, "archived").map((a) => a.id), ["ag_c"]);
  assert.equal(agentsFilterFromParams({ show: "archived" }), "archived");
  assert.equal(agentsFilterFromParams({}), "active");
});

test("an agent's one menu: Stop only while it works or waits, Unarchive when archived, no Rename for a job inside a thread", () => {
  assert.deepEqual(actionsFor(agent({ status: "working" }), { model: true }), ["open", "model", "rename", "stop", "archive"]);
  assert.deepEqual(actionsFor(agent({ status: "sleeping" })), ["open", "rename", "stop", "archive"]);
  assert.deepEqual(actionsFor(agent({ status: "idle" }), { message: false }), ["rename", "archive"]);
  assert.deepEqual(actionsFor(agent({ status: "failed" })), ["open", "rename", "archive"]);
  assert.deepEqual(actionsFor(agent({ archived: true, status: "working" })), ["unarchive", "rename"]);
  assert.deepEqual(actionsFor(agent({ id: "t1:4", kind: "job", conversation: 4 })), ["open", "archive"]);
});

test("an agent opens its DM, a job opens its agent's DM with the job's pane, and a thread no agent holds opens itself", () => {
  const room = (id: string) => (id.startsWith("ag_") ? `dm_${id.slice(3)}` : id);
  assert.deepEqual(openTarget(agent({ id: "ag_vent", room: "dm_vent" }), room), { id: "dm_vent" });
  assert.deepEqual(openTarget(agent({ id: "ag_vent" }), room), { id: "dm_vent" });
  assert.deepEqual(openTarget(agent({ id: "t1:4", kind: "job", parent: { id: "ag_vent", name: "Vent" } }), room), { id: "dm_vent", thread: "t1:4" });
  assert.deepEqual(openTarget(agent({ id: "r2", kind: "job", parent: { id: "ag_vent", name: "Vent" } }), room), { id: "dm_vent", thread: "r2" });
  const nested = agent({ id: "t1:7", kind: "job", parent: { id: "t1:4", name: "relay job" }, agent: { id: "ag_vent", name: "Vent" } });
  assert.deepEqual(openTarget(nested, room), { id: "dm_vent", thread: "t1:7" });
  assert.deepEqual(openTarget(agent({ id: "t1" })), { id: "t1" });
});

test("an agent's card counts its live jobs, nested ones included, by the agent each job works for", () => {
  const vent = { id: "ag_vent", name: "Vent" };
  const vp = { id: "ag_vp", name: "VP" };
  const list = [
    agent({ id: "v:2", kind: "job", parent: vent, agent: vent }),
    agent({ id: "v:3", kind: "job", parent: { id: "v:2", name: "relay job" }, agent: vent, status: "working" }),
    agent({ id: "p:2", kind: "job", parent: vp, agent: vp }),
    agent({ id: "p:3", kind: "job", parent: vp, agent: vp, archived: true }),
  ];
  const counts = jobCounts([], list);
  assert.equal(jobsLabel(counts.get("ag_vent")), "2 jobs, 1 working");
  assert.equal(jobsLabel(counts.get("ag_vp")), "1 job");
  assert.equal(jobsLabel(counts.get("ag_none")), null);
});

test("an agent's card reads its job total from the agent's jobCount, since the hello lists only recent jobs, and its working jobs from the list", () => {
  const vent = { id: "ag_vent", name: "Vent" };
  const list = [agent({ id: "v:3", kind: "job", parent: vent, agent: vent, status: "working" })];
  const counts = jobCounts([agent({ id: "ag_vent", jobCount: 1081 }), agent({ id: "ag_vp", jobCount: 0 })], list);
  assert.equal(jobsLabel(counts.get("ag_vent")), "1081 jobs, 1 working");
  assert.equal(jobsLabel(counts.get("ag_vp")), null);
});

test("models are keyed provider/id with family labels and their levels", () => {
  const catalog = { models: [{ provider: "anthropic", id: "claude-opus-5-5", label: "Opus 5.5", family: "claude", levels: ["low", "high"] as const }], default: { model: "anthropic/claude-opus-5-5", thinkingLevel: "high" as const } };
  const typed = catalog as unknown as Parameters<typeof modelOptions>[0];
  assert.deepEqual(modelOptions(typed), [{ id: "anthropic/claude-opus-5-5", label: "Opus 5.5", family: "Claude" }]);
  assert.deepEqual(levelsFor(typed, "anthropic/claude-opus-5-5"), ["low", "high"]);
  assert.deepEqual(levelsFor(typed, "x/y"), []);
});

test("#/agents/<id> names the agent or job whose page is open, and old section ids move to Brief, Knowledge and Threads", () => {
  assert.equal(sectionFromParams({ section: "memory" }), "memory");
  assert.equal(agentFromRoute([]), null);
  assert.equal(agentFromRoute(["ag_vent"]), "ag_vent");
  assert.equal(agentFromRoute(["t1:4"]), "t1:4");
  assert.equal(sectionFromParams({ section: "knowledge" }), "knowledge");
  assert.equal(sectionFromParams({ section: "duties" }), "duties");
  assert.equal(sectionFromParams({ section: "for" }), "for");
  assert.equal(sectionFromParams({ section: "nope" }), "brief");
  assert.equal(sectionFromParams({}), "brief");
  assert.equal(sectionFromParams({ section: "memory" }), "memory", "memory is its own tab, apart from skills (owner, t8 answer msg mwwlxbdo)");
  assert.equal(sectionFromParams({ section: "instructions" }), "knowledge");
  assert.equal(sectionFromParams({ section: "overview" }), "brief");
  assert.equal(sectionFromParams({ section: "runs" }), "threads");
  assert.equal(sectionFromParams({ section: "jobs" }), "threads");
  assert.equal(renamedSection({ section: "swarm" }), "threads");
  assert.equal(renamedSection({ section: "threads" }), null);
  assert.equal(renamedSection({}), null);
});

test("the sidebar marks an agent while its page or one of its jobs is open", () => {
  const jobs = [agent({ id: "t1:4", kind: "job", agent: { id: "ag_vent", name: "Vent" } })];
  const job = (id: string) => jobs.find((row) => row.id === id);
  assert.equal(agentOfRoute(null, job), null);
  assert.equal(agentOfRoute("ag_vent", job), "ag_vent");
  assert.equal(agentOfRoute("t1:4", job), "ag_vent");
  assert.equal(agentOfRoute("t9:2", job), "t9:2");
});

test("the sidebar groups live agents into Working, Failed only when one failed, and Idle, each by name", () => {
  const list = [
    agent({ id: "ag_b", name: "Beta", status: "working" }),
    agent({ id: "ag_a", name: "Alpha", status: "sleeping" }),
    agent({ id: "ag_c", name: "Gamma", status: "idle" }),
    agent({ id: "ag_d", name: "Delta", status: "idle", archived: true }),
  ];
  const groups = (input: Agent[]) => agentGroups(input).map((group) => [group.id, group.agents.map((a) => a.id)]);
  assert.deepEqual(groups(list), [["working", ["ag_a", "ag_b"]], ["idle", ["ag_c"]]]);
  assert.deepEqual(groups([...list, agent({ id: "ag_e", name: "Echo", status: "failed" })]), [["working", ["ag_a", "ag_b"]], ["failed", ["ag_e"]], ["idle", ["ag_c"]]]);
  assert.deepEqual(groups([]), [["working", []], ["idle", []]]);
});

test("Message replaces Open thread, and only a root thread takes a new name", () => {
  assert.equal(ACTION_LABEL.open, "Message");
  assert.equal(canRename(agent({ conversation: 1 })), true);
  assert.equal(canRename(agent({ id: "t1:4", kind: "job", conversation: 4 })), false);
});

test("sizes, home paths and check-in intervals read short", () => {
  assert.equal(bytesLabel(null), "");
  assert.equal(bytesLabel(512), "512 B");
  assert.equal(bytesLabel(25_714_688), "25 MB");
  assert.equal(bytesLabel(1536), "1.5 KB");
  assert.equal(shortPath("/home/sieun/.prime/agent/AGENTS.md"), "~/.prime/agent/AGENTS.md");
  assert.equal(shortPath("/Users/sieunpark/x"), "/Users/sieunpark/x");
  assert.equal(everyLabel(6 * 3600_000), "every 6 h");
  assert.equal(everyLabel(90 * 60_000), "every 90 min");
});

test("the For tab shows for a registered agent only, counts each filter, and opens a row at its post or its thread", () => {
  assert.equal(hasForList("ag_vent"), true);
  assert.equal(hasForList("t1:4"), false);
  assert.equal(forCount(null, "pending"), null);
  assert.equal(forCount({ pending: 2, completed: 5 }, "pending"), 2);
  assert.equal(forCount({ pending: 2, completed: 5 }, "all"), 7);
  assert.deepEqual(forTarget({ room: "dm_vent", post: "p13" }), { id: "dm_vent", messageId: "p13" });
  assert.deepEqual(forTarget({ room: "ch_general", post: "p9", threadRoot: "p3" }), { id: "ch_general", messageId: "p3", thread: "p3" });
  assert.deepEqual(reasonChips({ roomKind: "dm", reasons: ["dm", "reaction"] }), ["reaction"]);
  assert.deepEqual(reasonChips({ roomKind: "channel", reasons: ["mention", "member"] }), ["mention", "member"]);
  assert.equal(previewText("Check the **relay**\n\nSee [three drops](https://x.test) and `p12`.\n```\nlog\n```"), "Check the relay\nSee three drops and p12.\n[code]");
});

test("docs/agent-model.md names every tab of an agent's page, in the page's order", () => {
  const doc = readFileSync(new URL("../../docs/agent-model.md", import.meta.url), "utf8");
  const tabs = /Agents page \(tabs ([^)]*?)(?:, where [^)]*)?\)/.exec(doc)?.[1]?.split(", ").map((tab) => tab.replace(/ <agent name>$/, ""));
  assert.deepEqual(tabs, SECTIONS.map((section) => section.label));
});

test("an agent whose runs sit on an away box reads Paused with when the box was last seen, in its own sidebar block, with no working count or Stop", () => {
  const now = new Date(2026, 10, 29, 7, 45).getTime();
  const seen = new Date(2026, 10, 29, 6, 13).getTime();
  const designer = agent({ id: "ag_designer", name: "5180 designer", status: "away", host: "mac", hostState: "away", hostSeenAt: seen });
  assert.equal(statusLabel(designer, now), "Paused, Mac last seen 6:13 AM");
  assert.equal(statusLabel({ ...designer, hostSeenAt: new Date(2026, 10, 28, 21, 13).getTime() }, now), "Paused, Mac last seen yesterday at 9:13 PM");
  assert.equal(statusLabel(agent({ status: "working" }), now), "Working");
  assert.equal(dotOf("away"), "away");
  const groups = agentGroups([designer, agent({ id: "ag_vent", name: "vent", status: "working" }), agent({ id: "ag_seo", name: "seo" })]);
  assert.deepEqual(groups.map((g) => [g.label, g.agents.map((a) => a.name)]), [["Working", ["vent"]], ["Paused", ["5180 designer"]], ["Idle", ["seo"]]]);
  assert.deepEqual(actionsFor(designer), ["open", "rename", "archive"]);
  const job = agent({ id: "t9:3", kind: "job", conversation: 3, status: "away", agent: { id: "ag_designer", name: "5180 designer" } });
  assert.deepEqual(jobCounts([], [job]).get("ag_designer"), { total: 1, working: 0 });
});
