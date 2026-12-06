#!/usr/bin/env node
/**
 * A fresh reading of one standing duty, taken by the chat server and saved as a run with trigger `measure`, its caller as `source`, and no job
 * (`Duties.measureNow`). The duty's card and d9 then read it as the duty's newest reading. Run this instead of a duty's precheck by hand, whose
 * reading no run keeps.
 *
 *   node --import tsx scripts/duties/measure.ts <chat session id> <duty id>
 */
// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../../utils/http1-fetch/http1-fetch.mjs";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { chatService, restartAnswer, throughRestart } from "../../src/chat-host.ts";
import type { DutyRunRecord } from "../../src/shared/chat-duties.ts";

const [chat, duty] = process.argv.slice(2);
if (!chat || !duty) {
  console.error("usage: measure.ts <chat session id> <duty id>");
  process.exit(2);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** This caller's session, saved as the run's `source`: a root's RLM_SESSION_DIR is named for it, and a subagent's holds its one <id>.jsonl. */
function callerSession(): string | undefined {
  const folder = process.env.RLM_SESSION_DIR ?? "";
  if (UUID.test(basename(folder))) return basename(folder);
  const logs = existsSync(folder) ? readdirSync(folder).filter(name => name.endsWith(".jsonl") && UUID.test(name.slice(0, -6))) : [];
  return logs.length === 1 ? logs[0]!.slice(0, -6) : undefined;
}
const caller = callerSession();
const data = process.env.AGENT_CHAT_DATA_DIR ?? join(homedir(), ".prime/agent/browser-chat");
const service = await chatService(data);
if (!service) { console.error(`measure: no chat service is set up in ${data} or in hosts.json`); process.exit(1); }
// A precheck runs up to its hard stop; 30 min covers the slowest one the duties run.
const response = await throughRestart(async () => {
  const answer = await fetch(`${service.base}api/threads/${encodeURIComponent(chat)}/duties`, {
    method: "POST", body: JSON.stringify({ action: "measure", duty }), signal: AbortSignal.timeout(30 * 60_000),
    headers: { "content-type": "application/json", "x-chat-token": service.token, origin: service.origin, ...caller ? { "x-chat-agent-session": caller } : {} } });
  const body = await answer.text();
  if (restartAnswer(answer.status, body)) throw new Error(`Chat service answered ${answer.status}`);
  return { ok: answer.ok, status: answer.status, text: body };
});
if (!response.ok) { console.error(`measure: ${response.status} ${response.text}`); process.exit(1); }
const { run } = JSON.parse(response.text) as { run: DutyRunRecord };
console.log(`${duty} ${run.verdict} at ${new Date(run.at).toISOString()}: ${run.summary} (saved as a measure run for ${run.source})`);
