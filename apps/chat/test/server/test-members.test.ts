/**
 * d7's item for Clerk test members (test-members.ts, p603): a member a past run stored with its virevKept flag that is gone or lost the flag
 * puts an item under d7's headline; a member with no flag is a throwaway and no item; before the first stored run and with an unread Clerk
 * it flags nothing and reads not measured.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/test-members.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentPattern } from "../../scripts/duties/agent-boards.ts";
import { memberSlug, ownerOf, readTestUsers, testMembers } from "../../scripts/duties/test-members.ts";

const AGENTS = [{ id: "ag_fable-auditor", name: "fable auditor" }, { id: "ag_search-product-misc", name: "Search product, misc." }, { id: "ag_api-portal", name: "API portal" }];

test("an agent's own member is its name or id in lower case and dashes, on konti.bot only", () => {
  assert.equal(memberSlug("Search product, misc."), "search-product-misc");
  assert.equal(ownerOf("Search-Product-Misc+clerk_test@konti.bot", AGENTS)?.id, "ag_search-product-misc");
  assert.equal(ownerOf("api-portal+clerk_test@konti.bot", AGENTS)?.id, "ag_api-portal");
  assert.equal(ownerOf("fable-auditor+clerk_test@example.com", AGENTS), undefined);
  assert.equal(ownerOf("flow-monitor-2026-12-05-50265e+clerk_test@konti.bot", AGENTS), undefined);
});

test("a member with no flag is a throwaway and no item, also an agent's own; a stored member still flagged is none either", () => {
  const out = testMembers(AGENTS, [
    { id: "user_a", email: "fable-auditor+clerk_test@konti.bot", kept: true },
    { id: "user_b", email: "search-product-misc+clerk_test@konti.bot", kept: false },
  ], { "fable-auditor+clerk_test@konti.bot": "user_a" });
  assert.deepEqual(out.flagged, []);
  assert.deepEqual(out.counts, { test_members_stored: 1, test_members_lost: 0 });
  assert.deepEqual(out.remember, { "fable-auditor+clerk_test@konti.bot": "user_a" });
});

test("a stored flagged member that is gone, or lost its flag, is flagged by its address", () => {
  const out = testMembers(AGENTS, [{ id: "user_d", email: "portal-ui-duty+clerk_test@konti.bot", kept: false }],
    { "fable-auditor+clerk_test@konti.bot": "user_a", "portal-ui-duty+clerk_test@konti.bot": "user_d" });
  assert.deepEqual(out.flagged.map(flag => [flag.item, flag.sig]), [
    ["ag_fable-auditor", "test-member/fable-auditor+clerk_test@konti.bot"],
    ["member:portal-ui-duty+clerk_test@konti.bot", "test-member/portal-ui-duty+clerk_test@konti.bot"],
  ]);
  assert.match(out.flagged[0]!.excerpt, /^fable auditor: its own test member .* \(user_a\) carried virevKept in an earlier run and is gone from Clerk now; .*keep-org\.mjs <user id>/);
  assert.match(out.flagged[1]!.excerpt, /\(user_d\) carried virevKept in an earlier run and lost it/);
  assert.deepEqual(out.counts, { test_members_stored: 2, test_members_lost: 2 });
  assert.deepEqual(out.remember, {});
});

test("the items put their agents off d7's headline, a member of no agent counting as one", () => {
  const items = testMembers(AGENTS, [], { "fable-auditor+clerk_test@konti.bot": "user_a", "portal-ui-duty+clerk_test@konti.bot": "user_d" }).flagged;
  const out = agentPattern([{ agent: { id: "ag_fable-auditor", name: "fable auditor" }, duties: [] }], [], Date.now(), undefined, undefined, items);
  assert.equal(out.counts.agents_off_pattern, 2);
  assert.equal(out.light.color, "red");
});

test("before the first stored run it flags nothing, reads not measured and stores the flagged members", () => {
  const out = testMembers(AGENTS, [{ id: "user_a", email: "fable-auditor+clerk_test@konti.bot", kept: true }, { id: "user_b", email: "search-product-misc+clerk_test@konti.bot", kept: false }], undefined);
  assert.deepEqual(out.flagged.map(flag => flag.kind), ["test_members_unread"]);
  assert.match(out.flagged[0]!.excerpt, /not measured: no run has stored/);
  assert.deepEqual(out.counts, { test_members_stored: null, test_members_lost: null });
  assert.equal(agentPattern([], [], Date.now(), undefined, undefined, out.flagged).counts.agents_off_pattern, 0);
  assert.deepEqual(out.remember, { "fable-auditor+clerk_test@konti.bot": "user_a" });
});

test("an unread Clerk flags no member, reads not measured and keeps what was stored", () => {
  const out = testMembers(AGENTS, null, { "fable-auditor+clerk_test@konti.bot": "user_a" }, "GET /users answered 502");
  assert.match(out.flagged[0]!.excerpt, /not measured: GET \/users answered 502/);
  assert.deepEqual(out.counts, { test_members_stored: null, test_members_lost: null });
  assert.deepEqual(out.remember, { "fable-auditor+clerk_test@konti.bot": "user_a" });
  assert.equal(testMembers(AGENTS, null, undefined, "down").remember, undefined);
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
