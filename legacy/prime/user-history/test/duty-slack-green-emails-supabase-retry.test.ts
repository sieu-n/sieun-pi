// Slack green emails' d3 run on 2026-12-03 01:00Z failed both Supabase reads with an HTML HTTP 502 from api.supabase.com, and a run started by
// hand about 60 s later read clean. This checks a 5xx query waits and asks once more, and a second 5xx still fails the source.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readRecipients } from "../scripts/duties/slack-green-emails.ts";

const gateway = () => new Response("<!DOCTYPE html><title>502 Bad Gateway</title>", { status: 502 });
const rows = [{ address: "a@x.com", user_id: "u1", profile_email: "a@x.com", is_test: false, first_ws: null }];

function deps(responses: Response[]) {
  const waits: number[] = [];
  let calls = 0;
  const fetch = (async () => { calls += 1; return responses.shift()!; }) as typeof globalThis.fetch;
  return { waits, calls: () => calls, deps: { exec: async () => "", fetch, now: () => 0, env: { SUPABASE_ACCESS_TOKEN: "sbp_test" },
    sleep: async (ms: number) => { waits.push(ms); } } };
}

test("a 502 query waits once and is asked again", async () => {
  const run = deps([gateway(), new Response(JSON.stringify(rows))]);
  const recipients = await readRecipients(run.deps, ["a@x.com"]);
  assert.equal(recipients["a@x.com"]?.userId, "u1");
  assert.equal(run.calls(), 2);
  assert.equal(run.waits.length, 1);
});

test("a second 502 fails the read", async () => {
  const run = deps([gateway(), gateway()]);
  await assert.rejects(readRecipients(run.deps, ["a@x.com"]), /HTTP 502/);
  assert.equal(run.calls(), 2);
});
