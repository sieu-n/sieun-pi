import assert from "node:assert/strict";
import { test } from "node:test";
import { awayNotice, boxLabel, defaultHost, hostBadge, hostOptions, hostProjects, lastSeen, offlineText } from "../../web/src/pages/agents/host-badge.ts";
import { agentRelayLine, countsOf, hostState, threadTabs, totalOf } from "../../web/src/pages/hosts/hosts.ts";
import type { HostView } from "../../web/src/lib/api/types.ts";
import { deliveryText } from "../../web/src/pages/channel/present.ts";

const metal = { box: "us-metal02", label: "us-metal02", self: true, state: "up" as const, home: "/home/sieun" };
const mac = { box: "mac", label: "Mac", self: false, state: "up" as const, home: "/Users/sieun", projects: ["/Users/sieun/src/sieun-pi", "/Users/sieun/src/auto-sns-agent"] };

test("the owner's Mac shows as Mac and every other box by its name", () => {
  assert.equal(boxLabel("mac"), "Mac");
  assert.equal(boxLabel("us-metal03"), "us-metal03");
});

test("an agent on the chat's own box gets no badge, and one on another box gets that box", () => {
  assert.equal(hostBadge({ host: "us-metal02" }, "us-metal02"), null);
  assert.equal(hostBadge({ host: "mac" }, null), null);
  assert.deepEqual(hostBadge({ host: "mac", hostState: "up" }, "us-metal02"), { label: "Mac", away: false, title: "Runs on Mac" });
  assert.equal(hostBadge({ host: "us-metal03" }, "us-metal02")?.label, "us-metal03");
});

test("the badge dims and says away while the chat server has no link to the box", () => {
  const badge = hostBadge({ host: "mac", hostState: "away" }, "us-metal02");
  assert.equal(badge?.away, true);
  assert.match(badge?.title ?? "", /offline/);
});

test("every screen prints an away box's last contact through one line, in the viewer's own clock", () => {
  const now = new Date(2026, 10, 29, 7, 45).getTime();
  const seen = new Date(2026, 10, 29, 6, 13).getTime();
  assert.equal(lastSeen(seen, now), "last seen 6:13 AM");
  assert.equal(lastSeen(new Date(2026, 10, 28, 21, 13).getTime(), now), "last seen yesterday at 9:13 PM");
  assert.match(hostBadge({ host: "mac", hostState: "away", hostSeenAt: seen }, "us-metal02", now)?.title ?? "", /^Runs on Mac, which is offline, last seen 6:13 AM\./);
  assert.equal(awayNotice({ box: "mac", seenAt: seen }, now), "Mac is offline, last seen 6:13 AM. Its threads open again when Mac is back.");
  const mac = {
    name: "mac", address: "100.66.173.18", self: false, relay: { state: "unreachable", error: "timeout" }, piHost: { state: "down", error: "mac is offline" }, machine: null,
    agentRelay: { state: "away", since: seen, lastPongAt: null, version: null, piHost: null, feedCursor: 15 },
    counts: { real: { working: 0, idle: 2, sleeping: 0, failed: 0, away: 1 }, test: { working: 0, idle: 6, sleeping: 0, failed: 0, away: 0 } }, threads: [],
  } satisfies HostView;
  assert.equal(hostState(mac).text, `Offline, ${lastSeen(seen)}`);
  assert.match(agentRelayLine(mac, now)?.text ?? "", /^Away since 6:13 AM · /);
  // A run that worked when the box went away counts as paused, in its own tab, and still in the box's total (c191).
  assert.equal(totalOf(mac.counts.real), 3);
  assert.deepEqual(threadTabs(countsOf(mac, false)).map((tab) => tab.label), ["Working 0", "Paused 1", "Idle 2", "All 3"]);
  assert.equal(totalOf(countsOf(mac, true)), 9);
});

test("a delivery queued on an away box reads as queued, never as a failure", () => {
  assert.equal(offlineText("queued, mac is offline"), "Queued, Mac is offline");
  assert.equal(offlineText("queued, us-metal03 is offline"), "Queued, us-metal03 is offline");
  assert.equal(offlineText("pi-host refused the input"), null);
  assert.equal(offlineText(undefined), null);
  const named = { mentions: ["ag_scout"] };
  assert.equal(deliveryText({ target: "ag_scout", name: "Scout", state: "queued", at: 0, error: "queued, mac is offline" }, named), "Scout was mentioned. Queued, Mac is offline.");
  assert.equal(deliveryText({ target: "ag_scout", name: "Scout", state: "queued", at: 0 }, named), "Scout was mentioned; handing the post over.");
});

test("a waiting delivery says why the post woke the agent, and says mentioned only when the post names it", () => {
  const queued = { target: "ag_scout", name: "Scout", state: "queued", at: 0 } as const;
  assert.equal(deliveryText(queued, { mentions: [] }), "Scout is a member; handing the post over.");
  assert.equal(deliveryText(queued, { mentions: [], threadRoot: "p1" }), "Scout is in this thread; handing the post over.");
  assert.equal(deliveryText(queued, { mentions: ["ag_scout"], threadRoot: "p1" }), "Scout was mentioned; handing the post over.");
  assert.equal(deliveryText(queued, { mentions: ["ag_other"], threadRoot: "p1" }), "Scout is in this thread; handing the post over.");
  const placed = { ...queued, queue: { state: "queued", position: 3, total: 7 } } as const;
  assert.equal(deliveryText(placed as never, { mentions: ["ag_scout"] }), "Scout was mentioned and waits in line for a model turn, 3 of 7.", "only a turn-queue place says it waits");
});

test("the host picker lists the chat's own box first and marks an away box", () => {
  const away = { ...mac, state: "away" as const };
  assert.deepEqual(hostOptions([away, metal]), [
    { value: "us-metal02", label: "us-metal02 (this box)", disabled: false },
    { value: "mac", label: "Mac · away", disabled: true },
  ]);
  assert.equal(defaultHost([mac, metal]), "us-metal02");
  assert.equal(defaultHost([]), "");
});

test("another box offers the project folders its host row names", () => {
  assert.deepEqual(hostProjects(mac), {
    projects: [{ path: "/Users/sieun/src/sieun-pi", name: "sieun-pi" }, { path: "/Users/sieun/src/auto-sns-agent", name: "auto-sns-agent" }],
    default: "/Users/sieun/src/sieun-pi",
    home: "/Users/sieun",
  });
  assert.deepEqual(hostProjects({ ...mac, projects: undefined }), { projects: [], default: "/Users/sieun", home: "/Users/sieun" });
  // The form starts on the folder most of that box's agents run in, when its row names one.
  assert.equal(hostProjects({ ...mac, usualProject: "/Users/sieun/src/auto-sns-agent" }).default, "/Users/sieun/src/auto-sns-agent");
});
