// Guards the off-box uptime page added after us-metal01 was down from 02:55Z to 05:01Z on 10-29 and nothing paged.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Metal01Path, metal01PathOf } from "../src/metal01-path.ts";
import { parseOwners } from "../src/alert-bridge.ts";
import { DOWN_MS, networkError, pageOwners, probeOnce, UPTIME_TARGETS, type TargetState, UptimeWatch, uptimeStep } from "../src/uptime-watch.ts";

const at = (time: string) => Date.parse(`2026-10-29T${time}Z`);
const crawler = UPTIME_TARGETS.find(target => target.name === "crawler")!;
const OPS = "01a0cc5e-0000-7000-8000-00000000f001";
/** The two routes of auto-sns-agent's owners.json that the targets' labels match, with test ids. */
const OWNERS = parseOwners({ owners: { "devops guy": OPS, "Crawler guy": "01a0cc5e-0000-7000-8000-00000000f002", "portal PM": "01a0cc5e-0000-7000-8000-00000000f003" },
  fallback: "devops guy", routes: [{ name: "crawler", match: { owner: "^crawler$" }, owner: "Crawler guy" },
    { name: "portal checks", match: { __alert_rule_uid__: "^api-portal-(customer|network)-" }, owner: "portal PM" }] });
const pageTo = (name: string) => pageOwners(UPTIME_TARGETS.find(target => target.name === name)!, OWNERS).map(owner => owner.session);

test("each target pages the owner owners.json routes its labels to, and the fallback owner", () => {
  assert.deepEqual(UPTIME_TARGETS.map(target => pageOwners(target, OWNERS).map(owner => owner.chat)), [["Crawler guy", "devops guy"], ["portal PM", "devops guy"]]);
  assert.deepEqual(pageOwners({ labels: {} }, OWNERS), [{ chat: "devops guy", session: OPS }]);
});

test("the 10-28 blip of 3 min 7 s does not page, and 5 min with no good answer pages once", () => {
  let state: TargetState = { lastPass: Date.parse("2026-10-28T03:14:31Z"), firstFail: null, lastFail: null, pagedAt: null };
  const sends: (string | null)[] = [];
  for (const time of ["03:15:01", "03:16:31", "03:17:31"]) {
    const step = uptimeStep(state, { startedAt: Date.parse(`2026-10-28T${time}Z`) - 30_000, at: Date.parse(`2026-10-28T${time}Z`), error: "HTTP 502" });
    state = step.state; sends.push(step.send);
  }
  const back = uptimeStep(state, { startedAt: Date.parse("2026-10-28T03:18:00Z"), at: Date.parse("2026-10-28T03:18:08Z"), error: null });
  assert.deepEqual([...sends, back.send], [null, null, null, null]);

  state = { lastPass: at("02:55:10"), firstFail: null, lastFail: null, pagedAt: null };
  const down: (string | null)[] = [];
  for (let ms = at("02:55:40"); ms <= at("03:01:10"); ms += 30_000) {
    const step = uptimeStep(state, { startedAt: ms, at: ms + 50, error: "fetch failed (ECONNREFUSED)" });
    state = step.state; down.push(step.send);
  }
  assert.equal(down.filter(send => send === "down").length, 1);
  assert.equal(state.pagedAt! - at("02:55:10") >= DOWN_MS, true);
  assert.equal(state.pagedAt! - at("02:55:10") < DOWN_MS + 30_000 + 50, true);
});

async function rig() {
  const dir = await mkdtemp(join(tmpdir(), "uptime-watch-"));
  const sent: { session: string; text: string }[] = [];
  let now = at("02:55:00");
  let failing = new Set<string>();
  const deps = { stateFile: join(dir, "uptime-watch.json"), overrideFile: join(dir, "uptime-targets.json"), log: () => {}, owners: async () => OWNERS,
    deliver: async (session: string, text: string) => { sent.push({ session, text }); },
    probe: async (_target: unknown, url: string) => failing.has(url) ? "HTTP 404" : null, now: () => now };
  return { dir, sent, deps, setNow: (ms: number) => { now = ms; }, fail: (urls: string[]) => { failing = new Set(urls); } };
}

test("a forced URL pages the owning chats and devops guy within the window, says it is a test, and clears", async () => {
  const { sent, deps, setNow, fail } = await rig();
  const forcedUrl = "https://crawler.virev.ai/__uptime-forced-failure";
  await writeFile(deps.overrideFile, JSON.stringify({ crawler: forcedUrl }));
  fail([forcedUrl]);
  const watch = new UptimeWatch(deps);
  for (let ms = at("02:55:00"); ms < at("03:00:00"); ms += 30_000) { setNow(ms); await watch.tick(); }
  assert.equal(sent.length, 0);
  setNow(at("03:00:00")); await watch.tick();
  assert.deepEqual(sent.map(send => send.session), pageTo("crawler"));
  assert.match(sent[0]!.text, /^\[uptime-down\] https:\/\/crawler\.virev\.ai\/__uptime-forced-failure has given no good answer since 02:55Z \(5 min\)/);
  assert.match(sent[0]!.text, /every customer crawl call through api\.virev\.ai fails/);
  assert.match(sent[0]!.text, /so this is a test\.$/);
  setNow(at("03:00:30")); await watch.tick();
  assert.equal(sent.length, 2);

  // A restart while it pages keeps the page, so the answer-again line still follows.
  fail([]);
  const restarted = new UptimeWatch(deps);
  setNow(at("03:01:00")); await restarted.tick();
  assert.equal(sent.length, 4);
  assert.match(sent[2]!.text, /^\[uptime-up\] https:\/\/crawler\.virev\.ai\/__uptime-forced-failure answers again at 03:01Z; it gave no good answer from 02:55Z \(6 min\)/);
  assert.equal(JSON.parse(await readFile(deps.stateFile, "utf8")).crawler.pagedAt, null);
});

test("a restart with no page starts fresh, so an old lastPass does not page at the first failure", async () => {
  const { sent, deps, setNow, fail } = await rig();
  await writeFile(deps.stateFile, JSON.stringify({ api: { lastPass: at("01:00:00"), firstFail: null, lastFail: null, pagedAt: null } }));
  fail(["https://api.virev.ai/openapi.json"]);
  setNow(at("03:00:00"));
  await new UptimeWatch(deps).tick();
  assert.equal(sent.length, 0);
});

test("probeOnce passes a good crawler body and names each kind of failure", async () => {
  let reply: [number, string] = [200, '{"status":"ok"}'];
  const server = createServer((_request, response) => { response.writeHead(reply[0], { "content-type": "application/json" }); response.end(reply[1]); });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/health`;
  try {
    assert.equal(await probeOnce(crawler, url), null);
    reply = [200, '{"status":"degraded"}'];
    assert.equal(await probeOnce(crawler, url), 'HTTP 200 with status="degraded"');
    reply = [503, "{}"];
    assert.equal(await probeOnce(crawler, url), "HTTP 503");
  } finally { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  const closed = createServer();
  await new Promise<void>(done => closed.listen(0, "127.0.0.1", done));
  const port = (closed.address() as { port: number }).port;
  await new Promise(done => closed.close(done));
  assert.match((await probeOnce(crawler, `http://127.0.0.1:${port}/health`))!, /^fetch failed \(ECONNREFUSED\)$/);
});

test("11-06: us-metal02's own network loss sends devops guy one box line and no customer outage page", async () => {
  const { sent, deps, setNow } = await rig();
  const dns = new Set<string>();
  const watch = new UptimeWatch({ ...deps, host: "us-metal02", probe: async (target: { name: string }) => dns.has(target.name) ? "fetch failed (EAI_AGAIN)" : null });
  const day = (time: string) => Date.parse(`2026-11-06T${time}Z`);
  // 22:02Z to 22:17Z on 11-06 both targets got EAI_AGAIN, and the old watch paged each one's chats at 22:07Z and again at 22:17Z.
  for (let ms = day("22:00:00"); ms <= day("22:30:00"); ms += 30_000) {
    setNow(ms);
    for (const name of ["crawler", "api"]) if (ms >= day("22:02:00") && ms < day("22:17:30")) dns.add(name); else dns.delete(name);
    await watch.tick();
  }
  assert.equal(sent.length, 1, sent.map(send => send.text).join("\n"));
  assert.equal(sent[0]!.session, OPS);
  assert.match(sent[0]!.text, /^\[uptime-box-network\] us-metal02 lost its network: all 2 uptime targets failed DNS or connect at once since 22:02Z \(5 min; crawler: fetch failed \(EAI_AGAIN\), api: fetch failed \(EAI_AGAIN\)\)/);

  // A second loss 25 min later sends one more box line; one target that went dark a round before the other changes nothing.
  for (let ms = day("22:30:30"); ms <= day("22:50:00"); ms += 30_000) {
    setNow(ms);
    if (ms >= day("22:42:00") && ms < day("22:48:00")) dns.add("crawler"); else dns.delete("crawler");
    if (ms >= day("22:42:30") && ms < day("22:48:00")) dns.add("api"); else dns.delete("api");
    await watch.tick();
  }
  assert.deepEqual(sent.map(send => send.text.slice(0, 22)), ["[uptime-box-network] u", "[uptime-box-network] u"]);
});

test("one target down with an HTTP error while the other answers still pages as an outage", async () => {
  const { sent, deps, setNow } = await rig();
  const watch = new UptimeWatch({ ...deps, probe: async (target: { name: string }) => target.name === "api" ? "HTTP 502" : null });
  for (let ms = at("02:55:00"); ms <= at("03:00:00"); ms += 30_000) { setNow(ms); await watch.tick(); }
  assert.deepEqual(sent.map(send => send.session), pageTo("api"));
  assert.match(sent[0]!.text, /^\[uptime-down\] https:\/\/api\.virev\.ai\/openapi\.json .*customers cannot reach the commercial API at all/);
});

test("networkError holds DNS, connect and no-answer failures, and no HTTP answer", () => {
  for (const error of ["fetch failed (EAI_AGAIN)", "fetch failed (ENOTFOUND)", "fetch failed (ECONNREFUSED)", "fetch failed (UND_ERR_CONNECT_TIMEOUT)", "no answer in 300 s"]) {
    assert.equal(networkError(error), true, error);
  }
  for (const error of ["HTTP 502", 'HTTP 200 with status="degraded"']) assert.equal(networkError(error), false, error);
});

test("both targets down with HTTP errors in one tick both page, and the state file holds both", async () => {
  const { sent, deps, setNow } = await rig();
  const watch = new UptimeWatch({ ...deps, probe: async () => "HTTP 502" });
  for (let ms = at("02:55:00"); ms <= at("03:00:00"); ms += 30_000) { setNow(ms); await watch.tick(); }
  assert.equal(sent.filter(send => send.text.startsWith("[uptime-down]")).length, 4);
  const kept = JSON.parse(await readFile(deps.stateFile, "utf8"));
  assert.ok(kept.crawler.pagedAt && kept.api.pagedAt);
});

test("11-16: crawler.virev.ai timing out only from us-metal02 while us-metal01 answers through a relay sends devops guy one path line, not an outage page", async () => {
  assert.deepEqual(metal01PathOf("pong from us-metal01 (100.113.142.90) via DERP(lax) in 75ms\n"), { kind: "relay", via: "DERP(lax)" });
  const { sent, deps, setNow } = await rig();
  const day = (time: string) => Date.parse(`2026-11-16T${time}Z`);
  const dark = (ms: number) => ms >= day("07:11:00") && ms < day("07:26:30");
  let path: Metal01Path = { kind: "relay", via: "DERP(lax)" };
  const watch = new UptimeWatch({ ...deps, host: "us-metal02", metal01Path: async () => path,
    probe: async (target: { name: string }) => target.name === "crawler" && dark(now) ? "fetch failed (UND_ERR_CONNECT_TIMEOUT)" : null });
  let now = day("07:10:00");
  for (; now <= day("07:30:00"); now += 30_000) { setNow(now); await watch.tick(); }
  assert.deepEqual(sent.map(send => send.session), [OPS, OPS], sent.map(send => send.text).join("\n"));
  assert.match(sent[0]!.text, /^\[uptime-path\] us-metal02 has had no good answer from https:\/\/crawler\.virev\.ai\/health since 07:10Z .*through DERP\(lax\), so the box is up and the network path from this box/);
  assert.match(sent[1]!.text, /^\[uptime-path-up\] https:\/\/crawler\.virev\.ai\/health answers this box again at 07:26Z/);

  // A direct pong means the box's ingress failed, so the crawler's chats get the outage page.
  sent.length = 0;
  const direct = new UptimeWatch({ ...deps, stateFile: `${deps.stateFile}.direct`, metal01Path: async () => ({ kind: "direct", via: "64.34.205.246:41641" }),
    probe: async (target: { name: string }) => target.name === "crawler" ? "fetch failed (UND_ERR_CONNECT_TIMEOUT)" : null });
  for (now = day("09:00:00"); now <= day("09:05:30"); now += 30_000) { setNow(now); await direct.tick(); }
  assert.deepEqual(sent.map(send => send.session), pageTo("crawler"));
  assert.match(sent[0]!.text, /^\[uptime-down\] https:\/\/crawler\.virev\.ai\/health/);
});
