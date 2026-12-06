/**
 * d7's item for agents' own Clerk test members (test-members.ts, p603): an own member with no virevKept flag, or a kept member that is gone
 * or lost the flag, puts an item under d7's headline; an unread Clerk flags nothing and reads null.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/test-members.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentPattern } from "../../scripts/duties/agent-boards.ts";
import { memberSlug, ownerOf, readTestUsers, testMembers } from "../../scripts/duties/test-members.ts";

const AGENTS = [{ id: "ag_fable-auditor", name: "fable auditor" }, { id: "ag_search-product", name: "Search product" }, { id: "ag_api-portal", name: "API portal" }];

test("an agent's own member is its name or id in lower case and dashes, on konti.bot only", () => {
  assert.equal(memberSlug("Search product"), "search-product");
  assert.equal(ownerOf("Search-Product+clerk_test@konti.bot", AGENTS)?.id, "ag_search-product");
  assert.equal(ownerOf("api-portal+clerk_test@konti.bot", AGENTS)?.id, "ag_api-portal");
  assert.equal(ownerOf("fable-auditor+clerk_test@example.com", AGENTS), undefined);
  assert.equal(ownerOf("flow-monitor-2026-12-05-50265e+clerk_test@konti.bot", AGENTS), undefined);
});

test("an own member with no flag is flagged; a flagged one and another fixture are not", () => {
  const out = testMembers(AGENTS, [
    { id: "user_a", email: "fable-auditor+clerk_test@konti.bot", kept: true },
    { id: "user_b", email: "search-product+clerk_test@konti.bot", kept: false },
    { id: "user_c", email: "keeper-flow-2026-12-05+clerk_test@konti.bot", kept: false },
  ], {});
  assert.deepEqual(out.flagged.map(flag => [flag.kind, flag.item]), [["test_member_lost", "ag_search-product"]]);
  assert.match(out.flagged[0]!.excerpt, /^Search product: its own test member search-product\+clerk_test@konti.bot \(user_b\) has no virevKept flag/);
  assert.match(out.flagged[0]!.excerpt, /keep-org\.mjs <user id>/);
  assert.deepEqual(out.counts, { test_members_own: 2, test_members_lost: 1 });
  assert.deepEqual(out.remember, { "fable-auditor+clerk_test@konti.bot": "user_a" });
});

test("a member an earlier run saw kept that is gone, or lost its flag, is flagged by its address", () => {
  const out = testMembers(AGENTS, [{ id: "user_d", email: "portal-ui-duty+clerk_test@konti.bot", kept: false }],
    { "fable-auditor+clerk_test@konti.bot": "user_a", "portal-ui-duty+clerk_test@konti.bot": "user_d" });
  assert.deepEqual(out.flagged.map(flag => [flag.item, flag.sig]), [
    ["ag_fable-auditor", "test-member/fable-auditor+clerk_test@konti.bot"],
    ["member:portal-ui-duty+clerk_test@konti.bot", "test-member/portal-ui-duty+clerk_test@konti.bot"],
  ]);
  assert.match(out.flagged[0]!.excerpt, /is gone from Clerk now/);
  assert.match(out.flagged[1]!.excerpt, /lost it/);
  assert.deepEqual(out.remember, {});
});

test("the items put their agents off d7's headline, a member of no agent counting as one", () => {
  const items = testMembers(AGENTS, [{ id: "user_b", email: "search-product+clerk_test@konti.bot", kept: false }], { "portal-ui-duty+clerk_test@konti.bot": "user_d" }).flagged;
  const out = agentPattern([{ agent: { id: "ag_search-product", name: "Search product" }, duties: [] }], [], Date.now(), undefined, undefined, items);
  assert.equal(out.counts.agents_off_pattern, 2);
  assert.equal(out.light.color, "red");
});

test("an unread Clerk flags no member, reads null and keeps what it remembered", () => {
  const out = testMembers(AGENTS, null, { "fable-auditor+clerk_test@konti.bot": "user_a" }, "GET /users answered 502");
  assert.deepEqual(out.flagged.map(flag => flag.kind), ["test_members_unread"]);
  assert.match(out.flagged[0]!.excerpt, /not measured: GET \/users answered 502/);
  assert.deepEqual(out.counts, { test_members_own: null, test_members_lost: null });
  assert.equal(agentPattern([], [], Date.now(), undefined, undefined, out.flagged).counts.agents_off_pattern, 0);
  assert.deepEqual(out.remember, { "fable-auditor+clerk_test@konti.bot": "user_a" });
});

test("readTestUsers reads every page with its primary address and flag, and throws on a refusal", async () => {
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({ id: `user_${i}`, primary_email_address_id: "e2", email_addresses: [{ id: "e1", email_address: "x@y" }, { id: "e2", email_address: `m${i}+clerk_test@konti.bot` }], private_metadata: i === 0 ? { virevKept: true } : {} })),
    [{ id: "user_z", email_addresses: [{ id: "e", email_address: "z+clerk_test@konti.bot" }] }],
  ];
  const seen: string[] = [];
  const fake = (async (url: string) => { seen.push(url); return new Response(JSON.stringify(pages[seen.length - 1] ?? [])); }) as typeof fetch;
  const users = await readTestUsers("http://v", fake);
  assert.equal(users.length, 101);
  assert.deepEqual(users[0], { id: "user_0", email: "m0+clerk_test@konti.bot", kept: true });
  assert.equal(users[100]!.kept, false);
  assert.match(seen[1]!, /offset=100/);
  const refused = (async () => new Response("no", { status: 403, headers: { "x-vent-error": "vent_caller_refused" } })) as typeof fetch;
  await assert.rejects(readTestUsers("http://v", refused), /answered 403 \(vent_caller_refused\)/);
});
