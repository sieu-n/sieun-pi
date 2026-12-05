import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Resend key and domain management and sends to Resend's test inboxes pass the send guard (c37, c113). These strings are only fed to the
// handler, never run. On 10-22 a slack-green key rotation was refused at POST api.resend.com/api-keys.
const root = realpathSync(mkdtempSync(join(tmpdir(), "global-rules-send-test-inbox-")));
const home = join(root, "home");
mkdirSync(join(home, ".prime/agent"), { recursive: true });
const saved = { ...process.env };
// send-log.ts puts GLOBAL_RULES_SEND_LOG and AGENT_CHAT_DATA_DIR before GLOBAL_RULES_LOG: on 12-04, run in a pi-host job, this file wrote
// its 20 refused sends into the live ~/.prime/agent/browser-chat-pi/sends.jsonl.
for (const key of Object.keys(process.env)) if (/^(RLM_|AGENT_CHAT_)|^OWNER_OK$/.test(key)) delete process.env[key];
process.env.HOME = home;
process.env.GLOBAL_RULES_LOG = join(root, "global-rules.log");
process.env.GLOBAL_RULES_SEND_LOG = join(root, "sends.jsonl");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(home, ".prime/agent");
process.env.PI_CODING_AGENT_DIR = join(home, ".pi/agent");
const guard = await import("../packages/sieun-rules/src/guard.ts");
const send = await import("../packages/sieun-rules/src/send-guard.ts");
test.after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

const ipython = (code) => guard.onToolCall({ type: "tool_call", toolCallId: "t", toolName: "ipython", input: { code } }, { cwd: root });
const bash = (command) => guard.onToolCall({ type: "tool_call", toolCallId: "t", toolName: "bash", input: { command } }, { cwd: root });
const refused = (result, what) => {
  assert.equal(result?.block, true, what);
  assert.match(result.reason, /send guard/, what);
};

const TEST = '{"from":"Slack Green <noreply@slack.green>","to":["delivered@resend.dev"],"subject":"key rotation test","html":"<p>ok</p>"}';
const REAL = '{"from":"noreply@slack.green","to":["bob@example.com"],"subject":"hi"}';

test("Resend API key and domain management is no send", async () => {
  for (const [method, path] of [["POST", "/api-keys"], ["DELETE", "/api-keys/k1"], ["POST", "/domains"], ["PATCH", "/domains/d1"], ["POST", "/domains/d1/verify"], ["DELETE", "/domains/d1"]]) {
    assert.equal(send.httpSend(method, `https://api.resend.com${path}`, '{"name":"slack-green-prod","permission":"sending_access"}'), null, `${method} ${path}`);
  }
  assert.equal(await bash(`curl -X POST https://api.resend.com/api-keys -H 'Authorization: Bearer re_x' -d '{"name":"slack-green-prod"}'`), undefined);
  assert.equal(await bash("curl -X DELETE https://api.resend.com/api-keys/k1 -H 'Authorization: Bearer re_x'"), undefined);
  assert.equal(await ipython('import requests\nrequests.post("https://api.resend.com/api-keys", json={"name": "slack-green-prod"}, headers=h)'), undefined);
  assert.equal(await ipython('import requests\nrequests.patch("https://api.resend.com/domains/d1", json={"click_tracking": False}, headers=h)'), undefined);
});

test("a send whose every to, cc and bcc recipient is at resend.dev passes, one message or a batch", async () => {
  for (const body of [
    TEST,
    '{"from":"a@slack.green","to":"delivered@resend.dev","cc":["bounced@resend.dev"],"bcc":null,"subject":"x"}',
    '{"from":"a@slack.green","to":"Delivered <delivered+rotation@resend.dev>"}',
  ]) assert.equal(send.httpSend("POST", "https://api.resend.com/emails", body), null, body);
  assert.equal(send.httpSend("POST", "https://api.resend.com/emails/batch", '[{"from":"a@slack.green","to":["delivered@resend.dev"]},{"from":"a@slack.green","to":"complained@resend.dev"}]'), null);
  assert.equal(await bash(`curl -X POST https://api.resend.com/emails -H 'Authorization: Bearer re_x' -H 'Content-Type: application/json' -d '${TEST}'`), undefined);
  assert.equal(await bash("http POST https://api.resend.com/emails to=delivered@resend.dev subject=hi"), undefined);
  assert.equal(await ipython("import requests\nrequests.post('https://api.resend.com/emails', json={'from': 'a@slack.green', 'to': ['delivered@resend.dev'], 'subject': 'x'}, headers=h)"), undefined);
  assert.equal(await ipython("import resend\nresend.Emails.send({'from': 'a@slack.green', 'to': ['delivered@resend.dev'], 'subject': 'x', 'html': 'ok'})"), undefined);
  const script = join(root, "rotate.mjs");
  writeFileSync(script, "import { Resend } from 'resend';\nawait new Resend(process.env.RESEND_API_KEY).emails.send({ from: 'a@slack.green', to: ['delivered@resend.dev'], subject: 'x', html: 'ok' });\n");
  assert.equal(await bash(`node ${script}`), undefined);
});

test("a send with any recipient outside resend.dev, or one it cannot read, is still refused", async () => {
  for (const body of [
    REAL,
    '{"from":"a@slack.green","to":["delivered@resend.dev","bob@example.com"]}',
    '{"from":"a@slack.green","to":["delivered@resend.dev"],"cc":"bob@example.com"}',
    '{"from":"a@slack.green","to":["delivered@resend.dev"],"bcc":["bob@example.com"]}',
    '{"from":"a@slack.green","to":["delivered@resend.dev.example.com"]}',
    '{"from":"delivered@resend.dev","subject":"no recipient"}',
    "",
  ]) refused({ block: Boolean(send.httpSend("POST", "https://api.resend.com/emails", body)), reason: "send guard" }, body);
  refused({ block: Boolean(send.httpSend("POST", "https://api.resend.com/emails/batch", '[{"to":["delivered@resend.dev"]},{"to":["bob@example.com"]}]')), reason: "send guard" }, "mixed batch");
  refused({ block: Boolean(send.httpSend("POST", "https://api.resend.com/broadcasts/b1/send", "{}")), reason: "send guard" }, "broadcast send");
  refused(await bash(`curl -X POST https://api.resend.com/emails -d '${REAL}'`), "curl real");
  refused(await bash(`curl -X POST https://api.resend.com/emails/batch -d '[{"to":["delivered@resend.dev"]},{"to":["bob@example.com"]}]'`), "curl mixed batch");
  refused(await bash("curl -X POST https://api.resend.com/emails -d @m.json"), "body from a file");
  refused(await bash("http POST https://api.resend.com/emails to=bob@example.com subject=hi"), "httpie real");
  for (const code of [
    "import requests\nrequests.post('https://api.resend.com/emails', json={'to': ['delivered@resend.dev', who]}, headers=h)",
    "import requests\nrequests.post('https://api.resend.com/emails', json={'to': 'delivered@resend.dev' + other}, headers=h)",
    "import requests\nrequests.post('https://api.resend.com/emails', json={'to': f'{user}@resend.dev'}, headers=h)",
    "import requests\nrequests.post('https://api.resend.com/emails', json=payload, headers=h)",
    "import resend\nresend.Emails.send({'from': 'a@slack.green', 'to': ['delivered@resend.dev', 'bob@example.com']})",
    "import resend\nresend.Emails.send(params)",
    "import resend\nresend.Batch.send([{'to': ['delivered@resend.dev']}, {'to': ['bob@example.com']}])",
  ]) refused(await ipython(code), code);
  const script = join(root, "send.mjs");
  writeFileSync(script, "import { Resend } from 'resend';\nawait new Resend(k).batch.send([{ to: ['delivered@resend.dev'] }, { to: [customer.email] }]);\n");
  refused(await bash(`node ${script}`), "node batch with a customer");
  assert.ok(send.sendTarget("https://api.sendgrid.com/v3/mail/send", '{"to":["delivered@resend.dev"]}'), "resend.dev is only Resend's test inbox");
});

// On 10-23 the guard refused scripts/staging/mail-check.mjs, which POSTs to Clerk and Convex and only GETs from api.resend.com.
const CLERK_CONVEX = [
  "const clerk = (path, init = {}) => fetch(`https://api.clerk.com/v1${path}`, { method: init.method ?? 'GET', body: JSON.stringify(init.body) });",
  "await clerk('/organizations', { method: 'POST', body: { name: 'x' } });",
  "await fetch(`${env.convexSite}/admin`, { method: 'POST', body: '{}' });",
].join("\n");
const READS = [
  "const headers = { Authorization: `Bearer ${key}` };",
  "await fetch(`https://api.resend.com/emails/${id}`, {\n  headers,\n  signal: AbortSignal.timeout(TIMEOUT_MS),\n});",
  "await fetch('https://api.resend.com/emails/receiving');",
  'await fetch("https://api.resend.com/emails/abc", { method: "GET", headers });',
].join("\n");

test("a script that writes to other hosts and only GETs from Resend passes", async () => {
  assert.equal(send.judgeSendJs(`${CLERK_CONVEX}\n${READS}\n`), null);
  const script = join(root, "mail-check.mjs");
  writeFileSync(script, `${CLERK_CONVEX}\n${READS}\n`);
  assert.equal(await bash(`node ${script} deployed --sha 93da7ce2e`), undefined);
});

test("a Resend write next to Resend reads is still refused", async () => {
  for (const code of [
    "await fetch('https://api.resend.com/emails', { method: 'POST', headers, body: JSON.stringify({ to: 'bob@example.com' }) });",
    "await new Resend(key).emails.send({ from: 'a@slack.green', to: ['bob@example.com'] });",
    "await fetch('https://api.resend.com/emails', { method: m, body });",
    "await fetch('https://api.resend.com/emails', { method, body });",
    "await fetch('https://api.resend.com/emails', options);",
    "await fetch('https://api.resend.com/emails', { ...init, headers });",
    "const SEND = 'https://api.resend.com/emails';\nawait fetch(SEND, { method: 'POST', body });",
  ]) {
    const file = `${CLERK_CONVEX}\n${READS}\n${code}\n`;
    assert.ok(send.judgeSendJs(file), code);
    const script = join(root, "mail-send.mjs");
    writeFileSync(script, file);
    refused(await bash(`node ${script}`), code);
  }
});

// On 11-30 a devops guy job mailed Chris through POST vent.virev.ai/resend/emails, and board.sends() had no line for it, because no target named Vent.
test("Vent's Resend and Gmail send routes are sends on prod and staging Vent, and its reads are not", async () => {
  for (const url of [
    "https://vent.virev.ai/resend/emails",
    "https://staging-vent.virev.ai/resend/emails/batch",
    "https://vent.virev.ai/gmail/gmail/v1/users/me/messages/send",
    "https://staging-vent.virev.ai/gmail/gmail/v1/users/me/drafts/send",
  ]) assert.ok(send.sendTarget(url, '{"to":["bob@example.com"]}'), url);
  for (const url of [
    "https://vent.virev.ai/resend/emails/01a229c0-d7b3-712c-ab27-51a03e21cc51",
    "https://vent.virev.ai/gmail-billing/gmail/v1/users/me/messages",
    "https://vent.virev.ai/resend/domains",
  ]) assert.equal(send.sendTarget(url, "{}"), null, url);
  assert.equal(send.sendTarget("https://vent.virev.ai/resend/emails", '{"to":["delivered@resend.dev"]}'), null, "Resend's test inbox through Vent");
  refused(await ipython("import httpx\nhttpx.post('https://vent.virev.ai/resend/emails', json=payload, headers=h)"), "python through Vent");
});
