// On 2026-12-04 a QA walk sent a setup_link to its own account 46 s before it deleted the account with the service role, which removes the
// auth row. The d3 precheck then read the send as one to an address with no account. This checks a send before a hard delete is not wrong,
// and a send after it still is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readRecipients, wrongSend, type Send } from "../scripts/duties/slack-green-emails.ts";

const rows = [{ address: "gone@x.com", user_id: null, profile_email: null, is_test: null, first_ws: null, gone_id: "u9", gone_at: "2026-12-04T17:37:12.588619+00:00" }];
const deps = { exec: async () => "", fetch: (async () => new Response(JSON.stringify(rows))) as typeof globalThis.fetch, now: () => 0,
  env: { SUPABASE_ACCESS_TOKEN: "sbp_test" } };
const send = (at: string): Send => ({ id: "e1", at: Date.parse(at), to: "gone@x.com", template: "setup_link", subject: "Open this on your laptop", lastEvent: "delivered" });

test("a send before a hard delete matches the deleted account and is not wrong", async () => {
  const recipients = await readRecipients(deps, ["gone@x.com"]);
  assert.equal(recipients["gone@x.com"]?.userId, "u9");
  assert.equal(wrongSend(send("2026-12-04T17:36:26Z"), recipients["gone@x.com"], undefined), null);
});

test("a send after a hard delete is wrong", async () => {
  const recipients = await readRecipients(deps, ["gone@x.com"]);
  assert.match(wrongSend(send("2026-12-04T17:40:00Z"), recipients["gone@x.com"], undefined) ?? "", /deleted at 2026-12-04T17:37:12Z/);
});
