/**
 * `scripts/duties/owner-style.ts`:
 * 1. STYLE_WORDS finds the owner's real style corrections of 11-20 and skips his feature asks of the same day.
 * 2. Candidates come only from owner posts of real rooms in the window, never from a test or archived room or an agent's post.
 * 3. A note counts as shared when the skill holds its skill words or the role text holds its role words.
 * 4. The role text is the one pi-host renders, so the p97 options rule shows in it, as e3bf6439 reworded it on 11-22.
 * 5. A blind ask that got no model answer is not measured: the share is over the notes whose set got an answer, a run where none did keeps
 *    the share of the newest run that measured one, and an answered ask that breaks a rule still fails. blind-replies.mjs marks such an ask
 *    itself and sends no ask after it.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { lastMeasured } from "../../scripts/duties/agent-memory.ts";
import { askCount, askLines, blindCommand, blindCount, blindDueAt, clearedChecks, errorLine, ownerPosts, REACTIONS_SET, platformOf, readsLight, roleText, shared, skillText, STYLE_WORDS, styleLights, unansweredAsk, type AskLine, type BlindRow, type Note } from "../../scripts/duties/owner-style.ts";

const dir = mkdtempSync(join(tmpdir(), "owner-style-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("STYLE_WORDS finds the owner's style corrections and skips his feature asks", () => {
  for (const text of [
    "Superhuman's \"remind me if no reply\" intereseting can you elaborate? 이런거 말할떄는 가장 흥미로운거 하나는 제대로 설명해야지^^",
    "이런거 답변할때 hierarchical bullet point, checkmark 등 feature를 활용해서 답변해.",
    "first message still feels like too much slop. what would be ideal shape",
    "no this is not Chat. this is Slack.",
    "- 체크도 남발하지 마 제발 the final outcome should ALWAYS act like a Slack thread",
  ]) assert.ok(STYLE_WORDS.test(text), text);
  for (const text of [
    "Later should not be a separate tab. \n\nit should be a row in the Messages view instead.",
    "in app browser kinda weird",
    "SOLO는 뭔데",
    "add a \"Bookmark\" (i.e. save) message feature, and some kind of keep unread(?) or remind me(?) feature? 잘 풀어내봐",
  ]) assert.ok(!STYLE_WORDS.test(text), text);
});

test("candidates are owner posts of real rooms in the window", () => {
  const data = join(dir, "chat");
  mkdirSync(join(data, "rooms"), { recursive: true });
  const room = (id: string, extra: object = {}) => ({ id, kind: "channel", name: id, purpose: "", members: [], createdAt: 0, archived: false, ...extra });
  writeFileSync(join(data, "rooms.json"), JSON.stringify({ v: 1, rooms: [room("ch_real"), room("ch_walk", { test: true }), room("ch_old", { archived: true })], feed: {} }));
  const post = (id: string, author: string, at: number) => JSON.stringify({ t: "post", post: { id, seq: Number(id.slice(1)), author, at, text: "too much slop" } });
  writeFileSync(join(data, "rooms", "ch_real.jsonl"), [post("p1", "owner", 2_000), post("p2", "ag_vent", 2_000), post("p3", "owner", 500), "{bad", JSON.stringify({ t: "set", post: "p1" })].join("\n"));
  writeFileSync(join(data, "rooms", "ch_walk.jsonl"), post("p1", "owner", 2_000));
  writeFileSync(join(data, "rooms", "ch_old.jsonl"), post("p1", "owner", 2_000));
  assert.deepEqual(ownerPosts(data, 1_000).map(p => `${p.room}/${p.id}`), ["ch_real/p1"]);
});

test("a note is shared when the skill or the role text holds its words", () => {
  const note: Note = { id: "options", posts: [], at: "2026-11-20T06:43:00Z", words: "", rule: "", skill: ["most interesting one"], role: ["when you list options"] };
  assert.deepEqual(shared(note, "explain the most interesting one", "nothing"), { skill: true, role: false });
  assert.deepEqual(shared(note, "nothing", "When you list options, pick"), { skill: false, role: true });
  assert.deepEqual(shared({ ...note, skill: [], role: undefined }, "most interesting one", "when you list options"), { skill: false, role: false });
});

test("the skill's text is its SKILL.md with each references/*.md beside it, where the rules on how agents write are kept", () => {
  const folder = join(dir, "skill");
  mkdirSync(join(folder, "references"), { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "A room reads like Slack.");
  writeFileSync(join(folder, "references", "writing-in-rooms.md"), "No post promises a result to come.");
  writeFileSync(join(folder, "references", "notes.txt"), "not a skill file");
  const note: Note = { id: "no-promise-lines", posts: [], at: "2026-11-25T00:00:00Z", words: "", rule: "", skill: ["no post promises a result to come"] };
  assert.equal(shared(note, skillText(join(folder, "SKILL.md")), "").skill, true);
  assert.equal(shared(note, readFileSync(join(folder, "SKILL.md"), "utf8"), "").skill, false);
  assert.doesNotMatch(skillText(join(folder, "SKILL.md")), /not a skill file/);
  const bare = join(dir, "bare.md");
  writeFileSync(bare, "one file");
  assert.equal(skillText(bare), "one file");
});

test("the role text is what pi-host renders, with the p97 options rule and the shared-text routing, for the platform agent the record names", async () => {
  const profile = resolve(fileURLToPath(import.meta.url), "../../../../../packages/pi-host/src/durable/agent-profile.ts");
  const text = await roleText(profile, { id: "ag_studio", name: "studio" });
  assert.match(text, /When you list options, open with your pick and its reason[\s\S]*concrete example/);
  assert.match(text, /A correction of how you wrote a post counts too/);
  assert.match(text, /yours to put into the sw-factory skill/);
  assert.match(text, /bring it to studio as the step above says/, "an ordinary agent's text names the platform agent from its record");
  assert.doesNotMatch(text, /agent factory/, "no typed name stands in for the record's");
});

test("the platform agent is the GET /api/agents row that holds the role, and with none the helper fails with that line (c281)", async () => {
  let rows: unknown[] = [{ id: "ag_vent", name: "vent" }, { id: "ag_studio", name: "studio", roles: ["platform"] }];
  const server = createServer((req, res) => res.end(JSON.stringify(req.url === "/api/agents" ? rows : {})));
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.deepEqual(await platformOf(base), { id: "ag_studio", name: "studio" });
    rows = [{ id: "ag_agent-factory", name: "agent factory" }];
    await assert.rejects(platformOf(base), /no agent holds the platform role/);
  } finally {
    server.close();
  }
});

test("a blind ask with no reply in its wait is not measured, and an answered ask that breaks a rule still fails", () => {
  const good: AskLine = { ask: "a", expect: "line", replies: ["v26."], pass: true };
  const bad: AskLine = { ask: "b", expect: "reply", replies: ["| a | b |\n|---|---|"], pass: false };
  const waited: AskLine = { ask: "c", expect: "reply", replies: [], pass: false, unanswered: true };
  const old: AskLine = { ask: "d", expect: "list", replies: [], pass: false };
  const thanks: AskLine = { ask: "ok thanks", expect: "reaction", replies: [], pass: true };
  assert.deepEqual([good, bad, waited, old, thanks].map(unansweredAsk), [false, false, true, true, false]);
  assert.deepEqual(askCount([good, bad, waited, old, thanks]), { of: 3, passed: 2, unmeasured: 2, unread: 0 });
  assert.deepEqual(askCount([waited, old]), { of: 0, passed: 0, unmeasured: 2, unread: 0 });
  assert.deepEqual(askLines(`${JSON.stringify(good)}\n${JSON.stringify(waited)}\n${JSON.stringify({ room: "ch_1", passed: 1, of: 1, unmeasured: 1, pass: true })}\n`), [good, waited]);
});

test("a word-list fail the reader passed counts as no miss and is quoted for a person to read", () => {
  // The 15:43 KST checklist run of 11-26, as it would store with the reader: the opener had no word of the verb list.
  const read: AskLine = { ask: "before i ship, can you check: is local main in sync with origin/main, how many files are uncommitted", expect: "checklist", replies: ["Yes to three of them, but the tree isn't clean."], pass: true,
    read: [{ check: "the first version opens with a natural sentence", by: "model", verdict: "follows", says: "follows" }] };
  const kept: AskLine = { ask: "how well do the tests cover it?", expect: "lookup", replies: ["Other findings:\n- a"], pass: false, read: [{ check: "no heading, bold or label opener", by: "model", verdict: "breaks", says: "breaks: Other findings:" }] };
  const unread: AskLine = { ask: "c", expect: "natural", replies: ["x"], pass: false, read: [{ check: "every question comes with the agent's pick", by: "none" }] };
  assert.deepEqual(clearedChecks([read, kept, unread, { ask: "d", expect: "line", replies: ["v26."], pass: true }]), ['"the first version opens with a natural sentence" on "before i ship, can you check: is local main in syn": follows']);
  assert.deepEqual(askCount([read, kept, unread]), { of: 3, passed: 1, unmeasured: 0, unread: 0 });
});

test("blind follow is over the notes whose set got an answer, and two notes on one set count its unanswered asks once", () => {
  const rows: BlindRow[] = [
    { note: "slack-not-chat", set: "default", out: "default.jsonl", of: 0, passed: 0, unmeasured: 3 },
    { note: "plain-words", set: "default", out: "default.jsonl", of: 0, passed: 0, unmeasured: 3 },
    { note: "natural", set: "natural", out: "natural.jsonl", of: 2, passed: 2, unmeasured: 0 },
    { note: "nested-bullets", set: "lists", out: "lists.jsonl", of: 1, passed: 1, unmeasured: 1 },
    { note: "options", set: "options", out: "options.jsonl", of: 1, passed: 0, unmeasured: 0 },
    { note: "checklist-then-edit", set: "checklist", out: "checklist.jsonl", error: "the run wrote no summary" },
  ];
  assert.deepEqual(blindCount(rows), { measured: 3, passed: 2, unmeasured: 2, errored: 1, asksUnmeasured: 4 });
  assert.deepEqual(blindCount(rows.slice(0, 2)), { measured: 0, passed: 0, unmeasured: 2, errored: 0, asksUnmeasured: 3 });
  assert.deepEqual(blindCount([]), { measured: 0, passed: 0, unmeasured: 0, errored: 0, asksUnmeasured: 0 });
});

test("a set whose runner broke is not measured and never a failed note, and its error is named", () => {
  // The 16:40 KST measure of 11-23: a chat release pruned the release folder it ran from, so the natural set's 5 notes ended MODULE_NOT_FOUND.
  const stderr = "node:internal/modules/cjs/loader:1386\n  throw err;\n  ^\n\nError: Cannot find module '/home/sieun/.local/share/sieun-pi-apps-chat/release-7ec9800/apps/chat/scripts/blind-replies.mjs'\n" +
    "    at Module._resolveFilename (node:internal/modules/cjs/loader:1383:15)\n    at node:internal/main/run_main_module:33:47 {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\n\nNode.js v26.12.1\n";
  assert.equal(errorLine(stderr), "Error: Cannot find module '/home/sieun/.local/share/sieun-pi-apps-chat/release-7ec9800/apps/chat/scripts/blind-replies.mjs'");
  assert.equal(errorLine("  code: 'ERR_X',\n}"), "code: 'ERR_X',");
  assert.equal(errorLine("POST /api/agents: 500 boom\n"), "POST /api/agents: 500 boom");
  assert.equal(errorLine(""), "");
  const broke = (note: string): BlindRow => ({ note, set: "natural", out: "natural.jsonl", error: errorLine(stderr) });
  const rows: BlindRow[] = [
    { note: "slack-not-chat", set: "default", out: "default.jsonl", of: 3, passed: 3, unmeasured: 0 },
    { note: "options", set: "options", out: "options.jsonl", of: 1, passed: 0, unmeasured: 0 },
    ...["natural-checklist", "line-breaks", "few-shot", "no-process", "intent-then-status"].map(broke),
  ];
  assert.deepEqual(blindCount(rows), { measured: 2, passed: 1, unmeasured: 0, errored: 5, asksUnmeasured: 0 });
  assert.deepEqual(blindCount(rows.slice(2)), { measured: 0, passed: 0, unmeasured: 0, errored: 5, asksUnmeasured: 0 });
});

test("a run where no blind set got an answer keeps the share of the newest run that measured one, read from its reply files", () => {
  // The rows a detail file held before the `unmeasured` field, as the 06:45 KST run of 11-23 stored them: "0 of 3 asks pass" with no reply.
  const none = { ask: "x", expect: "reply", replies: [], pass: false };
  const files: Record<string, AskLine[]> = {
    "starved/default.jsonl": [none, none, none],
    "starved/natural.jsonl": [{ ask: "n", expect: "natural", replies: ["I'd adapt it."], pass: true }, { ask: "m", expect: "natural", replies: ["Retries work."], pass: true }],
    "starved/options.jsonl": [none],
    "good/default.jsonl": [{ ask: "x", expect: "reply", replies: ["Yes."], pass: true }],
    "good/lists.jsonl": [{ ask: "y", expect: "list", replies: ["# Status"], pass: false }],
  };
  const details: Record<string, unknown> = {
    "starved.json": { blind: [{ note: "slack-not-chat", set: "default", out: "starved/default.jsonl", pass: false, passed: 0, of: 3 }, { note: "options", set: "options", out: "starved/options.jsonl", pass: false, passed: 0, of: 1 }] },
    "mixed.json": { blind: [{ note: "slack-not-chat", set: "default", out: "starved/default.jsonl", pass: false, passed: 0, of: 3 }, { note: "natural", set: "natural", out: "starved/natural.jsonl", pass: true, passed: 2, of: 2 }] },
    "good.json": { blind: [{ note: "slack-not-chat", set: "default", out: "good/default.jsonl", pass: true, passed: 1, of: 1 }, { note: "nested-bullets", set: "lists", out: "good/lists.jsonl", pass: false, passed: 0, of: 1 }] },
    "now.json": { blind: [{ note: "options", set: "options", out: "gone.jsonl", of: 0, passed: 0, unmeasured: 1 }] },
    "no-blind.json": {},
  };
  const read = (file: string): unknown => {
    if (!(file in details)) throw new Error(`ENOENT ${file}`);
    return details[file];
  };
  const count = (detail: unknown): { part: number; whole: number } => {
    const blind = blindCount((detail as { blind?: BlindRow[] } | null)?.blind ?? [], out => files[out]);
    return { part: blind.passed, whole: blind.measured };
  };
  assert.deepEqual(count(details["starved.json"]), { part: 0, whole: 0 });
  assert.deepEqual(count(details["mixed.json"]), { part: 1, whole: 1 });
  const runs = [{ at: 1, detail: "good.json" }, { at: 4, detail: "starved.json" }, { at: 5, detail: "now.json" }, { at: 6, detail: "gone.json" }, { at: 7, detail: "no-blind.json" }, { at: 8 }];
  assert.deepEqual(lastMeasured(runs, read, count), { pct: 50, at: 1 });
  assert.deepEqual(lastMeasured([...runs, { at: 3, detail: "mixed.json" }], read, count), { pct: 100, at: 3 });
  assert.deepEqual(lastMeasured([{ at: 4, detail: "starved.json" }], read, count), null);
});

test("blind-replies.mjs marks an ask with no post and no reaction unanswered, sends no ask after it and exits 2", async () => {
  const sends: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      const path = `${request.method} ${request.url}`;
      const answer = path === "POST /api/agents" ? { id: "ag_blind", room: "dm_blind" }
        : path === "POST /api/rooms" ? { id: "ch_blind" }
        : path === "POST /api/c/ch_blind/send" ? (sends.push(String(JSON.parse(body).text)), { item: { id: `p${sends.length}`, seq: sends.length } })
        : path === "GET /api/c/ch_blind/replies/p1" ? { root: { id: "p1", reactions: [] }, items: [] }
        : undefined;
      response.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? { error: path }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  after(() => server.close());
  const out = join(dir, "starved.jsonl");
  const script = resolve(fileURLToPath(import.meta.url), "../../../scripts/blind-replies.mjs");
  const child = spawn(process.execPath, [script, "--set", "lists", "--no-reaction", "--out", out, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--first-ms", "300", "--poll-ms", "50"], { stdio: "ignore" });
  const code = await new Promise<number | null>(done => child.on("close", done));
  assert.equal(code, 2);
  assert.equal(sends.length, 1);
  const text = readFileSync(out, "utf8");
  const lines = askLines(text);
  assert.deepEqual(lines.map(line => [line.expect, line.unanswered, line.pass]), [["list", true, false], ["line", true, false]]);
  assert.deepEqual(askCount(lines), { of: 0, passed: 0, unmeasured: 2, unread: 0 });
  const summary = JSON.parse(text.trim().split("\n").at(-1)!) as Record<string, unknown>;
  assert.deepEqual({ passed: summary.passed, of: summary.of, unmeasured: summary.unmeasured, pass: summary.pass }, { passed: 0, of: 0, unmeasured: 2, pass: false });
});

test("blind-replies.mjs sends a word list's fail to the reader, passes the ask the reader clears and still fails the one it confirms", async () => {
  // Both replies trip the label regex. "Two things are open:" is a full sentence over its bullets, and "Status:" is a label.
  const replies = ["main matches origin/main, but 6 files have uncommitted edits.\nTwo things are open:\n- 5 chat web files have edits.\n- 1 script has edits.", "Status: v26.8.1 runs here."];
  const sends: string[] = [];
  const reads: { model?: string; system?: string; prompt: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      const path = `${request.method} ${request.url}`;
      const answer = path === "POST /api/agents" ? { id: "ag_blind", room: "dm_blind" }
        : path === "POST /api/rooms" ? { id: "ch_blind" }
        : path === "POST /api/c/ch_blind/send" ? (sends.push(String(JSON.parse(body).text)), { item: { id: `p${sends.length}`, seq: sends.length } })
        : path === "GET /api/c/ch_blind/replies/p1" ? { root: { id: "p1", reactions: [] }, items: sends.map((_, index) => ({ id: `a${index + 1}`, author: { id: "ag_blind" }, answers: `p${index + 1}`, text: replies[index], reactions: [] })) }
        : path === "POST /api/model/complete" ? (reads.push(JSON.parse(body)), { text: reads.at(-1)!.prompt.includes("Two things are open:") ? "It is a sentence over its list.\nfollows" : "breaks: Status:" })
        : undefined;
      response.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? { error: path }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  after(() => server.close());
  const out = join(dir, "read.jsonl");
  const script = resolve(fileURLToPath(import.meta.url), "../../../scripts/blind-replies.mjs");
  const child = spawn(process.execPath, [script, "--set", "lists", "--no-reaction", "--out", out, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--first-ms", "2000", "--quiet-ms", "200", "--poll-ms", "50"], { stdio: "ignore" });
  const code = await new Promise<number | null>(done => child.on("close", done));
  assert.equal(code, 1);
  const label = "no heading, bold or label opener";
  const lines = askLines(readFileSync(out, "utf8")) as (AskLine & { checks: Record<string, boolean> })[];
  assert.deepEqual(lines.map(line => [line.expect, line.pass, line.checks[label], line.read]), [
    ["list", true, true, [{ check: label, by: "model", verdict: "follows", says: "follows" }]],
    ["line", false, false, [{ check: label, by: "model", verdict: "breaks", says: "breaks: Status:" }]],
  ]);
  assert.deepEqual(askCount(lines), { of: 2, passed: 1, unmeasured: 0, unread: 0 });
  assert.deepEqual(clearedChecks(lines), [`"${label}" on "can you check where this repo stands before i ship": follows`]);
  assert.deepEqual(reads.map(read => read.model), ["anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5"]);
  assert.match(reads[1]!.prompt, /^The rule:\nThe reply has no heading[\s\S]*\n\nThe owner's ask:\nwhich node version does this box run\?\n\nThe reply:\nStatus: v26\.8\.1 runs here\.$/);
});

test("blind-replies.mjs ends a reader call that never answers at its own limit, retries it once after the set, and leaves the check unmeasured", async () => {
  const sends: string[] = [];
  let reads = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      const path = `${request.method} ${request.url}`;
      // The reader's call is taken and never answered.
      if (path === "POST /api/model/complete") return void reads++;
      const answer = path === "POST /api/agents" ? { id: "ag_blind", room: "dm_blind" }
        : path === "POST /api/rooms" ? { id: "ch_blind" }
        : path === "POST /api/c/ch_blind/send" ? (sends.push(String(JSON.parse(body).text)), { item: { id: `p${sends.length}`, seq: sends.length } })
        : path === "GET /api/c/ch_blind/replies/p1" ? { root: { id: "p1", reactions: [] }, items: sends.map((_, index) => ({ id: `a${index + 1}`, author: { id: "ag_blind" }, answers: `p${index + 1}`, text: "Status: v26.8.1 runs here.", reactions: [] })) }
        : undefined;
      response.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? { error: path }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  after(() => { server.closeAllConnections(); server.close(); });
  const out = join(dir, "hung.jsonl");
  writeFileSync(join(dir, "hung-asks.json"), JSON.stringify([{ text: "which node version does this box run?", expect: "line" }]));
  const script = resolve(fileURLToPath(import.meta.url), "../../../scripts/blind-replies.mjs");
  const child = spawn(process.execPath, [script, "--asks", join(dir, "hung-asks.json"), "--out", out, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--first-ms", "2000", "--quiet-ms", "200", "--poll-ms", "50", "--read-ms", "150"], { stdio: "ignore" });
  const code = await new Promise<number | null>(done => child.on("close", done));
  assert.equal(code, 2, "no ask is measured, so the run exits as one with no answer");
  assert.equal(reads, 2, "the reader is asked once in the set and once after it");
  const label = "no heading, bold or label opener";
  const text = readFileSync(out, "utf8");
  const lines = askLines(text) as (AskLine & { checks: Record<string, boolean>; retried?: boolean })[];
  assert.deepEqual(lines.map(line => [line.pass, line.unmeasured, line.unread, line.retried, line.read]), [[false, true, [label], true, [{ check: label, by: "none", unread: true, why: "the reader gave no answer: POST /api/model/complete: no answer within 0.3 s" }]]]);
  assert.deepEqual(askCount(lines), { of: 0, passed: 0, unmeasured: 0, unread: 1 });
  const summary = JSON.parse(text.trim().split("\n").at(-1)!) as Record<string, unknown>;
  assert.deepEqual({ passed: summary.passed, of: summary.of, unread: summary.unread, pass: summary.pass }, { passed: 0, of: 0, unread: 1, pass: false });
  assert.deepEqual(blindCount([{ note: "plain-words", set: "x", out, ...askCount(lines) }]), { measured: 0, passed: 0, unmeasured: 1, errored: 0, asksUnmeasured: 1 });
  assert.deepEqual(clearedChecks(lines), []);
});

test("blind-replies.mjs grades an ask whose reader timed out in the set by the reader's answer on the retry", async () => {
  const sends: string[] = [];
  let reads = 0;
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      const path = `${request.method} ${request.url}`;
      // The first reader call answers as the route does when no account frees up in time; the retry answers.
      if (path === "POST /api/model/complete" && ++reads === 1) return void response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: "no reply within 120 s" }));
      const answer = path === "POST /api/agents" ? { id: "ag_blind", room: "dm_blind" }
        : path === "POST /api/rooms" ? { id: "ch_blind" }
        : path === "POST /api/c/ch_blind/send" ? (sends.push(String(JSON.parse(body).text)), { item: { id: `p${sends.length}`, seq: sends.length } })
        : path === "GET /api/c/ch_blind/replies/p1" ? { root: { id: "p1", reactions: [] }, items: sends.map((_, index) => ({ id: `a${index + 1}`, author: { id: "ag_blind" }, answers: `p${index + 1}`, text: "Status: v26.8.1 runs here.", reactions: [] })) }
        : path === "POST /api/model/complete" ? { text: "breaks: Status:" }
        : undefined;
      response.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? { error: path }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  after(() => { server.closeAllConnections(); server.close(); });
  const out = join(dir, "retried.jsonl");
  writeFileSync(join(dir, "retried-asks.json"), JSON.stringify([{ text: "which node version does this box run?", expect: "line" }]));
  const script = resolve(fileURLToPath(import.meta.url), "../../../scripts/blind-replies.mjs");
  const child = spawn(process.execPath, [script, "--asks", join(dir, "retried-asks.json"), "--out", out, "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`, "--first-ms", "2000", "--quiet-ms", "200", "--poll-ms", "50"], { stdio: "ignore" });
  const code = await new Promise<number | null>(done => child.on("close", done));
  assert.equal(code, 1);
  assert.equal(reads, 2);
  const label = "no heading, bold or label opener";
  const lines = askLines(readFileSync(out, "utf8")) as (AskLine & { checks: Record<string, boolean>; retried?: boolean })[];
  assert.deepEqual(lines.map(line => [line.pass, line.unmeasured, line.retried, line.read]), [[false, undefined, true, [{ check: label, by: "model", verdict: "breaks", says: "breaks: Status:" }]]]);
  assert.deepEqual(askCount(lines), { of: 1, passed: 0, unmeasured: 0, unread: 0 });
});

test("his p75 notes run blind-reactions.mjs every day, and each of its rooms is one ask line", () => {
  assert.deepEqual(blindCommand("/s", REACTIONS_SET, "/o.jsonl", "http://x"), ["/s/blind-reactions.mjs", "--out", "/o.jsonl", "--server", "http://x"]);
  assert.deepEqual(blindCommand("/s", "lists", "/o.jsonl", "http://x"), ["/s/blind-replies.mjs", "--set", "lists", "--no-reaction", "--out", "/o.jsonl", "--server", "http://x"]);
  const now = Date.parse("2026-11-26T06:00:00Z");
  const note: Note = { id: "reactions", posts: ["ch_14ad7a70/p75"], at: "2026-11-20T03:31:00Z", words: "", rule: "", blind: { set: REACTIONS_SET, daily: true } };
  assert.equal(blindDueAt(note, now + 30 * 86_400_000), true, "a daily set reruns long after its note's first 7 days");
  assert.equal(blindDueAt({ ...note, blind: { set: "lists" } }, now + 30 * 86_400_000), false);
  assert.equal(blindDueAt({ ...note, blind: { set: "lists" } }, now), true);
  assert.equal(blindDueAt({ ...note, blind: { none: "no set" } }, now), false);
  const room = (kind: string, pass: boolean, unanswered: boolean) => JSON.stringify({ ask: `${kind}: a task, a question while it runs, then ok thanks`, unanswered, room: kind, kind, pass, checks: {} });
  const text = [room("channel", true, false), room("dm", false, true), JSON.stringify({ agent: "ag_x", rooms: [], pass: false })].join("\n");
  assert.deepEqual(askCount(askLines(text)), { of: 1, passed: 1, unmeasured: 1, unread: 0 });
});

test("the helper writes n, the listed notes plus the unsorted candidates it checked", async () => {
  const work = mkdtempSync(join(tmpdir(), "owner-style-n-"));
  try {
    const data = join(work, "chat");
    mkdirSync(join(data, "rooms"), { recursive: true });
    writeFileSync(join(data, "rooms.json"), JSON.stringify({ v: 1, feed: {}, rooms: [{ id: "ch_real", kind: "channel", name: "real", purpose: "", members: [], createdAt: 0, archived: false }] }));
    writeFileSync(join(data, "rooms", "ch_real.jsonl"), JSON.stringify({ t: "post", post: { id: "p1", seq: 1, author: "owner", at: Date.now() - 3_600_000, text: "too much slop" } }));
    const note = (id: string): Note => ({ id, posts: [`ch_real/${id}`], at: "2026-11-20T03:31:00Z", words: "", rule: "", skill: ["thread"] });
    writeFileSync(join(work, "notes.json"), JSON.stringify({ notes: [note("a"), note("b")] }));
    writeFileSync(join(work, "skill.md"), "a reply goes in its thread");
    const profile = join(work, "agent-profile.mjs");
    writeFileSync(profile, "export const commInstructions = () => 'comm'; export const workInstructions = () => 'work';");
    const out = join(work, "out.json");
    const script = resolve(fileURLToPath(import.meta.url), "../../../scripts/duties/owner-style.ts");
    // The helper reads the platform agent from the chat server's agent list, here a stub on loopback.
    const agents = createServer((_req, res) => res.end(JSON.stringify([{ id: "ag_studio", name: "studio", roles: ["platform"] }])));
    await new Promise<void>(done => agents.listen(0, "127.0.0.1", done));
    const server = `http://127.0.0.1:${(agents.address() as AddressInfo).port}`;
    const child = spawn(process.execPath, ["--import", "tsx", script, "--no-blind", "--no-reads", "--notes", join(work, "notes.json"), "--skill", join(work, "skill.md"), "--profile", profile, "--data-dir", data, "--server", server],
      { env: { ...process.env, OUTPUT_FILE: out }, stdio: "ignore" });
    assert.equal(await new Promise(done => child.on("close", done)), 0);
    const output = JSON.parse(readFileSync(out, "utf8")) as { n: number; metrics: Record<string, number>; lights: unknown };
    assert.equal(output.n, 3, "two listed notes and one unsorted candidate");
    assert.equal(output.metrics.unsorted_candidates, 1);
    assert.deepEqual(output.lights, styleLights(output.metrics, 2));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the lights are the three numbers on the card, counts where a day can hold no note, and the blind light is amber when no set was measured", () => {
  const metrics = { style_posts_not_shared: 2, blind_follow_pct: 75, notes_not_shared: 0, unsorted_candidates: 1 };
  assert.deepEqual(styleLights(metrics, 20), [
    { label: "his style posts of the last day not in the shared text", value: 2, target: "at most 0", color: "red" },
    { label: "blind replies follow his style notes", value: "75%", target: "at least 100%", color: "red" },
    { label: "listed style notes the shared text lost", value: 0, target: "at most 0", color: "green" },
  ]);
  const carried = styleLights({ ...metrics, blind_follow_pct: 100, blind_carried_at: Date.UTC(2026, 10, 27, 21, 45) }, 20);
  assert.deepEqual(carried[1], { label: "blind replies follow his style notes", value: "100%, read 2026-11-27", target: "at least 100%", color: "amber" });
  const { blind_follow_pct: _blind, ...noBlind } = metrics;
  assert.deepEqual(styleLights({ ...noBlind, style_posts_not_shared: 0 }, 0).map(one => [one.color, one.value]), [["green", 0], ["amber", "not measured"], ["amber", "not measured"]]);
});

test("the light of his asks' reads is the first light ask-reads.ts wrote, with the unsure asks left out in words, and not measured when it wrote none", async () => {
  const scripts = join(dir, "reads-scripts");
  mkdirSync(join(scripts, "duties"), { recursive: true });
  const first = { label: "his asks with every named read made before the answer", value: "40%", target: "at least 100%", color: "red" };
  const screenRow = { kind: "screen_write_before_reads", light: first.label, at: 1, sig: "screen:ag_portal", agents: ["ag_portal"], color: "red", excerpt: "API portal: 1 of 7 jobs that wrote a screen file had a read of the UI reading list missing or not shown before the first write: unit-inputs." };
  writeFileSync(join(scripts, "duties/ask-reads.ts"), `import { writeFileSync } from "node:fs";
if (process.env.NO_OUTPUT) { console.error("Error: no definition"); process.exit(1); }
writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ lights: [${JSON.stringify(first)}, { label: "a kind", value: 1, target: "", color: "green" }],
  metrics: { asks_checked: 5, asks_missing_reads: 3, asks_unsure: 2, asks_unmeasured: 4, screen_jobs: 7, screen_jobs_reads_missing: 1, screen_jobs_left_out: 2 },
  flagged: [${JSON.stringify(screenRow)}, { kind: "read_missing", excerpt: "an ask" }] }));`);
  const read = await readsLight(scripts, join(dir, "reads-out.json"), "http://127.0.0.1:1");
  assert.deepEqual(read.light, first);
  assert.equal(read.missing, 3);
  assert.match(read.words, /^2 of 5 asks of the last day got every read their kind names, with 2 of an unsure kind and 4 not measured left out; 1 of 7 jobs that wrote a screen file had a read missing or not shown before the first write, with 2 left out that wrote only server or test files or ran in a root job no thread of the agent started$/);
  assert.deepEqual(read.screen, [screenRow], "the per-agent rows of jobs that wrote a screen file sit under this light (p610)");
  process.env.NO_OUTPUT = "1";
  try {
    const none = await readsLight(scripts, join(dir, "reads-none.json"), "http://127.0.0.1:1");
    assert.deepEqual([none.light.color, none.light.value, none.missing], ["amber", "not measured", 0]);
    assert.match(none.words, /not measured: .*no definition/);
  } finally {
    delete process.env.NO_OUTPUT;
  }
});
