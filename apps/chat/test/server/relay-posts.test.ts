/**
 * The duty helper `scripts/duties/relay-posts.ts` on a data dir of its own: it counts the agent posts of the window that relay the agent's
 * own work, in real rooms only, and prints them as flagged rows; a test room, a test agent's post, an archived room, an owner post, a result
 * and a post outside the window count as nothing. A progress post that answers the owner's question in its reply thread counts as nothing too,
 * and a hand-over post always counts.
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { accountWait, firstModelAnswer, firstReplyLight, NO_ACCOUNT_ERRORS, relayPosts, silentPosts, SLOT_HANDLE_ID, UNHEARD_WINDOW_MS, unheardPosts } from "../../scripts/duties/relay-posts.ts";
import { CARD_LIGHTS } from "../../web/src/lib/api/shared/duty.ts";

const dir = mkdtempSync(join(tmpdir(), "apps-chat-relay-posts-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const NOW = Date.UTC(2026, 10, 3, 3, 0);
const HOUR = 3600_000;

const member = (agent: string) => ({ agent, wakeOn: "all", addedAt: NOW - 100 * HOUR });
const room = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "channel", name: id, purpose: "", createdAt: NOW - 100 * HOUR, archived: false, members: [member("ag_vent")], ...extra });
const post = (roomId: string, seq: number, author: string, text: string, at: number, threadRoot?: string) =>
  `${JSON.stringify({ t: "post", post: { room: roomId, id: `p${seq}`, seq, author, text, images: [], mentions: [], at, hops: 1, requestId: `r${seq}`, deliveries: [], ...(threadRoot ? { threadRoot } : {}) } })}\n`;

mkdirSync(join(dir, "rooms"));
writeFileSync(join(dir, "agents.json"), JSON.stringify({ v: 1, aliases: {}, agents: [
  { id: "ag_vent", slug: "vent", name: "vent", room: "dm_vent", workThread: "w-vent", host: "us-metal02", home: "/tmp", createdAt: 0, archived: false },
  { id: "ag_walk", slug: "walk", name: "walk", room: "dm_walk", workThread: "w-walk", host: "us-metal02", home: "/tmp", createdAt: 0, archived: false, test: true },
] }));
writeFileSync(join(dir, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [
  room("ch_real"), room("ch_ask"), room("ch_walk", { test: true }), room("ch_old", { archived: true }),
  { id: "dm_vent", kind: "dm", agent: "ag_vent", createdAt: 0, archived: false },
  { id: "dm_walk", kind: "dm", agent: "ag_walk", createdAt: 0, archived: false },
] }));
const RELAY = "The vent thread is now listing every panel, including Vent, admin, Grafana and the rest, with its data, backend and a tested login, on one wiki page.";
writeFileSync(join(dir, "rooms", "ch_real.jsonl"), [
  post("ch_real", 1, "owner", "@vent list every panel, and I'll post the link once it's done", NOW - 2 * HOUR),
  post("ch_real", 2, "ag_vent", RELAY, NOW - 2 * HOUR + 30_000),
  post("ch_real", 3, "ag_vent", "Every panel is on one page now, with its data, backend and a tested login.", NOW - HOUR),
  post("ch_real", 4, "ag_vent", "I'll post the wiki link here once the list is done.", NOW - 30 * HOUR),
  post("ch_real", 5, "ag_walk", RELAY, NOW - HOUR),
].join(""));
// From 11-03: ch_14ad7a70 p39 and p40 (an answer) and ch_4dd433c3 p15 and p17 (a relay).
const ANSWER = "Yes, the search job (p56) is timing Meilisearch against our fixed SQLite search on the real data now.";
const CATCH = "The catch is Chrome shares one Instagram login, so your open Instagram tabs would flip accounts for those seconds. A job is testing whether that can be avoided.";
writeFileSync(join(dir, "rooms", "ch_ask.jsonl"), [
  post("ch_ask", 1, "owner", "@vent search plan", NOW - 5 * HOUR),
  post("ch_ask", 2, "owner", "are you working on Meilisearch then?", NOW - 5 * HOUR + 1_000, "p1"),
  post("ch_ask", 3, "ag_vent", ANSWER, NOW - 5 * HOUR + 2_000, "p1"),
  post("ch_ask", 4, "owner", "proxy가 아니라 근데 Client browser에서", NOW - 5 * HOUR + 3_000),
  post("ch_ask", 5, "ag_vent", CATCH, NOW - 5 * HOUR + 4_000),
  post("ch_ask", 6, "ag_vent", ANSWER, NOW - 5 * HOUR + 5_000, "p9"),
  post("ch_ask", 7, "ag_vent", "I'll post the wiki link here once the list is done.", NOW - 5 * HOUR + 6_000, "p1"),
].join(""));
writeFileSync(join(dir, "rooms", "dm_vent.jsonl"), post("dm_vent", 1, "ag_vent", "I passed that to the job vent integration health.", NOW - 3 * HOUR));
writeFileSync(join(dir, "rooms", "ch_walk.jsonl"), post("ch_walk", 1, "ag_vent", RELAY, NOW - HOUR));
writeFileSync(join(dir, "rooms", "ch_old.jsonl"), post("ch_old", 1, "ag_vent", RELAY, NOW - HOUR));
writeFileSync(join(dir, "rooms", "dm_walk.jsonl"), post("dm_walk", 1, "ag_walk", RELAY, NOW - HOUR));

test("relay posts count only an agent's relay lines of the window in real rooms", () => {
  const { findings, agentPosts } = relayPosts(dir, NOW, 24 * HOUR);
  assert.deepEqual(findings.map(f => [f.room, f.post, f.kind]), [
    ["ch_ask", "p5", "progress"], ["ch_ask", "p6", "progress"], ["ch_ask", "p7", "handoff"], ["dm_vent", "p1", "handoff"], ["ch_real", "p2", "progress"],
  ]);
  assert.equal(agentPosts, 7, "the result and the answer count as agent posts, the walk's and the old ones do not");
});

test("the helper writes n, the count, its lights and one flagged row per relay post to OUTPUT_FILE", () => {
  const out = join(dir, "out.json");
  execFileSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../../scripts/duties/relay-posts.ts"), "--data-dir", dir, "--hours", "1000000"], {
    env: { ...process.env, OUTPUT_FILE: out },
  });
  const output = JSON.parse(readFileSync(out, "utf8")) as { n: Record<string, number>; metrics: Record<string, number>; lights: { label: string; value: unknown; color: string }[]; flagged: { kind: string; sig: string; excerpt: string }[] };
  assert.equal(output.metrics.relay_posts_24h, 6);
  assert.deepEqual(output.lights.slice(0, 2).map(one => [one.label, one.value, one.color]), [["relay posts in his rooms, 24 h", 6, "red"], ["his posts that got no first reply", "not measured", "amber"]]);
  assert.ok(output.lights.length <= CARD_LIGHTS, `a duty card draws ${CARD_LIGHTS} lights (c133) and the helper prints ${output.lights.length}: fold one into another in relay-posts.ts`);
  assert.equal(output.n.agent_posts_24h, 8, "its n is the agent posts read: the 7 of the last day and the one 30 h old");
  assert.deepEqual(output.flagged.filter(f => f.kind.startsWith("relay_")).map(f => [f.kind, f.sig]), [
    ["relay_handoff", "ch_real:p4"], ["relay_progress", "ch_ask:p5"], ["relay_progress", "ch_ask:p6"], ["relay_handoff", "ch_ask:p7"],
    ["relay_handoff", "dm_vent:p1"], ["relay_progress", "ch_real:p2"],
  ]);
  assert.match(output.flagged[5]!.excerpt, /^ch_real p2 by ag_vent, "The vent thread is now listing": /);
});

/**
 * First replies (c224): on 11-28 his #sw-factory-build p250 had only 👀 for 14 min although the comm thread's model answered 23 s after it,
 * while his p249 waited 3 min 39 s for a model account and got its reply 70 s after that.
 */
const quiet = mkdtempSync(join(tmpdir(), "apps-chat-first-reply-"));
after(() => rmSync(quiet, { recursive: true, force: true }));
const MIN = 60_000;
const said = (roomId: string, seq: number, author: string, at: number, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ t: "post", post: { room: roomId, id: `p${seq}`, seq, author, text: `post ${seq}`, images: [], mentions: [], at, hops: author === "owner" ? 0 : 1, requestId: `q${seq}`,
    deliveries: author === "owner" ? [{ target: "ag_vent", state: "delivered", attempts: 1, at, requestId: `d:${roomId}:p${seq}:ag_vent`, submission: seq, thread: "c-vent" }] : [], ...extra } })}\n`;
mkdirSync(join(quiet, "rooms"));
writeFileSync(join(quiet, "agents.json"), readFileSync(join(dir, "agents.json")));
writeFileSync(join(quiet, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [
  room("ch_quiet"), room("ch_walk", { test: true }),
  { id: "dm_vent", kind: "dm", agent: "ag_vent", createdAt: 0, archived: false },
] }));
writeFileSync(join(quiet, "rooms", "ch_quiet.jsonl"), [
  said("ch_quiet", 1, "owner", NOW - 10 * HOUR),
  said("ch_quiet", 2, "ag_vent", NOW - 10 * HOUR + 40_000, { threadRoot: "p1", answers: "p1", editedAt: NOW - 5 * HOUR + 50_000 }),
  // Only 👀 for 14 min: the model answered after 23 s and the first post came with the result.
  said("ch_quiet", 3, "owner", NOW - 9 * HOUR, { reactions: [{ emoji: "👀", by: "ag_vent", at: NOW - 9 * HOUR + 28_000 }] }),
  said("ch_quiet", 4, "ag_vent", NOW - 9 * HOUR + 14 * MIN, { threadRoot: "p3", answers: "p3" }),
  // The model's first answer came after 3 min 39 s, and the reply 70 s after that.
  said("ch_quiet", 5, "owner", NOW - 8 * HOUR),
  said("ch_quiet", 6, "ag_vent", NOW - 8 * HOUR + 289_000, { threadRoot: "p5", answers: "p5" }),
  // A thanks that 👍 answers, and a post no agent got.
  said("ch_quiet", 7, "owner", NOW - 7 * HOUR, { reactions: [{ emoji: "👍", by: "ag_vent", at: NOW - 7 * HOUR + 9_000 }] }),
  said("ch_quiet", 8, "owner", NOW - 6 * HOUR, { deliveries: [] }),
  // A follow-up in p1's thread that the agent answered by an edit of its reply, 50 s later.
  said("ch_quiet", 9, "owner", NOW - 5 * HOUR, { threadRoot: "p1" }),
  // No model answer yet, 20 min on: it waits for an account.
  said("ch_quiet", 10, "owner", NOW - 20 * MIN),
  // No thread file on this box and no post: the clock starts at his post.
  said("ch_quiet", 11, "owner", NOW - 10 * MIN, { deliveries: [{ target: "ag_vent", state: "delivered", attempts: 1, at: NOW - 10 * MIN, requestId: "d:ch_quiet:p11:ag_vent", submission: 11, thread: "c-away" }] }),
  // Two minutes old: its 3 min are not over.
  said("ch_quiet", 12, "owner", NOW - 2 * MIN),
  // Outside the window.
  said("ch_quiet", 13, "owner", NOW - 30 * HOUR),
].join(""));
writeFileSync(join(quiet, "rooms", "dm_vent.jsonl"), [
  said("dm_vent", 1, "owner", NOW - 4 * HOUR, { delivery: { target: "ag_vent", state: "delivered", attempts: 1, at: NOW - 4 * HOUR, requestId: "d:p1:ag_vent", submission: 101, thread: "c-vent" }, deliveries: undefined }),
  said("dm_vent", 2, "ag_vent", NOW - 4 * HOUR + 6 * MIN),
].join(""));
writeFileSync(join(quiet, "rooms", "ch_walk.jsonl"), said("ch_walk", 1, "owner", NOW - HOUR));
/** Submission n of thread c-vent got its first model answer this long after its post; 10 has none yet, and c-away is on another box. */
const MODEL_AFTER: Record<number, number> = { 1: 2_000, 3: 23_000, 5: 219_000, 7: 1_000, 9: 1_000, 12: 1_000, 101: 3_000 };
const POSTED: Record<number, number> = { 1: NOW - 10 * HOUR, 3: NOW - 9 * HOUR, 5: NOW - 8 * HOUR, 7: NOW - 7 * HOUR, 9: NOW - 5 * HOUR, 12: NOW - 2 * MIN, 101: NOW - 4 * HOUR };
const modelAt = (thread: string, submission: number) => (thread !== "c-vent" ? undefined : MODEL_AFTER[submission] === undefined ? "none" as const : POSTED[submission]! + MODEL_AFTER[submission]!);

test("an owner post is silent when the agent's model answered and no post came within 3 min, and waited when only the model was late (owner, ch_30b50688/p4, c224)", () => {
  const { findings, ownerPosts } = silentPosts(quiet, NOW, 24 * HOUR, modelAt);
  assert.deepEqual(findings.map(f => [f.room, f.post, f.kind]), [
    ["ch_quiet", "p3", "silent"], ["ch_quiet", "p5", "waited"], ["dm_vent", "p1", "silent"], ["ch_quiet", "p10", "waited"], ["ch_quiet", "p11", "silent"],
  ]);
  assert.equal(findings[0]!.replyMs, 14 * MIN);
  assert.equal(findings[0]!.modelMs, 23_000);
  assert.equal(findings[3]!.replyMs, undefined, "no agent post yet");
  assert.equal(ownerPosts, 7, "p1, p3, p5, p9, p10 and p11 of the channel and the DM's p1: the thanks, the post no agent got, the fresh one and the old one need no reply yet");
  assert.deepEqual(silentPosts(quiet, NOW, 24 * HOUR).findings.map(f => [f.post, f.kind]), [["p3", "silent"], ["p5", "silent"], ["p1", "silent"], ["p10", "silent"], ["p11", "silent"]],
    "with no thread file to read, the clock starts at his post");
});

test("the first model answer after a delivery's input is read from the thread file, a failed answer is none, and a missing file is unknown", () => {
  const file = join(quiet, "c-vent.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL); CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)");
  const entry = db.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, 1, ?)");
  const model = (kind: string, role: string, timestamp: number, stopReason?: string) => JSON.stringify({ kind, model: [{ role, timestamp, ...(stopReason ? { stopReason } : {}) }] });
  entry.run(10, model("pi.assistant", "assistant", 1_000, "stop"));
  entry.run(11, model("pi.user", "user", 2_000));
  entry.run(12, model("pi.assistant", "assistant", 3_000, "error"));
  entry.run(13, model("pi.assistant", "assistant", 221_000, "toolUse"));
  entry.run(14, model("pi.user", "user", 230_000));
  const submission = db.prepare("INSERT INTO submissions (id, conversation_id, record) VALUES (?, 1, ?)");
  submission.run(1, JSON.stringify({ entry: 11 }));
  submission.run(2, JSON.stringify({ entry: 14 }));
  submission.run(3, JSON.stringify({ status: "queued" }));
  db.close();
  assert.equal(firstModelAnswer(file, 1), 221_000, "the refused call at 3 s is no answer");
  assert.equal(firstModelAnswer(file, 2), "none");
  assert.equal(firstModelAnswer(file, 3), "none", "a queued input has no entry yet");
  assert.equal(firstModelAnswer(file, 4), undefined);
  assert.equal(firstModelAnswer(join(quiet, "c-away.sqlite"), 1), undefined);
});

test("the helper counts the silent posts as no_first_reply_3min_24h, flags each, and flags no post whose model answered late", () => {
  const threads = join(quiet, "threads");
  mkdirSync(threads);
  const db = new DatabaseSync(join(threads, "c-vent.sqlite"));
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL); CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)");
  db.prepare("INSERT INTO submissions (id, conversation_id, record) VALUES (3, 1, ?)").run(JSON.stringify({ entry: 30 }));
  db.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (31, 1, ?)").run(JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", timestamp: NOW - 9 * HOUR + 23_000, stopReason: "toolUse" }] }));
  db.prepare("INSERT INTO submissions (id, conversation_id, record) VALUES (5, 1, ?)").run(JSON.stringify({ entry: 50 }));
  db.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (51, 1, ?)").run(JSON.stringify({ kind: "pi.assistant", model: [{ role: "assistant", timestamp: NOW - 8 * HOUR + 219_000, stopReason: "stop" }] }));
  db.close();
  const out = join(quiet, "out.json");
  execFileSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../../scripts/duties/relay-posts.ts"), "--data-dir", quiet, "--threads-dir", threads, "--hours", "1000000"], { env: { ...process.env, OUTPUT_FILE: out } });
  const output = JSON.parse(readFileSync(out, "utf8")) as { metrics: Record<string, number>; lights: { label: string; value: unknown; color: string }[]; flagged: { kind: string; sig: string; excerpt: string }[] };
  const mine = output.flagged.filter(f => f.kind === "no_first_reply");
  assert.ok(mine.some(f => f.sig === "ch_quiet:p3:reply" && /first agent post 14\.0 min after his post, the agent's first model answer 0\.4 min after it/.test(f.excerpt)), JSON.stringify(mine));
  assert.ok(!mine.some(f => f.sig === "ch_quiet:p5:reply"), "a post that waited for the model is no finding");
  assert.equal(output.metrics.no_first_reply_3min_24h, mine.length);
  assert.ok(output.metrics.owner_posts_24h! >= mine.length);
  assert.deepEqual([output.lights[1]!.label, output.lights[1]!.value, output.lights[1]!.color],
    ["his posts that got no first reply", `${mine.length}: ${mine.length} silent, account waits not measured, no agent heard not measured`, "red"],
    "a thread file with no tasks to read gives no account wait, and the posts are older than the 14 days of the no-agent count");
});

/**
 * Waits for a model account: on 11-30 his #1128-api-portal-v2-dev p151 got its first model answer after 52 min, all but 3 s of them a sleep
 * of API portal's comm thread on pi-pool's account slot, and his p152 to p163 queued behind that sleep.
 */
const waits = mkdtempSync(join(tmpdir(), "apps-chat-account-wait-"));
after(() => rmSync(waits, { recursive: true, force: true }));
const SLOT_OPEN = "pi-pool: the account slot is open; the service is temporarily unavailable until the retry sends the request";
const TURN_OPEN = "pi-pool: the working slot is open; the service is temporarily unavailable until the retry sends the request";
const NO_TOKEN = "pi-pool: the token hook gave no token (lock_wait_timeout); the service is temporarily unavailable and the retry runs the hook again.";
const START = NOW - 3 * HOUR;
mkdirSync(join(waits, "threads"));
const WAIT_THREAD = join(waits, "threads", "c-wait.sqlite");
{
  const db = new DatabaseSync(WAIT_THREAD);
  db.exec(["entries", "submissions", "tasks"].map(table => `CREATE TABLE ${table} (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)`).join("; "));
  const put = (table: string, id: number, record: unknown) => db.prepare(`INSERT INTO ${table} (id, conversation_id, record) VALUES (?, 1, ?)`).run(id, JSON.stringify(record));
  /** One turn as pi-host records it: the input entry, its submission, one generation task, the error entries of that task and its answer. */
  const turn = (id: number, at: number, errors: [afterMs: number, message: string][], answerAfterMs?: number, open?: Record<string, unknown>) => {
    put("entries", id, { kind: "pi.user", model: [{ role: "user", timestamp: at }] });
    put("submissions", id + 1, { type: "input", status: answerAfterMs === undefined ? "placed" : "done", entry: id });
    put("tasks", id + 2, { kind: "pi.generation", startedAt: at + 1_000, ...(answerAfterMs === undefined ? {} : { endedAt: at + answerAfterMs + 2_000 }), state: open ?? { status: "terminal" } });
    errors.forEach(([afterMs, message], index) => put("entries", id + 3 + index, { kind: "pi.assistant", byTaskId: id + 2, model: [{ role: "assistant", timestamp: at + afterMs, stopReason: "error", errorMessage: message }] }));
    if (answerAfterMs !== undefined) put("entries", id + 3 + errors.length, { kind: "pi.assistant", byTaskId: id + 2, model: [{ role: "assistant", timestamp: at + answerAfterMs, stopReason: "toolUse" }] });
  };
  // Slept 20 min on the account slot, then answered.
  turn(10, START, [[1_000 + 20 * MIN, SLOT_OPEN]], 20 * MIN + 3_000);
  // Answered in 30 s.
  turn(20, START + 30 * MIN, [], 30_000);
  // Waited 5 min for a working slot of the box's turn queue, which is no account wait.
  turn(30, START + 40 * MIN, [[1_000 + 5 * MIN, TURN_OPEN]], 5 * MIN + 3_000);
  // The token hook gave no token 14 min into the sleep, and the slot opened 4 min later.
  turn(40, START + 60 * MIN, [[1_000 + 14 * MIN, NO_TOKEN], [1_000 + 18 * MIN, SLOT_OPEN]], 18 * MIN + 3_000);
  // Still asleep on the account slot, and a second post queued behind it 10 min ago.
  turn(50, NOW - 25 * MIN, [], undefined, { status: "sleeping", checkpoint: { phase: "poll", handle: { id: SLOT_HANDLE_ID, data: { message: "waiting for an account slot" } } } });
  put("submissions", 61, { type: "input", status: "queued" });
  db.close();
}

test("a delivery's account wait is the time its conversation slept on pi-pool's account slot between his post and the first model answer", () => {
  assert.deepEqual(accountWait(WAIT_THREAD, 11, START, NOW), { ms: 20 * MIN, waiting: false });
  assert.deepEqual(accountWait(WAIT_THREAD, 21, START + 30 * MIN, NOW), { ms: 0, waiting: false }, "the turn that answered in 30 s, and the sleep that ended before his post");
  assert.deepEqual(accountWait(WAIT_THREAD, 31, START + 40 * MIN, NOW), { ms: 0, waiting: false }, "a wait for a working slot");
  assert.deepEqual(accountWait(WAIT_THREAD, 41, START + 60 * MIN, NOW), { ms: 18 * MIN, waiting: false }, "a token hook failure inside the sleep is the same wait");
  assert.deepEqual(accountWait(WAIT_THREAD, 51, NOW - 25 * MIN, NOW), { ms: 25 * MIN - 1_000, waiting: true });
  assert.deepEqual(accountWait(WAIT_THREAD, 61, NOW - 10 * MIN, NOW), { ms: 10 * MIN, waiting: true }, "a post queued behind a sleeping turn waits with it");
  assert.equal(accountWait(WAIT_THREAD, 99, START, NOW), undefined);
  assert.equal(accountWait(join(waits, "threads", "c-away.sqlite"), 11, START, NOW), undefined);
});

test("the helper counts his posts that waited over a minute for a model account, names the longest in one item, and counts none of a test room", () => {
  mkdirSync(join(waits, "rooms"));
  writeFileSync(join(waits, "agents.json"), readFileSync(join(dir, "agents.json")));
  writeFileSync(join(waits, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [room("ch_wait"), room("ch_walk", { test: true })] }));
  const sent = (roomId: string, seq: number, at: number, submission: number) =>
    said(roomId, seq, "owner", at, { deliveries: [{ target: "ag_vent", state: "delivered", attempts: 1, at, requestId: `d:${roomId}:p${seq}:ag_vent`, submission, thread: "c-wait" }] });
  writeFileSync(join(waits, "rooms", "ch_wait.jsonl"), sent("ch_wait", 1, START, 11) + sent("ch_wait", 2, START + 30 * MIN, 21));
  writeFileSync(join(waits, "rooms", "ch_walk.jsonl"), sent("ch_walk", 1, START, 11));
  const out = join(waits, "out.json");
  execFileSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../../scripts/duties/relay-posts.ts"), "--data-dir", waits, "--threads-dir", join(waits, "threads"), "--now", new Date(NOW).toISOString()],
    { env: { ...process.env, OUTPUT_FILE: out } });
  const output = JSON.parse(readFileSync(out, "utf8")) as { n: Record<string, number>; metrics: Record<string, number>; lights: { label: string; value: unknown; target: string; color: string }[]; flagged: { kind: string; room?: string; post?: string; excerpt: string }[] };
  assert.equal(output.metrics.waited_for_account_1min_24h, 1, "the 20 min wait counts, the turn that answered in 30 s and the test room's post do not");
  assert.equal(output.n.waited_for_account_1min_24h, 2);
  // No agent posted in the room, so both posts are silent too, and the one that waited counts once.
  assert.deepEqual(output.lights[1], { label: "his posts that got no first reply", value: "2: 2 silent, 1 waited for an account (longest 20.0 min), 0 no agent heard in 14 days", target: "at most 0", color: "red" });
  assert.equal(output.metrics.no_agent_heard_14d, 0, "both posts of the real room reached vent");
  assert.equal(output.lights.length, CARD_LIGHTS);
  const items = output.flagged.filter(f => f.kind === "account_wait");
  assert.deepEqual(items.map(f => [f.room, f.post]), [["ch_wait", "p1"]]);
  assert.match(items[0]!.excerpt, /^1 of his 2 posts waited over a minute for a model account\. The longest is #ch_wait p1 to vent, 20\.0 min: post 1\. .*tell devops guy/);
  assert.equal(output.metrics.waited_for_model_24h, undefined);
});

/**
 * Posts no agent heard: on 11-30 #ops-playground had no agent member, and his p13, a root post that named nobody, and p14 under it sat 14
 * hours, while his posts in p1's thread had reached devops guy, which p1 named.
 */
const heard = mkdtempSync(join(tmpdir(), "apps-chat-no-agent-heard-"));
after(() => rmSync(heard, { recursive: true, force: true }));
const DAY = 24 * HOUR;
mkdirSync(join(heard, "rooms"));
writeFileSync(join(heard, "agents.json"), readFileSync(join(dir, "agents.json")));
writeFileSync(join(heard, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [
  room("ch_empty", { members: [] }), room("ch_named"), room("ch_stale", { members: [] }), room("ch_walk", { test: true, members: [] }), room("ch_old", { archived: true, members: [] }),
  { id: "so_done", kind: "solo", name: "done", agenda: "done", createdAt: NOW - 100 * HOUR, archived: false, closedAt: NOW - HOUR, members: [member("ag_vent")] },
  { id: "dm_vent", kind: "dm", agent: "ag_vent", createdAt: 0, archived: false },
] }));
const none = { deliveries: [] };
writeFileSync(join(heard, "rooms", "ch_empty.jsonl"), [
  // p1 named vent, which answered, and his reply in that thread reached it.
  said("ch_empty", 1, "owner", NOW - 30 * HOUR),
  said("ch_empty", 2, "ag_vent", NOW - 30 * HOUR + MIN, { threadRoot: "p1", answers: "p1" }),
  said("ch_empty", 3, "owner", NOW - 29 * HOUR, { threadRoot: "p1" }),
  // A new root post that named nobody, and his reply under it.
  said("ch_empty", 4, "owner", NOW - 14 * HOUR, none),
  said("ch_empty", 5, "owner", NOW - 14 * HOUR + MIN, { ...none, threadRoot: "p4" }),
].join(""));
writeFileSync(join(heard, "rooms", "ch_named.jsonl"), [
  // His reply named an agent, which carries the thread so far.
  said("ch_named", 1, "owner", NOW - 3 * HOUR, none),
  said("ch_named", 2, "owner", NOW - 3 * HOUR + MIN, { threadRoot: "p1" }),
  // An agent answered in its thread.
  said("ch_named", 3, "owner", NOW - 2 * HOUR, { ...none, threadRoot: "p1" }),
  said("ch_named", 4, "ag_vent", NOW - 2 * HOUR + MIN, { threadRoot: "p1" }),
  // A deleted post and a job's test send are not his to be heard.
  said("ch_named", 5, "owner", NOW - HOUR, { ...none, threadRoot: "p1", deletedAt: NOW - HOUR + MIN }),
  said("ch_named", 6, "owner", NOW - HOUR, { ...none, threadRoot: "p1", testSend: { by: "job", reason: "walk", at: NOW - HOUR } }),
].join(""));
writeFileSync(join(heard, "rooms", "ch_stale.jsonl"), said("ch_stale", 1, "owner", NOW - 15 * DAY, none));
for (const id of ["ch_walk", "ch_old", "so_done"]) writeFileSync(join(heard, "rooms", `${id}.jsonl`), said(id, 1, "owner", NOW - HOUR, none));
writeFileSync(join(heard, "rooms", "dm_vent.jsonl"), said("dm_vent", 1, "owner", NOW - HOUR, { deliveries: undefined }));

test("his posts no agent heard are those of the 14 days in a real open channel or Solo room that reached none and that no later post brought to one", () => {
  const { findings, ownerPosts } = unheardPosts(heard, NOW, UNHEARD_WINDOW_MS);
  assert.deepEqual(findings.map(f => [f.room, f.post, f.members]), [["ch_empty", "p4", 0], ["ch_empty", "p5", 0]]);
  assert.equal(ownerPosts, 7, "the 4 of ch_empty and the 3 of ch_named: the deleted post, the test send, the 15 days old one and the test, archived, closed and DM rooms' count as none");
  assert.deepEqual(unheardPosts(heard, NOW - 14 * HOUR + 30_000, UNHEARD_WINDOW_MS).findings.map(f => f.post), ["p4"], "a room reads as it stood at the run's time");
  assert.deepEqual(unheardPosts(heard, NOW - 2 * HOUR + 30_000, UNHEARD_WINDOW_MS).findings.map(f => [f.room, f.post]), [["ch_empty", "p4"], ["ch_empty", "p5"], ["ch_named", "p3"]], "before the agent's answer in its thread, his reply that reached none counts");
});

test("the helper counts his posts no agent heard as no_agent_heard_14d and names the rooms, the posts and the newest in one item", () => {
  const out = join(heard, "out.json");
  execFileSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "../../scripts/duties/relay-posts.ts"), "--data-dir", heard, "--threads-dir", join(heard, "threads"), "--now", new Date(NOW).toISOString()],
    { env: { ...process.env, OUTPUT_FILE: out } });
  const output = JSON.parse(readFileSync(out, "utf8")) as { n: Record<string, number>; metrics: Record<string, number>; lights: { label: string; value: unknown; target: string; color: string }[]; flagged: { kind: string; room?: string; post?: string; excerpt: string }[] };
  assert.equal(output.metrics.no_agent_heard_14d, 2);
  assert.equal(output.n.no_agent_heard_14d, 7);
  // ch_named p2 reached vent, whose first post in its thread came an hour later, so it is the one silent post.
  assert.deepEqual(output.lights[1], { label: "his posts that got no first reply", value: "3: 1 silent, account waits not measured, 2 no agent heard in 14 days", target: "at most 0", color: "red" });
  assert.equal(output.lights.length, CARD_LIGHTS);
  const items = output.flagged.filter(f => f.kind === "no_agent_heard");
  assert.deepEqual(items.map(f => [f.room, f.post]), [["ch_empty", "p5"]]);
  assert.match(items[0]!.excerpt, /^2 of his 7 posts in channels and Solo rooms in 14 days went to no agent, and no later post brought them to one: #ch_empty p4, p5 \(the room has no agent member\)\. The newest is #ch_empty p5, 14\.0 h old: post 5\. .*Add the agent/);
});

test("his posts that got no first reply are one light: red with any post and each part named, green at 0 of posts read, amber for a part not read", () => {
  const read = { silent: 0, silentOf: 40, account: 0, accountOf: 38, nobody: 0, nobodyOf: 458 };
  const target = "at most 0";
  const label = "his posts that got no first reply";
  assert.deepEqual(firstReplyLight({ posts: 0, ...read }), { label, value: 0, target, color: "green" });
  assert.deepEqual(firstReplyLight({ posts: 3, ...read, silent: 3 }), { label, value: "3: 3 silent, 0 waited for an account, 0 no agent heard in 14 days", target, color: "red" });
  assert.deepEqual(firstReplyLight({ posts: 54, ...read, account: 54, longestMs: 162.7 * 60_000 }),
    { label, value: "54: 0 silent, 54 waited for an account (longest 162.7 min), 0 no agent heard in 14 days", target, color: "red" });
  assert.deepEqual(firstReplyLight({ posts: 2, ...read, nobody: 2 }), { label, value: "2: 0 silent, 0 waited for an account, 2 no agent heard in 14 days", target, color: "red" });
  assert.deepEqual(firstReplyLight({ posts: 5, ...read, silent: 2, account: 3, longestMs: 90_000, nobody: 1 }).value, "5: 2 silent, 3 waited for an account (longest 1.5 min), 1 no agent heard in 14 days",
    "a silent post that also waited for an account is one post");
  assert.deepEqual(firstReplyLight({ posts: 0, ...read, accountOf: 0 }), { label, value: "0, account waits not measured", target, color: "amber" }, "0 over nothing is no pass");
  assert.deepEqual(firstReplyLight({ posts: 0, ...read, silentOf: 0, accountOf: 0, nobodyOf: 0 }), { label, value: "not measured", target, color: "amber" });
});

const POOL_PROVIDER = join(import.meta.dirname, "../../../../packages/pi-pool/src/durable/pool-provider.ts");
test("the helper's marks of an account wait are the texts pi-pool's provider writes", { skip: !existsSync(POOL_PROVIDER) && "a release folder holds no packages/pi-pool" }, () => {
  const source = readFileSync(POOL_PROVIDER, "utf8");
  assert.ok(source.includes(`SLOT_HANDLE_ID = "${SLOT_HANDLE_ID}"`), `pool-provider.ts no longer names the slot handle ${SLOT_HANDLE_ID}`);
  for (const text of NO_ACCOUNT_ERRORS) assert.ok(source.includes(text), `pool-provider.ts no longer writes an error that starts "${text}"`);
});
