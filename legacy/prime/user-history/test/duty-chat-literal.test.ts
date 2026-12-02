// The owner, 12-02, on a hand-typed list of workspaces in product code: "아오 이런 병신같은 로직 전부 검사해서 없애" (rule c281). A duty
// precheck that typed its own chat's id kept reading that chat after the duty moved: ci-alerts.duty.json still read the VP of CI chat's alerts
// after its CI work moved to devops guy on 11-26. The duty runner now passes the owning chat in DUTY_CHAT (scripts/duties/duty-chat.ts).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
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

test("a caller's chat argument wins over DUTY_CHAT, and a bad one fails loudly", () => {
  assert.equal(dutyChat({}, "01a1180e-6567-747f-bf44-452520ebdd1b"), "01a1180e-6567-747f-bf44-452520ebdd1b");
  assert.equal(dutyChat({ DUTY_CHAT: "01a1164b-4a2d-742d-b27a-82f086ed0200" }, "01a1180e-6567-747f-bf44-452520ebdd1b"), "01a1180e-6567-747f-bf44-452520ebdd1b");
  assert.throws(() => dutyChat({}, "../boards"), /not a chat id/);
});

// auto-sns-agent's scripts/duties/ci/ci-monitoring.mjs (readAlerts) runs prod-alerts.ts with its chat as the argument and no DUTY_CHAT. After
// 3ba496bab read only DUTY_CHAT, that call exited 1 and d8's alerts_firing read as a source_error from 12-02.
test("prod-alerts.ts counts the firing rules of the chat its caller names, with or without DUTY_CHAT", async () => {
  const home = await mkdtemp(join(tmpdir(), "duty-chat-arg-"));
  try {
    const chat = "01a1180e-6567-747f-bf44-452520ebdd1b";
    const rule = (owner: string, name: string) => ({ chat: owner, rule: name, alertname: name, startsAt: "2026-12-03T00:00:00.000Z", wokeAt: 0, instances: {} });
    await mkdir(join(home, ".prime/agent/browser-chat"), { recursive: true });
    await writeFile(join(home, ".prime/agent/browser-chat/alert-bridge.json"), JSON.stringify({ v: 4, jobs: {}, chats: {},
      rules: { a: rule(chat, "ci-red"), b: rule(chat, "disk-full"), c: rule("01a1164b-4a2d-742d-b27a-82f086ed0200", "other-chat") } }));
    const { DUTY_CHAT: _drop, ...env } = process.env;
    const run = async (args: string[], extra: Record<string, string>) => {
      const output = join(home, `out-${Object.keys(extra).length}-${args.length}.json`);
      await promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/duties/prod-alerts.ts", ...args],
        { cwd: join(import.meta.dirname, ".."), env: { ...env, ...extra, HOME: home, OUTPUT_FILE: output } });
      return (JSON.parse(await readFile(output, "utf8")) as { metrics: Record<string, number> }).metrics.alerts_firing;
    };
    assert.equal(await run([chat], {}), 2);
    assert.equal(await run([], { DUTY_CHAT: chat }), 2);
  } finally { await rm(home, { recursive: true, force: true }); }
});
