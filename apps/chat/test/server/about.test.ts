import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { About, ABOUT_FILE, aboutReport, commitsBehind, type AboutBox, type AboutRelay } from "../../server/about.ts";
import { partsOf, unusedFolders } from "../../server/about-catalog.ts";
import { LISTING_SCRIPT, listingCheck, parseListing, readAll, type BoxCheck } from "../../server/about-listing.ts";
import type { LinkState } from "../../server/host/relay-host.ts";
import { grouped, overdue, partState, readAtLabel, stampLabel } from "../../web/src/pages/about/about.ts";
import { FIXTURE_ABOUT, FixtureHost } from "../../server/host/fixture.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { runCheck } from "../../../../legacy/prime/user-history/src/wakes.ts";
import type { AboutPart } from "../../web/src/lib/api/types.ts";

const METAL = FIXTURE_ABOUT.metalOutput;
const MAC = FIXTURE_ABOUT.macOutput;
const noBehind = (): null => null;
const named = (parts: AboutPart[] | null | undefined, name: string): AboutPart => {
  const part = parts?.find(one => one.name === name);
  assert.ok(part, `no part named ${name} among ${parts?.map(one => one.name).join(", ")}`);
  return part;
};

/** A box that answers its listing with `output`, counting the listings started; `hold` keeps each one open until `release()`. */
function box(name: string, output: string | Error, up = true, hold = false): AboutBox & { listings: number; release: () => void } {
  let open: () => void = () => {};
  const gate = hold ? new Promise<void>(resolve => { open = resolve; }) : Promise.resolve();
  const answer = output instanceof Error ? null : listingCheck(output);
  const entry = {
    box: name, up, listings: 0, release: () => open(),
    check: async (command: string, timeoutMs: number) => {
      if (command.includes("wc -c")) {
        entry.listings += 1;
        await gate;
      }
      if (!answer) throw output;
      return answer(command, timeoutMs);
    },
  };
  return entry;
}

function dir(t: { after: (fn: () => void) => void }): string {
  const path = mkdtempSync(join(tmpdir(), "about-test-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("a listing folds a unit's timer and socket into one runner and reads each state the box printed", () => {
  const listing = parseListing(METAL);
  const runner = (id: string) => listing.runners.find(one => one.id === id);
  assert.deepEqual(listing.runners.map(one => one.id), [
    "pi-host", "sieun-pi-apps-chat", "prime-relay", "prime-agent-daemon", "prime-agent-watchdog", "box-chat-heal", "metal-watch", "nightly-scan",
    "box-sieun-pi/wiki", "box-sieun-pi/usage-feed", "obs/alloy", "job/prime-sync", "job/session-archive",
  ]);
  assert.deepEqual(runner("pi-host"), { id: "pi-host", state: "up", since: 1_795_970_434_000, lastRun: null, wrong: null, about: "pi-host, the Pi session host" });
  assert.deepEqual(runner("sieun-pi-apps-chat")?.since, 1_795_945_567_000);
  assert.deepEqual(runner("prime-agent-watchdog"), { id: "prime-agent-watchdog", state: "waiting", since: null, lastRun: { at: 1_795_971_144_000, ok: true }, wrong: null, about: "watchdog, one cycle" });
  assert.deepEqual([runner("box-chat-heal")?.lastRun, runner("box-chat-heal")?.wrong], [{ at: 1_795_971_286_000, ok: false }, "Last run failed"]);
  assert.equal(runner("metal-watch")?.state, "off");
  assert.deepEqual([runner("box-sieun-pi/usage-feed")?.state, runner("box-sieun-pi/usage-feed")?.since, runner("box-sieun-pi/usage-feed")?.wrong], ["down", Date.parse("2026-11-29T10:00:00Z"), "Container exited"]);
  assert.deepEqual(runner("job/prime-sync")?.lastRun, { at: 1_795_971_270_000, ok: true });
  assert.equal(runner("job/session-archive")?.lastRun, null);
  assert.deepEqual(listing.releases["prime-relay"], { name: "b98b64a980f6", sha: "b98b64a980f6b5a84ca2f1c5c89b2f56beba8177", at: Date.parse("2026-10-28T18:13:30.124Z") });
  assert.deepEqual([listing.pi, listing.tools.node, listing.folders.length], ["1.4.0", "v26.12.1", 6]);
  assert.throws(() => parseListing("sh: not found"), /no now line: sh: not found/);
});

test("a launchd listing reads a running agent's start in the box's own zone, a schedule's last exit and a kept agent that stopped", () => {
  const listing = parseListing(MAC);
  const runner = (id: string) => listing.runners.find(one => one.id === id);
  assert.deepEqual(runner("com.sieun.pi-host"), { id: "com.sieun.pi-host", state: "up", since: Date.parse("2026-11-29T16:41:58Z"), lastRun: null, wrong: null, about: "" });
  assert.deepEqual(runner("com.sieun.prime-sync")?.lastRun, { at: null, ok: true });
  assert.deepEqual([runner("com.sieun.box-takeover-night-copy")?.lastRun?.ok, runner("com.sieun.box-takeover-night-copy")?.wrong], [false, "Last run failed, exit 1"]);
  assert.deepEqual([runner("com.sieun.usage-collector")?.state, runner("com.sieun.usage-collector")?.wrong], ["down", "Stopped, exit 78"]);
  assert.deepEqual([runner("app/prime-daemon")?.state, runner("app/sw-factory-app")?.state, listing.tools["sw-factory-app"]], ["up", "up", "0.1.0"]);
  assert.equal(listing.primeDaemon, "0.9.8-daemon-fix.1-mem.4.2-s3int.9-crc.2-load.2.1-upd.3-load.3.9-darwin-test.51");
});

test("readAll brings a whole listing back through a check that returns only its last 1,500 characters", async () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i} of a listing that is longer than one page`);
  const script = `i=0; while [ $i -lt 300 ]; do echo "line $i of a listing that is longer than one page"; i=$((i+1)); done`;
  const text = await readAll(runCheck, script, 30_000, `test.${process.pid}`);
  assert.equal(text, `${lines.join("\n")}\n`);
  assert.ok(text.length > 1_500 * 8);
  await assert.rejects(readAll(async () => ({ ok: false, output: "sh: boom" }), script, 1_000), /printed no size: sh: boom/);
});

test("the listing script is valid sh and only reads", async t => {
  const file = join(dir(t), "listing.sh");
  writeFileSync(file, LISTING_SCRIPT);
  assert.deepEqual(await runCheck(`sh -n ${file}`, 10_000), { ok: true, output: "" });
  assert.doesNotMatch(LISTING_SCRIPT.replace('rm -f "$found"', ""), /\b(rm|kill|restart|stop|start|enable|disable|launchctl (?!list)\w+)\b/);
});

test("each runner becomes one row under its heading, with what is wrong and what is behind, and a runner the catalog lacks keeps the box's words", () => {
  const parts = partsOf(parseListing(METAL), "1.6.1", (sha, folder) => (folder === "components/prime-relay" && sha.startsWith("b98b64a") ? 25 : 0));
  assert.deepEqual(grouped(parts).map(group => [group.group, group.parts.map(part => part.name)]), [
    ["Agents runtime", ["pi-host", "Pi", "Prime prompt copy", "Prime daemon", "Prime relay"]],
    ["Chat and wiki", ["sw factory", "Wiki"]],
    ["Accounts and usage", ["Prime usage feed"]],
    ["Sync and upkeep", ["prime-sync", "Watchdog", "Session archive", "Chat heal"]],
    ["Observability", ["Alloy"]],
    ["Box base", ["Node"]],
    ["Not named yet", ["nightly-scan"]],
    ["Switched off", ["Prod box watch"]],
  ]);
  assert.deepEqual(named(parts, "pi-host").version, { label: "8ceff51", sha: "8ceff51020b9667bdf0361adeb19a80083ed0f33", behind: 0, installedAt: Date.parse("2026-11-25T20:31:22.299Z"), newer: null });
  assert.deepEqual(named(parts, "Pi").version, { label: "1.4.0", sha: null, behind: null, installedAt: null, newer: "1.6.1" });
  assert.equal(named(parts, "Prime relay").version?.behind, 25);
  assert.deepEqual([named(parts, "Alloy").version?.label, named(parts, "Node").version?.label, named(parts, "Node").state], ["1.20.1", "26.12.1", null]);
  assert.deepEqual([named(parts, "nightly-scan").purpose, named(parts, "Prod box watch").version], ["Scans the box each night", null]);
  assert.equal(named(partsOf(parseListing(METAL), "1.4.0", noBehind), "Pi").version?.newer, null);

  const now = new Date(2026, 10, 30, 12, 0).getTime();
  assert.deepEqual(partState(named(parts, "pi-host"), 1_795_970_434_000 + 60_000), { dot: "online", text: `Up since ${new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(1_795_970_434_000)}`, wrong: false, title: stampLabel(1_795_970_434_000) });
  assert.deepEqual(partState({ state: "down", since: null, lastRun: null, wrong: "Stopped, exit 78" }, now), { dot: "busy", text: "Stopped, exit 78", wrong: true, title: "" });
  assert.deepEqual(partState({ state: "waiting", since: null, lastRun: { at: null, ok: false }, wrong: "Last run failed, exit 1" }, now), { dot: "busy", text: "Last run failed", wrong: true, title: "Last run failed, exit 1" });
  assert.deepEqual(partState({ state: "waiting", since: null, lastRun: null, wrong: null }, now), { dot: "offline", text: "No run recorded", wrong: false, title: "" });
  assert.deepEqual(partState({ state: "waiting", since: null, lastRun: { at: new Date(2026, 10, 28, 10, 48).getTime(), ok: true }, wrong: null }, now), { dot: "online", text: "Ran Nov 28, passed", wrong: false, title: "Nov 28, 10:48 AM" });
  assert.deepEqual(partState({ state: "off", since: null, lastRun: null, wrong: null }, now), { dot: "offline", text: "Switched off", wrong: false, title: "" });
  assert.deepEqual(partState({ state: "down", since: new Date(2026, 10, 28, 10, 48).getTime(), lastRun: null, wrong: "Container exited" }, now), { dot: "busy", text: "Down since Nov 28", wrong: true, title: "Container exited, Nov 28, 10:48 AM" });
});

test("a version behind main takes the badge only when it was installed over a day ago or names no install time", () => {
  const now = 10 * 86_400_000;
  assert.equal(overdue({ behind: 4, installedAt: now - 20 * 60_000 }, now), false);
  assert.equal(overdue({ behind: 4, installedAt: now - 86_400_001 }, now), true);
  assert.equal(overdue({ behind: 2, installedAt: null }, now), true);
  assert.equal(overdue({ behind: 0, installedAt: null }, now), false);
  assert.equal(overdue({ behind: null, installedAt: now - 30 * 86_400_000 }, now), false);
});

test("a repo folder no runner uses is listed with what loads it, a dead one first, and a folder nobody named shows by its path", () => {
  assert.deepEqual(unusedFolders([parseListing(METAL), parseListing(MAC)]), [
    { path: "components/new-thing", name: "components/new-thing", purpose: "", loadedBy: null },
    { path: "legacy/prime/idle-reaper", name: "Idle reaper", purpose: "Stopped idle Prime workers until 11-13", loadedBy: null },
    { path: "packages/pi-family", name: "Shared agent tables", purpose: "Tables the Pi packages share", loadedBy: "Loaded by pi-host" },
  ]);
});

test("the report answers at once from the last listing while a slow box reads behind it, and wait brings the fresh one", async t => {
  const file = join(dir(t), ABOUT_FILE);
  let now = 1_000;
  await new About(file, async () => "1.6.1", () => now).report([box("us-metal02", METAL)], true);
  now = 2_000;
  const about = new About(file, async () => "1.6.1", () => now);
  const slow = box("us-metal02", METAL.replace("Id=nightly-scan.service", "Id=weekly-scan.service"), true, true);
  const first = await about.report([slow]);
  assert.deepEqual([first.reading, first.hosts[0]!.readAt, slow.listings], [true, 1_000, 1]);
  assert.equal(named(first.hosts[0]!.parts, "nightly-scan").group, "Not named yet");
  const [second, waited] = [await about.report([slow]), about.report([slow], true)];
  assert.deepEqual([second.reading, slow.listings], [true, 1]);
  slow.release();
  const fresh = await waited;
  assert.deepEqual([fresh.reading, fresh.hosts[0]!.readAt, slow.listings], [false, 2_000, 1]);
  assert.equal(named(fresh.hosts[0]!.parts, "weekly-scan").state, "up");
});

test("an away box keeps its last listing across a restart, and a failed read on an up box keeps it with the error", async t => {
  const file = join(dir(t), ABOUT_FILE);
  let now = 5_000;
  await new About(file, async () => "1.6.1", () => now).report([box("mac", MAC)], true);
  now = 9_000;
  const restarted = new About(file, async () => "1.6.1", () => now);
  const away = box("mac", MAC, false);
  const [host] = (await restarted.report([away], true)).hosts;
  assert.equal(away.listings, 0);
  assert.deepEqual({ state: host!.state, readAt: host!.readAt, error: host!.error }, { state: "away", readAt: 5_000, error: null });
  assert.equal(named(host!.parts, "pi-host").version?.label, "05d8665");
  const [failed] = (await restarted.report([box("mac", new Error("relay call timed out"))], true)).hosts;
  assert.deepEqual({ state: failed!.state, readAt: failed!.readAt, error: failed!.error, parts: failed!.parts?.length }, { state: "up", readAt: 5_000, error: "relay call timed out", parts: host!.parts!.length });
  const [garbled] = (await restarted.report([box("mac", "sh: not found")], true)).hosts;
  assert.match(garbled!.error ?? "", /no now line: sh: not found/);
  const [mended] = (await restarted.report([box("mac", MAC)], true)).hosts;
  assert.deepEqual([mended!.error, mended!.readAt], [null, 9_000]);
  const [never] = (await restarted.report([box("new-box", "", false)], true)).hosts;
  assert.deepEqual(never, { box: "new-box", state: "away", readAt: null, parts: null, error: null });
});

test("a box saved before the listing existed reads as never read", async t => {
  const file = join(dir(t), ABOUT_FILE);
  writeFileSync(file, JSON.stringify({ boxes: { mac: { readAt: 5, versions: { pi: "1.4.0" } } }, piLatest: null }));
  const [host] = (await new About(file, async () => "1.6.1").report([box("mac", MAC, false)])).hosts;
  assert.deepEqual(host, { box: "mac", state: "away", readAt: null, parts: null, error: null });
});

test("the commits-behind count comes from the checkout, and a sha it lacks gets none", { skip: process.platform !== "linux" }, async t => {
  const repo = join(import.meta.dirname, "../../../..");
  const head = (await runCheck(`git -C ${repo} rev-parse HEAD~3`, 10_000)).output.trim();
  if (!/^[0-9a-f]{40}$/.test(head)) return t.skip("no git checkout around this test");
  const git: BoxCheck = (command, timeoutMs) => runCheck(command.replaceAll(`"$HOME/src/sieun-pi"`, `"${repo}"`), timeoutMs);
  const counts = await commitsBehind(git, [[head, "."], ["0000000000000000000000000000000000000000", "apps/chat"]], 30_000);
  assert.deepEqual(Object.keys(counts), [`${head} .`]);
  assert.ok(counts[`${head} .`]! >= 0);
});

test("npm is read at most once an hour, a failed read waits the hour too, and the last version stays across a restart", async t => {
  const file = join(dir(t), ABOUT_FILE);
  let now = 0;
  const answers: Array<string | Error> = ["1.5.0", new Error("npm answered 503"), "1.6.1"];
  let reads = 0;
  const fetchLatest = async () => {
    const next = answers[reads++]!;
    if (next instanceof Error) throw next;
    return next;
  };
  const metal = [box("us-metal02", METAL)];
  const out = async (about: About) => named((await about.report(metal, true)).hosts[0]!.parts, "Pi").version?.newer;
  const about = new About(file, fetchLatest, () => now);
  assert.deepEqual(await Promise.all([out(about), out(about)]), ["1.5.0", "1.5.0"]);
  assert.equal(reads, 1);
  now = 3_599_999;
  await out(about);
  assert.equal(reads, 1);
  now = 3_600_000;
  assert.equal(await out(about), "1.5.0");
  assert.equal(reads, 2);
  now = 7_199_999;
  await out(about);
  assert.equal(reads, 2);
  assert.equal(await out(new About(file, fetchLatest, () => now)), "1.6.1");
  assert.equal(reads, 3);
  assert.deepEqual((JSON.parse(readFileSync(file, "utf8")) as { piLatest: unknown }).piLatest, { version: "1.6.1", checkedAt: 7_199_999 });
  now = 7_300_000;
  assert.equal(await out(new About(file, fetchLatest, () => now)), "1.6.1");
  assert.equal(reads, 3);
});

test("the fixture answers with us-metal02 up and the Mac away with its seeded last listing", async t => {
  const data = dir(t);
  const host = new FixtureHost();
  seedFixture(host, data, 50_000_000, "us-metal02");
  const report = await aboutReport(host, "us-metal02", data, true);
  assert.deepEqual(report.hosts.map(h => [h.box, h.state, h.error]), [["us-metal02", "up", null], ["mac", "away", null]]);
  assert.equal(named(report.hosts[0]!.parts, "sw factory").version?.label, "37a7d69");
  assert.equal(named(report.hosts[1]!.parts, "Usage collector").wrong, "Stopped, exit 78");
  assert.equal(report.hosts[1]!.readAt, 50_000_000 - 3 * 3_600_000);
  assert.equal(named(report.hosts[0]!.parts, "Pi").version?.newer, "1.6.1");
  assert.deepEqual(report.folders.map(folder => folder.path), ["components/new-thing", "legacy/prime/idle-reaper", "packages/pi-family"]);
});

/** A relay link the test flips between up and away, counting the listings it starts. */
function relay(name: string, up: boolean): AboutRelay & { reads: number; set: (up: boolean) => void } {
  const listeners = new Set<(link: LinkState) => void>();
  let link: LinkState = { state: up ? "up" : "away", since: 0 };
  const answer = listingCheck(MAC);
  const entry = {
    name, reads: 0,
    state: () => link,
    onLink: (listener: (link: LinkState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check: async (command: string, timeoutMs: number) => {
      if (command.includes("wc -c")) entry.reads += 1;
      return answer(command, timeoutMs);
    },
    set: (next: boolean) => {
      link = { state: next ? "up" : "away", since: 0 };
      for (const listener of listeners) listener(link);
    },
  };
  return entry;
}

test("watch reads an up relay at once, again when its link comes up and each hour while up, and an away box keeps that read", async t => {
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const file = join(dir(t), ABOUT_FILE);
  let now = 10_000;
  const about = new About(file, async () => "1.6.1", () => now);
  const mac = relay("mac", true);
  const metal = relay("us-metal02", false);
  const stop = about.watch([mac, metal]);
  await about.settled();
  assert.deepEqual([mac.reads, metal.reads], [1, 0]);
  metal.set(true);
  await about.settled();
  assert.equal(metal.reads, 1);
  mac.set(false);
  now = 20_000;
  mock.timers.tick(3_599_999);
  assert.deepEqual([mac.reads, metal.reads], [1, 1]);
  mock.timers.tick(1);
  await about.settled();
  assert.deepEqual([mac.reads, metal.reads], [1, 2]);
  const [away] = (await new About(file, async () => "1.6.1", () => now).report([{ box: "mac", up: false, check: mac.check }])).hosts;
  assert.deepEqual({ state: away!.state, readAt: away!.readAt, pi: named(away!.parts, "Pi").version?.label }, { state: "away", readAt: 10_000, pi: "1.4.0" });
  stop();
  metal.set(false);
  metal.set(true);
  mock.timers.tick(3_600_000);
  await about.settled();
  assert.equal(metal.reads, 2);
});

test("the away line names the date only when the read is not from today", () => {
  const now = new Date(2026, 10, 27, 6, 32).getTime();
  assert.equal(readAtLabel(new Date(2026, 10, 27, 0, 5).getTime(), now), "00:05");
  assert.equal(readAtLabel(new Date(2026, 10, 26, 6, 0).getTime(), now), "11-26 06:00");
  assert.equal(readAtLabel(new Date(2025, 10, 27, 6, 0).getTime(), now), "11-27 06:00");
});
