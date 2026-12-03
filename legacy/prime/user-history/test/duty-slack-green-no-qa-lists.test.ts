// Owner rule c281 (12-02): no typed-in list of accounts decides who counts. Until 12-03 the Slack Green duties each typed in their own QA
// email regex (tests, numbers, funnel through numbers, emails), and they disagreed: the tests duty's also dropped any address holding
// "virev", "konti" or "example.com". A QA or internal account now carries slack-green's profiles.is_test and the PostHog person property
// is_test (slack-green scripts/qa/test-account.mjs), and this fails when a duty picks QA people by address or id pattern again.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

const DUTIES = join(import.meta.dirname, "../scripts/duties");
const QA_WORD = /sgqa|sg-qa|konti|testmail|virev|example\\*\.com/i;
const MATCHER = /\b(QA_EMAILS?|QA_DISTINCT_IDS|isQa|isQaEmail|is_qa_email|qa_email_regex)\b/;
const QA_ALTERNATION = /(sgqa|sg-qa|konti|testmail|virev|example\\*\.com)\||\|\^?\(?(sgqa|sg-qa|konti|testmail|virev)/i;
const EMAIL_PATTERN = /\[\^@\]|\(\?i\)/;

/** Lines that pick QA people by a typed-in address pattern or a matcher named for one. */
export const qaListLines = (text: string): string[] =>
  text.split("\n").filter(line => MATCHER.test(line) || (QA_WORD.test(line) && (QA_ALTERNATION.test(line) || EMAIL_PATTERN.test(line))));

test("no Slack Green duty picks QA people by a typed-in email pattern; they read is_test", async () => {
  const files = (await readdir(DUTIES)).filter(file => /^slack-green-.*\.(ts|py)$/.test(file));
  assert.ok(files.length >= 6, files.join(", "));
  const hits: string[] = [];
  for (const file of files) for (const line of qaListLines(await readFile(join(DUTIES, file), "utf8"))) hits.push(`${file}: ${line.trim().slice(0, 140)}`);
  assert.deepEqual(hits, []);
});

test("the check catches the three lists it replaced", () => {
  assert.equal(qaListLines(String.raw`export const QA_EMAILS = "(?i)sgqa|sg-qa|@slack\\.green|resend\\.dev|sieun|virev|example\\.com|konti|testmail";`).length, 1);
  assert.equal(qaListLines(String.raw`const QA_EMAIL = /^(support@slack\.green|sg-qa-[^@]*@slack\.green|sgqa-[^@]*@.*)$/;`).length, 1);
  assert.equal(qaListLines(`const real = accounts.filter(account => !isQa(account.id, account.email));`).length, 1);
  assert.equal(qaListLines(`const PERSON = "person_id NOT IN (SELECT id FROM persons WHERE properties.is_test = true)";`).length, 0);
});
