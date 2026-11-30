// Owner 10-18 (goal p1): the Box tools parity probe keeps each commit's patch-id by hash on the box, so its tip row stops timing out under load.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const PROBE = join(import.meta.dirname, "../scripts/duties/box-parity-probe.py");

/** An empty bare repo for the box checkout's origin, since the box tip probe fetches origin's dev branches first. */
const bareOrigin = (home: string) => {
  const origin = join(home, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", origin]);
  return origin;
};

test("the box tip probe gives the same patch-ids from its cache, computes only new commits, and the Mac side writes no cache", () => {
  const home = mkdtempSync(join(tmpdir(), "box-parity-cache-"));
  const repo = join(home, "Documents/Github/auto-sns-agent");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  const commit = (file: string, text: string) => { writeFileSync(join(repo, file), text); git("add", file); git("commit", "-q", "-m", file); return git("rev-parse", "HEAD"); };
  const tip = (host: "mac" | "box") => {
    const arg = Buffer.from(JSON.stringify({ host, rows: [{ id: "tip", tool: "checkout tip", probes: [{ tip: true }] }], known: {} })).toString("base64");
    return (JSON.parse(execFileSync("python3", [PROBE, arg], { env: { ...process.env, HOME: home }, encoding: "utf8" })) as { values: { tip: string[] } }).values.tip[0]!;
  };
  const cacheFile = join(home, ".cache/box-parity/patch-ids.json");
  const cache = () => JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, string>;
  git("init", "-q", "-b", "dev/sieun");
  git("remote", "add", "origin", bareOrigin(home));
  const first = commit("a.txt", "a");
  git("commit", "-q", "--allow-empty", "-m", "empty");
  const empty = git("rev-parse", "HEAD");

  tip("mac");
  assert.equal(existsSync(cacheFile), false);
  const cold = tip("box");
  assert.deepEqual(Object.keys(cache()).sort(), [first, empty].sort());
  assert.equal(cache()[empty], "");
  const uncached = JSON.parse(tip("mac").slice(8)) as [string, string][];
  assert.deepEqual((JSON.parse(cold.slice(8)) as { patches: string[] }).patches, uncached.map(([, patch]) => patch).filter(Boolean));
  assert.equal(tip("box"), cold);

  writeFileSync(cacheFile, JSON.stringify({ ...cache(), [first]: "cachedpatchid000aaaa" }));
  const second = commit("b.txt", "b");
  const warm = JSON.parse(tip("box").slice(8)) as { ids: string[]; patches: string[] };
  assert.deepEqual(warm.ids, [second, empty, first].map(sha => sha.slice(0, 10)));
  assert.ok(warm.patches.includes("cachedpatchid000"), "a cached commit is read, not recomputed");
  assert.match(cache()[second]!, /^[0-9a-f]{40}$/);
});

test("the box tip probe sends the hash of every commit dev/sieun holds, past its last 2000", () => {
  const home = mkdtempSync(join(tmpdir(), "box-parity-ids-"));
  const repo = join(home, "Documents/Github/auto-sns-agent");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "dev/sieun"]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", bareOrigin(home)]);
  const stream = Array.from({ length: 2002 }, (_, n) =>
    `commit refs/heads/dev/sieun\nmark :${n + 1}\ncommitter t <t@t> ${1_700_000_000 + n} +0000\ndata 2\nc${n % 10}\n${n ? `from :${n}\n` : ""}`).join("\n");
  execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: stream });
  const oldest = execFileSync("git", ["-C", repo, "rev-list", "--max-parents=0", "dev/sieun"], { encoding: "utf8" }).trim();
  const arg = Buffer.from(JSON.stringify({ host: "box", rows: [{ id: "tip", tool: "checkout tip", probes: [{ tip: true }] }], known: {} })).toString("base64");
  const tip = (JSON.parse(execFileSync("python3", [PROBE, arg], { env: { ...process.env, HOME: home }, encoding: "utf8" })) as { values: { tip: string[] } }).values.tip[0]!;
  const ids = (JSON.parse(tip.slice(8)) as { ids: string[] }).ids;
  assert.equal(ids.length, 2002);
  assert.ok(ids.includes(oldest.slice(0, 10)), "a commit 2001 back is on the box by hash");
});

test("the Playwright browsers row skips the __dirlock folder playwright install holds, so a Mac install in progress asks nothing of the box", async () => {
  const { shortfall } = await import("../scripts/duties/box-parity.ts");
  const row = (JSON.parse(readFileSync(join(import.meta.dirname, "../scripts/duties/box-parity.rows.json"), "utf8")) as { id: string }[])
    .find(entry => entry.id === "playwright-browsers")!;
  const read = (host: "mac" | "box", folder: string, names: string[]) => {
    const home = mkdtempSync(join(tmpdir(), "box-parity-pw-"));
    for (const name of names) mkdirSync(join(home, folder, name), { recursive: true });
    const arg = Buffer.from(JSON.stringify({ host, rows: [row], known: {} })).toString("base64");
    return (JSON.parse(execFileSync("python3", [PROBE, arg], { env: { ...process.env, HOME: home }, encoding: "utf8" })) as { values: Record<string, string[]> }).values["playwright-browsers"]![0]!;
  };
  const mac = read("mac", "Library/Caches/ms-playwright", ["__dirlock", ".links", "chromium-1243", "ffmpeg-1011"]);
  assert.equal(mac, 'set:["chromium-1243", "ffmpeg-1011"]');
  assert.equal(shortfall(mac, read("box", ".cache/ms-playwright", [".links", "chromium-1243", "ffmpeg-1011"])), null);
  assert.match(shortfall(mac, read("box", ".cache/ms-playwright", ["__dirlock", "chromium-1243"]))!, /box lacks 1 of the Mac's 2: ffmpeg-1011/);
});

test("the box tip probe fetches origin's dev branches before it lists them, and a failed fetch is a fail value", () => {
  const home = mkdtempSync(join(tmpdir(), "box-parity-fetch-"));
  const env = { ...process.env, HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const origin = bareOrigin(home);
  const repo = join(home, "Documents/Github/auto-sns-agent");
  const mac = join(home, "mac");
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).trim();
  execFileSync("git", ["clone", "-q", origin, mac], { env, stdio: "ignore" });
  git(mac, "checkout", "-q", "-b", "dev/sieun");
  git(mac, "commit", "-q", "--allow-empty", "-m", "base");
  git(mac, "push", "-q", "origin", "dev/sieun");
  execFileSync("git", ["clone", "-q", "-b", "dev/sieun", origin, repo], { env, stdio: "ignore" });
  git(mac, "checkout", "-q", "-b", "dev/sieun-mac");
  git(mac, "commit", "-q", "--allow-empty", "-m", "pushed after the box's last fetch");
  git(mac, "push", "-q", "origin", "dev/sieun-mac");
  const pushed = git(mac, "rev-parse", "HEAD");
  const head = git(repo, "rev-parse", "HEAD");
  const arg = Buffer.from(JSON.stringify({ host: "box", rows: [{ id: "tip", tool: "checkout tip", probes: [{ tip: true }] }], known: {} })).toString("base64");
  const tip = () => (JSON.parse(execFileSync("python3", [PROBE, arg], { env, encoding: "utf8" })) as { values: { tip: string[] } }).values.tip[0]!;

  assert.deepEqual((JSON.parse(tip().slice(8)) as { fetched: string[] }).fetched, [pushed.slice(0, 10)]);
  assert.equal(git(repo, "rev-parse", "HEAD"), head, "the fetch leaves the box's branch where it was");
  assert.equal(git(repo, "status", "--porcelain"), "");

  git(repo, "remote", "set-url", "origin", join(home, "gone.git"));
  assert.match(tip(), /^fail: git fetch: /);
});


test("a box probe that fails only because compose services its `held` names exited 0 reads held, and a crash, another down service or the Mac side stays a fail", () => {
  const home = mkdtempSync(join(tmpdir(), "box-parity-held-"));
  const bin = join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const states = join(home, "states");
  mkdirSync(states);
  writeFileSync(join(bin, "docker"), `#!/bin/sh
if [ "$1" = ps ]; then s=\${4#label=com.docker.compose.service=}; [ -f "${states}/$s" ] && echo "id-$s"; exit 0; fi
if [ "$1" = inspect ]; then for id in "$@"; do case "$id" in id-*) cat "${states}/\${id#id-}";; esac; done; exit 0; fi
exit 1
`, { mode: 0o755 });
  writeFileSync(join(bin, "devstack"), `#!/bin/sh\ncat "${home}/devstack.out"; exit 1\n`, { mode: 0o755 });
  const state = (service: string, text: string) => writeFileSync(join(states, service), `${text}\n`);
  const devstack = (...down: string[]) => writeFileSync(join(home, "devstack.out"),
    `ok   postgres             5432   select 1\n${down.map(service => `DOWN ${service}   8787   HTTP 000\n`).join("")}`);
  const read = (host: "mac" | "box") => {
    const rows = [
      { id: "devstack", tool: "cli devstack", probes: [{ run: ["devstack", "status"], held: ["crawler-v3", "tiktok-signer"], down: "^DOWN\\s+(\\S+)" }] },
      { id: "port", tool: "crawler port", probes: [{ port: 1, held: ["crawler-v3"] }] },
    ];
    const arg = Buffer.from(JSON.stringify({ host, rows, known: {} })).toString("base64");
    const values = (JSON.parse(execFileSync("python3", [PROBE, arg], { env: { ...process.env, HOME: home }, encoding: "utf8" })) as { values: Record<string, string[]> }).values;
    return { devstack: values.devstack![0]!, port: values.port![0]! };
  };
  const heldOf = (value: string) => JSON.parse(value.slice(5)) as { value: string; stopped: Record<string, string> };

  state("crawler-v3", "exited 0 2026-11-20T11:31:49Z");
  state("tiktok-signer", "exited 0 2026-11-20T11:32:39Z");
  devstack("crawler-v3", "tiktok-signer");
  const box = read("box");
  assert.match(box.devstack, /^held:/);
  assert.deepEqual(heldOf(box.devstack).stopped, { "crawler-v3": "2026-11-20T11:31:49Z", "tiktok-signer": "2026-11-20T11:32:39Z" });
  assert.match(heldOf(box.devstack).value, /^fail: exit 1/);
  assert.deepEqual(heldOf(box.port), { value: "fail: nothing answers on 127.0.0.1:1", stopped: { "crawler-v3": "2026-11-20T11:31:49Z" } });
  assert.equal(read("mac").port, "fail: nothing answers on 127.0.0.1:1", "the Mac side only reads, so it never asks docker");

  devstack("crawler-v3", "postgres");
  assert.match(read("box").devstack, /^fail: exit 1/, "a down service outside `held` stays a fail");
  devstack("crawler-v3");
  state("crawler-v3", "exited 137 2026-11-20T11:31:49Z");
  const crashed = read("box");
  assert.match(crashed.devstack, /^fail: exit 1/, "a crash (nonzero exit) stays a fail");
  assert.equal(crashed.port, "fail: nothing answers on 127.0.0.1:1");
  state("crawler-v3", "restarting 0 0001-01-01T00:00:00Z");
  assert.equal(read("box").port, "fail: nothing answers on 127.0.0.1:1", "a restarting container stays a fail");
  rmSync(join(states, "crawler-v3"));
  assert.deepEqual(heldOf(read("box").port).stopped, { "crawler-v3": "removed" }, "a stopped container someone removed stays held (11-29 cleanup)");
});
