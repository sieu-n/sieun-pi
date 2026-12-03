// Owner 10-18 (goal p16): the chat page feels fast from the Mac and never breaks; these cases pin how the Chat page from the Mac duty reads its sources.
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { Repl } from "../scripts/duties/aside-repl.ts";
import { browseInAside, PROBE_LIB, type ProbeConfig } from "../scripts/duties/chat-page-mac-probe.ts";
import { archiveLeftovers, browserReadings, droppedBeforeLogin, daemonRoundTrip, median, parseLoadavg, probeLeftovers, probeName, releaseBreaks, releaseDuring, replyExtra, runAway, sendProbe, type SendTiming } from "../scripts/duties/chat-page-mac.ts";
import { MAC_HOST, macAwayItem, macTailnet } from "../scripts/duties/mac-reach.ts";
import { HOST_AWAY } from "../src/shared/chat-duties.ts";

const at = Date.parse("2026-10-19T15:00:00Z");

test("median", () => {
  assert.equal(median([]), undefined);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

// 12-03 05:12Z: ping from the busy Mac read 1447 ms while the chat's get_queue calls to its daemon took 232 to 238 ms.
test("the round trip is the chat's own get_queue calls to the Mac during the sends", () => {
  const call = (ts: string, ms: number, extra: Record<string, unknown> = {}) => JSON.stringify({ ts, src: "chat", method: "get_queue", target: "a8d5a5f6488a", host: "mac", ms, outcome: "ok", ...extra });
  const from = Date.parse("2026-12-03T05:15:50Z");
  const to = Date.parse("2026-12-03T05:16:30Z");
  const lines = [
    call("2026-12-03T05:12:16.120Z", 1731),
    call("2026-12-03T05:15:53.400Z", 235),
    call("2026-12-03T05:15:55.175Z", 232),
    "not json",
    call("2026-12-03T05:15:55.310Z", 238),
    call("2026-12-03T05:15:55.341Z", 900, { host: undefined }),
    call("2026-12-03T05:15:55.400Z", 10_000, { outcome: "timeout" }),
    call("2026-12-03T05:15:55.421Z", 9_000, { method: "get_connection_state" }),
    call("2026-12-03T05:16:31.000Z", 2_000),
  ];
  assert.deepEqual(daemonRoundTrip(lines, "mac", from, to), { ms: 235, calls: 3 });
  assert.equal(daemonRoundTrip(lines.slice(0, 3), "mac", from, to), undefined, "two calls are too few");
  assert.equal(daemonRoundTrip(lines, "us-metal01", from, to), undefined);
});

test("an ssh the Mac dropped before login is told apart from a failed command", () => {
  assert.equal(droppedBeforeLogin("timeout 40 ssh -o: kex_exchange_identification: read: Connection reset by peer\r\nConnection reset by 100.66.173.18 port 22"), true);
  assert.equal(droppedBeforeLogin("timeout 40 ssh -o: Connection closed by 100.66.173.18 port 22"), true);
  assert.equal(droppedBeforeLogin("timeout 40 ssh -o: cat: .prime/agent/sessions/x.jsonl: No such file or directory"), false);
  assert.equal(droppedBeforeLogin("timeout 40 ssh -o: ssh: connect to host 100.66.173.18 port 22: Operation timed out"), false);
});

test("cold loads take the median shown time in seconds, and a switch that never painted counts as the timeout", () => {
  const { load, tabs } = browserReadings({
    loads: [{ shown: 1619.6 }, { shown: 1493.7 }, { shown: null }, { error: "page.goto: net::ERR_TIMED_OUT" }, { shown: 1540.7, banner: "The Prime Agent daemon is not reachable." }],
    tabs: { switches: [{ id: "a", ms: 7.3 }, { id: "b", ms: 46 }, { id: "c", ms: null }], banner: null },
    load: 6.37,
  }, at, 10_000);
  assert.equal(load.value, 1.54);
  assert.equal(tabs.value, 46);
  assert.deepEqual(load.flagged.map(item => item.kind), ["cold_load", "cold_load_failed", "cold_load_failed", "banner_now"]);
  assert.match(load.flagged[0]!.excerpt, /3 of 5 cold loads showed the chat, median 1541 ms, worst 1620 ms; Mac 1-min load 6.4/);
  assert.equal(load.flagged[2]!.excerpt, "page.goto: net::ERR_TIMED_OUT");
  assert.deepEqual(tabs.flagged.map(item => [item.kind, item.item]), [["tab_switch", undefined], ["tab_switch_stuck", "c"]]);
});

test("each unprimed switch names where its prefetch was at the click, and the summary counts the primed ones", () => {
  const { tabs } = browserReadings({
    loads: [{ shown: 900 }],
    tabs: { switches: [
      { id: "a", ms: 8, primed: true, frame: { startMs: -2090, sentMs: -2089, firstByteMs: -1880, endMs: -1878 } },
      { id: "b", ms: 363, primed: false, frame: { startMs: -927, sentMs: -224, firstByteMs: 101, endMs: 103 } },
      { id: "c", ms: 214, primed: false, frame: null },
    ], banner: null, settle: { frames: 2, medianMs: 920 } },
  }, at, 10_000);
  assert.equal(tabs.value, 214);
  assert.match(tabs.flagged[0]!.excerpt, /3 cold tab switches, median 214 ms, worst 363 ms; 1 of 3 chats primed before the click; 2 first frames back when the clicks began, median 920 ms each/);
  assert.deepEqual(tabs.flagged.slice(1).map(item => [item.kind, item.item]), [["tab_switch_unprimed", "b"], ["tab_switch_unprimed", "c"]]);
  assert.equal(tabs.flagged[1]!.excerpt, "chat b painted in 363 ms from its feed's snapshot: its prefetch started 927 ms before the click and came back 103 ms after the click: " +
    "703 ms before the page sent it, 325 ms to the first byte, 2 ms to the last");
  assert.equal(tabs.flagged[2]!.excerpt, "chat c painted in 214 ms from its feed's snapshot: no first-frame prefetch of it came back by the paint");
});

test("the Mac's load comes from sysctl, and each Aside load says where its assets came from and how its time was read (c177, 10-27)", () => {
  assert.equal(parseLoadavg("{ 5.98 9.31 11.52 }\n"), 5.98);
  assert.equal(parseLoadavg("sysctl: unknown oid"), undefined);
  const { load } = browserReadings({
    loads: [{ shown: 406, via: "watch", cachedAssets: 18, fetchedAssets: 0 }, { shown: 450, via: "first paint", cachedAssets: 3, fetchedAssets: 15 }, { shown: 414 }],
    tabs: { switches: [{ id: "a", ms: 100 }] }, load: 12.56,
  }, at, 10_000);
  assert.equal(load.value, 0.41);
  assert.match(load.flagged[0]!.excerpt, /^3 of 3 cold loads showed the chat, median 414 ms, worst 450 ms; Mac 1-min load 12.6; 1 of 2 took every app asset from the browser's cache, 1 fetched some; 1 read at the first paint, since the lines had shown before the watcher went in$/);
});

const probeConfig: ProbeConfig = { url: "https://box.test/cap/?t=chat#chat", loads: 2, switches: 3, loadTimeoutMs: 20_000, switchTimeoutMs: 10_000, clickTimeoutMs: 5000, settleMs: 3000, gapMs: 300 };
const switched = (id: string, ms: number) => ({ id, ms, lines: 2, primed: true, frame: { startMs: -900, sentMs: -899, firstByteMs: -700, endMs: -698 } });

/** A fake Aside REPL that answers each probe call by its title, and records the titles in order. */
function fakeRepl(answer: (title: string, body: string) => unknown): Repl & { titles: string[] } {
  const titles: string[] = [];
  return {
    titles,
    async call<T>(title: string, body: string): Promise<T> {
      titles.push(title);
      const value = answer(title, body);
      if (value instanceof Error) throw value;
      return value as T;
    },
    stop() {},
  };
}

test("the probe's REPL side is plain JavaScript, and the Aside probe runs each load in its own call, then the switches, and closes its tab", async () => {
  assert.doesNotThrow(() => new Function(`return (async () => { ${PROBE_LIB} })`));
  let loads = 0;
  const repl = fakeRepl((title, body) => {
    if (title.startsWith("cold load")) return ++loads === 1 ? { shown: 406, via: "watch", complete: true, banner: null, cachedAssets: 18, fetchedAssets: 0 } : new Error("Error: page.goto: net::ERR_TIMED_OUT");
    if (title === "tab switches") {
      assert.match(body, /__chatProbe\.openSwitches\("https:\/\/box\.test\/cap\/\?t=chat#chat", \{.*"callMs":120000/);
      return { settle: { frames: 13, medianMs: 197 }, done: [switched("a", 100)], left: ["b", "c"] };
    }
    if (title === "more tab switches") {
      assert.match(body, /__chatProbe\.moreSwitches\(\["b","c"\]/);
      return { done: [switched("b", 104), switched("c", 98)], left: [] };
    }
    if (title === "read the banner") return null;
    return "ok";
  });
  const output = await browseInAside(repl, probeConfig);
  assert.deepEqual(repl.titles, ["define the chat page probe", "cold load 1", "cold load 2", "tab switches", "more tab switches", "read the banner", "close the switch tab"]);
  assert.deepEqual(output.loads, [{ shown: 406, via: "watch", complete: true, banner: null, cachedAssets: 18, fetchedAssets: 0 }, { error: "Error: page.goto: net::ERR_TIMED_OUT" }]);
  assert.deepEqual(output.tabs, { switches: [switched("a", 100), switched("b", 104), switched("c", 98)], banner: null, settle: { frames: 13, medianMs: 197 } });
  const { tabs } = browserReadings({ ...output, load: 5 }, at, 10_000);
  assert.equal(tabs.value, 100);
});

test("switches that fail still close the switch tab, and a call that fits no switch ends the switches with an error instead of looping", async () => {
  const failed = fakeRepl(title => title === "tab switches" ? new Error("Error: the sidebar listed 2 chats within 20000 ms, fewer than 4") : "ok");
  const first = await browseInAside(failed, { ...probeConfig, loads: 0 });
  assert.deepEqual(first.tabs, { error: "Error: the sidebar listed 2 chats within 20000 ms, fewer than 4" });
  assert.equal(failed.titles.at(-1), "close the switch tab");
  const stuck = fakeRepl(title => title === "tab switches" ? { settle: { frames: 0, medianMs: null }, done: [], left: ["a"] } : title === "more tab switches" ? { done: [], left: ["a"] } : "ok");
  const second = await browseInAside(stuck, { ...probeConfig, loads: 0 });
  assert.deepEqual(second.tabs, { error: "no switch fits in one 120 s REPL call" });
  assert.equal(stuck.titles.at(-1), "close the switch tab");
});

test("a dropped connection to Aside on the first try of the tab switches gives a second try in a new tab, which yields the measured value", async () => {
  let tries = 0;
  const repl = fakeRepl(title => {
    if (title === "tab switches") return ++tries === 1 ? new Error("fetch failed: other side closed") : { settle: { frames: 12, medianMs: 210 }, done: [switched("a", 131), switched("b", 140), switched("c", 120)], left: [] };
    if (title === "read the banner") return null;
    return "ok";
  });
  const output = await browseInAside(repl, { ...probeConfig, loads: 0 });
  assert.deepEqual(repl.titles, ["define the chat page probe", "tab switches", "close the switch tab", "define the chat page probe again", "tab switches", "read the banner", "close the switch tab"]);
  assert.deepEqual(output.tabs, { switches: [switched("a", 131), switched("b", 140), switched("c", 120)], banner: null, settle: { frames: 12, medianMs: 210 } });
  const { tabs } = browserReadings({ ...output, load: 5 }, at, 10_000);
  assert.equal(tabs.value, 131);
});

test("a second dropped connection, or a failure that is no dropped connection, leaves the switches unmeasured with no time", async () => {
  const twice = fakeRepl(title => title === "tab switches" ? new Error("fetch failed: other side closed") : "ok");
  const dropped = await browseInAside(twice, { ...probeConfig, loads: 0 });
  assert.deepEqual(dropped.tabs, { error: "fetch failed: other side closed, on a second try after the first dropped (fetch failed: other side closed)" });
  assert.equal(twice.titles.filter(title => title === "tab switches").length, 2);
  assert.equal(browserReadings({ ...dropped, load: 5 }, at, 10_000).tabs.value, undefined);
  const sidebar = fakeRepl(title => title === "tab switches" ? new Error("Error: the sidebar listed 2 chats within 20000 ms, fewer than 4") : "ok");
  await browseInAside(sidebar, { ...probeConfig, loads: 0 });
  assert.equal(sidebar.titles.filter(title => title === "tab switches").length, 1);
});

test("tab switches that did not run leave the metric out with a source error", () => {
  const { tabs } = browserReadings({ loads: [{ shown: 900 }], tabs: { error: "locator.click: Timeout 5000ms exceeded" } }, at, 10_000);
  assert.equal(tabs.value, undefined);
  assert.equal(tabs.flagged[0]!.kind, "source_error");
});

const entry = (role: string, timestamp: string, text: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "message", timestamp, message: { role, content: [{ type: "text", text }], ...extra } });

test("the extra wait is the box's wait less the Mac's own turn, in round trips, and an error reply is timed and listed", () => {
  const session = [
    JSON.stringify({ type: "session", id: "x" }),
    entry("user", "2026-10-19T15:10:00.000Z", "chat page probe aaaa. Reply with exactly: ok"),
    entry("assistant", "2026-10-19T15:10:02.000Z", "ok", { stopReason: "stop" }),
    entry("user", "2026-10-19T15:10:10.000Z", "chat page probe bbbb. Reply with exactly: ok"),
    entry("assistant", "2026-10-19T15:10:13.000Z", "ok", { stopReason: "stop" }),
    entry("user", "2026-10-19T15:10:20.000Z", "chat page probe cccc. Reply with exactly: ok"),
    entry("assistant", "2026-10-19T15:10:20.100Z", "", { stopReason: "error", errorMessage: "pi-pool: this session waits for its slot" }),
  ].join("\n");
  const sends: SendTiming[] = [
    { marker: "chat page probe aaaa.", sentAt: 1_000, firstTokenAt: 1_000 + 2_000 + 380 },
    { marker: "chat page probe bbbb.", sentAt: 5_000, firstTokenAt: 5_000 + 3_000 + 190 },
    { marker: "chat page probe cccc.", sentAt: 9_000, firstTokenAt: 9_000 + 100 + 950 },
    { marker: "chat page probe dddd.", sentAt: 9_000, firstTokenAt: 9_500 },
  ];
  const reading = replyExtra(sends, session, 190, at);
  assert.equal(reading.value, 2);
  assert.deepEqual(reading.flagged.map(item => item.kind), ["reply", "reply", "reply_error", "reply", "reply_unmatched"]);
  assert.match(reading.flagged[0]!.excerpt, /first reply frame on the box 2380 ms after the send, the Mac's own turn 2000 ms, extra 380 ms = 2.00 round trips of 190 ms/);
  assert.match(reading.flagged[2]!.excerpt, /waits for its slot/);
});

test("a Mac turn that ends on dhx.3's credential wait marker is timed and listed as a pool wait, not a reply error (p692 hook, 10-20)", () => {
  const marker = { stopReason: "error", errorMessage: "API key for provider \"anthropic\" is temporarily unavailable until 2026-10-20T17:32:00.000Z: waiting for an account slot",
    diagnostics: [{ type: "provider_stream_failure", details: { kind: "credential_unavailable", retryAtMs: Date.parse("2026-10-20T17:32:00.000Z"), retryAfterMs: 111860 } }] };
  const session = [
    entry("user", "2026-10-20T17:30:07.900Z", "chat page probe eeee. Reply with exactly: ok"),
    entry("assistant", "2026-10-20T17:30:08.140Z", "", marker),
  ].join("\n");
  const reading = replyExtra([{ marker: "chat page probe eeee.", sentAt: 1_000, firstTokenAt: 1_000 + 240 + 380 }], session, 190, at);
  assert.deepEqual(reading.flagged.map(item => item.kind), ["reply_pool_wait", "reply"]);
  assert.match(reading.flagged[0]!.excerpt, /waits for its pi-pool slot until 2026-10-20T17:32:00.000Z/);
});

test("a Mac turn whose error text names pi-pool's slot time, with no marker, is listed as a pool wait (11-12 10:36Z)", () => {
  const said = { stopReason: "error", errorMessage: "API key for provider \"anthropic\" is temporarily unavailable until 2026-11-12T18:19:30.000Z: waiting for an account slot pi-pool: this session waits for its slot at 2026-11-12T18:19:30.000Z. Try again in 1 minute." };
  const session = [
    entry("user", "2026-11-12T10:36:30.000Z", "chat page probe ffff. Reply with exactly: ok"),
    entry("assistant", "2026-11-12T10:36:31.400Z", "", said),
  ].join("\n");
  const reading = replyExtra([{ marker: "chat page probe ffff.", sentAt: 1_000, firstTokenAt: 1_000 + 1_400 + 300 }], session, 190, at);
  assert.deepEqual(reading.flagged.map(item => item.kind), ["reply_pool_wait", "reply"]);
  assert.match(reading.flagged[0]!.excerpt, /until 2026-11-12T18:19:30.000Z/);
});

test("the create send is timed from before its POST, listed as a new thread and left out of the median", async t => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const answer = () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ id: "01a15666-0000-7000-8000-000000000001" })); };
      if (req.url!.endsWith("/api/threads")) setTimeout(answer, 400); else answer();
    });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", socket => socket.on("message", data => {
    const { sub } = JSON.parse(data.toString()) as { sub: number };
    const frame = (type: string, message?: Record<string, unknown>) => socket.send(JSON.stringify({ event: "thread", sub, data: { type: "event", event: { type, ...(message ? { message } : {}) } } }));
    frame("message_update", { role: "assistant", content: [{ type: "text", text: "ok" }] });
    frame("auto_retry_start");
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { sockets.close(); server.close(); });
  const { sends } = await sendProbe({ port: (server.address() as AddressInfo).port, capability: "cap", csrfToken: "token" }, 1_000);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.create, true);
  assert.ok(sends[0]!.firstTokenAt - sends[0]!.sentAt >= 400, `the create send read ${sends[0]!.firstTokenAt - sends[0]!.sentAt} ms, so it was timed after its POST answered`);
  const session = [entry("user", "2026-10-19T22:05:00.000Z", sends[0]!.marker), entry("assistant", "2026-10-19T22:05:00.100Z", "ok", { stopReason: "stop" }),
    entry("user", "2026-10-19T22:05:10.000Z", "chat page probe bbbb."), entry("assistant", "2026-10-19T22:05:12.000Z", "ok", { stopReason: "stop" })].join("\n");
  const reading = replyExtra([...sends, { marker: "chat page probe bbbb.", sentAt: 0, firstTokenAt: 2_190 }], session, 190, at);
  assert.equal(reading.value, 1);
  assert.deepEqual(reading.flagged.map(item => item.kind), ["reply_new_thread", "reply"]);
});

test("with no follow-up timed, the create send's reading is the value as their upper bound (11-15 07:06 slot wait)", () => {
  const said = { stopReason: "error", errorMessage: "pi-pool: this session waits for its slot at 2026-11-14T23:10:30.000Z. Try again in 1 minute." };
  const session = [entry("user", "2026-11-14T22:06:30.000Z", "chat page probe 704e. Reply with exactly: ok"), entry("assistant", "2026-11-14T22:06:31.309Z", "", said)].join("\n");
  const reading = replyExtra([{ marker: "chat page probe 704e.", sentAt: 1_000, firstTokenAt: 1_000 + 1_602, create: true }], session, 194, at);
  assert.equal(reading.value, 1.5);
  assert.deepEqual(reading.flagged.map(item => item.kind), ["reply_pool_wait", "reply_new_thread", "reply_create_only"]);
});

/** A fake chat service: `script` sends the first turn's frames; each follow-up prompt gets a user message, an "ok" reply and agent_end. */
async function fakeService(t: { after: (fn: () => unknown) => void }, script: (frame: (type: string, message?: Record<string, unknown>) => void, snapshot: (messages: Record<string, unknown>[]) => void) => void) {
  const posts: string[] = [];
  let frame: ((type: string, message?: Record<string, unknown>) => void) | undefined;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      posts.push(req.url!.replace(/^.*\/api\//, ""));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "01a15666-0000-7000-8000-000000000002" }));
      if (!req.url!.endsWith("/prompt") || !frame) return;
      const message = (JSON.parse(body) as { message: string }).message;
      setTimeout(() => {
        frame!("agent_start");
        frame!("message_start", { role: "user", content: [{ type: "text", text: message }] });
        frame!("message_update", { role: "assistant", content: [{ type: "text", text: "ok" }] });
        frame!("message_end", { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" });
        frame!("agent_end");
      }, 20);
    });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", socket => socket.on("message", data => {
    const { sub } = JSON.parse(data.toString()) as { sub: number };
    frame = (type, message) => socket.send(JSON.stringify({ event: "thread", sub, data: { type: "event", event: { type, ...(message ? { message } : {}) } } }));
    script(frame, messages => socket.send(JSON.stringify({ event: "thread", sub, data: { type: "snapshot", snapshot: { messages, streaming: false } } })));
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { sockets.close(); server.close(); });
  return { posts, port: (server.address() as AddressInfo).port };
}
const slotWait = { role: "assistant", content: [], stopReason: "error", errorMessage: "pi-pool: this session waits for its slot" };

test("after a first turn that ended in the slot wait, the follow-ups go once the retried turn ends with no error, and the new-thread send keeps its first frame", async t => {
  const { posts, port } = await fakeService(t, frame => {
    frame("message_end", slotWait);
    frame("agent_end");
    frame("auto_retry_start");
    setTimeout(() => {
      frame("agent_start");
      frame("message_update", { role: "assistant", content: [{ type: "text", text: "ok" }] });
      frame("message_end", { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" });
      frame("agent_end");
    }, 2000);
  });
  const started = Date.now();
  const { sends } = await sendProbe({ port, capability: "cap", csrfToken: "token" }, 20_000);
  assert.deepEqual(sends.map(send => Boolean(send.create)), [true, false, false, false]);
  assert.ok(sends[0]!.firstTokenAt - started < 1000, "the new-thread send was timed from the retried turn instead of its first frame");
  assert.equal(posts.filter(path => path.endsWith("/prompt")).length, 3);
});

test("a subscribe snapshot that already holds the slot-wait error also holds the follow-ups until the retried turn ends with no error", async t => {
  let retried = 0;
  const { posts, port } = await fakeService(t, (frame, snapshot) => {
    snapshot([{ role: "user", content: [] }, slotWait]);
    setTimeout(() => {
      frame("agent_end");
      frame("auto_retry_end");
      setTimeout(() => {
        retried = Date.now();
        frame("agent_start");
        frame("message_end", { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" });
        frame("agent_end");
      }, 2500);
    }, 200);
  });
  const { sends } = await sendProbe({ port, capability: "cap", csrfToken: "token" }, 20_000);
  assert.deepEqual(sends.map(send => Boolean(send.create)), [true, false, false, false]);
  assert.ok(retried > 0 && sends[1]!.sentAt >= retried, "a follow-up went before the retried turn ended");
  assert.equal(posts.filter(path => path.endsWith("/prompt")).length, 3);
});

// 12-03 05:27Z: the slot came at 05:36Z, two token hook errors followed, and the reply at 05:37:45Z left the follow-ups no time in 10 min.
test("a slot the pool names past the first frame's bound still gets the follow-ups, once its retried turn ends with no error", async t => {
  const slotAt = new Date(Date.now() + 1_500).toISOString();
  const { posts, port } = await fakeService(t, frame => {
    frame("message_end", { ...slotWait, errorMessage: `pi-pool: this session waits for its slot at ${slotAt}.` });
    frame("agent_end");
    frame("auto_retry_start");
    setTimeout(() => {
      frame("agent_start");
      frame("message_end", { role: "assistant", content: [], stopReason: "error", errorMessage: "pi-pool: the token hook gave no token; the retry uses a new hook run." });
      frame("agent_end");
      setTimeout(() => {
        frame("agent_start");
        frame("message_update", { role: "assistant", content: [{ type: "text", text: "ok" }] });
        frame("message_end", { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" });
        frame("agent_end");
      }, 500);
    }, 2_000);
  });
  const { sends } = await sendProbe({ port, capability: "cap", csrfToken: "token" }, 1_000, null, 20_000);
  assert.deepEqual(sends.map(send => Boolean(send.create)), [true, false, false, false]);
  assert.equal(posts.filter(path => path.endsWith("/prompt")).length, 3);
});

test("a slot wait that outlasts the new thread's bound sends no follow-up, so the new-thread send is still read", async t => {
  const { posts, port } = await fakeService(t, frame => {
    frame("message_end", slotWait);
    frame("agent_end");
    frame("auto_retry_start");
  });
  const { sends } = await sendProbe({ port, capability: "cap", csrfToken: "token" }, 1_000);
  assert.deepEqual(sends.map(send => send.create), [true]);
  assert.deepEqual(posts.filter(path => path.endsWith("/prompt")), []);
});

test("the new-thread send asks for the spare first and starts with the start skill, as the owner's first messages do", async t => {
  const bodies: Record<string, unknown>[] = [], prewarms: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { if (req.url!.endsWith("/api/threads")) bodies.push(JSON.parse(body)); if (req.url!.endsWith("/api/new-chat/prewarm")) prewarms.push(JSON.parse(body)); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ id: "01a15666-0000-7000-8000-000000000003" })); });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", socket => socket.on("message", data => {
    const { sub } = JSON.parse(data.toString()) as { sub: number };
    const frame = (type: string, message?: Record<string, unknown>) => socket.send(JSON.stringify({ event: "thread", sub, data: { type: "event", event: { type, ...(message ? { message } : {}) } } }));
    frame("message_update", { role: "assistant", content: [{ type: "text", text: "ok" }] });
    frame("auto_retry_start");
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { sockets.close(); server.close(); });
  const { sends } = await sendProbe({ port: (server.address() as AddressInfo).port, capability: "cap", csrfToken: "token" }, 1_000, "poteto-mode");
  assert.deepEqual(prewarms, [{ host: "mac", cwd: "/Users/sieunpark", provider: "anthropic", modelId: "claude-opus-5-5", thinkingLevel: "off" }], "the spare is asked for before the send");
  assert.match(String(bodies[0]!.message), new RegExp(`^/skill:poteto-mode ${sends[0]!.marker.replace(".", "\\.")} Reply with exactly: ok$`));
  // The daemon refuses a rename to a taken name, and the minute-only "chat page probe 22:07" of 11-24 was an earlier day's.
  assert.equal(bodies[0]!.name, probeName(sends[0]!.marker.slice("chat page probe ".length, -1)), "the name carries the run's marker, so no other probe has it");
  assert.equal(bodies[0]!.name, `${sends[0]!.marker.slice(0, -1)} ${hostname()}:${process.pid}`);
});

// Rows as the Mac's catalog copy listed them on 11-24 (~/.cache/sieun-pi/hosts/mac.sessions.json), cut to the fields the sweep reads.
const copyRows = [
  { lifecycle: "live", sessionId: "01a1f0b2-77e2-75ff-837b-4c709d3c0bb2", firstMessage: "chat page probe 9a397786. Reply with exactly: ok" },
  { lifecycle: "live", sessionId: "01a157f7-6314-7133-b8f3-195f3f0f4a7d", sessionName: "chat page probe 06:19", firstMessage: "chat page probe 072038bf. Reply with exactly: ok" },
  { lifecycle: "archived", sessionId: "01a20a74-5f19-752f-ab88-d775f8b07f1c", firstMessage: "chat page probe c530facc. Reply with exactly: ok" },
  { lifecycle: "live", sessionId: "01a15427-145f-751d-ba15-d27b6c30f65f", sessionName: "sep launch!! (product guy)", firstMessage: "[check-in] Check-in: nudged job mac cell tables wipe" },
  { lifecycle: "live", sessionId: "01a20f9b-d1a7-7608-9c25-566b2967cf30", sessionName: "chat page probe 7ce5bdb5 us-metal02:4242", firstMessage: "" },
  { lifecycle: "live", sessionId: "01a20f9c-0000-7000-8000-000000000001", sessionName: "chat page probe 1a2b3c4d us-metal02:4343", firstMessage: "" },
];

test("the sweep takes live probe threads whose run is gone and keeps a live run's thread, an archived one and the owner's", () => {
  const alive = (host: string, pid: number) => host === "us-metal02" && pid === 4343;
  assert.deepEqual(probeLeftovers(JSON.stringify({ version: 1, rows: copyRows }), alive),
    ["01a1f0b2-77e2-75ff-837b-4c709d3c0bb2", "01a157f7-6314-7133-b8f3-195f3f0f4a7d", "01a20f9b-d1a7-7608-9c25-566b2967cf30"]);
  assert.deepEqual(probeLeftovers("", alive), [], "a copy that is missing or cut reads as no leftovers");
});

test("a run archives the probe threads earlier runs left live through the chat service", async t => {
  const archived: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      archived.push(req.url!.replace(/^.*\/api\/threads\/|\/archive$/g, ""));
      res.writeHead(200, { "Content-Type": "application/json" }); res.end("{}");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const dir = await mkdtemp(join(tmpdir(), "probe-leftovers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const copy = join(dir, "mac.sessions.json");
  await writeFile(copy, JSON.stringify({ version: 1, rows: copyRows }));
  const ids = await archiveLeftovers({ port: (server.address() as AddressInfo).port, capability: "cap", csrfToken: "token" }, copy, (_host, pid) => pid === 4343);
  assert.deepEqual(ids, ["01a1f0b2-77e2-75ff-837b-4c709d3c0bb2", "01a157f7-6314-7133-b8f3-195f3f0f4a7d", "01a20f9b-d1a7-7608-9c25-566b2967cf30"]);
  assert.deepEqual(archived.sort(), [...ids].sort());
});

test("a subscribe that answers after the first turn ended reads its end from the snapshot and sends the follow-ups", async t => {
  const prompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.url!.endsWith("/prompt")) prompts.push(String((JSON.parse(body) as { message: string }).message));
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ id: "01a15666-0000-7000-8000-000000000004" }));
    });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", socket => socket.on("message", data => {
    const { sub } = JSON.parse(data.toString()) as { sub: number };
    socket.send(JSON.stringify({ event: "thread", sub, data: { type: "snapshot", snapshot: { streaming: null, retry: null, messages: [{ role: "user" }, { role: "assistant", stopReason: "stop" }] } } }));
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { sockets.close(); server.close(); });
  await assert.rejects(sendProbe({ port: (server.address() as AddressInfo).port, capability: "cap", csrfToken: "token" }, 1_000), /no user message/);
  assert.equal(prompts.length, 1, "the follow-up went at once, with no wait for an agent_end the snapshot already held");
});

const journal = (lines: string[]) => lines.map(line => `${line.slice(0, 32)} us-metal02 systemd[257985]: ${line.slice(33)}`).join("\n");

test("a release counts as broken when the service exits after its restart within the window, names the newest broken release as lastEventAt, and message drops do not count", () => {
  const text = journal([
    "2026-10-18T10:00:00.000000+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-18T10:00:02.000000+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T01:14:15.208612+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T01:14:17.349673+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T01:14:24.119495+00:00 sieun-pi-chat.service: Main process exited, code=exited, status=1/FAILURE",
    "2026-10-19T12:46:46.000000+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T12:46:49.000000+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T13:06:49.000000+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T13:06:51.000000+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T14:12:29.000000+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T14:12:31.000000+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
  ]);
  const reading = releaseBreaks(text, at);
  assert.equal(reading.value, 1);
  assert.deepEqual(reading.flagged.map(item => item.item ?? item.kind), ["2026-10-19T01:14:15.208Z", "releases"]);
  assert.match(reading.flagged[0]!.excerpt, /1 break, first Main process exited, code=exited, status=1\/FAILURE/);
  assert.equal(reading.flagged[1]!.excerpt, "4 chat releases in 24 h, 1 with a break");
  assert.equal(reading.lastEventAt, Date.parse("2026-10-19T01:14:15.208Z"));
});

test("with no break in 24 h, release_breaks_24h's lastEventAt is the newest release, since d9 read the count as a lagging window on 10-23 with none", () => {
  const text = journal([
    "2026-10-19T12:46:46.000000+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T12:46:49.000000+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T14:12:29.000000+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T14:12:31.000000+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
  ]);
  const reading = releaseBreaks(text, at);
  assert.equal(reading.value, 0);
  assert.equal(reading.lastEventAt, Date.parse("2026-10-19T14:12:29.000Z"));
  assert.equal(releaseBreaks("", at).lastEventAt, undefined);
});

test("a start that failed in systemd's setup is no break when the start after it runs, as at 09:29Z on 11-08, and is one when no start runs after it", () => {
  const release = [
    "2026-10-19T09:29:07.317679+00:00 Stopping sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T09:29:13.128532+00:00 Stopped sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T09:29:13.258648+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T09:29:13.364305+00:00 sieun-pi-chat.service: Main process exited, code=exited, status=219/CGROUP",
    "2026-10-19T09:29:13.364481+00:00 sieun-pi-chat.service: Failed with result 'exit-code'.",
  ];
  const served = journal([...release,
    "2026-10-19T09:29:13.745284+00:00 Stopped sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T09:29:13.750885+00:00 Started sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
  ]);
  assert.equal(releaseBreaks(served, at).value, 0);
  assert.equal(releaseBreaks(journal(release), at).value, 1);
  const failedAgain = journal([...release,
    "2026-10-19T09:29:23.750885+00:00 Starting sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T09:29:23.800000+00:00 sieun-pi-chat.service: Main process exited, code=exited, status=203/EXEC",
    "2026-10-19T09:29:33.750885+00:00 Starting sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
  ]);
  assert.equal(releaseBreaks(failedAgain, at).value, 1);
});

test("a reload counts as a release, and the handing-over chat's crash after it is its break, as at 21:55Z on 11-08", () => {
  const text = journal([
    "2026-10-19T08:50:53.000000+00:00 Reloading sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T08:50:53.010000+00:00 Reloaded sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T08:52:15.000000+00:00 sieun-pi-chat.service: Supervising process 3000200 which is not our child. We'll most likely not notice when it exits.",
    "2026-10-19T09:55:11.000000+00:00 Reloading sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-10-19T09:55:11.010000+00:00 Reloaded sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182.",
    "2026-10-19T09:55:14.000000+00:00 sieun-pi-chat.service: Main process exited, code=exited, status=1/FAILURE",
    "2026-10-19T09:55:25.000000+00:00 Starting sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
  ]);
  const reading = releaseBreaks(text, at);
  assert.equal(reading.value, 1);
  assert.equal(reading.lastEventAt, Date.parse("2026-10-19T09:55:11.000Z"));
  assert.match(reading.flagged[0]!.excerpt, /\(reload\): 1 break, first Main process exited, code=exited, status=1\/FAILURE/);
  assert.equal(reading.flagged[1]!.excerpt, "2 chat releases in 24 h, 1 with a break");
});

test("the Mac's tailnet state comes from its ssh address, so an asleep Mac reads as offline instead of two ssh timeouts", () => {
  const status = JSON.stringify({ Peer: {
    "nodekey:a": { HostName: "Sieun’s MacBook Pro", TailscaleIPs: ["100.66.173.18", "fd7a:115c:a1e0::1"], Online: false, LastSeen: "2026-10-24T06:10:00.1Z" },
    "nodekey:b": { HostName: "node", TailscaleIPs: ["100.94.58.72"], Online: true, LastSeen: "0001-01-01T00:00:00Z" },
  } });
  assert.deepEqual(macTailnet(status, "100.66.173.18"), { online: false, lastSeen: "2026-10-24T06:10:00.1Z" });
  assert.equal(macTailnet(status, "100.94.58.72")?.online, true);
  assert.equal(macTailnet(status, "100.1.2.3"), undefined);
  assert.equal(macTailnet("{}", "100.66.173.18"), undefined);
});

// From 10-23 08:21Z to 10-26 d2 read met on release_breaks_24h alone while the Mac slept through each 07:06 KST slot. An offline Mac is now a
// host_away item that names the hosts.json box, so the runner reruns the duty once Tailscale reads the Mac online.
test("an offline Mac is a host_away item for the hosts.json box mac, and an online or unknown Mac is none", () => {
  const status = (online: boolean) => JSON.stringify({ Peer: { "nodekey:a": { TailscaleIPs: ["100.66.173.18"], Online: online, LastSeen: "2026-10-26T15:20:00.1Z" } } });
  const item = macAwayItem(status(false), "100.66.173.18", "tab switch, cold load and the Mac chat reply wait are", at);
  assert.equal(item?.kind, HOST_AWAY);
  assert.equal(item?.host, MAC_HOST);
  assert.equal(item?.host, "mac");
  assert.match(item!.excerpt, /offline on the tailnet since 2026-10-26T15:20:00\.1Z, asleep or shut, so tab switch, cold load and the Mac chat reply wait are not measured; the duty reruns/);
  assert.equal(macAwayItem(status(true), "100.66.173.18", "x are", at), undefined);
  assert.equal(macAwayItem(status(false), "100.1.2.3", "x are", at), undefined);
});

test("a Mac that sleeps during the run reads as host_away when its reads failed and it answers no tailscale ping (11-04)", async () => {
  const asleep = { at, kind: HOST_AWAY, host: MAC_HOST, excerpt: "the Mac answered no ssh and no tailscale ping" };
  const before = { ...asleep, excerpt: "offline on the tailnet" };
  assert.deepEqual(await runAway(undefined, [new Error("aside mcp exited with code 255"), "rtt"], async () => asleep), asleep);
  assert.equal(await runAway(undefined, [new Error("aside mcp exited with code 255")], async () => undefined), undefined);
  let pinged = false;
  assert.equal(await runAway(undefined, [{ loads: [] }, "rtt"], async () => { pinged = true; return asleep; }), undefined);
  assert.equal(pinged, false);
  assert.deepEqual(await runAway(before, [new Error("x")], async () => asleep), before);
});

test("a browse that ran past its budget is a failed Mac read, so a Mac that dropped mid-browse reads as host_away (11-09 02:55Z)", async () => {
  const asleep = { at, kind: HOST_AWAY, host: MAC_HOST, excerpt: "the Mac answered no ssh and no tailscale ping" };
  const late = { loads: [{ shown: 1756 }, { error: "the Aside probe ran past 190 s" }], tabs: { error: "the Aside probe ran past 190 s" }, late: true };
  assert.deepEqual(await runAway(undefined, [late, "rtt"], async () => asleep), asleep);
});

test("a browse whose ssh dropped is a failed Mac read and scores no browser number, even when the Mac answers after (12-03 05:53Z)", async () => {
  const asleep = { at, kind: HOST_AWAY, host: MAC_HOST, excerpt: "the Mac answered no ssh and no tailscale ping" };
  const dropped = "aside mcp exited with code 255";
  const browse = { loads: [{ shown: 1859 }, ...Array.from({ length: 9 }, () => ({ error: dropped }))], tabs: { error: dropped } };
  assert.deepEqual(await runAway(undefined, [browse], async () => asleep), asleep);
  assert.equal(await runAway(undefined, [browse], async () => undefined), undefined);
  const { load, tabs } = browserReadings(browse, at, 5000);
  assert.equal(load.value, undefined);
  assert.equal(tabs.value, undefined);
  assert.deepEqual([...load.flagged, ...tabs.flagged].map(item => item.kind), ["source_error"]);
  assert.match(load.flagged[0]!.excerpt, /link to the Mac dropped mid-browse/);
});

test("a chat release inside the browse scores no browser number, as the reload at 06:00:38Z on 12-03 read 2.46 s", () => {
  const journal = [
    "2026-12-03T05:30:00.000000+00:00 us-metal02 systemd[8987]: Reloading sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
    "2026-12-03T06:00:38.630102+00:00 us-metal02 systemd[8987]: Reloading sieun-pi-chat.service - sieun-pi browser chat on 127.0.0.1:5182...",
  ].join("\n");
  const from = Date.parse("2026-12-03T06:00:12Z");
  const released = releaseDuring(journal, from, from + 190_000);
  assert.equal(released, Date.parse("2026-12-03T06:00:38.630Z"));
  assert.equal(releaseDuring(journal, from + 60_000, from + 190_000), undefined);
  const browse = { loads: [{ shown: 540 }, { shown: 9500 }], tabs: { switches: [{ id: "a", ms: 40 }] } };
  const { load, tabs } = browserReadings(browse, at, 5000, released);
  assert.equal(load.value, undefined);
  assert.equal(tabs.value, undefined);
  assert.deepEqual([...load.flagged, ...tabs.flagged].map(item => item.kind), ["source_error"]);
  assert.match(load.flagged[0]!.excerpt, /release at 2026-12-03T06:00:38.630Z mid-browse/);
  assert.equal(browserReadings(browse, at, 5000).load.value, 5.02);
  assert.deepEqual(browserReadings({ ...browse, retried: true }, at, 5000).load.flagged.map(item => item.kind), ["browse_retried", "cold_load"]);
});
