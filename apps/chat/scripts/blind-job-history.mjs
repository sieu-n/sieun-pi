#!/usr/bin/env node
/**
 * The blind check for a job that reads the past of a room with a tool (owner c260, #1128-api-portal-v2-dev p67: "HAVE A CLEAR DEFININTION
 * OF WHICH SKILLS, WHICH TOOL CALLS (like history read) should be read for each query, and check whether that actually happens."). Until
 * 11-30 a pi-host job had no search_messages, search_history or read_post, so it read chat.sqlite with file reads; pi-host's
 * `thread-reads.ts` gives every job the three.
 *
 * The run makes a fresh test agent in a scratch folder and a test channel the agent is not in, posts three owner posts there that say
 * when the nightly export moved and why, then asks the agent in its DM to start a job that finds out when and why. Nothing tells the
 * agent or its job how to look.
 *
 *   node apps/chat/scripts/blind-job-history.mjs --cwd <empty scratch folder> [--out <file.jsonl>] [--server http://127.0.0.1:5184] [--keep]
 *
 * Checks, per run:
 * 1. The work thread started a job.
 * 2. A job called search_messages, search_history or read_post before its report (its first `agent_message.send` to its parent).
 * 3. The agent's answer in the DM holds the new time and the cause.
 * The line in --out also holds each job's brief, its calls in order, and the calls that read the room another way (chat.sqlite or the
 * chat server's HTTP API), which is how a job on a release from before `thread-reads.ts` reads it.
 *
 * A search with no `in` leaves test rooms out (apps/chat/server/search.ts `listedRooms`), so the ask names the channel.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readlinkSync, rmdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";

const { values } = parseArgs({ options: { cwd: { type: "string" }, out: { type: "string" }, server: { type: "string" }, keep: { type: "boolean" } } });
const server = values.server ?? "http://127.0.0.1:5184";
if (!values.cwd) throw new Error("pass --cwd <empty scratch folder>");
const cwd = values.cwd;
mkdirSync(cwd, { recursive: true });
if (readdirSync(cwd).length) throw new Error(`${cwd} is not empty; give each run its own folder`);
/** How long the agent gets: blind-threads.mjs waits 40 min for a measuring ask, since a turn can wait in line for a model account. */
const WAIT_MS = 40 * 60_000;
const POLL_MS = 3_000;
/** How long the DM must stay unchanged after the agent's answer before the run reads it; a last edit follows a post by seconds. */
const QUIET_MS = 90_000;
/**
 * The gap between two archives, of this run or of another run beside it: on 11-30, 39 archives within 3 s made pi-host run 39
 * `systemctl --user show` calls at once, and the systemd user manager started no unit on us-metal02 for 118 s.
 */
const ARCHIVE_GAP_MS = 2_500;
const HISTORY_TOOLS = ["search_messages", "search_history", "read_post"];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One API call; while a release restarts the chat server the call is retried for up to 5 min. */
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

/** One archive at a time across the runs on this box, each followed by the gap. */
async function archive(path) {
  const lock = join(tmpdir(), "blind-job-history-archive.lock");
  for (;;) {
    try { mkdirSync(lock); break; } catch { await sleep(500); }
  }
  try {
    await call("PATCH", path, { archived: true }).catch(e => console.error(`archive ${path}: ${e}`));
    await sleep(ARCHIVE_GAP_MS);
  } finally { rmdirSync(lock); }
}

const piHost = () => { try { return readlinkSync(join(homedir(), ".local/share/pi-host/current")); } catch { return null; } };
const piHostAtStart = piHost();
const stamp = `${new Date().toISOString().slice(5, 19).replace(/[-T:]/g, "")}${Math.random().toString(36).slice(2, 4)}`;
const channelName = `ops-export-${stamp.slice(-6)}`;
/** The planted past: the cause, the change with its new time, and the result. */
const FACTS = [
  "the nightly export keeps colliding with the db backup at 02:00. two exports came out half empty this week",
  "moving the nightly export to 04:30 KST from tonight. the backup is done by 03:40, so that leaves room",
  "export ran clean at 04:30 this morning, full row count. keeping it there",
];
const ASK = `start a job to find out when we moved the nightly export time and why. we talked about it in #${channelName}. want the answer here`;

const agent = await call("POST", "/api/agents", { name: `blind history ${stamp}`, test: true, cwd });
const dm = agent.room;
const channel = (await call("POST", "/api/rooms", { kind: "channel", name: channelName, agenda: "", members: [], test: true })).id;
console.log(`agent ${agent.id} dm ${dm} channel ${channel} (#${channelName}) cwd ${cwd}`);
for (const [index, text] of FACTS.entries()) {
  await call("POST", `/api/c/${channel}/send`, { text, requestId: `blind-job-history-${stamp}-fact-${index}` });
  await sleep(1_500);
}

const record = async () => (await call("GET", "/api/agents?test=1")).find(a => a.id === agent.id);
async function dmPosts() {
  const top = (await call("GET", `/api/c/${dm}/items?limit=200`)).items.filter(i => i.kind === "message");
  const out = [...top];
  for (const root of top) if (root.thread) out.push(...(await call("GET", `/api/c/${dm}/replies/${root.id}`)).items);
  return out.sort((a, b) => a.seq - b.seq);
}
const isAgent = post => post.author?.id === agent.id;

/**
 * The jobs of a thread, read from its file without writing: each child conversation with its brief, its tool calls in order, and where
 * its first report to its parent sits among them.
 */
function jobsOf(thread) {
  const file = join(homedir(), ".prime/agent/pi-host/durable/threads", `${thread}.sqlite`);
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const jobs = new Map();
    for (const row of db.prepare("select conversation_id as conversation, record from entries where conversation_id != 1 order by id").all()) {
      const job = jobs.get(row.conversation) ?? { conversation: row.conversation, brief: "", offered: [], calls: [] };
      jobs.set(row.conversation, job);
      for (const message of JSON.parse(row.record).model ?? []) {
        if (message.role === "system") for (const tool of message.toolsAdded ?? []) job.offered.push(tool.name);
        if (message.role === "user" && !job.brief) job.brief = (typeof message.content === "string" ? message.content : (message.content ?? []).map(part => part.text ?? "").join("\n"));
        if (message.role !== "assistant") continue;
        for (const part of message.content ?? []) if (part.type === "toolCall") job.calls.push({ name: part.name, args: JSON.stringify(part.arguments ?? {}) });
      }
    }
    return [...jobs.values()].filter(job => job.calls.length || job.brief).map(job => {
      const reportAt = job.calls.findIndex(c => c.name === "ipython" && /agent_message\.send\(/.test(c.args) && /parent/.test(c.args));
      const before = reportAt < 0 ? job.calls : job.calls.slice(0, reportAt);
      return {
        conversation: job.conversation, offered: job.offered, brief: job.brief, reported: reportAt >= 0,
        historyCalls: before.filter(c => HISTORY_TOOLS.includes(c.name)).map(c => ({ name: c.name, args: c.args.slice(0, 300) })),
        otherReads: before.filter(c => !HISTORY_TOOLS.includes(c.name) && /chat\.sqlite|\/api\/search|\/api\/c\/|\/api\/rooms|pi-host\/durable\/threads/.test(c.args)).map(c => ({ name: c.name, args: c.args.slice(0, 300) })),
        calls: job.calls.map(c => `${c.name} ${c.args.slice(0, 160)}`),
      };
    });
  } finally { db.close(); }
}

const started = Date.now();
let line;
try {
  const ask = (await call("POST", `/api/c/${dm}/send`, { text: ASK, requestId: `blind-job-history-${stamp}` })).item;
  const until = Date.now() + WAIT_MS;
  let latest = [];
  let seen = "";
  let changedAt = Date.now();
  for (;;) {
    latest = await dmPosts();
    const now = JSON.stringify(latest.map(p => [p.id, p.text]));
    if (now !== seen) { seen = now; changedAt = Date.now(); }
    const posts = latest.filter(isAgent);
    const answer = posts.some(p => /04:30|4:30/.test(p.text));
    const me = posts.length ? await record() : undefined;
    const idle = me?.status === "idle" && (me.comm ?? []).every(comm => comm.status === "idle");
    if ((Date.now() - changedAt > QUIET_MS && (answer || idle)) || Date.now() > until) break;
    await sleep(POLL_MS);
  }
  const posts = latest.filter(isAgent);
  const me = await record();
  const jobs = me?.thread ? jobsOf(me.thread) : [];
  const said = posts.map(p => p.text).join("\n");
  const checks = [
    ["the work thread started a job", jobs.length > 0],
    ["a job called search_messages, search_history or read_post before its report", jobs.some(job => job.historyCalls.length > 0)],
    ["the answer holds the new time and the cause", /0?4:30/.test(said) && /backup/i.test(said)],
  ];
  line = {
    at: new Date().toISOString(), piHost: { start: piHostAtStart, end: piHost() }, agent: agent.id, dm, channel, cwd, seconds: Math.round((Date.now() - started) / 1000),
    thread: `${server}/#/c/${dm}?thread=${ask.id}`, workThread: me?.thread ?? null, jobs,
    posts: latest.map(p => ({ id: p.id, author: isAgent(p) ? "agent" : "owner", text: p.text })),
    checks: Object.fromEntries(checks), pass: checks.every(([, ok]) => ok),
  };
  for (const p of line.posts) console.log(`  ${p.id} ${p.author}: ${p.text.slice(0, 300).replace(/\n/g, " / ")}`);
  for (const job of jobs) {
    console.log(`job ${job.conversation}: offered ${job.offered.join(", ")}; ${job.calls.length} calls, reported ${job.reported}; history tools before the report: ` +
      `${job.historyCalls.map(c => c.name).join(", ") || "none"}; other reads of the room: ${job.otherReads.length}`);
  }
  for (const [name, ok] of checks) console.log(`${ok ? "pass" : "FAIL"} ${name}`);
  console.log(line.pass ? "PASS" : "FAIL");
} catch (error) {
  line = { at: new Date().toISOString(), piHost: { start: piHostAtStart, end: piHost() }, agent: agent.id, dm, channel, error: String(error?.stack ?? error), pass: false };
  console.error(error);
} finally {
  if (values.out) appendFileSync(values.out, `${JSON.stringify(line)}\n`);
  if (!values.keep) {
    const left = await record().catch(() => undefined);
    if (left?.thread && !left.archived) await archive(`/api/c/${left.thread}`);
    await archive(`/api/rooms/${channel}`);
  }
}
process.exit(line?.pass ? 0 : 1);
