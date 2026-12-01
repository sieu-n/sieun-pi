// 12-01: AI harness sent the owner "Your Mac's current Wi-Fi hands out no IPv4 address" as a blocker at 06:15Z with no For you todo, and
// mac-management sent the same blocker at 06:44Z, which d11 labelled noise. The same-incident checks read only open todos, so tell_owner now
// also reads the decisions and blockers other chats sent him in the last 24 h (sameSent, otherSends).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { SENT_WINDOW_MS, tellOwner, tellTurn } from "../src/chat-guard.ts";
import { otherSends } from "../src/owner-sends.ts";
import type { AssistantMessage, ThreadMessage } from "../src/shared/types.ts";

const at = (clock: string): number => Date.parse(`2026-12-01T${clock}Z`);
const owner = (text: string, clock: string): ThreadMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: at(clock) }) as ThreadMessage;
const job = (text: string, clock: string): ThreadMessage => ({ role: "custom", customType: "agent_message", content: `[agent-message from child:mac network watch]\n\n${text}`, timestamp: at(clock) });
const said = (text: string, clock: string): ThreadMessage => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: at(clock) }) as unknown as ThreadMessage;
const tell = (id: string, args: Record<string, unknown>, clock: string): AssistantMessage =>
  ({ role: "assistant", content: [{ type: "toolCall", id, name: "tell_owner", arguments: args }], stopReason: "toolUse", timestamp: at(clock) }) as unknown as AssistantMessage;
const result = (id: string, text: string, clock: string, isError = false): ThreadMessage =>
  ({ role: "toolResult", toolCallId: id, toolName: "tell_owner", content: [{ type: "text", text }], isError, timestamp: at(clock) });

const harnessChat = "01a1164b-4a2d-742d-b27a-82f086ed0200";
const macChat = "01a15427-145f-751d-ba15-d27b6c30f65f";
const harness = { text: "Your Mac's current Wi-Fi hands out no IPv4 address since 14:46 KST, so GitHub and other IPv4-only sites fail there. Restart that router or switch networks.",
  why: "blocker", about: "Mac Wi-Fi has no IPv4, GitHub unreachable" };
const mac = { text: "Your Mac's Wi-Fi has had no IPv4 address since about 14:00 KST, so GitHub and most websites fail on it. Turning Wi-Fi off and on, or restarting the router, should fix it.",
  why: "blocker", about: "Mac Wi-Fi has no IPv4, so the Mac's code pushes and his browsing fail" };
const sent = [{ chat: harnessChat, text: harness.text, about: harness.about, at: at("06:15:23.754") }];
const settled = [owner("keep the Mac's prime-sync green", "05:00:00"), said("A job watches it.", "05:01:00")];
const wake = job("prime-sync on the Mac fails: git fetch cannot reach github.com, and the Wi-Fi has no IPv4 lease.", "06:44:30");

test("the 12-01 Mac Wi-Fi blocker another chat sent as a message 29 min earlier is refused once, and the very same text again goes out", () => {
  const now = at("06:44:46.609");
  const refused = tellOwner(mac, { ...tellTurn([...settled, wake]), othersSent: sent }, now);
  assert.equal(refused.kind, "refused", "mac-management's blocker repeats AI harness's");
  assert.match(refused.text, new RegExp(`^Not sent, another chat already sent him this, 29 min ago from chat ${harnessChat}`));
  const history = [...settled, wake, tell("s1", mac, "06:44:46.609"), result("s1", refused.text, "06:44:47", true), tell("s2", mac, "06:45:10")];
  assert.equal(tellOwner(mac, { ...tellTurn(history), othersSent: sent }, at("06:45:10")).kind, "sent", "the very same text again goes out");
  assert.equal(tellOwner(mac, { ...tellTurn([...settled, owner("is the Mac online?", "06:44:00")]), othersSent: sent }, now).kind, "sent", "his own turn is never held");
  assert.equal(tellOwner(mac, { ...tellTurn([...settled, wake]), othersSent: sent }, sent[0]!.at + SENT_WINDOW_MS + 1).kind, "sent", "a message older than a day is not this ask");
  // 10-22: mac-management asked which model staging's AI runs on 28 min after another chat asked to re-sign two Codex accounts. The texts
  // share 7 words, but the abouts none, and d11 labelled it needed.
  const codex = { chat: "01a16213-54c6-73fa-b399-20e2713c41ba", at: at("06:16:00"), about: "re-sign two Codex accounts after the sign-out",
    text: "Two Codex accounts need you to sign them back in, krenerd77 because ChatGPT emails a code to Naver (t10) and the Apple relay one because it " +
      "needs your Apple ID (t11). Until then GPT calls run on sieunpark77 alone, which is already swapped and at 3% weekly use, and you'll need to " +
      "log in to the ChatGPT phone app once since its session ended." };
  const model = { why: "decision", about: "which model staging's AI uses", text: "Staging's AI emails and AI fills are failing right now, because they " +
    "use the same Claude accounts as our agents and those are at their weekly caps. Pick on t25 what staging's AI should run on instead, my pick " +
    "is GPT 6.1 Sol through our AI proxy, which has steady capacity, since switching the product's model is your call." };
  assert.equal(tellOwner(model, { ...tellTurn([...settled, wake]), othersSent: [codex] }, now).kind, "sent", "a different ask with shared words goes out");
});

test("otherSends reads the decisions and blockers other chats sent in the last 24 h, from this box's file or its copy of the Mac's", async () => {
  const home = mkdtempSync(join(tmpdir(), "same-sent-"));
  const env = { HOME: process.env.HOME, SIEUN_PI_HOSTS: process.env.SIEUN_PI_HOSTS };
  try {
    process.env.HOME = home;
    process.env.SIEUN_PI_HOSTS = join(home, "hosts.json");
    writeFileSync(process.env.SIEUN_PI_HOSTS, JSON.stringify({ version: 1, hosts: [{ name: "mac", hostname: "mac", address: "100.66.173.18", relayPort: 7790,
      token: "file:t", daemonSocket: "/tmp/d.sock", ssh: null, roles: {} }] }));
    const data = join(home, ".prime/agent/browser-chat");
    mkdirSync(data, { recursive: true });
    mkdirSync(join(home, ".prime/agent/sessions"));
    writeFileSync(join(data, "chats.json"), JSON.stringify({ ids: [harnessChat, macChat] }));
    const file = (chat: string, messages: ThreadMessage[]): string => [JSON.stringify({ type: "session", id: chat, version: CURRENT_SESSION_VERSION, timestamp: "2026-12-01T00:00:00Z", cwd: "/" }),
      ...messages.map((message, index) => JSON.stringify({ type: "message", id: `e${index + 1}`, parentId: index ? `e${index}` : null,
        timestamp: new Date(message.timestamp as number).toISOString(), message }))].join("\n") + "\n";
    const old = { ...harness, text: "Your Mac is offline. Wake it." };
    const held = { ...harness, text: "Your Mac's Wi-Fi is down, and a job retries it." };
    writeFileSync(join(home, ".prime/agent/sessions", `${harnessChat}.jsonl`), file(harnessChat, [{ ...tell("o1", old, "06:00:00"), timestamp: Date.parse("2026-11-30T06:00:00Z") },
      { ...result("o1", "told the owner", "06:00:01"), timestamp: Date.parse("2026-11-30T06:00:01Z") },
      tell("h1", held, "06:15:00"), result("h1", "Not sent, a blocker says what he must do", "06:15:01", true), tell("s1", harness, "06:15:23.754"), result("s1", "told the owner", "06:15:32")]));
    const now = at("06:44:46.609");
    assert.deepEqual(await otherSends(data, macChat, now), [{ chat: harnessChat, text: harness.text, about: harness.about, at: at("06:15:23.754") }],
      "the told blocker of the last 24 h, not the refused one or the one of 11-30");
    assert.deepEqual(await otherSends(data, harnessChat, now), [], "its own messages and a chat with no file add none");
    const remote = `/Users/sieunpark/.prime/agent/sessions/${macChat}.jsonl`;
    mkdirSync(join(home, ".cache/sieun-pi/hosts/mac/Users/sieunpark/.prime/agent/sessions"), { recursive: true });
    writeFileSync(join(home, ".cache/sieun-pi/hosts/mac", remote), file(macChat, [tell("m1", mac, "06:44:46.609"), result("m1", "told the owner", "06:44:50")]));
    writeFileSync(join(home, ".cache/sieun-pi/hosts/mac.sessions.json"), `{"version":1,"fullAt":0,"rows":[\n${JSON.stringify({ id: "x", sessionId: macChat, sessionFile: remote })}\n]}\n`);
    assert.deepEqual(await otherSends(data, harnessChat, at("06:50:00")), [{ chat: macChat, text: mac.text, about: mac.about, at: at("06:44:46.609") }], "the Mac chat's blocker from this box's copy");
  } finally {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(home, { recursive: true, force: true });
  }
});
