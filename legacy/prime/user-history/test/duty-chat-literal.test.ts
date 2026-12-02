// The owner, 12-02, on a hand-typed list of workspaces in product code: "아오 이런 병신같은 로직 전부 검사해서 없애" (rule c281). A duty
// precheck that typed its own chat's id kept reading that chat after the duty moved: ci-alerts.duty.json still read the VP of CI chat's alerts
// after its CI work moved to devops guy on 11-26. The duty runner now passes the owning chat in DUTY_CHAT (scripts/duties/duty-chat.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dutyChat } from "../scripts/duties/duty-chat.ts";

const DUTIES = join(import.meta.dirname, "../scripts/duties");
/** A Prime session id (UUID v7), the form every chat id takes. */
const SESSION_ID = /\b0[0-9a-f]{7}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}\b/;

/** Code with its comments cut, so a comment may still name a chat for history while code may not. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map(line => line.replace(/(^|[^:])\/\/.*$/, "$1")).join("\n");

test("no duty precheck types a chat id in its code or its duty file's command; it reads DUTY_CHAT", () => {
  const found: string[] = [];
  for (const name of readdirSync(DUTIES, { recursive: true, encoding: "utf8" }).filter(name => /\.(ts|duty\.json)$/.test(name)).sort()) {
    const text = readFileSync(join(DUTIES, name), "utf8");
    if (name.endsWith(".ts")) {
      code(text).split("\n").forEach((line, index) => { const hit = SESSION_ID.exec(line); if (hit) found.push(`scripts/duties/${name}: ${hit[0]} in "${line.trim().slice(0, 120)}"`); });
    } else if (name.endsWith(".duty.json")) {
      const command = (JSON.parse(text) as { precheck?: { command?: unknown } }).precheck?.command;
      const hit = SESSION_ID.exec(JSON.stringify(command ?? []));
      if (hit) found.push(`scripts/duties/${name}: ${hit[0]} in precheck.command`);
    }
  }
  assert.deepEqual(found, [], `read the owning chat with dutyChat() from scripts/duties/duty-chat.ts instead:\n${found.join("\n")}`);
});

test("dutyChat reads DUTY_CHAT and fails loudly when the runner did not set it", () => {
  assert.equal(dutyChat({ DUTY_CHAT: "01a1164b-4a2d-742d-b27a-82f086ed0200" }), "01a1164b-4a2d-742d-b27a-82f086ed0200");
  assert.throws(() => dutyChat({}), /DUTY_CHAT is not set/);
  assert.throws(() => dutyChat({ DUTY_CHAT: "../boards" }), /not a chat id/);
});
