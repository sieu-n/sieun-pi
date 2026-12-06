/**
 * Agents' own Clerk test members for d7 (agent-boards.ts): the agent-auth skill of the app repo (.agents/skills/repo/agent-auth, "Your own
 * workspace") has each agent sign in as `<agent>+clerk_test@konti.bot` and set `privateMetadata.virevKept` on it with keep-org.mjs, because
 * the box Clerk gc deletes a +clerk_test member with no flag 2 h after it was made. On 12-06 at 07:07 KST the gc had deleted fable auditor's
 * and Search product's members, so fable auditor's signed-in look of the dev portal measured nothing (p603).
 *
 * The members are read from Clerk by their +clerk_test address (`readTestUsers`), never from a typed list. The guide flags a member that
 * lasts in the step that makes it, so a member with no flag is a one-run throwaway the gc may take, and is no item (Search product's
 * search-product-misc, 12-06). d7's STATE_FILE stores every member a run saw with the flag (`remembered`), and `testMembers` flags a stored
 * member that is now gone from Clerk or has lost the flag. A member is named with its agent when its address is the agent's name or id in
 * lower case and dashes. Before the first stored run, and when Clerk cannot be read, it flags nothing and reads not measured.
 */

/** Local Vent's clerk-dev on the chat host, as the e2e-fixtures caller the skill names; Vent lists only +clerk_test users to it. */
export const CLERK_DEV = "http://127.0.0.1:8791/clerk-dev/v1";
const CALLER_KEY = "vk_loc_dev_e2e-fixtures";
const DOMAIN = "@konti.bot";
const TEST_TAG = "+clerk_test";

export interface TestUser { id: string; email: string; kept: boolean }
export interface MemberFlag { kind: string; sig: string; item: string; excerpt: string }
export interface MemberRead {
  flagged: MemberFlag[];
  /** null when Clerk was not read. */
  counts: { test_members_stored: number | null; test_members_lost: number | null };
  /** Every member with the flag now, by address: the next run's `remembered`; what was stored when Clerk was not read. */
  remember: Record<string, string> | undefined;
}

/** An agent's name or id in lower case and dashes, as the skill builds its member's address. */
export const memberSlug = (text: string): string => text.replace(/^ag_/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** The agent whose own member the address is, or undefined. */
export function ownerOf<A extends { id: string; name: string }>(email: string, agents: readonly A[]): A | undefined {
  const lower = email.toLowerCase();
  if (!lower.endsWith(`${TEST_TAG}${DOMAIN}`)) return undefined;
  const local = lower.slice(0, -`${TEST_TAG}${DOMAIN}`.length);
  return agents.find(agent => memberSlug(agent.name) === local || memberSlug(agent.id) === local);
}

const FIX = "if it should last, make it again by agent-auth's \"Your own workspace\" step 1 and run `node scripts/dev/search-clean-world/keep-org.mjs <user id>` in the app repo";

/**
 * The flagged items and counts. `users` is null when Clerk could not be read (`unread` says why). `remembered` maps each member a past
 * run saw with the flag to its user id, and is undefined before the first stored run. An item names the member's agent when the address
 * is its own, else the member alone, and counts as one off the pattern either way.
 */
export function testMembers(agents: readonly { id: string; name: string }[], users: readonly TestUser[] | null, remembered: Readonly<Record<string, string>> | undefined, unread = ""): MemberRead {
  const remember = users ? Object.fromEntries(users.filter(user => user.kept).map(user => [user.email.toLowerCase(), user.id])) : remembered && { ...remembered };
  if (!users || !remembered) {
    const why = !users ? unread || "Clerk did not answer" : "no run has stored the flagged members yet; this run stores them";
    return { flagged: [{ kind: "test_members_unread", sig: "test-members/unread", item: "test-members", excerpt: `agents' own Clerk test members not measured: ${why}` }],
      counts: { test_members_stored: null, test_members_lost: null }, remember };
  }
  const byEmail = new Map(users.map(user => [user.email.toLowerCase(), user]));
  const flagged: MemberFlag[] = [];
  for (const [email, id] of Object.entries(remembered)) {
    const now = byEmail.get(email);
    if (now?.kept) continue;
    const agent = ownerOf(email, agents);
    const why = now ? `(${now.id}) carried virevKept in an earlier run and lost it` : `(${id}) carried virevKept in an earlier run and is gone from Clerk now`;
    flagged.push({ kind: "test_member_lost", sig: `test-member/${email}`, item: agent?.id ?? `member:${email}`, excerpt: `${agent ? `${agent.name}: its own test member` : "test member"} ${email} ${why}; ${FIX}` });
  }
  return { flagged, counts: { test_members_stored: Object.keys(remembered).length, test_members_lost: flagged.length }, remember };
}

/** Every +clerk_test user local Vent's clerk-dev lists, with its primary address and flag. Throws when Vent does not answer. */
export async function readTestUsers(base = CLERK_DEV, fetchFn: typeof fetch = fetch): Promise<TestUser[]> {
  const users: TestUser[] = [];
  for (let offset = 0; ; offset += 100) {
    const res = await fetchFn(`${base}/users?email_address_query=${encodeURIComponent(`${TEST_TAG}@`)}&limit=100&offset=${offset}`, { headers: { authorization: `Bearer ${CALLER_KEY}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GET ${base}/users answered ${res.status}${res.headers.get("x-vent-error") ? ` (${res.headers.get("x-vent-error")})` : ""}`);
    const page = await res.json() as { id: string; primary_email_address_id?: string; email_addresses?: { id: string; email_address: string }[]; private_metadata?: Record<string, unknown> }[];
    for (const user of page) {
      const email = (user.email_addresses?.find(each => each.id === user.primary_email_address_id) ?? user.email_addresses?.[0])?.email_address;
      if (email) users.push({ id: user.id, email, kept: user.private_metadata?.virevKept === true });
    }
    if (page.length < 100) return users;
  }
}
