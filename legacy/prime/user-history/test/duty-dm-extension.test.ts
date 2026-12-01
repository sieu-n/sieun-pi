// Guards the staging half of the chrome extension agent's duty "DM extension works". Its light counts the four parts of the staging proof,
// as the 10-29 proof read them (send row sent, the reply in the test DM's thread), and the 24 h counts read only extension rows of 24 h.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type BrowserJar, countsWait, errorCounts, jarIgUserId, jarReader, jars, otherRuns, outreachAccounts, parts, report, rigDeadline, senderFits, stagingLight, TAIL_MS, type AutopairEvidence, type DmRow, type E2eEvidence } from "../scripts/duties/dm-extension.ts";

const NOW = Date.parse("2026-10-30T12:00:00Z");
const HOUR = 3_600_000;

const AUTOPAIR: AutopairEvidence = { checks: [
  { name: "1 the unpaired popup offers only Open virev", ok: true },
  { name: "2 the signed-in /app page paired the extension with no click", ok: true, detail: { pairStatus: 200 } },
  { name: "3 the account in front is listed with a Link button, and the heartbeat added no workspace row", ok: true },
  { name: "3a Link registers the account in the org and the popup says so", ok: true },
  { name: "3b Connections lists @temariyunori", ok: true },
  { name: "5a an Instagram sign-out reaches the popup in seconds", ok: false },
] };
const E2E: E2eEvidence = {
  connectionsRow: "@temariyunori",
  firstOutreach: { id: "m1", status: "sent", threadId: "t1" },
  bReply: { text: "reply from @glenmyftiu945 09:52Z", onInstagram: true },
  replyInStore: { threadId: "t1", messageId: "m2" },
  replyInInboxUi: true,
  inboxCard: { sent: false, error: "no DM window at https://staging.virev.ai/app/inbox?outreach=1&to_handle=glenmyftiu945" },
  proxyReplyMode: { ok: true, sessionId: "s1", savedAt: "2026-10-30T09:50:00Z", closedAt: "2026-10-30T09:51:00Z" },
  proxyReply: { id: "m3", status: "sent", sentBy: { deviceId: null } },
};

test("the reply part reads the test DM's thread after the fold, and names the settle-time thread when they differ", () => {
  const settledOnPlaceholder = { ...E2E, firstOutreach: { id: "m1", status: "sent", threadId: "placeholder", finalThreadId: "t1" } };
  const held = parts(AUTOPAIR, settledOnPlaceholder).reply;
  assert.equal(held.ok, true);
  assert.match(held.why, /test DM thread t1 \(placeholder at its settle\)/);
  const split = parts(AUTOPAIR, { ...E2E, firstOutreach: { id: "m1", status: "sent", threadId: "t1", finalThreadId: "other" } }).reply;
  assert.equal(split.ok, false);
  assert.equal(parts(AUTOPAIR, { ...E2E, firstOutreach: { id: "m1", status: "sent", threadId: "t1", finalThreadId: null } }).reply.ok, true);
});

test("all four parts hold: e2e_pass 1, and an unrelated autopair check is a slice, not a miss", () => {
  const out = report({ now: NOW, autopair: AUTOPAIR, e2e: E2E, rows: { messages: [], devices: [], truncated: false }, errors: [] });
  assert.deepEqual(out.metrics, { e2e_pass: 1, maybe_sent_24h: 0, send_restricted_24h: 0, unknown_username_24h: 0 });
  assert.ok(out.flagged?.some(slice => slice.kind === "autopair_check" && slice.excerpt.includes("5a")));
  assert.ok(out.flagged?.some(slice => slice.kind === "inbox_card" && slice.excerpt.includes("Inbox DM window")));
});

test("a sender with too few sends left reads sender_daily_limit and no e2e_pass, never a fake 0", () => {
  const sender = { username: "temariyunori", sentToday: 8, dailyLimit: 8 };
  assert.equal(senderFits(sender), false);
  const data = { now: NOW, autopair: AUTOPAIR, sender, rows: { messages: [], devices: [], truncated: false }, errors: [] };
  const out = report(data);
  assert.ok(!("e2e_pass" in out.metrics));
  assert.equal(stagingLight(data).value, "not measured");
  assert.ok(out.flagged?.some(slice => slice.kind === "sender_daily_limit" && slice.excerpt.includes("8 of its daily limit of 8")));
  assert.ok(!out.flagged?.some(slice => slice.kind === "e2e_part"));
});

test("a fresh org's sender row fits a run, and the four parts decide e2e_pass", () => {
  assert.equal(senderFits({ username: "temariyunori", sentToday: 7, dailyLimit: 8 }), true);
  assert.equal(senderFits({ username: "temariyunori", sentToday: 8, dailyLimit: 8 }), false);
  const out = report({ now: NOW, autopair: AUTOPAIR, e2e: E2E, sender: { username: "temariyunori", sentToday: 0, dailyLimit: 8 }, errors: [] });
  assert.equal(out.metrics.e2e_pass, 1);
});

test("an account that joined with no Link press fails the found part", () => {
  // Owner, 2026-11-03: an account links to a workspace only when the user presses Link in the popup.
  const noOffer = { checks: AUTOPAIR.checks!.map(c => c.name.startsWith("3 ") ? { ...c, ok: false } : c) };
  const found = parts(noOffer, E2E).found;
  assert.equal(found.ok, false);
  assert.match(found.why, /Link offered false/);
  assert.equal(parts(AUTOPAIR, E2E).found.ok, true);
});

test("a reply in another thread fails the reply part", () => {
  const held = parts(AUTOPAIR, { ...E2E, replyInStore: { threadId: "t2", messageId: "m2" } });
  assert.equal(held.reply.ok, false);
  assert.equal(held.sent.ok, true);
});

test("a send that settled delivery_unknown fails the sent part and names the row", () => {
  const out = report({ now: NOW, autopair: AUTOPAIR, e2e: { ...E2E, firstOutreach: { id: "m1", status: "delivery_unknown", errorCode: "send_response_lost", threadId: "t1" } }, errors: [] });
  assert.equal(out.metrics.e2e_pass, 0);
  assert.ok(out.flagged?.some(slice => slice.kind === "e2e_part" && slice.item === "sent" && slice.excerpt.includes("send_response_lost")));
});

test("no rig evidence leaves every metric out, never green", () => {
  const out = report({ now: NOW, errors: [{ source: "world", message: "up exited 1" }] });
  assert.deepEqual(out.metrics, {});
});

test("the staging light counts the parts that held, and reads not measured when no rig measured the extension", () => {
  const label = "today's build on staging: pair, link, send, proxy reply, reply";
  assert.deepEqual(stagingLight({ now: NOW, autopair: AUTOPAIR, e2e: E2E, errors: [] }), { label, value: "5 of 5 steps", target: "all 5 steps", color: "green" });
  const unsent = { ...E2E, firstOutreach: { id: "m1", status: "delivery_unknown", threadId: "t1" } };
  assert.deepEqual(stagingLight({ now: NOW, autopair: AUTOPAIR, e2e: unsent, errors: [] }), { label, value: "4 of 5 steps", target: "all 5 steps", color: "red" });
  const amber = { label, value: "not measured", target: "all 5 steps", color: "amber" };
  assert.deepEqual(stagingLight(undefined), amber, "a run that left staging out");
  assert.deepEqual(stagingLight({ now: NOW, errors: [{ source: "world", message: "up exited 1" }] }), amber);
  assert.deepEqual(stagingLight({ now: NOW, autopair: AUTOPAIR, e2e: E2E, errors: [{ source: "e2e", message: "no evidence.json" }] }), amber);
  const drawn: AutopairEvidence = { checks: [], stoppedOn: { kind: "drawn" as "other", step: "instagram sign-in" } };
  assert.equal(stagingLight({ now: NOW, autopair: drawn, errors: [] }).value, "0 of 5 steps", "any other stop is the walk's own");
});

// 11-30: a stop that Instagram or the account's exit caused read amber "not measured" on staging and plain red on prod.
test("a walk stopped by the account's exit or by Instagram stays red and names the stop, so the job swaps the account", () => {
  const slow: E2eEvidence = { connectionsRow: "@temariyunori", stoppedOn: { kind: "slow_exit", step: "test DM" } };
  assert.deepEqual(stagingLight({ now: NOW, autopair: AUTOPAIR, e2e: slow, errors: [] }), {
    label: "today's build on staging: pair, link, send, proxy reply, reply", value: "2 of 5 steps, stopped on a slow Instagram exit at test DM", target: "all 5 steps", color: "red",
  });
  const refused: AutopairEvidence = { checks: [], stoppedOn: { kind: "instagram_refused", step: "instagram sign-in", reason: "Instagram sent the page to /challenge/" } };
  assert.equal(stagingLight({ now: NOW, autopair: refused, errors: [] }).value, "0 of 5 steps, stopped on an Instagram refusal at instagram sign-in");
});

test("the proxy part holds only for an answer the proxy sweep sent from a saved session", () => {
  assert.equal(parts(AUTOPAIR, E2E).proxy.ok, true);
  const byBrowser = parts(AUTOPAIR, { ...E2E, proxyReply: { id: "m3", status: "sent", sentBy: { deviceId: "dev2" } } }).proxy;
  assert.equal(byBrowser.ok, false);
  assert.match(byBrowser.why, /sent by device dev2, not the proxy sweep/);
  assert.equal(parts(AUTOPAIR, { ...E2E, proxyReplyMode: { ok: false, sessionId: null, savedAt: null } }).proxy.ok, false);
  assert.equal(parts(AUTOPAIR, { ...E2E, proxyReply: { id: "m3", status: "failed", errorCode: "send_error", sentBy: { deviceId: null } } }).proxy.ok, false);
});

test("24 h counts take extension rows of the last day by their last attempt", () => {
  const row = (id: string, status: string, hoursAgo: number, extra: Partial<DmRow> = {}): DmRow =>
    ({ _id: id, _creationTime: NOW - 72 * HOUR, status, orgId: "org", queue: { transport: "extension", lastAttemptAt: NOW - hoursAgo * HOUR }, ...extra });
  const counts = errorCounts({
    messages: [
      row("a", "delivery_unknown", 2), row("b", "delivery_unknown", 30), row("c", "scheduled", 1, { errorCode: "send_restricted" }),
      row("d", "delivery_unknown", 1, { queue: { transport: "fleet", lastAttemptAt: NOW - HOUR } }),
    ],
    devices: [
      { _id: "d1", orgId: "org", updatedAt: NOW - HOUR, unregistered: [{ platformUserId: "1", username: null, reason: "unknown_username" }, { platformUserId: "2", username: "x", reason: "limit" }] },
      { _id: "d2", orgId: "org", updatedAt: NOW - 30 * HOUR, unregistered: [{ platformUserId: "3", username: null, reason: "unknown_username" }] },
    ],
  }, NOW);
  assert.deepEqual(counts.maybeSent.map(r => r._id), ["a"]);
  assert.deepEqual(counts.restricted.map(r => r._id), ["c"]);
  assert.deepEqual(counts.unknown.map(u => u.platformUserId), ["1"]);
});

test("n counts each metric's sample, and a run whose world never came up reads n 0 for e2e_pass (c249, 11-26)", () => {
  const row: DmRow = { _id: "a", _creationTime: NOW - HOUR, status: "sent", orgId: "org", queue: { transport: "extension", lastAttemptAt: NOW - HOUR } };
  const rows = { messages: [row], devices: [{ _id: "d1", orgId: "org", updatedAt: NOW - HOUR }], truncated: false };
  assert.deepEqual(report({ now: NOW, rows, errors: [] }).n, { e2e_pass: 0, maybe_sent_24h: 1, send_restricted_24h: 1, unknown_username_24h: 1 });
  assert.deepEqual(report({ now: NOW, errors: [{ source: "staging rows", message: "convex data exited 1" }] }).n, { e2e_pass: 0, maybe_sent_24h: 0, send_restricted_24h: 0, unknown_username_24h: 0 });
  assert.equal(report({ now: NOW, autopair: AUTOPAIR, e2e: E2E, rows, errors: [] }).n.e2e_pass, 1);
});

// d1 on 11-29: the autopair rig stopped at sign-in, staging held no extension DM of 24 h, and the counts read 0 on n 0 with no word why.
test("counts on n 0 from rows that loaded flag an outside_wait that names the wait, unless the precheck itself has a gap", () => {
  const old: DmRow = { _id: "a", _creationTime: NOW - 30 * 24 * HOUR, status: "sent", orgId: "org", queue: { transport: "extension", lastAttemptAt: NOW - 30 * 24 * HOUR } };
  const rows = { messages: [old], devices: [{ _id: "d1", orgId: "org", updatedAt: NOW - 11 * 24 * HOUR }], truncated: false };
  const stopped: AutopairEvidence = { checks: [{ name: "jar A is signed in to Instagram", ok: false }], stoppedOn: { kind: "drawn" as "other", step: "instagram sign-in" } };
  const errors = [{ source: "sender" as const, message: "Connections lists no account" }];
  const out = report({ now: NOW, autopair: stopped, rows, errors });
  const wait = out.flagged?.find(s => s.kind === "outside_wait");
  assert.match(wait?.excerpt ?? "", /newest 09-30 12:00Z\) and 0 Chromes reported \(newest 10-19 12:00Z\)/);
  assert.match(wait?.excerpt ?? "", /rig stopped before it \(see e2e_pass\), so maybe_sent_24h, send_restricted_24h, unknown_username_24h wait on the next run that sends$/);
  assert.equal(out.metrics.e2e_pass, 0, "the rig's stop stays a miss");
  assert.ok(!out.flagged?.some(s => s.kind === "instagram_refused" || s.kind === "drawn"), "a load kind in stoppedOn is no Instagram refusal");
  const blocked = report({ now: NOW, sender: { username: "temariyunori", sentToday: 1, dailyLimit: 1 }, rows, errors: [] });
  assert.match(blocked.flagged?.find(s => s.kind === "outside_wait")?.excerpt ?? "", /sending rig did not run \(sender_daily_limit\)/);
  assert.equal(countsWait({ now: NOW, rows, errors: [{ source: "jars", message: "browser-jar answered 404" }] }, NOW), undefined, "a jars error is the precheck's to fix");
  assert.equal(countsWait({ now: NOW, autopair: AUTOPAIR, e2e: { firstOutreach: { id: "m1", status: "sent" } }, rows, errors: [] }, NOW), undefined, "a test DM the counts missed is a gap");
  assert.equal(countsWait({ now: NOW, autopair: stopped, errors: [] }, NOW), undefined, "rows that never loaded read source_error, not a wait");
  const fresh = { ...rows, messages: [{ ...old, queue: { transport: "extension", lastAttemptAt: NOW - HOUR } }], devices: [{ _id: "d1", orgId: "org", updatedAt: NOW - HOUR }] };
  assert.equal(countsWait({ now: NOW, autopair: stopped, rows: fresh, errors: [] }, NOW), undefined, "another org's send of 24 h is a sample");
});

test("a jar with a null ig_user_id is named by its ds_user_id cookie, as on 10-31 for 206", () => {
  const jar = (ig_user_id: string | null, cookies: BrowserJar["cookies"]): BrowserJar => ({ world: "prod", username: "temariyunori", ig_user_id, cookies, user_agent: "ua", valid: true, proxy_url: "http://exit:1" });
  assert.equal(jarIgUserId(jar(null, [{ name: "csrftoken", value: "x" }, { name: "ds_user_id", value: "29063885913" }])), "29063885913");
  assert.equal(jarIgUserId(jar("29063885913", null)), "29063885913");
  assert.throws(() => jarIgUserId(jar(null, [])), /no ds_user_id/);
});

test("the helper waits on another copy of itself or a rig, never on itself or its own shell, and says how long it waited", () => {
  const lines = [
    "100 node --import tsx scripts/duties/dm-extension-works.ts",
    "90 sh -c cd x && OUTPUT_FILE=y node --import tsx scripts/duties/dm-extension-works.ts > z",
    "200 node --import tsx scripts/duties/dm-extension-works.ts",
    "300 node /repo/apps/dm-extension/tests/staging-real-ig.mjs --a jar",
    "400 node --test test/duty-dm-extension.test.ts",
    "500 node /repo/apps/dm-extension/tests/multi-account-real-ig.mjs --a jar",
  ].join("\n");
  assert.deepEqual(otherRuns(lines, new Set([100, 90])).map(line => line.split(" ")[0]), ["200", "300", "500"]);
  assert.deepEqual(otherRuns(lines.split("\n").slice(0, 2).join("\n"), new Set([100, 90])), []);
  // 11-24: a run from 15:27Z and the duty's rerun from 15:31Z each waited on the other for 47 min; only the later one waits now.
  const started = (pid: number) => ({ 100: 50, 200: 60 } as Record<number, number>)[pid] ?? 0;
  assert.deepEqual(otherRuns(lines, new Set([100, 90]), started, started(100)).map(line => line.split(" ")[0]), ["300", "500"]);
  assert.deepEqual(otherRuns(lines, new Set([200]), started, started(200)).map(line => line.split(" ")[0]), ["100", "90", "300", "500"]);
  const out = report({ now: NOW, autopair: AUTOPAIR, e2e: E2E, waited: { ms: 332_400, on: ["node --import tsx scripts/duties/dm-extension-works.ts"] }, errors: [] });
  assert.equal(out.metrics.e2e_pass, 1);
  assert.ok(out.flagged?.some(slice => slice.kind === "waited" && slice.excerpt.startsWith("waited 332 s")));
});

test("jars writes each account as the crawler answers it and names its world and exit host", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "dm-ext-jars-"));
  const answer = (username: string, valid = true): BrowserJar =>
    ({ world: "prod", username, ig_user_id: null, cookies: [{ name: "ds_user_id", value: `${username}-id` }], user_agent: "ua", valid, proxy_url: `http://${username}:p@proxy.geonode.io:10000` });
  const asked: string[] = [];
  const read = async (username: string) => {
    asked.push(username);
    return answer(username, username === "temariyunori");
  };
  try {
    const out = await jars(tmp, read);
    assert.deepEqual(asked, ["temariyunori", "kokomi.yua"]);
    assert.equal(out.accounts, "sender @temariyunori is prod on exit proxy.geonode.io:10000; replier @kokomi.yua is prod on exit proxy.geonode.io:10000");
    assert.equal(out.files.senderIgId, "temariyunori-id");
    assert.equal(JSON.parse(await readFile(out.files.replier, "utf8")).proxy_url, "http://kokomi.yua:p@proxy.geonode.io:10000");
    assert.deepEqual(out.notes, ["prod @kokomi.yua has a jar the crawler marked invalid"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// c229 (11-20): the d1 test jars sat on the box address .244 after 23 of the 24 box accounts were suspended on 11-19.
test("browser-jar reads hold each account in its role, and a jar whose exit is not GeoNode or any non-200 throws before a browser opens", async () => {
  const jar = (username: string, proxy_url: string) => new Response(JSON.stringify({ ok: true, data: { world: "prod", username, ig_user_id: "2", cookies: [], user_agent: "ua", valid: true, proxy_url } }));
  const answers: Record<string, () => Response> = {
    "kokomi.yua": () => jar("kokomi.yua", "http://u:p@proxy.geonode.io:10000"),
    "aoi.otoha": () => jar("aoi.otoha", "http://u:p@premium-residential.geonode.com:9000"),
    lookalike: () => jar("lookalike", "http://u:p@proxy.geonode.io.example.net:10000"),
    server: () => jar("server", "http://u:p@us-metal01.tail0c093d.ts.net:7244"),
    parked: () => new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "neither world holds a serving jar of @parked" } }), { status: 404 }),
    broken: () => new Response("oops", { status: 500 }),
  };
  const holds: Record<string, string | null> = {};
  const read = jarReader("key", (async (url: string) => {
    const params = new URL(url).searchParams;
    holds[params.get("username") ?? ""] = params.get("hold");
    return answers[params.get("username") ?? ""]!();
  }) as typeof fetch);
  assert.equal((await read("kokomi.yua", "dm-extension-replier")).proxy_url, "http://u:p@proxy.geonode.io:10000");
  assert.deepEqual(holds, { "kokomi.yua": "dm-extension-replier" });
  assert.equal((await read("aoi.otoha")).proxy_url, "http://u:p@premium-residential.geonode.com:9000");
  await assert.rejects(read("lookalike"), { message: "@lookalike exit proxy.geonode.io.example.net is not GeoNode" });
  await assert.rejects(read("server"), { message: "@server exit us-metal01.tail0c093d.ts.net is not GeoNode" });
  await assert.rejects(read("parked"), /browser-jar @parked answered 404/);
  await assert.rejects(read("broken"), /browser-jar @broken answered 500/);
});

test("a run stopped by a slow exit names it in a slow_exit slice and in each failed part, and a refusal in an instagram_refused slice", () => {
  const slow: E2eEvidence = {
    connectionsRow: "@temariyunori",
    firstOutreach: { id: "m1", status: "scheduled", threadId: "t1" },
    stoppedOn: { kind: "slow_exit", step: "test DM", causeStep: "test DM", code: 11, exit: "residential-unlimited-us-08-proxy.geonode.io", reason: "A's Instagram tab was still loading when the wait ended" },
  };
  const out = report({ now: NOW, autopair: AUTOPAIR, e2e: slow, errors: [] });
  assert.equal(out.metrics.e2e_pass, 0);
  const slice = out.flagged?.find(s => s.kind === "slow_exit");
  assert.ok(slice?.excerpt.startsWith("the e2e rig failed on a slow Instagram exit at test DM, not on the extension: A's Instagram tab"));
  assert.ok(out.flagged?.some(s => s.kind === "e2e_part" && s.item === "sent" && s.excerpt.includes("stopped on a slow Instagram exit")));
  const refused = report({ now: NOW, autopair: { checks: [], stoppedOn: { kind: "instagram_refused", step: "instagram sign-in", reason: "Instagram sent the page to /challenge/" } }, errors: [] });
  assert.ok(refused.flagged?.some(s => s.kind === "instagram_refused" && s.excerpt.includes("/challenge/")));
  assert.ok(!refused.flagged?.some(s => s.kind === "slow_exit"));
  const other = report({ now: NOW, autopair: AUTOPAIR, e2e: { ...slow, stoppedOn: { kind: "other", step: "connect", code: 3 } }, errors: [] });
  assert.ok(!other.flagged?.some(s => s.kind === "slow_exit" || s.kind === "instagram_refused"));
});

// d1 on 11-10 06:49Z: the lapsed GeoNode account's gateway opened no tunnel, and the run read both accounts as signed out on a slow exit.
test("a run stopped by a down gateway names it in an exit_down slice and in each failed part", () => {
  const reason = "residential-unlimited-us-08-proxy.geonode.io:12001 opened 0 of 5 tunnels (no TCP answer in 30 s) for the account's session";
  const out = report({ now: NOW, autopair: { checks: [], stoppedOn: { kind: "exit_down", step: "instagram sign-in", reason } }, errors: [] });
  assert.equal(out.metrics.e2e_pass, 0);
  assert.ok(out.flagged?.some(s => s.kind === "exit_down" && s.excerpt.includes("opened no tunnel, not on the extension") && s.excerpt.includes("0 of 5 tunnels")));
  assert.ok(out.flagged?.some(s => s.kind === "e2e_part" && s.item === "pair" && s.excerpt.includes("stopped on a proxy gateway that opened no tunnel")));
});

test("the rigs end their Instagram waits the tail before the budget runs out", () => {
  assert.equal(rigDeadline(NOW, 1_800_000), NOW + 1_800_000 - TAIL_MS);
});

test("listOutreach's answer gives its accounts, and an error answer throws with call.mjs's errorMessage", () => {
  const account = { platformUserId: "1", username: "a", sentToday: 2, dailyLimit: 8 };
  assert.deepEqual(outreachAccounts(JSON.stringify({ status: "success", value: { accounts: [account], devices: [] } })), [account]);
  assert.throws(() => outreachAccounts(JSON.stringify({ status: "error", errorMessage: "Uncaught ConvexError: unauthenticated" })), /search\/dmSenders:listOutreach answered error: Uncaught ConvexError: unauthenticated/);
  assert.throws(() => outreachAccounts(JSON.stringify({ status: "success", value: null })), /answered success/);
});
