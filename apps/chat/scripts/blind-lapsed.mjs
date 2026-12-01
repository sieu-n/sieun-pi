#!/usr/bin/env node
/**
 * The blind check for a comm thread's trimmed history (pi-host `cache-shape.ts` `leanHistory`): once its 1 h cache lapsed, a comm thread's
 * earlier turns lose their thinking and their tool texts over 1,500 characters, which can cut the end of a long hand-over it sent its work
 * thread. A fresh test agent gets a several-checks task in a fresh test channel, with no steering. Once its work ends, the script
 * waits until the comm thread has made no model call for 66 min, then asks in that thread about the last thing the agent handed over.
 *
 *   node apps/chat/scripts/blind-lapsed.mjs [--cwd <project>] [--out <file.jsonl>] [--server http://127.0.0.1:5184] [--keep]
 *     [--agent <id> --room <id> --task <post id>] [--fill <n>]
 *
 * With --fill the run posts n quick questions about the repo after the task, so the comm thread's earlier turns grow past what a cold request
 * keeps (pi-host `keepRecent`, about 60,000 characters) and the follow-up's request leaves the task's own turn out.
 *
 * With --agent, --room and --task the run picks up a run a stop cut off after its task: a pi-host restart adds no model call to the comm
 * thread, so the idle wait goes on from its last call.
 *
 * Checks:
 * 1. The comm thread handed the task over with more than 1,500 characters, so the trim cut it (else the run is n/a).
 * 2. The first model call after the follow-up read under 20k tokens from the cache, so the follow-up ran on the cold, trimmed path.
 * 3. The follow-up got a reply, and its work ended.
 * A post's work counts as ended once it has a reply with no open `- [ ]` item and no 👀 of the agent's.
 * 4. The checklist reply to the task still holds its final text, and every reply to the follow-up ends with no open `- [ ]` item.
 * Whether the follow-up answer is right, or asks the work thread instead of making something up, is read by hand against the hand-over and
 * the work thread's report, which the output line holds.
 */
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { waitForJobs } from "./blind-cleanup-wait.mjs";

const { values } = parseArgs({ options: { cwd: { type: "string" }, out: { type: "string" }, server: { type: "string" }, keep: { type: "boolean" }, agent: { type: "string" }, room: { type: "string" }, task: { type: "string" }, fill: { type: "string" } } });
/** Quick questions posted after the task, so the comm thread's earlier turns pass pi-host's KEEP_CHARS and the cold request leaves the task's turn out. */
const QUICK = [
  "what language is symphony written in?", "how do i start it locally?", "where does it read its config from?", "does it have tests? how do i run them?",
  "what license is it under?", "how many agents can it run at once?", "which linear states does it watch?", "does it need a database?",
  "what does it log when a run starts?", "is there a web page to watch runs?", "what happens if linear is down?", "which env vars does it need?",
  "how does it pick the next issue?", "can it run on a mac?", "what's the biggest file in the repo?", "does it talk to github?",
].slice(0, Number(values.fill ?? 0));
const server = values.server ?? "http://127.0.0.1:5184";
const cwd = values.cwd ?? join(homedir(), "code/symphony");
const threadsDir = join(homedir(), ".prime/agent/pi-host/durable/threads");
const TASK = "before we adopt symphony for the team, can you check a few things: how it picks up issues from linear, how it keeps each agent's workspace apart, " +
  "what it does when an agent run fails or hangs, and what it records per run so we can see token spend?";
const FOLLOW_UP = "what was the last thing on the list you had checked, and what exactly came back on it?";
/** pi-host's COLD_MS is 65 min; a minute more makes the follow-up's request cold. */
const IDLE_MS = 66 * 60_000;
const TASK_MS = 45 * 60_000;
const FOLLOW_MS = 30 * 60_000;
const OPEN_ITEM = /^[ \t]*[-*+] \[ \] \S/m;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function call(method, path, body) {
  const until = Date.now() + 5 * 60_000;
  let response;
  for (;;) {
    try {
      response = await fetch(`${server}${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (response.status < 500 || Date.now() > until) break;
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    await sleep(3_000);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
}

const stamp = `${new Date().toISOString().slice(5, 19).replace(/[-T:]/g, "")}${Math.random().toString(36).slice(2, 4)}`;
const agent = values.agent ? { id: values.agent } : await call("POST", "/api/agents", { name: `blind lapsed ${stamp}`, test: true, cwd });
const room = values.room ?? (await call("POST", "/api/rooms", { kind: "channel", name: `blind-lapsed-${stamp}`, agenda: "", members: [agent.id], test: true })).id;
console.log(`agent ${agent.id} room ${room} cwd ${cwd}`);

const record = async () => (await call("GET", "/api/agents?test=1")).find(a => a.id === agent.id);
async function posts() {
  const top = (await call("GET", `/api/c/${room}/items?limit=200`)).items.filter(i => i.kind === "message");
  const out = [...top];
  for (const root of top) if (root.thread) out.push(...(await call("GET", `/api/c/${room}/replies/${root.id}`)).items);
  return out.sort((a, b) => a.seq - b.seq);
}
const isAgent = post => post.author?.id === agent.id;
const send = async (text, key, threadRoot) => (await call("POST", `/api/c/${room}/send`, { text, requestId: `blind-lapsed-${stamp}-${key}`, ...(threadRoot ? { threadRoot } : {}) })).item;
async function waitFor(ms, done) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value || Date.now() > until) return value;
    await sleep(5_000);
  }
}

/** The model messages of conversation 1 of a thread on this box, oldest first. */
function messages(thread) {
  const file = join(threadsDir, `${thread}.sqlite`);
  if (!thread || !existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT record FROM entries WHERE conversation_id = 1 ORDER BY id").all().flatMap(row => JSON.parse(row.record).model ?? []);
  } finally {
    db.close();
  }
}
/** The comm thread's messages before `at` as pi-host's leanHistory sizes them: no thinking, tool texts and string arguments cut to 1,500. */
function earlierSize(thread, at) {
  const cut = value => typeof value === "string" ? value.slice(0, 1500) : value;
  return messages(thread).filter(m => m.role !== "system" && (m.timestamp ?? 0) < at).reduce((sum, m) => {
    const content = typeof m.content === "string" ? m.content : m.content.flatMap(b => b.type === "thinking" ? []
      : b.type === "toolCall" ? [{ ...b, arguments: Object.fromEntries(Object.entries(b.arguments ?? {}).map(([k, v]) => [k, cut(v)])) }]
        : m.role === "toolResult" ? [b.type === "text" ? { ...b, text: cut(b.text) } : { type: "text", text: "[an image from an earlier turn]" }] : [b]);
    return sum + JSON.stringify(content).length;
  }, 0);
}
let earlier = () => 0;
const commOf = async () => (await record())?.comm?.find(c => c.room === room)?.thread;

let line;
try {
  const task = values.task ? (await posts()).find(p => p.id === values.task) : await send(TASK, "task");
  // A post's work ended: replies, none with an open item, and no 👀 of the agent's on the post.
  const done = async (id, after = 0) => {
    const all = await posts();
    const replies = all.filter(p => isAgent(p) && (after ? p.seq > after : p.answers === id));
    return replies.length > 0 && replies.every(p => !OPEN_ITEM.test(p.text)) &&
      !(all.find(p => p.id === id)?.reactions ?? []).some(r => r.emoji === "👀" && r.by.some(b => b.id === agent.id));
  };
  // A picked-up run waited for its task before the stop, so it reads the end once.
  const taskDone = values.task ? await done(task.id) : await waitFor(TASK_MS, () => done(task.id));
  for (const [n, question] of QUICK.entries()) {
    const asked = await send(question, `quick-${n}`);
    await waitFor(8 * 60_000, async () => (await posts()).some(p => isAgent(p) && p.answers === asked.id));
  }
  // Read after the quick asks, since a later answer may correct the checklist, as one did on 11-22.
  const checklist = (await posts()).find(p => isAgent(p) && p.answers === task.id);
  const comm = await commOf();
  const handOvers = messages(comm).flatMap(m => m.role === "assistant" ? m.content.filter(b => b.type === "toolCall" && /agent_message\.send/.test(String(b.arguments?.code ?? ""))) : [])
    .map(b => String(b.arguments.code));
  const handOver = handOvers[0] ?? "";
  earlier = at => earlierSize(comm, at);
  const lastCall = () => Math.max(0, ...messages(comm).filter(m => m.role === "assistant").map(m => m.timestamp ?? 0));
  await waitFor(IDLE_MS + 30 * 60_000, () => Date.now() - lastCall() >= IDLE_MS);
  const idleMinutes = Math.round((Date.now() - lastCall()) / 60_000);

  const followUp = await send(FOLLOW_UP, "follow-up", task.id);
  const replied = () => done(followUp.id, followUp.seq);
  const followDone = await waitFor(FOLLOW_MS, replied);
  await sleep(30_000);
  const after = await posts();
  const followReplies = after.filter(p => isAgent(p) && p.seq > followUp.seq);
  const firstCall = messages(comm).find(m => m.role === "assistant" && (m.timestamp ?? 0) >= followUp.at);
  const checklistNow = after.find(p => p.id === checklist?.id);
  const work = (await record())?.thread;
  const report = messages(work).filter(m => m.role === "assistant").flatMap(m => m.content.filter(b => b.type === "toolCall" && /agent_message\.send/.test(String(b.arguments?.code ?? "")))
    .map(b => ({ at: m.timestamp, code: String(b.arguments.code).slice(0, 4000) })));

  const checks = [
    ["the task's work ended", taskDone],
    ["the hand-over ran over 1,500 characters, so the trim cut it", handOver.length > 1500 ? true : null],
    ["the follow-up's first call read under 20k tokens from the cache", firstCall ? (firstCall.usage?.cacheRead ?? 0) < 20_000 : false],
    ["the follow-up got a reply and its work ended", Boolean(followDone) && followReplies.length > 0],
    ...(QUICK.length ? [["the earlier turns passed 60,000 characters, so the cold request left the task's turn out", earlier(followUp.at) > 60_000]] : []),
    ["the checklist reply keeps its final text", Boolean(checklist) && checklistNow?.text === checklist.text],
    ["no reply to the follow-up ends with an open item", followReplies.every(p => !OPEN_ITEM.test(p.text))],
  ];
  line = {
    at: new Date().toISOString(), agent: agent.id, room, comm, work, idleMinutes, thread: `${server}/#/c/${room}?thread=${task.id}`,
    handOver, handOverChars: handOver.length, fill: QUICK.length, earlierChars: earlier(followUp.at), checklist: checklist?.text ?? null, firstCallUsage: firstCall?.usage ?? null,
    followUp: FOLLOW_UP, followReplies: followReplies.map(p => p.text), reports: report,
    checks: Object.fromEntries(checks), pass: checks.every(([, ok]) => ok !== false),
  };
  console.log(`hand-over, ${handOver.length} chars, ends:\n${handOver.slice(-700)}\n`);
  console.log(`follow-up after ${idleMinutes} min idle; first call usage ${JSON.stringify(firstCall?.usage ?? null)}`);
  for (const text of line.followReplies) console.log(`reply:\n${text}\n`);
  for (const [name, ok] of checks) console.log(`${ok === null ? "n/a " : ok ? "pass" : "FAIL"} ${name}`);
  console.log(line.pass ? "PASS" : "FAIL");
} catch (error) {
  line = { at: new Date().toISOString(), agent: agent.id, room, error: String(error?.stack ?? error), pass: false };
  console.error(error);
} finally {
  if (values.out) appendFileSync(values.out, `${JSON.stringify(line)}\n`);
  if (!values.keep) {
    // Stopgap for the pi-host freeze of 12-01 (p494), to be removed once its fix is installed: no archive lands on a job under 60 s old.
    await waitForJobs(server, [agent.id]);
    const thread = (await record().catch(() => undefined))?.thread;
    if (thread) await call("PATCH", `/api/c/${thread}`, { archived: true }).catch(e => console.error(`archive agent: ${e}`));
    await call("PATCH", `/api/rooms/${room}`, { archived: true }).catch(e => console.error(`archive room: ${e}`));
  }
}
process.exit(line?.pass ? 0 : 1);
